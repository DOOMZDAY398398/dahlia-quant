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
import { summarizeEvents } from '../app/market/strategy/backtest.mjs';

const CANDIDATE_UNIVERSE = [
  // 美股宽基 & 风格因子
  { symbol: 'QQQ.US', name: '纳指100 ETF', category: '美股宽基' },
  { symbol: 'QQQM.US', name: '纳指100迷你 ETF', category: '美股宽基' },
  { symbol: 'SPY.US', name: '标普500 ETF', category: '美股宽基' },
  { symbol: 'VOO.US', name: 'Vanguard 标普500', category: '美股宽基' },
  { symbol: 'DIA.US', name: '道琼斯工业 ETF', category: '美股宽基' },
  { symbol: 'IWM.US', name: '罗素2000小盘 ETF', category: '美股风格' },
  { symbol: 'SCHD.US', name: '美股红利价值 ETF', category: '美股防御/红利' },

  // 美股大宗/美债/防御与行业 ETF（排除2x/3x杠杆）
  { symbol: 'IAU.US', name: 'iShares 黄金 ETF', category: '美股避险/黄金' },
  { symbol: 'GLD.US', name: 'SPDR 黄金 ETF', category: '美股避险/黄金' },
  { symbol: 'TLT.US', name: '20年期以上美债 ETF', category: '美股避险/美债' },
  { symbol: 'XLV.US', name: '美股医疗保健 ETF', category: '美股防御行业' },
  { symbol: 'XLP.US', name: '美股必选消费 ETF', category: '美股防御行业' },
  { symbol: 'XLU.US', name: '美股公用事业 ETF', category: '美股防御行业' },
  { symbol: 'XLF.US', name: '美股金融板块 ETF', category: '美股周期行业' },
  { symbol: 'XLE.US', name: '美股能源石油 ETF', category: '美股周期/通胀' },
  { symbol: 'XBI.US', name: '标普生物科技 ETF', category: '美股利率敏感' },
  { symbol: 'SMH.US', name: 'VanEck 半导体 ETF', category: '美股高弹行业' },

  // A 股核心宽基 / 中证A500 / 红利 / 黄金 / 国债 / 行业 ETF
  { symbol: '560530.SH', name: '摩根中证A500 ETF', category: 'A股核心宽基' },
  { symbol: '159338.SZ', name: '国泰中证A500 ETF', category: 'A股核心宽基' },
  { symbol: '510300.SH', name: '沪深300 ETF', category: 'A股核心宽基' },
  { symbol: '510500.SH', name: '中证500 ETF', category: 'A股中盘宽基' },
  { symbol: '512100.SH', name: '中证1000 ETF', category: 'A股小盘宽基' },
  { symbol: '512890.SH', name: '红利低波 ETF', category: 'A股红利防御' },
  { symbol: '518880.SH', name: '华安黄金 ETF', category: 'A股黄金' },
  { symbol: '511010.SH', name: '国债 ETF', category: 'A股国债避险' },
  { symbol: '511130.SH', name: '30年国债 ETF', category: 'A股长债波段' },
  { symbol: '512010.SH', name: '医药 ETF', category: 'A股均值回归行业' },
  { symbol: '159928.SZ', name: '消费 ETF', category: 'A股均值回归行业' },
  { symbol: '512480.SH', name: '半导体 ETF (对照)', category: 'A股高Beta对照' },
  { symbol: '588000.SH', name: '科创50 ETF (对照)', category: 'A股高Beta对照' },

  // 美股蓝筹个股对照
  { symbol: 'AAPL.US', name: '苹果', category: '美股蓝筹个股' },
  { symbol: 'MSFT.US', name: '微软', category: '美股蓝筹个股' },
  { symbol: 'GOOGL.US', name: '谷歌', category: '美股蓝筹个股' },
  { symbol: 'KO.US', name: '可口可乐', category: '美股蓝筹个股' },
  { symbol: 'PG.US', name: '宝洁', category: '美股蓝筹个股' },
  { symbol: 'BRK.B.US', name: '伯克希尔B', category: '美股蓝筹个股' },
];

function computeDailyReturnsMap(bars) {
  const map = new Map();
  for (let i = 1; i < bars.length; i += 1) {
    const prev = Number(bars[i - 1].close);
    const cur = Number(bars[i].close);
    if (prev > 0 && cur > 0) {
      map.set(String(bars[i].event_time).slice(0, 10), (cur - prev) / prev);
    }
  }
  return map;
}

function pearsonCorrelation(mapA, mapB) {
  if (!mapA || !mapB) return null;
  const xs = [];
  const ys = [];
  for (const [d, va] of mapA.entries()) {
    if (mapB.has(d)) {
      xs.push(va);
      ys.push(mapB.get(d));
    }
  }
  if (xs.length < 60) return null;
  const meanX = xs.reduce((s, v) => s + v, 0) / xs.length;
  const meanY = ys.reduce((s, v) => s + v, 0) / ys.length;
  let num = 0;
  let denX = 0;
  let denY = 0;
  for (let i = 0; i < xs.length; i += 1) {
    const dx = xs[i] - meanX;
    const dy = ys[i] - meanY;
    num += dx * dy;
    denX += dx * dx;
    denY += dy * dy;
  }
  const den = Math.sqrt(denX * denY);
  return den > 0 ? Number((num / den).toFixed(3)) : null;
}

function evaluateSingleSymbolH3AndH2(symbol, bars) {
  const dates = bars.map((b) => String(b.event_time).slice(0, 10)).sort();
  const splitDate = dates[Math.max(1, Math.floor(dates.length * 0.7))];

  const h3Full = runEventStudyOnSymbolBars(PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME, { [symbol]: bars });
  const h3OosEvents = h3Full.events.filter((e) => String(e.entryTime).slice(0, 10) >= splitDate);
  const h3Oos = summarizeEvents(h3OosEvents);

  const h2Full = runEventStudyOnSymbolBars(PRESET_STRATEGIES.GOLDEN_TRIANGLE_MA120_TREND, { [symbol]: bars });

  const closes = bars.map((b) => Number(b.close));
  const last = bars[bars.length - 1];
  const z20 = indicators.zscore(closes, 20);
  const rsi14 = indicators.rsi(closes, 14, { method: 'wilder' });
  const deltaRsi3 = indicators.deltaRsi(closes, 14, 3, { method: 'wilder' });
  const ma120 = indicators.ma(closes, 120);
  const lastClose = Number(last.close);

  return {
    barsCount: bars.length,
    startDate: dates[0],
    endDate: dates[dates.length - 1],
    latest: {
      close: Number(lastClose.toFixed(3)),
      z20: z20 !== null ? Number(z20.toFixed(2)) : null,
      rsi14: rsi14 !== null ? Number(rsi14.toFixed(1)) : null,
      deltaRsi3: deltaRsi3 !== null ? Number(deltaRsi3.toFixed(2)) : null,
      aboveMa120: ma120 !== null ? lastClose > ma120 : null,
    },
    h3: {
      trades: h3Full.totalEvents,
      winRatePct: h3Full.winRateNetPct,
      avgNetPct: h3Full.avgNetReturnPct,
      worstNetPct: h3Full.worstTradeNetPct,
      avgHoldBars: h3Full.avgHoldBars,
      ci95LowPct: h3Full.blockBootstrap95CI.ci95LowPct,
      ci95HighPct: h3Full.blockBootstrap95CI.ci95HighPct,
      exitReasons: h3Full.exitReasons,
      oosTrades: h3Oos.totalEvents,
      oosWinRatePct: h3Oos.winRateNetPct,
      oosAvgNetPct: h3Oos.avgNetReturnPct,
    },
    h2: {
      trades: h2Full.totalEvents,
      winRatePct: h2Full.winRateNetPct,
      avgNetPct: h2Full.avgNetReturnPct,
      worstNetPct: h2Full.worstTradeNetPct,
    },
  };
}

async function main() {
  const dataDir = path.resolve('data');
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'candidate_screener_cache.sqlite');
  const desk = createMarketDesk({
    dbPath,
    enableLiveSources: true,
    clientOptions: { failureThreshold: 99 },
  });

  const barsBySymbol = {};
  const returnsMapBySymbol = {};
  const fetchFailures = [];

  for (const item of CANDIDATE_UNIVERSE) {
    try {
      const res = await fetchHistoricalBarsWithFallback(desk.client, item.symbol, '1d', {
        range: '5y',
        limit: 1500,
      });
      barsBySymbol[item.symbol] = res.bars;
      returnsMapBySymbol[item.symbol] = computeDailyReturnsMap(res.bars);
    } catch (err) {
      fetchFailures.push({ symbol: item.symbol, error: err.message });
    }
  }

  const qqqRet = returnsMapBySymbol['QQQ.US'];
  const hs300Ret = returnsMapBySymbol['510300.SH'];

  const results = [];
  for (const item of CANDIDATE_UNIVERSE) {
    const bars = barsBySymbol[item.symbol];
    if (!bars || bars.length < 150) {
      results.push({ ...item, skipped: true, barsCount: bars?.length || 0 });
      continue;
    }
    const evalData = evaluateSingleSymbolH3AndH2(item.symbol, bars);
    results.push({
      ...item,
      ...evalData,
      corrWithQQQ: item.symbol === 'QQQ.US' ? 1 : pearsonCorrelation(returnsMapBySymbol[item.symbol], qqqRet),
      corrWith510300: item.symbol === '510300.SH' ? 1 : pearsonCorrelation(returnsMapBySymbol[item.symbol], hs300Ret),
    });
  }

  // 按 H3 均笔净收益与胜率排序查看表现最佳与最差标的
  const validResults = results.filter((r) => !r.skipped);
  const rankedByH3 = [...validResults].sort(
    (a, b) => b.h3.avgNetPct - a.h3.avgNetPct || b.h3.winRatePct - a.h3.winRatePct
  );

  // 检验几个高潜力扩编组合在 H3 下的 70/30 OOS 表现
  const etfPositiveWinners = validResults
    .filter((r) => r.category !== '美股蓝筹个股' && r.h3.avgNetPct > 0.25 && r.h3.winRatePct >= 60 && r.barsCount >= 1000)
    .map((r) => r.symbol);

  const portfolioTests = {};
  const testBundles = {
    originalGoldenTriangle: ['QQQ.US', '560530.SH', 'IAU.US'],
    etfExpandedA500PlusDefense: ['QQQ.US', '560530.SH', 'IAU.US', '518880.SH', '512890.SH', 'XLP.US', 'SCHD.US'],
    topPositiveEtfsAll: etfPositiveWinners,
  };

  for (const [bundleName, syms] of Object.entries(testBundles)) {
    const subset = {};
    for (const s of syms) {
      if (barsBySymbol[s]) subset[s] = barsBySymbol[s];
    }
    if (Object.keys(subset).length >= 2) {
      const bt = runFullStrategyBacktest(PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME, subset, {
        initialCapital: 300000,
      });
      portfolioTests[bundleName] = {
        symbols: Object.keys(subset),
        oosPassed: bt.oosPassed,
        inSampleTrades: bt.inSampleTrades,
        outOfSampleTrades: bt.outOfSampleTrades,
        fullWinRatePct: bt.eventStudy.full.winRateNetPct,
        oosWinRatePct: bt.eventStudy.outOfSample.winRateNetPct,
        fullAvgNetPct: bt.eventStudy.full.avgNetReturnPct,
        oosAvgNetPct: bt.eventStudy.outOfSample.avgNetReturnPct,
        portfolioFullNetPct: bt.portfolioSummary.full.cumulativeNetReturnPct,
        portfolioOosNetPct: bt.portfolioSummary.outOfSample.cumulativeNetReturnPct,
        maxDrawdownPct: bt.portfolioSummary.full.maxDrawdownPct,
        ci95: bt.eventStudy.full.blockBootstrap95CI,
      };
    }
  }

  console.log(
    JSON.stringify(
      {
        totalTargets: CANDIDATE_UNIVERSE.length,
        fetchedCount: Object.keys(barsBySymbol).length,
        fetchFailures,
        rankedByH3,
        portfolioTests,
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
