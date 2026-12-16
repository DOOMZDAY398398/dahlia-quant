import fs from 'node:fs';
import path from 'node:path';
import {
  createMarketDesk,
  fetchHistoricalBarsWithFallback,
  indicators,
  runEventStudyOnSymbolBars,
  runFullStrategyBacktest,
  validateStrategySchema,
} from '../app/market/index.mjs';

const TARGETS = [
  // 1. 点名核心测试
  { symbol: '600039.SH', name: '四川路桥', group: 'core_focus' },
  // 2. A股高股息/红利慢波段对照
  { symbol: '600900.SH', name: '长江电力', group: 'dividend_control' },
  { symbol: '601088.SH', name: '中国神华', group: 'dividend_control' },
  { symbol: '512890.SH', name: '红利低波ETF', group: 'dividend_control' },
  // 3. A股黄金三角宽基/商品对照
  { symbol: '560530.SH', name: '摩根中证A500', group: 'golden_triangle_cn' },
  { symbol: '510300.SH', name: '沪深300ETF', group: 'golden_triangle_cn' },
  { symbol: '518880.SH', name: '黄金ETF', group: 'golden_triangle_cn' },
  // 4. 单边下跌周期股反面教材对照
  { symbol: '601012.SH', name: '隆基绿能', group: 'negative_control' },
  // 5. 补充优选：高股息现金牛 / 四大行 / 高ROE白电 / 商业银行对照
  { symbol: '601006.SH', name: '大秦铁路', group: 'added_candidate' },
  { symbol: '601398.SH', name: '工商银行', group: 'added_candidate' },
  { symbol: '600036.SH', name: '招商银行', group: 'added_candidate' },
  { symbol: '000333.SZ', name: '美的集团', group: 'added_candidate' },
  { symbol: '600887.SH', name: '伊利股份', group: 'added_candidate' },
];

const LEFT_TO_RIGHT_RULE = {
  any: [
    { op: 'gt', left: { fn: 'delta_rsi', timeframe: '1d', period: 14, deltaLag: 3 }, right: 0 },
    { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0.002 },
  ],
};

const CHANNEL_A_B1 = {
  all: [
    {
      any: [
        { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 120 } },
        { op: 'gt', left: { fn: 'ma_slope', timeframe: '1d', period: 120 }, right: 0 },
      ],
    },
    { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -1.1 },
    { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 42 },
  ],
};

const CHANNEL_B_UNDERWATER = {
  all: [
    { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -2.0 },
    { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 30 },
  ],
};

const SCHEMES = {
  B1: validateStrategySchema({
    name: '方案B1：标准档位B（H3原版双栖 + 4.5%止盈/Z20>=0.15/SL12%/T14）',
    timeframe: '1d',
    hypothesis: '双栖入场（水上通道A或水下恐慌通道B）+ 左转右确认，均值修复Z20>=0.15或+4.5%止盈，14日超时。',
    competingExplanation: '高股息慢波段在14天内可能未能完成估值修复导致频繁超时平仓。',
    entry: {
      mode: 'all',
      rules: [{ any: [CHANNEL_A_B1, CHANNEL_B_UNDERWATER] }, LEFT_TO_RIGHT_RULE],
    },
    exit: {
      mode: 'any',
      maxHoldBars: 14,
      takeProfitPct: 4.5,
      stopLossPct: 12.0,
      preventOverlappingEntries: true,
      rules: [{ op: 'gte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: 0.15 }],
    },
    positionSizing: { maxPositions: 3, maxWeightPerPosition: 0.33 },
  }).normalized,

  B2: validateStrategySchema({
    name: '方案B2：A股织布机慢波段微调版（Z20>=0.10/TP3.8%/SL10%/T22）',
    timeframe: '1d',
    hypothesis: '针对A股高股息慢节奏将最大持有周期放宽至22天，并将止盈门槛微调为3.8%/Z20>=0.10以减少超时平仓。',
    competingExplanation: '延长持有时间至22天若遇周期下杀可能扩大水下浮亏。',
    entry: {
      mode: 'all',
      rules: [{ any: [CHANNEL_A_B1, CHANNEL_B_UNDERWATER] }, LEFT_TO_RIGHT_RULE],
    },
    exit: {
      mode: 'any',
      maxHoldBars: 22,
      takeProfitPct: 3.8,
      stopLossPct: 10.0,
      preventOverlappingEntries: true,
      rules: [{ op: 'gte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: 0.10 }],
    },
    positionSizing: { maxPositions: 3, maxWeightPerPosition: 0.33 },
  }).normalized,

  B3: validateStrategySchema({
    name: '方案B3：纯水上顺势版（Close>MA120且MA120斜率>0，关闭水下通道B）',
    timeframe: '1d',
    hypothesis: '关闭水下通道B并要求价格与120日均线双重向上，彻底过滤类似隆基绿能/基建退潮期的单边下跌接飞刀。',
    competingExplanation: '过严的顺势过滤会显著减少交易笔数，可能导致样本外不足30笔。',
    entry: {
      mode: 'all',
      rules: [
        { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 120 } },
        { op: 'gt', left: { fn: 'ma_slope', timeframe: '1d', period: 120 }, right: 0 },
        { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -1.1 },
        { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 42 },
        LEFT_TO_RIGHT_RULE,
      ],
    },
    exit: {
      mode: 'any',
      maxHoldBars: 22,
      takeProfitPct: 3.8,
      stopLossPct: 10.0,
      preventOverlappingEntries: true,
      rules: [{ op: 'gte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: 0.10 }],
    },
    positionSizing: { maxPositions: 3, maxWeightPerPosition: 0.33 },
  }).normalized,
};

const RECENTLY_LISTED_MIN_DATE = {
  '560530.SH': '2024-11-01',
  '159338.SZ': '2024-11-01',
  '511130.SH': '2024-04-15',
  '588000.SH': '2020-11-30',
  'QQQM.US': '2020-10-31',
};

async function ensureBars(client, symbol) {
  const cached = client.getBars(symbol, '1d', { limit: 2500 });
  const firstDate = cached[0]?.event_time ? String(cached[0].event_time).slice(0, 10) : '';
  const lastDate = cached.at(-1)?.event_time ? String(cached.at(-1).event_time).slice(0, 10) : '';
  const requiredFirstDate = RECENTLY_LISTED_MIN_DATE[symbol] || '2020-01-15';
  const requiredMinBars = RECENTLY_LISTED_MIN_DATE[symbol] ? 400 : 1400;
  if (
    cached.length >= requiredMinBars &&
    firstDate <= requiredFirstDate &&
    lastDate >= '2026-11-13'
  ) {
    return { source: 'sqlite_cache', bars: cached };
  }
  const fetched = await fetchHistoricalBarsWithFallback(client, symbol, '1d', {
    startDate: '2020-01-01',
    limit: 2000,
  });
  const merged = client.getBars(symbol, '1d', { limit: 2500 });
  return { source: fetched.source, bars: merged.length >= fetched.bars.length ? merged : fetched.bars };
}

function summarizeSingleSymbol(symbol, bars, strategyDef) {
  const singleStg = {
    ...strategyDef,
    positionSizing: { maxPositions: 1, maxWeightPerPosition: 0.99 },
  };
  const bt = runFullStrategyBacktest(singleStg, { [symbol]: bars }, { initialCapital: 300000 });
  const evStudy = runEventStudyOnSymbolBars(singleStg, { [symbol]: bars });
  return {
    trades: bt.eventStudy.full.totalEvents,
    winRateNetPct: bt.eventStudy.full.winRateNetPct,
    avgNetReturnPct: bt.eventStudy.full.avgNetReturnPct,
    fullCumNetPct: bt.portfolioSummary.full.cumulativeNetReturnPct,
    oosTrades: bt.eventStudy.outOfSample.totalEvents,
    oosWinRatePct: bt.eventStudy.outOfSample.winRateNetPct,
    oosAvgNetPct: bt.eventStudy.outOfSample.avgNetReturnPct,
    oosCumNetPct: bt.portfolioSummary.outOfSample.cumulativeNetReturnPct,
    maxDrawdownPct: bt.portfolioSummary.full.maxDrawdownPct,
    avgHoldBars: bt.eventStudy.full.avgHoldBars,
    exitReasons: bt.eventStudy.full.exitReasons,
    ci95: bt.eventStudy.full.blockBootstrap95CI,
    events: evStudy.events,
  };
}

function inspect2022To2023Context(bars) {
  const sub22 = bars.filter((b) => String(b.event_time).startsWith('2022-'));
  const sub23 = bars.filter((b) => String(b.event_time).startsWith('2023-'));
  const stats = (arr) => {
    if (arr.length === 0) return null;
    let high = -Infinity;
    let highDate = '';
    let low = Infinity;
    let lowDate = '';
    let maxDd = 0;
    let peak = -Infinity;
    for (const b of arr) {
      const c = Number(b.close);
      const d = String(b.event_time).slice(0, 10);
      if (c > high) {
        high = c;
        highDate = d;
      }
      if (c < low) {
        low = c;
        lowDate = d;
      }
      if (c > peak) peak = c;
      const dd = peak > 0 ? ((peak - c) / peak) * 100 : 0;
      if (dd > maxDd) maxDd = dd;
    }
    return {
      startClose: Number(arr[0].close),
      endClose: Number(arr.at(-1).close),
      yearReturnPct: Number((((Number(arr.at(-1).close) - Number(arr[0].close)) / Number(arr[0].close)) * 100).toFixed(2)),
      high: Number(high.toFixed(3)),
      highDate,
      low: Number(low.toFixed(3)),
      lowDate,
      underlyingMaxDrawdownPct: Number(maxDd.toFixed(2)),
    };
  };
  return { y2022: stats(sub22), y2023: stats(sub23) };
}

async function main() {
  const dbPath = path.resolve('data/golden_triangle_cache.sqlite');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const desk = createMarketDesk({
    dbPath,
    enableLiveSources: true,
    clientOptions: { failureThreshold: 99 },
  });

  const barsBySymbol = {};
  const dataLogs = [];
  for (const item of TARGETS) {
    const res = await ensureBars(desk.client, item.symbol);
    barsBySymbol[item.symbol] = res.bars;
    dataLogs.push({
      symbol: item.symbol,
      name: item.name,
      group: item.group,
      source: res.source,
      bars: res.bars.length,
      start: String(res.bars[0]?.event_time).slice(0, 10),
      end: String(res.bars.at(-1)?.event_time).slice(0, 10),
    });
  }

  const comparisonTable = [];
  const sichuanEventsByScheme = {};

  for (const item of TARGETS) {
    const bars = barsBySymbol[item.symbol];
    const row = {
      symbol: item.symbol,
      name: item.name,
      group: item.group,
      bars: bars.length,
      B1: null,
      B2: null,
      B3: null,
    };
    for (const key of ['B1', 'B2', 'B3']) {
      const summary = summarizeSingleSymbol(item.symbol, bars, SCHEMES[key]);
      const { events, ...clean } = summary;
      row[key] = clean;
      if (item.symbol === '600039.SH') {
        sichuanEventsByScheme[key] = events.map((e) => {
          const idx = e.entryBarIdx - 1;
          const sigSlice = bars.slice(0, idx + 1).map((b) => Number(b.close));
          const ma120 = indicators.ma(sigSlice, 120);
          const ma120Slope = indicators.evaluateMaSlopeState(sigSlice, 120).slope;
          const z20 = indicators.zscore(sigSlice, 20);
          const rsi14 = indicators.rsi(sigSlice, 14, { method: 'wilder' });
          return {
            signalDate: String(e.signalTime).slice(0, 10),
            entryDate: String(e.entryTime).slice(0, 10),
            entryPrice: e.entryQuotePrice,
            exitDate: String(e.exitTime).slice(0, 10),
            exitPrice: e.exitQuotePrice,
            holdBars: e.holdBarsActual,
            netReturnPct: e.netReturnPct,
            exitReason: e.exitReason,
            sigZ20: z20 !== null ? Number(z20.toFixed(2)) : null,
            sigRsi14: rsi14 !== null ? Number(rsi14.toFixed(1)) : null,
            aboveMa120: ma120 !== null ? Number(bars[idx].close) > ma120 : null,
            ma120SlopePos: ma120Slope !== null ? ma120Slope > 0 : null,
          };
        });
      }
    }
    comparisonTable.push(row);
  }

  // 组合验证（70/30 OOS 硬门禁）
  const portfolioBundles = {
    // A: 原始指定池中的合格标的（排除反面教材隆基绿能 601012.SH）
    coreSpecifiedQualified_7: ['600039.SH', '600900.SH', '601088.SH', '512890.SH', '560530.SH', '510300.SH', '518880.SH'],
    // B: 原始指定池剔除 560530（因2024-10上市较短）看 2020-2026 长周期严格 OOS
    coreLongHistoryQualified_6: ['600039.SH', '600900.SH', '601088.SH', '512890.SH', '510300.SH', '518880.SH'],
    // C: 加入本次新增高股息/红利慢波段个股后的扩编组合
    expandedQualified_12: [
      '600039.SH', '600900.SH', '601088.SH', '512890.SH', '560530.SH', '510300.SH', '518880.SH',
      '601006.SH', '601398.SH', '600036.SH', '000333.SZ', '600887.SH',
    ],
  };

  const portfolioReports = {};
  for (const [bundleName, syms] of Object.entries(portfolioBundles)) {
    portfolioReports[bundleName] = {};
    const subset = {};
    for (const s of syms) subset[s] = barsBySymbol[s];
    for (const key of ['B1', 'B2', 'B3']) {
      const stg = {
        ...SCHEMES[key],
        positionSizing: { maxPositions: 4, maxWeightPerPosition: 0.25 },
      };
      const bt = runFullStrategyBacktest(stg, subset, { initialCapital: 300000 });
      portfolioReports[bundleName][key] = {
        symbols: syms,
        oosPassed: bt.oosPassed,
        splitDate: bt.splitDefinition.splitDate,
        inSampleTrades: bt.inSampleTrades,
        outOfSampleTrades: bt.outOfSampleTrades,
        fullWinRatePct: bt.eventStudy.full.winRateNetPct,
        oosWinRatePct: bt.eventStudy.outOfSample.winRateNetPct,
        fullAvgNetPct: bt.eventStudy.full.avgNetReturnPct,
        oosAvgNetPct: bt.eventStudy.outOfSample.avgNetReturnPct,
        portfolioFullNetPct: bt.portfolioSummary.full.cumulativeNetReturnPct,
        portfolioOosNetPct: bt.portfolioSummary.outOfSample.cumulativeNetReturnPct,
        maxDrawdownPct: bt.portfolioSummary.full.maxDrawdownPct,
        oosMaxDrawdownPct: bt.portfolioSummary.outOfSample.maxDrawdownPct,
        exitReasons: bt.eventStudy.full.exitReasons,
        ci95: bt.eventStudy.full.blockBootstrap95CI,
        costSensitivity: bt.costSensitivity,
      };
    }
  }

  console.log(
    JSON.stringify(
      {
        dataLogs,
        comparisonTable,
        sichuanRoadAndBridge_2022_2023_Context: inspect2022To2023Context(barsBySymbol['600039.SH']),
        sichuanEventsByScheme,
        portfolioReports,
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
