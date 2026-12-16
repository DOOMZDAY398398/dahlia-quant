import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeDailyBars } from '../app/market/bar-dates.mjs';
import { patchHtmlSnapshots, withWorkspaceWrite, writeFileAtomic } from './workspace-snapshots.mjs';
import { DatabaseSync } from 'node:sqlite';
import {
  CORE_SYMBOLS,
  CSOP_USD_MMF_RATES,
  GAMBLE_SYMBOLS,
  STRATEGIES,
  SYMBOLS,
  runThreeBucket,
  latestThreeBucketSignal,
  firstEntrySignal,
} from './three-bucket-engine.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DB_PATH = path.join(ROOT, 'data', 'golden_triangle_cache.sqlite');
const OUT_PATH = path.join(ROOT, 'data', 'three_bucket_dashboard.json');

const NAMES = {
  'VOO.US': '标普500 ETF',
  'GOOGL.US': '谷歌 Alphabet',
  'KO.US': '可口可乐',
  'AAPL.US': '苹果',
  'BRK.B.US': '伯克希尔 B',
  'NVDA.US': '英伟达',
  'TSLA.US': '特斯拉',
  'SMH.US': '半导体 ETF',
};

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const scale = 10 ** digits;
  return Number.isFinite(value * scale) ? Math.round(value * scale) / scale : value;
}

export function readThreeBucketDashboardData({ root = ROOT, dbPath = root === ROOT ? DB_PATH : path.join(root, 'data/golden_triangle_cache.sqlite'), asOfMs = Date.now() } = {}) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let rawRows;
  try {
    const placeholders = SYMBOLS.map(() => '?').join(',');
    rawRows = db.prepare(
      `SELECT symbol, event_time, available_time, recorded_time, open, high, low, close, volume, suspended, adj_type
       FROM market_bars WHERE timeframe = '1d' AND symbol IN (${placeholders})
       ORDER BY event_time ASC, symbol ASC`
    ).all(...SYMBOLS);
  } finally {
    db.close();
  }
  const rawBySymbol = Map.groupBy(rawRows, row => row.symbol);
  const dailyBySymbol = Object.fromEntries(SYMBOLS.map(symbol =>
    [symbol, normalizeDailyBars(rawBySymbol.get(symbol), 'US', { asOfMs, includeSuspended: true })]));
  const rows = SYMBOLS.flatMap(symbol => dailyBySymbol[symbol].map(row => ({ ...row, symbol })));
  const mixedAdjustmentSymbols = SYMBOLS.filter(symbol =>
    new Set(dailyBySymbol[symbol]?.map(row => row.adjType).filter(Boolean)).size > 1);
  const recentEnd = rows.reduce((last, row) => !row.suspended && row.date > last ? row.date : last, '2025-01-02');
  const recentLabel = recentEnd.startsWith('2025') ? '2025（近期行情）' : `2025–${recentEnd.slice(0, 4)}（近期行情）`;
  const periods = [
    { id: 'early', label: '2021–2024（含2022熊市）', start: '2021-01-04', end: '2024-12-31' },
    { id: 'recent', label: recentLabel, start: '2025-01-02', end: recentEnd },
  ];
  const modes = ['lumpSum', 'dca'];
  const rateModes = [
    { id: 'csop', label: '南方美元货币基金（历年真实利率）', schedule: CSOP_USD_MMF_RATES, rate: 0.04 },
    { id: 'zero', label: '0% 无息对照', schedule: null, rate: 0 },
  ];

  const summary = {};
  const curves = {}, curvesZero = {};
  let recentBarbellTrades = [];

  for (const p of periods) {
    summary[p.id] = {};
    curves[p.id] = {};
    curvesZero[p.id] = {};
    for (const mode of modes) {
      summary[p.id][mode] = {};
      curves[p.id][mode] = {};
      for (const rm of rateModes) {
        summary[p.id][mode][rm.id] = {};
        const byDate = new Map();
        if (!rows.some(row => !row.suspended && row.date >= p.start && row.date <= p.end)) continue;
        for (const strat of STRATEGIES) {
          const res = runThreeBucket({
            bars: rows,
            start: p.start,
            end: p.end,
            strategy: strat,
            mode,
            annualCashRate: rm.rate,
            cashRateSchedule: rm.schedule,
            costMultiplier: 1,
          });
          const s = res.summary;
          summary[p.id][mode][rm.id][strat] = {
            endEquity: round(s.endEquity, 0),
            contributed: round(s.contributed, 0),
            totalReturnPct: round(s.totalReturnPct, 2),
            xirrPct: round(s.xirrPct, 2),
            maxDrawdownPct: round(s.maxDrawdownPct, 2),
            calmar: round(s.calmar, 2),
            interest: round(s.interest, 0),
            realizedPnl: round(s.realizedPnl, 0),
            lockedCashFlow: round(s.lockedCashFlow, 0),
            exposurePct: round(s.averageExposurePct, 1),
            buys: s.buyCount,
            sells: s.sellCount,
          };

          if (p.id === 'recent' && mode === 'dca' && rm.id === 'csop' && strat === 'TB_BARBELL') {
            recentBarbellTrades = res.trades;
          }

          for (const pt of res.curve) {
            if (!byDate.has(pt.date)) byDate.set(pt.date, { d: pt.date });
            const slot = byDate.get(pt.date);
            slot[strat] = round(pt.equity, 0);
            if (strat === 'TB_CORE') slot.cf_core = round(pt.lockedCashFlow, 0);
            if (strat === 'TB_BARBELL') slot.cf_barbell = round(pt.lockedCashFlow, 0);
          }
        }
        (rm.id === 'csop' ? curves : curvesZero)[p.id][mode] = [...byDate.values()];
      }
    }
  }

  // 生成 8 只标的最新回调状态与 2025-2026 买卖点（供前端直接画图）
  const symbolStatus = [];
  const symbolCharts = {};
  for (const sym of SYMBOLS) {
    const daily = dailyBySymbol[sym];
    const list = daily.filter(b => !b.suspended);
    const isCore = CORE_SYMBOLS.includes(sym);
    const last = list.at(-1);
    const signal = latestThreeBucketSignal(list);
    const entry = firstEntrySignal(sym, signal);
    const high60 = signal?.high60 ?? null;
    const dipPct = high60 !== null ? (last.close / high60 - 1) * 100 : null;
    const triggerDrop = entry.triggerDropPct;
    const buyLine = high60 === null ? null : high60 * (1 - triggerDrop / 100);
    const last20 = list.slice(-20);
    const ma20 = last20.length ? last20.reduce((sum, bar) => sum + bar.close / last20.length, 0) : null;
    const gapPct = buyLine === null ? null : ((last.close - buyLine) / buyLine) * 100;

    symbolStatus.push({
      symbol: sym,
      name: NAMES[sym] || sym,
      bucket: isCore ? (sym === 'VOO.US' ? 'core_voo' : 'core_bluechip') : 'gamble',
      targetCorePct: sym === 'VOO.US' ? 35 : isCore ? 3.75 : 0,
      latestDate: last?.date ?? null,
      price: round(last?.close, 2),
      suspended: Boolean(daily.at(-1)?.suspended),
      high60: round(high60, 2),
      buyLine: round(buyLine, 2),
      ma20: round(ma20, 2),
      dipPct: round(dipPct, 2),
      gapPct: round(gapPct, 2),
      triggerDropPct: triggerDrop,
      waitingForRebound: entry.waitingForRebound,
      rebound5: signal?.rebound ?? null,
      ready: !daily.at(-1)?.suspended && last?.date === recentEnd && entry.ready,
      staleSignal: Boolean(last && last.date < recentEnd),
    });

    // 2025-2026 每日走势 + 60日回调买点线
    const recentBars = [];
    for (let i = 0; i < list.length; i += 1) {
      const b = list[i];
      if (b.date < '2025-01-02') continue;
      const w60 = list.slice(Math.max(0, i - 59), i + 1);
      const h60 = w60.length === 60 ? Math.max(...w60.map((x) => x.close)) : null;
      const w20 = list.slice(Math.max(0, i - 19), i + 1);
      const m20 = w20.reduce((sum, bar) => sum + bar.close / w20.length, 0);
      recentBars.push([b.date, round(b.open, 2), round(b.close, 2), round(h60 === null ? null : h60 * (1 - triggerDrop / 100), 2), round(m20, 2)]);
    }

    const symTrades = recentBarbellTrades
      .filter((t) => t.symbol === sym && t.bucket !== 'core')
      .map((t) => ({
        d: t.date,
        s: t.side === 'buy' ? 'B' : 'S',
        k: t.side === 'buy'
          ? 'buy'
          : t.reasonCode === 'hard_stop'
            ? 'sl'
            : t.reasonCode === 'trailing_stop'
              ? 'trail'
              : t.reasonCode === 'gamble_cap_trim'
                ? 'escape'
                : 'tp',
        b: t.bucket,
        p: round(t.execPrice ?? t.price, 2),
        q: t.shares,
        pnl: t.realizedPnl === null || t.realizedPnl === undefined ? null : round(t.realizedPnl, 0),
        r: t.reason,
      }));

    symbolCharts[sym] = { name: NAMES[sym] || sym, bars: recentBars, trades: symTrades };
  }

  const out = {
    generatedAt: new Date().toISOString(),
    cashFundName: '南方东英美元货币市场基金（moomoo 现金宝）',
    csopRates: CSOP_USD_MMF_RATES,
    allocation: {
      vooCorePct: 35,
      bluechipCorePct: 15,
      cashPoolPct: 30,
      swingTotalPct: 20,
      coreSymbols: CORE_SYMBOLS,
      gambleSymbols: GAMBLE_SYMBOLS,
    },
    periods,
    mixedAdjustmentSymbols,
    summary,
    curves,
    curvesZero,
    symbolStatus,
    symbolCharts,
  };

  return out;
}

export function writeThreeBucketDashboardData(data, root = ROOT) {
  writeFileAtomic(path.join(root, 'data', 'three_bucket_dashboard.json'), JSON.stringify(data));
}

export function buildThreeBucketDashboardData(options = {}) {
  const root = options.root ?? ROOT;
  return withWorkspaceWrite(() => {
    const data = readThreeBucketDashboardData(options);
    writeThreeBucketDashboardData(data, root);
    patchHtmlSnapshots(path.join(root, 'paper_dashboard.html'), { THREE_BUCKET: data });
    return data;
  }, root);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const data = buildThreeBucketDashboardData();
  console.log('三桶仪表盘数据已生成:', path.relative(ROOT, OUT_PATH), `(${(Buffer.byteLength(JSON.stringify(data)) / 1024).toFixed(1)} KB)`);
  console.log('--- 2021-2024 一次性 (南方美元货基历年真实利率) ---');
  console.table(data.summary.early.lumpSum.csop);
  console.log('--- 2021-2024 每月+$2000 (南方美元货基历年真实利率) ---');
  console.table(data.summary.early.dca.csop);
  console.log(`--- ${data.periods.find(p => p.id === 'recent').label} 一次性 (南方美元货基历年真实利率) ---`);
  console.table(data.summary.recent.lumpSum.csop);
  console.log(`--- ${data.periods.find(p => p.id === 'recent').label} 每月+$2000 (南方美元货基历年真实利率) ---`);
  console.table(data.summary.recent.dca.csop);
}
