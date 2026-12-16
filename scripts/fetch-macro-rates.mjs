import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { US_CASH_RATE_SCHEDULE } from './all-weather-engine.mjs';
import { writeFileAtomic, withWorkspaceWrite } from './workspace-snapshots.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SYMBOLS = ['SPY.US','VOO.US','QQQ.US','GLD.US','IEF.US','TLT.US','SHY.US','510300.SH','510880.SH','512890.SH','518880.SH','511010.SH'];
// Approximate annual short-rate references, not reconstructed Treasury daily total returns.
const FALLBACK = { ...US_CASH_RATE_SCHEDULE, 2020: .0037, 2021: .0005, 2022: .0202, 2023: .0510, 2024: .0500, 2025: .0410, 2026: .0360 };
const cnFallback = { cn10yPct: 1.70, regimeWarning: '当前处于历史低利率起点，国债底仓年化预期需下调 1.5%–2%', fallback: true, date: null, source: 'reference_snapshot' };

function compoundAnnualizedYield(rows) {
  return Math.pow(rows.reduce((p, r) => p * (1 + r.y3m / 100 / 252), 1), 252 / rows.length) - 1;
}

async function getText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(6000), headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}
function parseCsv(text) {
  const lines = text.replace(/^\uFEFF/, '').trim().split(/\r?\n/);
  const split = line => line.match(/("(?:[^"]|"")*"|[^,]*)(,|$)/g)?.map(x => x.replace(/,$/, '').replace(/^"|"$/g, '').replace(/""/g, '"')) || [];
  const head = split(lines.shift());
  const dateCol = head.findIndex(x => x.toLowerCase() === 'date');
  const cols = ['3 Mo','2 Yr','10 Yr','20 Yr'].map(x => head.indexOf(x));
  if (dateCol < 0 || cols[0] < 0) return [];
  return lines.map(line => {
    const row = split(line), dateMs = Date.parse(row[dateCol]);
    if (!Number.isFinite(dateMs)) return null;
    const vals = cols.map(i => i < 0 || row[i] === '' ? null : Number(row[i]));
    if (!Number.isFinite(vals[0])) return null;
    return { date: new Date(dateMs).toISOString().slice(0,10), y3m: vals[0], y2y: vals[1], y10y: vals[2], y20y: vals[3] };
  }).filter(Boolean).sort((a,b) => a.date.localeCompare(b.date));
}
function health(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const stmt = db.prepare("SELECT event_time,open,high,low,close,source,adj_type FROM market_bars WHERE timeframe='1d' AND symbol=? ORDER BY event_time");
    return Object.fromEntries(SYMBOLS.map(symbol => {
      const rows = stmt.all(symbol); let maxJumpPct = 0, nonPositiveCount = 0;
      rows.forEach((b,i) => { if (['open','high','low','close'].some(k => !(b[k] > 0))) nonPositiveCount++; if (i && rows[i-1].close > 0 && b.close > 0) maxJumpPct = Math.max(maxJumpPct, Math.abs(b.close / rows[i-1].close - 1) * 100); });
      return [symbol, { start: rows[0]?.event_time.slice(0,10) || null, end: rows.at(-1)?.event_time.slice(0,10) || null, count: rows.length, sources: [...new Set(rows.map(r => r.source))], adjustmentTypes: [...new Set(rows.map(r => r.adj_type))], maxDailyJumpPct: Number(maxJumpPct.toFixed(4)), nonPositiveCount }];
    }));
  } finally { db.close(); }
}
export async function fetchMacroRates({ root = ROOT, offline = false } = {}) {
  let previous = {}; try { previous = JSON.parse(fs.readFileSync(path.join(root,'data/macro_rates.json'),'utf8')); } catch {}
  const endYear = Math.max(2026, new Date().getUTCFullYear());
  const yearCount = endYear - 2001 + 1;
  const results = offline ? [] : await Promise.allSettled(Array.from({length: yearCount}, (_,i) => {
    const y = 2001+i;
    return getText(`https://home.treasury.gov/resource-center/data-chart-center/interest-rates/daily-treasury-rates.csv/${y}/all?type=daily_treasury_yield_curve&field_tdr_date_value=${y}&page&_format=csv`).then(parseCsv);
  }));
  const annual = { ...FALLBACK, ...(previous.usTbillAnnual || {}) }, annualSources = {};
  const monthly = { ...(previous.usTbillMonthly || {}) };
  for (let y=2001; y<=endYear; y++) annualSources[y] = previous.usTbillAnnualSources?.[y] || 'fallback_reference';
  let newest = null, successes = 0;
  for (let i=0;i<results.length;i++) {
    const rows = results[i].status === 'fulfilled' ? results[i].value : [];
    if (!rows.length) continue;
    successes++;
    // Daily constant-maturity yield used as a reinvested daily-rate proxy; not a traded T-bill total-return index.
    annual[2001+i] = compoundAnnualizedYield(rows);
    annualSources[2001+i] = 'treasury_gov_daily_yield_compounded_proxy';
    const byMonth = Map.groupBy(rows, r => r.date.slice(0, 7));
    for (const [ym, monthRows] of byMonth) {
      if (monthRows.length) monthly[ym] = compoundAnnualizedYield(monthRows);
    }
    const r = rows.at(-1); if (!newest || r.date > newest.date) newest = r;
  }
  let cn = cnFallback;
  if (!offline) try {
    const response = JSON.parse(await getText('https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_WEB_TREASURYYIELD&columns=ALL&sortColumns=SOLAR_DATE&sortTypes=-1&pageNumber=1&pageSize=1'));
    // RPTA_WEB_TREASURYYIELD 字段核验：EMM00588704=2Y, EMM00166462=5Y, EMM00166466=10Y, EMM00166469=30Y, EMM01276014=10Y-2Y利差
    const row = response?.result?.data?.[0], value = Number(row?.EMM00166466);
    if (Number.isFinite(value) && value > 0 && value < 20) {
      cn = {
        cn10yPct: value,
        cn2yPct: Number.isFinite(Number(row?.EMM00588704)) ? Number(row.EMM00588704) : null,
        cn5yPct: Number.isFinite(Number(row?.EMM00166462)) ? Number(row.EMM00166462) : null,
        cn30yPct: Number.isFinite(Number(row?.EMM00166469)) ? Number(row.EMM00166469) : null,
        spread10y2y: Number.isFinite(Number(row?.EMM01276014)) ? Number(row.EMM01276014) : null,
        date: String(row.SOLAR_DATE || '').slice(0,10),
        source: 'eastmoney',
        fallback: false,
        regimeWarning: cnFallback.regimeWarning,
      };
    }
  } catch {}
  const round4 = v => Number.isFinite(v) ? Number(v.toFixed(4)) : null;
  const latest = newest ? { ...newest, spread10y2y: newest.y10y != null && newest.y2y != null ? round4(newest.y10y-newest.y2y) : null, spread10y3m: newest.y10y != null ? round4(newest.y10y-newest.y3m) : null } : (previous.usYieldLatest || { date: null, y3m: null, y2y: null, y10y: null, y20y: null, spread10y2y: null, spread10y3m: null });
  const data = { generatedAt: new Date().toISOString(), source: newest ? 'treasury_gov' : 'fallback_cache', usTbillAnnual: annual, usTbillMonthly: monthly, usTbillAnnualSources: annualSources, usYieldLatest: latest, usYieldLatestSource: newest ? 'treasury_gov' : (previous.usYieldLatestSource || 'unavailable'), treasuryYearsFetched: successes, cn10y: cn, etfHealth: health(path.join(root,'data/golden_triangle_cache.sqlite')), methodology: '3M 国债收益率日度复利代理，不是实际滚动 T-Bill 总回报；未抓到的年份为参考值。' };
  withWorkspaceWrite(() => writeFileAtomic(path.join(root,'data/macro_rates.json'), JSON.stringify(data, null, 2)), root);
  return data;
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const rootIndex = process.argv.indexOf('--root');
  const root = rootIndex >= 0 ? path.resolve(process.argv[rootIndex + 1]) : ROOT;
  const data = await fetchMacroRates({ root, offline: process.argv.includes('--offline') });
  console.log(`宏观利率: ${data.source}, Treasury 年份 ${data.treasuryYearsFetched}, 中国 10Y ${data.cn10y.cn10yPct}% (${data.cn10y.source}); ETF ${Object.keys(data.etfHealth).length}`);
}
