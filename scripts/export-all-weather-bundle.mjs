import path from 'node:path';
import fs from 'node:fs';
import { loadUsdCnyRates } from './all-weather-execution.mjs';
import { recordAllWeatherOosSnapshot } from './all-weather-oos.mjs';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { detectAdjustmentBreaks, normalizeDailyBars } from '../app/market/bar-dates.mjs';
import { parseSymbolMeta } from '../app/market/symbols.mjs';
import {
  ALL_WEATHER_REQUIRED_SYMBOLS,
  ALL_WEATHER_STRATEGIES,
  LONG_HORIZON_STRESS_BENCHMARKS,
  runAllWeatherStrategy,
  runRegimeStressScenarios,
  loadUsCashRateSchedule,
} from './all-weather-engine.mjs';
import { patchHtmlSnapshots, withWorkspaceWrite, writeFileAtomic } from './workspace-snapshots.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DB_PATH = path.join(ROOT, 'data', 'golden_triangle_cache.sqlite');

export function readAllWeatherDashboardData({
  root = ROOT,
  dbPath = root === ROOT ? DB_PATH : path.join(root, 'data/golden_triangle_cache.sqlite'),
  asOfMs = Date.now(),
  startDate = 'auto',
} = {}) {
  const symbols = [...ALL_WEATHER_REQUIRED_SYMBOLS];
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let rawRows;
  try {
    const placeholders = symbols.map(() => '?').join(',');
    rawRows = db
      .prepare(
        `SELECT symbol, event_time, available_time, recorded_time, open, high, low, close, volume, suspended, adj_type
         FROM market_bars WHERE timeframe = '1d' AND symbol IN (${placeholders})
         ORDER BY event_time ASC, symbol ASC`
      )
      .all(...symbols);
  } finally {
    db.close();
  }

  const rawBySymbol = Map.groupBy(rawRows, (r) => r.symbol);
  const barsBySymbol = {};
  let latestDate = '';
  for (const sym of symbols) {
    const market = parseSymbolMeta(sym).market;
    const normalized = normalizeDailyBars(rawBySymbol.get(sym), market, { asOfMs, includeSuspended: true });
    barsBySymbol[sym] = normalized;
    const lastD = normalized.at(-1)?.date || '';
    if (lastD > latestDate) latestDate = lastD;
  }

  const cashRateSchedule = loadUsCashRateSchedule(root);
  const fxRates = loadUsdCnyRates(root);
  let macroRates = null;
  try { macroRates = JSON.parse(fs.readFileSync(path.join(root, 'data/macro_rates.json'), 'utf8')); } catch {}
  const strategies = {};
  for (const id of Object.keys(ALL_WEATHER_STRATEGIES)) {
    const args = { strategyId: id, barsBySymbol, startDate, cashRateSchedule, fxRates, asOfMs };
    const full = runAllWeatherStrategy({ ...args, includeDaily: true });
    if (full?.available) {
      const recent6y = runAllWeatherStrategy({ ...args, startDate: '2021-01-04' });
      if (full.proxyInfo.length) {
        const native = runAllWeatherStrategy({ ...args, useProxy: false });
        full.nativeSummary = native?.available ? native.summary : null;
      }
      const dates = ALL_WEATHER_STRATEGIES[id].symbols.map(symbol => barsBySymbol[symbol].at(-1)?.date || '');
      const latestInputDate = dates.sort().at(-1);
      if (full.oosInput?.execution) {
        const input = full.oosInput;
        input.sourceAsOf = new Date(asOfMs).toISOString();
        if (latestInputDate > input.execution.date) input.pendingThroughDate = latestInputDate;
        const prevDate = input.previousExecution?.date;
        if (prevDate && Date.parse(input.execution.date) - Date.parse(prevDate) > 86400000) {
          const exchange = s => s.endsWith('.US') ? 'US' : 'CN';
          const markets = new Set(ALL_WEATHER_STRATEGIES[id].symbols.map(exchange));
          const days = new Set();
          for (const [symbol, bars] of Object.entries(barsBySymbol)) {
            if (!markets.has(exchange(symbol))) continue;
            for (const b of bars) if (!b.suspended && b.date > prevDate && b.date < input.execution.date) days.add(b.date);
          }
          input.referenceOpenDates = [...days].sort();
        }
      }
      full.stressTests = runRegimeStressScenarios({ ...args, baseline: full });
      delete full.daily;
      full.recent6ySummary = recent6y?.available ? recent6y.summary : null;
      full.recent6yBenchmarkSummary = recent6y?.available ? recent6y.benchmarkSummary : null;
      const mixedSyms = ALL_WEATHER_STRATEGIES[id].symbols.filter(
        sym => detectAdjustmentBreaks(barsBySymbol[sym]).length > 0
      );
      if (mixedSyms.length) full.mixedAdjustmentSymbols = mixedSyms;
    }
    strategies[id] = full;
  }

  return {
    generatedAt: new Date(asOfMs).toISOString(),
    asOfDate: latestDate || null,
    order: Object.keys(ALL_WEATHER_STRATEGIES),
    strategies,
    longHorizon: LONG_HORIZON_STRESS_BENCHMARKS,
    macroRates,
  };
}

export function writeAllWeatherDashboardData(data, { root = ROOT, patchHtml = true } = {}) {
  const summaries = recordAllWeatherOosSnapshot({ strategies: data.strategies, root });
  for (const [id, summary] of Object.entries(summaries)) data.strategies[id].oosSummary = summary;
  for (const st of Object.values(data.strategies)) if (st.oosInput) delete st.oosInput.sessionDates;
  writeFileAtomic(path.join(root, 'data', 'all_weather_dashboard.json'), JSON.stringify(data));
  if (patchHtml) {
    patchHtmlSnapshots(path.join(root, 'paper_dashboard.html'), { ALL_WEATHER: data });
  }
  return data;
}

export function buildAllWeatherDashboardData({ root = ROOT, dbPath, asOfMs = Date.now(), patchHtml = true } = {}) {
  return withWorkspaceWrite(() => {
    const data = readAllWeatherDashboardData({ root, dbPath, asOfMs });
    return writeAllWeatherDashboardData(data, { root, patchHtml });
  }, root);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const data = buildAllWeatherDashboardData();
  for (const id of data.order) {
    const st = data.strategies[id];
    if (!st?.available) {
      console.log(`${id}: unavailable (${st?.reason})`);
      continue;
    }
    const s = st.summary;
    console.log(
      `${st.name} (${s.start}~${s.end}): 总收益 ${s.totalReturnPct}% | 年化 ${s.cagrPct}% | 回撤 -${s.maxDrawdownPct}% | 夏普 ${s.sharpe} | 卡玛 ${s.calmar} | 今日状态: ${st.latest.regimeLabel}`
    );
  }
}
