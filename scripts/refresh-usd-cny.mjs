import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withWorkspaceWrite, writeFileAtomic } from './workspace-snapshots.mjs';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const ECB_SOURCE = 'https://data-api.ecb.europa.eu/service/data/EXR/D.USD+CNY.EUR.SP00.A';
const DAY = 86400000;
// https://www.ecb.europa.eu/ecb/contacts/working-hours/html/index.en.html
const easterClosures = new Set(['2026-04-03','2026-04-06','2027-03-26','2027-03-29','2028-04-14','2028-04-17']);
export function knownTargetClosure(date) {
  const day = new Date(date).getUTCDay();
  return day === 0 || day === 6 || ['01-01','05-01','12-25','12-26'].includes(date.slice(5)) || easterClosures.has(date);
}

const jobs = new Map();
const attempted = new Map();

export function parseEcbRates(csv) {
  const [header, ...lines] = csv.trim().split(/\r?\n/);
  const keys = header.split(',');
  const col = name => keys.indexOf(name);
  if (['TIME_PERIOD', 'OBS_VALUE', 'CURRENCY', 'CURRENCY_DENOM'].some(k => col(k) < 0)) throw new Error('invalid_ecb_schema');
  const pairs = new Map();
  for (const line of lines) {
    const row = line.split(',');
    const date = row[col('TIME_PERIOD')], currency = row[col('CURRENCY')], rate = Number(row[col('OBS_VALUE')]);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || row[col('CURRENCY_DENOM')] !== 'EUR' || !['USD', 'CNY'].includes(currency) || !(rate > 0) || !Number.isFinite(rate)) continue;
    if (!pairs.has(date)) pairs.set(date, {});
    pairs.get(date)[currency] = rate;
  }
  return [...pairs].filter(([,v]) => v.USD && v.CNY).sort(([a],[b]) => a.localeCompare(b))
    .map(([date, { USD, CNY }]) => [date, USD, CNY]);
}

export function loadUsdCnyRates(root = ROOT) {
  try {
    const data = JSON.parse(fs.readFileSync(path.join(root, 'data/usdcny-ecb.json'), 'utf8'));
    if (data.source !== ECB_SOURCE || !Array.isArray(data.rows) || !data.rows.length) return null;
    let prev = '';
    for (const [date, usd, cny] of data.rows) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date <= prev || !Number.isFinite(usd) || !Number.isFinite(cny) || usd <= 0 || cny <= 0) return null;
      prev = date;
    }
    return data;
  } catch { return null; }
}

export async function refreshUsdCnyRates({ root = ROOT, asOfMs = Date.now(), fetchImpl = fetch } = {}) {
  const key = path.resolve(root);
  if (jobs.has(key)) return jobs.get(key);
  const existing = loadUsdCnyRates(root);
  const now = new Date(asOfMs).toISOString();
  const through = new Date(asOfMs - (now.slice(11,13) < '17' ? DAY : 0)).toISOString().slice(0,10);
  if (existing?.through >= through || asOfMs - (attempted.get(key) || 0) < 3600000) return existing;
  attempted.set(key, asOfMs);
  const job = (async () => {
    const start = existing ? new Date(Date.parse(existing.rows.at(-1)[0]) - 8 * DAY).toISOString().slice(0,10) : '2009-01-01';
    const url = new URL(ECB_SOURCE);
    url.search = new URLSearchParams({ startPeriod: start, endPeriod: through, format: 'csvdata', detail: 'dataonly' });
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(90000) });
    if (!response.ok) throw new Error('ecb_http_' + response.status);
    const fresh = parseEcbRates(await response.text()).filter(([date]) => date <= through);
    if (!fresh.length || (!existing && (fresh[0][0] > '2009-01-31' || Date.parse(through) - Date.parse(fresh.at(-1)[0]) > 7*DAY))) throw new Error('incomplete_ecb_history');
    return withWorkspaceWrite(() => {
      const current = loadUsdCnyRates(root);
      if (current?.through > through) return current;
      const rows = new Map((current?.rows || []).map(r => [r[0],r]));
      for (const r of fresh) rows.set(r[0],r);
      const sorted = [...rows.values()].sort((a,b)=>a[0].localeCompare(b[0]));
      const lastFix = sorted.at(-1)[0];
      let confirmed = lastFix;
      for (let ms = Date.parse(lastFix) + DAY; ms <= Date.parse(through); ms += DAY) {
        const day = new Date(ms).toISOString().slice(0,10);
        if (!knownTargetClosure(day)) break;
        confirmed = day;
      }
      const data = { source: ECB_SOURCE, columns: ['date','USD_per_EUR','CNY_per_EUR'], through:confirmed, retrievedAt:now, rows:sorted };
      if (Date.parse(through) - Date.parse(data.rows.at(-1)[0]) > 7 * DAY) throw new Error('stale_ecb_response');
      fs.mkdirSync(path.join(root,'data'),{recursive:true});
      writeFileAtomic(path.join(root,'data/usdcny-ecb.json'), JSON.stringify(data));
      return data;
    }, root);
  })().finally(() => jobs.delete(key));
  jobs.set(key,job);
  return job;
}
