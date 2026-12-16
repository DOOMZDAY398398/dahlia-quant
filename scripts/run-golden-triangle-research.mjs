import fs from 'node:fs';
import path from 'node:path';
import {
  createMarketDesk,
  fetchHistoricalBarsWithFallback,
  indicators,
  PRESET_STRATEGIES,
  runEventStudyOnSymbolBars,
  runFullStrategyBacktest,
} from '../app/market/index.mjs';

const TARGETS = [
  { symbol: 'QQQ.US', group: 'golden_triangle', desc: '纳指100 ETF' },
  { symbol: 'QQQM.US', group: 'golden_triangle', desc: '纳指100迷你 ETF' },
  { symbol: '560530.SH', group: 'golden_triangle', desc: '摩根中证A500 ETF' },
  { symbol: '510300.SH', group: 'ashare_proxy', desc: '沪深300 ETF (A股长历史对照)' },
  { symbol: 'IAU.US', group: 'golden_triangle', desc: '黄金 ETF (美股)' },
  { symbol: '518880.SH', group: 'ashare_proxy', desc: '黄金 ETF (A股)' },
  { symbol: 'GOOGL.US', group: 'single_stock', desc: '谷歌 (历史个股对比)' },
  { symbol: 'KO.US', group: 'single_stock', desc: '可口可乐 (历史个股对比)' },
];

function buildGoldenStrategyVariant({ entryZ = -1.4, exitZ = 0.4, takeProfitPct = 4.0, stopLossPct = 3.5, maxHoldBars = 8 }) {
  return {
    ...PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING,
    name: `黄金三角波段(入Z<=${entryZ}, 出Z>=${exitZ}, TP+${takeProfitPct}%, SL-${stopLossPct}%, T${maxHoldBars})`,
    entry: {
      mode: 'all',
      rules: [
        { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: entryZ },
        {
          any: [
            { op: 'gt', left: { fn: 'delta_rsi', timeframe: '1d', period: 14, deltaLag: 3 }, right: 0 },
            { op: 'gt', left: { fn: 'ma_just_turned_up', timeframe: '1d', period: 5 }, right: 0.5 },
            { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0 },
          ],
        },
      ],
    },
    exit: {
      mode: 'any',
      maxHoldBars,
      takeProfitPct,
      stopLossPct,
      preventOverlappingEntries: true,
      rules: [{ op: 'gte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: exitZ }],
    },
  };
}

function summarizeLatestTechnicals(symbol, bars) {
  if (!bars || bars.length < 25) return null;
  const closes = bars.map((b) => Number(b.close));
  const last = bars[bars.length - 1];
  const z20 = indicators.zscore(closes, 20);
  const b20 = indicators.boll(closes, 20, 2);
  const rsi14 = indicators.rsi(closes, 14, { method: 'wilder' });
  const dRsi3 = indicators.deltaRsi(closes, 14, 3, { method: 'wilder' });
  const ma5 = indicators.evaluateMaSlopeState(closes, 5);
  const ret1d = indicators.ret(closes, 1);

  return {
    symbol,
    lastDate: String(last.event_time).slice(0, 10),
    close: last.close,
    z20: z20 !== null ? Number(z20.toFixed(3)) : null,
    pctB: b20 ? Number(b20.pctB.toFixed(3)) : null,
    rsi14: rsi14 !== null ? Number(rsi14.toFixed(2)) : null,
    deltaRsi3: dRsi3 !== null ? Number(dRsi3.toFixed(2)) : null,
    ma5JustTurnedUp: ma5.isJustTurnedUp,
    ret1dPct: ret1d !== null ? Number((ret1d * 100).toFixed(2)) : null,
  };
}

async function main() {
  const dataDir = path.resolve('data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'golden_triangle_cache.sqlite');
  const desk = createMarketDesk({ dbPath, enableLiveSources: true });

  const barsBySymbol = {};
  const fetchLogs = [];

  for (const item of TARGETS) {
    try {
      const res = await fetchHistoricalBarsWithFallback(desk.client, item.symbol, '1d', {
        range: '5y',
        limit: 1300,
      });
      barsBySymbol[item.symbol] = res.bars;
      fetchLogs.push({
        symbol: item.symbol,
        desc: item.desc,
        source: res.source,
        bars: res.count,
        start: String(res.bars[0]?.event_time).slice(0, 10),
        end: String(res.bars.at(-1)?.event_time).slice(0, 10),
      });
    } catch (err) {
      fetchLogs.push({
        symbol: item.symbol,
        desc: item.desc,
        error: err.message,
      });
    }
  }

  const goldenTriangleBars = {};
  const singleStockBars = {};
  for (const item of TARGETS) {
    const b = barsBySymbol[item.symbol];
    if (!b || b.length === 0) continue;
    if (item.group === 'golden_triangle') {
      goldenTriangleBars[item.symbol] = b;
    } else if (item.group === 'single_stock') {
      singleStockBars[item.symbol] = b;
    }
  }

  const baseStrategy = PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING;

  // 1. 单标的逐一事件回测对比（黄金三角 vs 沪深300/A股黄金对照 vs GOOGL/KO）
  const perSymbolResults = {};
  for (const item of TARGETS) {
    if (!barsBySymbol[item.symbol]) continue;
    perSymbolResults[item.symbol] = runEventStudyOnSymbolBars(baseStrategy, {
      [item.symbol]: barsBySymbol[item.symbol],
    });
    delete perSymbolResults[item.symbol].events;
  }

  // 2. 组合层完整 70/30 样本外与 Walk-Forward 对比（黄金三角 vs 个股）
  const goldenFull =
    Object.keys(goldenTriangleBars).length > 0
      ? runFullStrategyBacktest(baseStrategy, goldenTriangleBars, { initialCapital: 300000 })
      : null;
  const singleFull =
    Object.keys(singleStockBars).length > 0
      ? runFullStrategyBacktest(baseStrategy, singleStockBars, { initialCapital: 300000 })
      : null;

  // 3. 参数敏感性网格（对应 04_黄金三角 第五节：入场 Z20 = -1.2 / -1.3 / -1.4 / -1.6，止盈 Z20 = +0.3 / +0.4 / +0.5 / +0.7）
  const paramSweep = [];
  for (const entryZ of [-1.2, -1.3, -1.4, -1.6]) {
    for (const exitZ of [0.3, 0.4, 0.5, 0.7]) {
      const stg = buildGoldenStrategyVariant({ entryZ, exitZ });
      const ev = runEventStudyOnSymbolBars(stg, goldenTriangleBars);
      paramSweep.push({
        entryZ,
        exitZ,
        trades: ev.totalEvents,
        winRateNetPct: ev.winRateNetPct,
        avgNetReturnPct: ev.avgNetReturnPct,
        avgHoldBars: ev.avgHoldBars,
        ci95LowPct: ev.blockBootstrap95CI.ci95LowPct,
        ci95HighPct: ev.blockBootstrap95CI.ci95HighPct,
        worstTradeNetPct: ev.worstTradeNetPct,
        exitReasons: ev.exitReasons,
      });
    }
  }

  // 4. 当前最新截面技术状态
  const latestSnapshot = TARGETS.map((t) => summarizeLatestTechnicals(t.symbol, barsBySymbol[t.symbol])).filter(Boolean);

  console.log(
    JSON.stringify(
      {
        fetchLogs,
        latestSnapshot,
        perSymbolResults,
        goldenVsSingleStocks: {
          goldenTriangle: goldenFull
            ? {
                oosPassed: goldenFull.oosPassed,
                inSampleTrades: goldenFull.inSampleTrades,
                outOfSampleTrades: goldenFull.outOfSampleTrades,
                oosWinRatePct: goldenFull.eventStudy.outOfSample.winRateNetPct,
                oosAvgNetPct: goldenFull.eventStudy.outOfSample.avgNetReturnPct,
                fullWinRatePct: goldenFull.eventStudy.full.winRateNetPct,
                fullAvgNetPct: goldenFull.eventStudy.full.avgNetReturnPct,
                fullExitReasons: goldenFull.eventStudy.full.exitReasons,
                ci95: goldenFull.eventStudy.full.blockBootstrap95CI,
                portfolioFull: goldenFull.portfolioSummary.full,
                portfolioOos: goldenFull.portfolioSummary.outOfSample,
              }
            : null,
          singleStocks: singleFull
            ? {
                oosPassed: singleFull.oosPassed,
                inSampleTrades: singleFull.inSampleTrades,
                outOfSampleTrades: singleFull.outOfSampleTrades,
                oosWinRatePct: singleFull.eventStudy.outOfSample.winRateNetPct,
                oosAvgNetPct: singleFull.eventStudy.outOfSample.avgNetReturnPct,
                fullWinRatePct: singleFull.eventStudy.full.winRateNetPct,
                fullAvgNetPct: singleFull.eventStudy.full.avgNetReturnPct,
                fullExitReasons: singleFull.eventStudy.full.exitReasons,
                ci95: singleFull.eventStudy.full.blockBootstrap95CI,
                portfolioFull: singleFull.portfolioSummary.full,
                portfolioOos: singleFull.portfolioSummary.outOfSample,
              }
            : null,
        },
        paramSweep,
      },
      null,
      2
    )
  );
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
