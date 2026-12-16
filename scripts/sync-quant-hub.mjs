import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMarketDesk,
  fetchHistoricalBarsWithFallback,
  indicators,
  PRESET_STRATEGIES,
  resolveOptimalStrategyForSymbol,
  runEventStudyOnSymbolBars,
  runFullStrategyBacktest,
  runGoldenTriangleCommittee,
  runRdAgentEvolutionLoop,
  VERIFIED_QUANT_POOLS,
} from '../app/market/index.mjs';
import { summarizeEvents } from '../app/market/strategy/backtest.mjs';
import {
  loadCachedScanResult, latestCompletedSession, scanNeedsRefresh,
  scanBroadMarketOpportunities,
  searchAndEvaluateStock,
} from '../paper/live-scanner.mjs';
import {
  loadPaperBundle,
  refreshPaperBundle,
} from '../paper/refresh-live.mjs';
import { applyTrade, markState, reviewResume } from '../paper/desk.mjs';
import { buildThreeBucketDashboardData } from './export-three-bucket-bundle.mjs';
import { buildAllWeatherDashboardData } from './export-all-weather-bundle.mjs';
import { INITIAL as PAPER_INITIAL, POOLS as PAPER_POOLS } from '../scripts/bluechip-engine.mjs';
import { affordableShares } from '../app/market/portfolio/rules.mjs';
import { normalizeSymbol, parseSymbolMeta } from '../app/market/symbols.mjs';
import { sliceContiguousAdjustment } from '../app/market/bar-dates.mjs';
import { patchHtmlSnapshots, withWorkspaceWrite, writeFileAtomic } from './workspace-snapshots.mjs';

/**
 * QuantHub 多 AI 协同状态同步器与本地可扩展 API 服务 (sync-quant-hub.mjs)
 *
 * 专为多智能体协同开发（多智能体量化协同框架与兼容 OpenAI 协议 LLM 接口）设计：
 * 1. `node scripts/sync-quant-hub.mjs`：扫描 SQLite 缓存库，计算全市场标的的 RD-Agent 分轨与 TradingAgents 4 角色决议，
 *    输出标准 JSON 状态文件 `./data/quant_hub_state.json`，并同步刷新 `quant_command_center.html` 内嵌快照；
 * 2. `node scripts/sync-quant-hub.mjs --add 600519.SH,601899.SH`：自动拉取新自选标的日线、跑分轨投委会并加入自选池；
 * 3. `node scripts/sync-quant-hub.mjs --discover 600028.SH,601857.SH`：自动对候选股跑 B1/B2/H3 真实回测筛选并评估适配轨道；
 * 4. `node scripts/sync-quant-hub.mjs --serve`：启动本地 `http://127.0.0.1:3721` 可扩展后端服务。
 */

export const SYMBOL_NAME_MAP = {
  '600039.SH': '四川路桥',
  '600900.SH': '长江电力',
  '601088.SH': '中国神华',
  '512890.SH': '红利低波ETF',
  '560530.SH': '摩根中证A500',
  '159338.SZ': '国泰中证A500',
  '510300.SH': '沪深300ETF',
  '510500.SH': '中证500ETF',
  '518880.SH': '华安黄金ETF',
  '000333.SZ': '美的集团',
  '600036.SH': '招商银行',
  '601006.SH': '大秦铁路',
  '512010.SH': '医药ETF',
  '601012.SH': '隆基绿能',
  '601398.SH': '工商银行',
  '600887.SH': '伊利股份',
  '512480.SH': '半导体ETF',
  '159928.SZ': '消费ETF',
  '588000.SH': '科创50ETF',
  '512100.SH': '中证1000ETF',
  '511010.SH': '国债ETF',
  '511130.SH': '30年国债ETF',
  '600028.SH': '中国石化',
  '601857.SH': '中国石油',
  '600019.SH': '宝钢股份',
  '601225.SH': '陕西煤业',
  '600377.SH': '宁沪高速',
  '515180.SH': '100红利ETF',
  '515080.SH': '中证红利ETF',
  '600025.SH': '华能水电',
  '600674.SH': '川投能源',
  '600795.SH': '国电电力',
  '600941.SH': '中国移动',
  '601899.SH': '紫金矿业',
  '600519.SH': '贵州茅台',
  '000858.SZ': '五粮液',
  '000651.SZ': '格力电器',
  '601318.SH': '中国平安',
  '601166.SH': '兴业银行',
  '601288.SH': '农业银行',
  '601988.SH': '中国银行',
  '159915.SZ': '创业板ETF',
  'QQQ.US': '纳指100ETF',
  'QQQM.US': '纳指100迷你ETF',
  'VOO.US': '标普500ETF(VOO)',
  'SPY.US': '标普500ETF(SPY)',
  'RSP.US': '标普500等权ETF',
  'DIA.US': '道琼斯ETF',
  'IWM.US': '罗素2000ETF',
  'SCHD.US': '美股红利ETF',
  'VIG.US': '美股红利增长ETF',
  'VYM.US': '美股高股息ETF',
  'IAU.US': 'iShares黄金ETF',
  'GLD.US': 'SPDR黄金ETF',
  'TLT.US': '20年美债ETF',
  'XLV.US': '美股医疗ETF',
  'XLP.US': '美股必选消费ETF',
  'XLU.US': '美股公用事业ETF',
  'XLF.US': '美股金融ETF',
  'XLE.US': '美股能源ETF',
  'XBI.US': '生物科技ETF',
  'SMH.US': '半导体ETF(SMH)',
  'XLK.US': '美股科技ETF',
  'XLI.US': '美股工业ETF',
  'AAPL.US': '苹果',
  'MSFT.US': '微软',
  'GOOGL.US': '谷歌',
  'NVDA.US': '英伟达',
  'AMZN.US': '亚马逊',
  'META.US': 'Meta',
  'TSLA.US': '特斯拉',
  'JPM.US': '摩根大通',
  'JNJ.US': '强生',
  'WMT.US': '沃尔玛',
  'COST.US': '开市客',
  'XOM.US': '埃克森美孚',
  'CVX.US': '雪佛龙',
  'KO.US': '可口可乐',
  'PG.US': '宝洁',
  'BRK.B.US': '伯克希尔B',
};

export const DEFAULT_WATCHLIST = [
  // A股优选自选（16只：涵盖 H4 跨日记忆/核心红利黄金 + R1 救活科技宽基科创50/创业板 + 银行/周期）
  '518880.SH',
  '510500.SH',
  '588000.SH',
  '159915.SZ',
  '601088.SH',
  '601988.SH',
  '600900.SH',
  '600028.SH',
  '600795.SH',
  '515180.SH',
  '515080.SH',
  '512890.SH',
  '600039.SH',
  '601899.SH',
  '510300.SH',
  '560530.SH',
  // 美股优选自选（10只：涵盖 H4/H2/H3/R1 跨风格核心ETF与龙头）
  'XOM.US',
  'SCHD.US',
  'XLF.US',
  'IAU.US',
  'SMH.US',
  'NVDA.US',
  'META.US',
  'TSLA.US',
  'VOO.US',
  'QQQ.US',
];

export const DEFAULT_DISCOVERY_CANDIDATES = [
  '600028.SH',
  '601857.SH',
  '600019.SH',
  '601225.SH',
  '600377.SH',
  '515180.SH',
];

export function compactUniverseItem(x) {
  return {
    s: x.symbol,
    n: x.name,
    m: x.market,
    t: x.routedTrack,
    a: x.action,
    c: x.close,
    pc: x.prevClose ?? null,
    z: x.z20 !== null && x.z20 !== undefined ? Number(Number(x.z20).toFixed(2)) : null,
    pz: x.prevZ20 !== null && x.prevZ20 !== undefined ? Number(Number(x.prevZ20).toFixed(2)) : null,
    pctB: x.pctB !== null && x.pctB !== undefined ? Number(Number(x.pctB).toFixed(2)) : null,
    sig: x.sigma20 !== null && x.sigma20 !== undefined ? Number(Number(x.sigma20).toFixed(4)) : null,
    r: x.rsi14 !== null && x.rsi14 !== undefined ? Number(Number(x.rsi14).toFixed(1)) : null,
    dr: x.deltaRsi3 !== null && x.deltaRsi3 !== undefined ? Number(Number(x.deltaRsi3).toFixed(1)) : null,
    dr2: x.deltaRsi2 !== null && x.deltaRsi2 !== undefined ? Number(Number(x.deltaRsi2).toFixed(1)) : null,
    ret: x.ret1dPct,
    ibs: x.ibs !== null && x.ibs !== undefined ? Number(Number(x.ibs).toFixed(2)) : null,
    vr5: x.vr5 !== null && x.vr5 !== undefined ? Number(Number(x.vr5).toFixed(2)) : null,
    atr: x.atr14 !== null && x.atr14 !== undefined ? Number(Number(x.atr14).toFixed(3)) : null,
    atrp: x.atrPct14 !== null && x.atrPct14 !== undefined ? Number(Number(x.atrPct14).toFixed(2)) : null,
    m20: x.ma20 !== null && x.ma20 !== undefined ? Number(Number(x.ma20).toFixed(3)) : null,
    m60: x.ma60 !== null && x.ma60 !== undefined ? Number(Number(x.ma60).toFixed(3)) : null,
    m120: x.ma120 !== null && x.ma120 !== undefined ? Number(Number(x.ma120).toFixed(3)) : null,
    slp120: x.ma120Slope !== null && x.ma120Slope !== undefined ? Number(Number(x.ma120Slope).toFixed(5)) : null,
    vs120: x.vsMa120Pct !== null && x.vsMa120Pct !== undefined ? Number(Number(x.vsMa120Pct).toFixed(2)) : null,
    up120: x.aboveMa120 || x.regime === 'BULL_TREND_REGIME' ? 1 : 0,
    abv120: x.aboveMa120 ? 1 : 0,
    lagMem: x.lagMemoryTriggered ? 1 : 0,
    clx: x.climaxSpringTriggered ? 1 : 0,
    reg: x.regime,
    pDip: x.buyDipPrice ?? null,
    pPan: x.buyPanicPrice ?? null,
    pBrk: x.breakoutPrice ?? null,
    pMean: x.exitMeanPrice ?? null,
    pLim: x.entryLimitCeiling ?? null,
    mgp: x.maxEntryGapPct ?? null,
    rw: x.recommendedWeightPct ?? 33,
    cs: x.convictionScore ?? 50,
    tp: x.takeProfitPct,
    sl: x.stopLossPct,
    trAct: x.trailingActivatePct ?? null,
    trMul: x.trailingAtrMult ?? null,
    tpp: x.takeProfitPrice,
    slp: x.stopPrice,
    mh: x.maxHoldBars,
    b0: x.firstDate || '--',
    dt: x.lastDate,
    cnt: x.barsCount || 0,
    bt: x.backtestStats || null,
    sp: Array.isArray(x.sparkline) ? x.sparkline.slice(-20) : [],
    kl: Array.isArray(x.klines) ? x.klines : [],
    mk: Array.isArray(x.recentEvents) ? x.recentEvents : [],
    v: x.agents?.riskAgent?.vetoes || [],
  };
}

export function normalizeInputSymbol(raw) {
  if (raw == null || raw === '') return '';
  if (typeof raw !== 'string') throw new Error('invalid_symbol');
  return raw.trim() ? normalizeSymbol(raw) : '';
}

export function syncHtmlSnapshot(statePayload, htmlPaths = [], root) {
  const compact = (statePayload.universeItems || []).map(compactUniverseItem);
  return withWorkspaceWrite(() => htmlPaths.reduce((n, file) =>
    n + patchHtmlSnapshots(path.resolve(file), { QUANTHUB: compact }), 0), root);
}

export function evaluateSymbolAcrossTracks(symbol, bars) {
  const trackKeys = [
    'ASHARE_CYCLICAL_DIVIDEND_B1',
    'ASHARE_DEFENSIVE_SAVINGS_B2',
    'ASHARE_BULL_ONLY_B3',
    'GOLDEN_TRIANGLE_MA120_TREND',
    'GOLDEN_TRIANGLE_DUAL_REGIME',
    'GOLDEN_TRIANGLE_H4_MEMORY',
    'GOLDEN_TRIANGLE_H5_CLIMAX',
    'RIGHT_SIDE_BREAKOUT_R1',
  ];

  const dates = bars.map((b) => String(b.event_time).slice(0, 10)).sort();
  const splitDate = dates[Math.max(1, Math.floor(dates.length * 0.7))];
  const evaluations = [];

  for (const key of trackKeys) {
    const stg = {
      ...PRESET_STRATEGIES[key],
      positionSizing: { maxPositions: 1, maxWeightPerPosition: 0.99 },
    };
    const evStudy = runEventStudyOnSymbolBars(stg, { [symbol]: bars });
    const oosEvents = evStudy.events.filter((e) => String(e.entryTime).slice(0, 10) >= splitDate);
    const oos = summarizeEvents(oosEvents);
    const bt = runFullStrategyBacktest(
      stg,
      { [symbol]: bars },
      { initialCapital: 300000, skipStressAndWalkForward: true }
    );
    evaluations.push({
      trackKey: key,
      trades: evStudy.totalEvents,
      winRatePct: evStudy.winRateNetPct,
      avgNetPct: evStudy.avgNetReturnPct,
      cumNetPct: bt.portfolioSummary.full.cumulativeNetReturnPct,
      maxDrawdownPct: bt.portfolioSummary.full.maxDrawdownPct,
      oosTrades: oos.totalEvents,
      oosWinRatePct: oos.winRateNetPct,
      oosCumNetPct: bt.portfolioSummary.outOfSample.cumulativeNetReturnPct,
      ci95LowPct: evStudy.blockBootstrap95CI?.ci95LowPct ?? -10,
      exitReasons: evStudy.exitReasons,
    });
  }

  // 优先选择交易笔数 >= 6 且样本内外整体综合最优的轨道
  const ranked = [...evaluations].sort((a, b) => {
    const score = (x) =>
      (x.trades >= 6 ? 20 : 0) +
      x.winRatePct * 0.4 +
      x.cumNetPct * 0.8 +
      x.oosCumNetPct * 1.2 -
      x.maxDrawdownPct * 0.6;
    return score(b) - score(a);
  });

  const best = ranked[0];
  const isRightSide = best.trackKey === 'RIGHT_SIDE_BREAKOUT_R1';
  const recommended =
    best.trades >= 5 &&
    best.winRatePct >= (isRightSide ? 42 : 60) &&
    best.cumNetPct > 0 &&
    best.oosCumNetPct > 0 &&
    best.maxDrawdownPct <= (isRightSide ? 22 : 18);

  return {
    symbol,
    name: SYMBOL_NAME_MAP[symbol] || symbol,
    barsCount: bars.length,
    recommended,
    bestTrack: best.trackKey,
    bestMetrics: best,
    allTracks: evaluations,
  };
}

export async function buildQuantHubState(desk, options = {}) {
  const statePath = path.resolve(options.statePath || './data/quant_hub_state.json');
  let existingWatchlist = [...DEFAULT_WATCHLIST];
  let existingNameMap = { ...SYMBOL_NAME_MAP };
  let existingCustomTracks = {};

  if (fs.existsSync(statePath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(statePath, 'utf8'));
      if (Array.isArray(prev.defaultWatchlist)) {
        existingWatchlist = prev.defaultWatchlist;
      }
      if (prev.symbolNames && typeof prev.symbolNames === 'object') {
        existingNameMap = { ...existingNameMap, ...prev.symbolNames };
      }
      if (prev.customTrackOverrides && typeof prev.customTrackOverrides === 'object') {
        existingCustomTracks = { ...prev.customTrackOverrides };
      }
    } catch {
      // ignore corrupted json
    }
  }

  if (options.customSymbolNames) Object.assign(existingNameMap, options.customSymbolNames);
  if (options.customTrackOverrides) {
    existingCustomTracks = { ...existingCustomTracks, ...options.customTrackOverrides };
  }
  const finalWatchlist = Array.from(new Set(options.customWatchlist || existingWatchlist));
  const allSymbols = desk.db
    .prepare('SELECT DISTINCT symbol FROM market_bars ORDER BY symbol')
    .all()
    .map((r) => r.symbol);

  const items = [];
  for (const sym of allSymbols) {
    const rawBars = desk.client.getBars(sym, '1d', { limit: 2500, asOfTime: new Date().toISOString() });
    if (rawBars.length < 30) continue;
    const contiguousBars = sliceContiguousAdjustment(rawBars);
    // Insufficient warm-up must not resurrect a raw / adjusted price discontinuity.
    if (contiguousBars.length < 30) continue;
    const liveBars = contiguousBars;
    const bars = contiguousBars;
    const overrideKey = existingCustomTracks[sym];
    const overrideStrategy = overrideKey ? PRESET_STRATEGIES[overrideKey] : null;
    const routed = resolveOptimalStrategyForSymbol(sym);
    const activeStrategy = overrideStrategy || routed.strategyDef;
    const debate = await runGoldenTriangleCommittee({
      symbol: sym,
      bars: liveBars,
      strategyDef: overrideStrategy,
      useOptimalAssetRouting: !overrideStrategy,
    });
    if (overrideKey) {
      debate.routedPresetKey = overrideKey;
    }

    const closes = liveBars.map((b) => Number(b.close));
    const sigma20 = indicators.std(closes, 20);
    const ma20Val = debate.snapshot.ma20;
    const ma120Val = debate.snapshot.ma120;
    const closeVal = debate.snapshot.close;
    const z20Val = debate.snapshot.z20;
    const pctB = z20Val !== null ? Number((0.5 + z20Val / 4).toFixed(3)) : null;
    const vsMa120Pct =
      closeVal !== null && ma120Val !== null && ma120Val > 0
        ? Number((((closeVal - ma120Val) / ma120Val) * 100).toFixed(2))
        : null;

    const trackKey = debate.routedPresetKey;
    const isBreakoutTrack = trackKey === 'RIGHT_SIDE_BREAKOUT_R1';
    const dipZ = trackKey === 'GOLDEN_TRIANGLE_MA120_TREND' ? -1.2 : -1.1;
    const meanExitZ = isBreakoutTrack
      ? -0.5
      : trackKey === 'ASHARE_DEFENSIVE_SAVINGS_B2' || trackKey === 'ASHARE_BULL_ONLY_B3'
        ? 0.1
        : trackKey === 'GOLDEN_TRIANGLE_MA120_TREND'
          ? 0.2
          : 0.15;
    const priceDecimals = closeVal !== null && closeVal < 10 ? 3 : 2;
    const buyDipPrice =
      ma20Val !== null && sigma20 !== null
        ? Number((ma20Val + dipZ * sigma20).toFixed(priceDecimals))
        : null;
    const panicZ = trackKey === 'GOLDEN_TRIANGLE_H5_CLIMAX' ? -2.1 : -2.0;
    const buyPanicPrice =
      ma20Val !== null && sigma20 !== null
        ? Number((ma20Val + panicZ * sigma20).toFixed(priceDecimals))
        : null;
    const breakoutPrice =
      debate.snapshot.hhv20Prev !== null && debate.snapshot.hhv20Prev !== undefined
        ? Number(Number(debate.snapshot.hhv20Prev).toFixed(priceDecimals))
        : null;
    const exitMeanPrice =
      ma20Val !== null && sigma20 !== null
        ? Number((ma20Val + meanExitZ * sigma20).toFixed(priceDecimals))
        : null;

    const singleStg = {
      ...activeStrategy,
      positionSizing: { maxPositions: 1, maxWeightPerPosition: 0.99 },
    };
    const btReport = runFullStrategyBacktest(
      singleStg,
      { [sym]: bars },
      { initialCapital: 300000, skipStressAndWalkForward: true }
    );
    const backtestStats = {
      tr: btReport.eventStudy.full.totalEvents,
      wr: btReport.eventStudy.full.winRateNetPct,
      avg: btReport.eventStudy.full.avgNetReturnPct,
      cum: btReport.portfolioSummary.full.cumulativeNetReturnPct,
      oosTr: btReport.outOfSampleTrades,
      oosWr: btReport.eventStudy.outOfSample.winRateNetPct,
      oosCum: btReport.portfolioSummary.outOfSample.cumulativeNetReturnPct,
      mdd: btReport.portfolioSummary.full.maxDrawdownPct,
      hold: btReport.eventStudy.full.avgHoldBars,
      ex: btReport.eventStudy.full.exitReasons,
    };

    const deltaRsi2Val = indicators.deltaRsi(closes, 14, 2, { method: 'wilder' });
    const prevCloseVal =
      liveBars.length >= 2 ? Number(Number(liveBars[liveBars.length - 2].close).toFixed(priceDecimals)) : null;

    // 预计算近 90 个交易日真实 OHLCV + MA20 + MA120 + RSI14 + Z20，供前端券商交互式蜡烛图直接渲染
    const ma20Arr = indicators.maSeries(closes, 20);
    const ma120Arr = indicators.maSeries(closes, 120);
    const rsi14Arr = indicators.rsiSeries(closes, 14, { method: 'wilder' });
    const klineWindow = 90;
    const kStart = Math.max(0, liveBars.length - klineWindow);
    const klines = [];
    for (let idx = kStart; idx < liveBars.length; idx += 1) {
      const b = liveBars[idx];
      let zAtIdx = null;
      if (idx >= 19 && ma20Arr[idx] !== null) {
        const mean20 = ma20Arr[idx];
        let sq = 0;
        for (let j = idx - 19; j <= idx; j += 1) {
          const diff = closes[j] - mean20;
          sq += diff * diff;
        }
        const sd20 = Math.sqrt(sq / 20);
        zAtIdx = sd20 > 0 ? Number(((closes[idx] - mean20) / sd20).toFixed(2)) : 0;
      }
      const o = Number(b.open);
      const c = Number(b.close);
      const h = Math.max(Number(b.high), o, c);
      const l = Number(b.low) > 0 ? Math.min(Number(b.low), o, c) : Math.min(o, c);
      klines.push([
        String(b.event_time).slice(0, 10),
        Number(o.toFixed(priceDecimals)),
        Number(h.toFixed(priceDecimals)),
        Number(l.toFixed(priceDecimals)),
        Number(c.toFixed(priceDecimals)),
        Math.round(Number(b.volume || 0)),
        ma20Arr[idx] !== null ? Number(ma20Arr[idx].toFixed(priceDecimals)) : null,
        ma120Arr[idx] !== null ? Number(ma120Arr[idx].toFixed(priceDecimals)) : null,
        rsi14Arr[idx] !== null ? Number(rsi14Arr[idx].toFixed(1)) : null,
        zAtIdx,
      ]);
    }

    const firstKlineDate = klines.length > 0 ? klines[0][0] : '2026-01-01';
    const rawEvents = btReport.allEvents || [];
    const rawOpenEvents = btReport.openEvents || [];
    const lastBarIdx = bars.length - 1;
    const closedRecentEvents = rawEvents
      .filter((ev) => {
        const eDt = String(ev.entryTime || '').slice(0, 10);
        const xDt = String(ev.exitTime || '').slice(0, 10);
        return eDt >= firstKlineDate || xDt >= firstKlineDate;
      })
      .map((ev) => ({
        sd: String(ev.signalTime || '').slice(0, 10),
        ed: String(ev.entryTime || '').slice(0, 10),
        ep: Number(Number(ev.entryQuotePrice).toFixed(priceDecimals)),
        xd: String(ev.exitTime || '').slice(0, 10),
        xp: Number(Number(ev.exitQuotePrice).toFixed(priceDecimals)),
        net: Number(Number(ev.netReturnPct).toFixed(2)),
        rsn: ev.exitReason,
        hold: ev.holdBarsActual,
      }));
    const openRecentEvents = rawOpenEvents
      .filter((ev) => String(ev.entryTime || '').slice(0, 10) >= firstKlineDate)
      .map((ev) => {
        const ep = Number(ev.entryQuotePrice);
        const liveNetPct = ep > 0 && closeVal !== null ? ((closeVal - ep) / ep) * 100 : 0;
        return {
          sd: String(ev.signalTime || '').slice(0, 10),
          ed: String(ev.entryTime || '').slice(0, 10),
          ep: Number(ep.toFixed(priceDecimals)),
          xd: null,
          xp: null,
          net: Number(liveNetPct.toFixed(2)),
          rsn: 'open_position',
          hold: Math.max(0, lastBarIdx - Number(ev.entryBarIdx ?? lastBarIdx)),
        };
      });
    const recentEvents = [...closedRecentEvents, ...openRecentEvents];

    const lastDate = String(liveBars.at(-1).event_time).slice(0, 10);
    const last = liveBars.at(-1);
    const outdated = lastDate !== latestCompletedSession(debate.market) || last.suspended || !(last.volume > 0);
    const suppressBuy = outdated && ['BUY_SWING_DIP', 'BUY_BREAKOUT', 'WAIT_BREAKOUT', 'WAIT_RIGHT_TURN'].includes(debate.action);
    const spark = liveBars.slice(-25).map((b) => Number(b.close.toFixed(3)));
    items.push({
      symbol: sym,
      name: existingNameMap[sym] || sym,
      market: debate.market,
      routedTrack: debate.routedPresetKey,
      strategyName: debate.strategyName,
      action: suppressBuy ? 'HOLD_OR_WAIT' : debate.action,
      targetDirection: suppressBuy ? null : debate.targetDirection,
      dataStatus: outdated ? 'check_close' : 'current',
      close: debate.snapshot.close,
      prevClose: prevCloseVal,
      z20: debate.snapshot.z20,
      prevZ20: debate.snapshot.prevZ20,
      pctB,
      sigma20: sigma20 !== null ? Number(sigma20.toFixed(4)) : null,
      rsi14: debate.snapshot.rsi14,
      deltaRsi3: debate.snapshot.deltaRsi3,
      deltaRsi2: deltaRsi2Val !== null ? Number(deltaRsi2Val.toFixed(2)) : null,
      ret1dPct: debate.snapshot.ret1dPct,
      ibs: debate.snapshot.ibs,
      vr5: debate.snapshot.vr5,
      atr14: debate.snapshot.atr14,
      atrPct14: debate.snapshot.atrPct14,
      ma20: debate.snapshot.ma20,
      ma60: debate.snapshot.ma60,
      ma120: debate.snapshot.ma120,
      ma120Slope: debate.snapshot.ma120Slope,
      vsMa120Pct,
      aboveMa120: debate.snapshot.aboveMa120,
      lagMemoryTriggered: Boolean(debate.snapshot.lagMemoryTriggered),
      climaxSpringTriggered: Boolean(debate.snapshot.climaxSpringTriggered),
      regime: debate.snapshot.regime,
      turnUpConfirmed: debate.snapshot.turnUpConfirmed,
      buyDipPrice,
      buyPanicPrice,
      breakoutPrice,
      exitMeanPrice,
      maxEntryGapPct: debate.pmDecision.maxEntryGapPct ?? null,
      entryLimitCeiling: debate.pmDecision.entryLimitCeiling ?? null,
      recommendedWeightPct: suppressBuy ? 0 : debate.pmDecision.recommendedWeightPct ?? 33,
      convictionScore: debate.pmDecision.convictionScore ?? 50,
      takeProfitPct: debate.pmDecision.takeProfitPct,
      stopLossPct: debate.pmDecision.stopLossPct,
      trailingActivatePct: debate.pmDecision.trailingActivatePct ?? null,
      trailingAtrMult: debate.pmDecision.trailingAtrMult ?? null,
      takeProfitPrice: debate.pmDecision.takeProfitPrice,
      stopPrice: debate.pmDecision.stopPrice,
      maxHoldBars: debate.pmDecision.maxHoldBars,
      hypothesis: debate.pmDecision.hypothesis,
      falsificationRule: debate.pmDecision.falsificationRule,
      agents: debate.agents,
      backtestStats,
      sparkline: spark,
      klines,
      recentEvents,
      barsCount: bars.length,
      firstDate: String(bars[0].event_time).slice(0, 10),
      lastDate,
    });
  }

  const payload = {
    updatedAt: new Date().toISOString(),
    schemaVersion: 'quant-hub-v1.1',
    totalSymbols: items.length,
    defaultWatchlist: finalWatchlist,
    symbolNames: existingNameMap,
    customTrackOverrides: existingCustomTracks,
    pools: VERIFIED_QUANT_POOLS,
    universeItems: items,
  };

  if (options.writeStateFile !== false) {
    fs.mkdirSync(path.dirname(statePath), { recursive: true });
    writeFileAtomic(statePath, JSON.stringify(payload, null, 2));
  }
  return payload;
}

export const QUANT_HUB_SCHEMA_CONTRACT = Object.freeze({
  version: 'quant-hub-v1.1',
  description: 'QuantHub 多 AI 协同接口协议：供 多 Agent 协同工作流与外部量化研究客户端 读写与扩展',
  files: {
    stateJson: './data/quant_hub_state.json',
    sqliteDb: './data/golden_triangle_cache.sqlite',
    frontendHtml: './quant_command_center.html',
    backendBridge: './scripts/sync-quant-hub.mjs',
    coreSchema: './app/market/strategy/schema.mjs',
    coreCommittee: './app/market/agents/committee.mjs',
    coreEvolution: './app/market/rdagent/loop.mjs',
  },
  httpEndpoints: [
    'GET  /api/quant-hub/schema     -> 返回完整扩展协议规范',
    'GET  /api/quant-hub/state      -> 重新扫描 SQLite 并返回全量 QuantHub 状态',
    'POST /api/quant-hub/add-symbol -> { symbol, name?, trackKey? } 拉取真实日线并加入自选池',
    'POST /api/quant-hub/watchlist  -> { action: "add"|"remove"|"set", symbol?, watchlist? } 持久化自选池',
    'POST /api/quant-hub/discover   -> { symbols?: string[], autoAddQualified?: boolean } 全市场自动寻宝评估',
    'POST /api/quant-hub/committee  -> { symbol, trackKey?, enableDeepSeek?, deepseekModel?, deepseekApiKey? }',
    'POST /api/quant-hub/evolution  -> { symbols?: string[], maxRounds?: number } 运行 RD-Agent 策略自我进化',
  ],
  browserPluginSdk: [
    'window.QuantHub.registerStrategyTrack(trackKey, label)',
    'window.QuantHub.registerAgentRole({ id, title, evaluate(item) })',
    'window.QuantHub.registerHunterMode({ id, title, desc, run(universe, ctx) })',
    'window.QuantHub.registerTab({ id, title, renderHtml(state) })',
    'window.QuantHub.applyHubState(stateJson)',
  ],
});

const MAX_JSON_BYTES = 64 * 1024;
class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; }
}

function readJsonBody(req) {
  if (Number(req.headers['content-length']) > MAX_JSON_BYTES) {
    req.resume();
    return Promise.reject(new HttpError(413, 'request_body_too_large'));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', chunk => {
      if (bytes > MAX_JSON_BYTES) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_JSON_BYTES) {
        chunks.length = 0;
        reject(new HttpError(413, 'request_body_too_large'));
      } else chunks.push(buffer);
    });
    req.on('end', () => {
      if (bytes > MAX_JSON_BYTES) return;
      try {
        const body = bytes ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) : {};
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          reject(new HttpError(400, 'json_body_must_be_object'));
        } else resolve(body);
      } catch {
        reject(new HttpError(400, 'invalid_json_body'));
      }
    });
    req.on('error', () => reject(new HttpError(400, 'invalid_request_body')));
    req.on('aborted', () => reject(new HttpError(400, 'invalid_request_body')));
  });
}

const paperConflicts = new Set([
  'risk_pause', 't_plus_one', 'core_buy_once', 'benchmark_buy_once', 'no_averaging_down',
  'sell_entire_sleeve', 'cash_or_budget_exceeded', 'below_initial_capital_guard',
  'fresh_quotes_required', 'account_not_paused', 'quote_time_must_advance', 'stock_suspended',
]);
function sendApiError(res, err) {
  if (res.destroyed || res.writableEnded) return;
  const message = String(err?.message ?? err);
  let status = err instanceof HttpError ? err.status : 500;
  if (paperConflicts.has(message) || message.startsWith('missing_price:')) status = 409;
  if (/^(invalid_(symbol|lot|trade|trade_amount|scan_market|evaluation_date)|review_reason_too_short|missing_symbol)$/.test(message)
      || message.startsWith('unsupported_symbol_format:')) status = 400;
  if (/^未找到与|有效日线不足|^历史 K 线不足/.test(message)) status = 422;
  if (message.startsWith('all_bar_sources_failed:')) status = 502;
  if ((err?.errcode & 0xff) === 5 || err?.code === 'EBUSY') status = 503;
  if (status === 500) console.error('[QuantHub]', message);
  sendJson(res, status, { ok: false, error: status === 500 ? 'internal_server_error' : message });
}

function serialQueue() {
  let tail = Promise.resolve();
  return task => {
    const next = tail.then(task);
    tail = next.catch(() => {});
    return next;
  };
}

function paperGroup(input) {
  const group = typeof input === 'string' ? input.trim().toUpperCase() : '';
  if (!Object.hasOwn(PAPER_POOLS, group)) throw new HttpError(400, '市场参数必须为 US 或 CN');
  return group;
}

function readBoolean(body, key) {
  if (!Object.hasOwn(body, key)) return false;
  if (typeof body[key] !== 'boolean') throw new HttpError(400, `invalid_${key}`);
  return body[key];
}

function paperNumber(value) {
  return typeof value === 'string' && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())
    ? Number(value) : value;
}

function markForPaperEntry(account, reference, fills) {
  const previous = Date.parse(account.quotes?.asOf);
  const now = Math.max(Date.now(), Number.isFinite(previous) ? previous + 1 : 0);
  const prices = { ...reference.prices }, observedBySymbol = { ...reference.observedBySymbol };
  const sources = { ...account.quotes?.sources };
  for (const symbol of Object.keys(prices)) {
    if (fills[symbol]) {
      const fill = fills[symbol];
      prices[symbol] = fill.price;
      observedBySymbol[symbol] = fill.event_time;
      sources[symbol] = fill.manual ? 'manual' : fill.source || 'provider';
      continue;
    }
    const oldPrice = account.quotes?.prices?.[symbol];
    const oldSource = account.quotes?.observedBySymbol?.[symbol];
    const oldTime = Date.parse(oldSource ?? account.quotes?.asOf);
    if (Number.isFinite(oldPrice) && oldPrice > 0
        && !(Date.parse(observedBySymbol[symbol]) > oldTime)) {
      prices[symbol] = oldPrice;
      observedBySymbol[symbol] = oldSource ?? null;
    } else {
      sources[symbol] = 'reference_close';
    }
  }
  // An execution timestamp is never evidence that a reference close is fresh.
  const observations = Object.values(observedBySymbol).map(Date.parse);
  const observedAt = observations.length && !Object.values(sources).includes('manual') && observations.every(Number.isFinite)
    ? new Date(Math.min(...observations)).toISOString() : 'unavailable';
  markState(account, { asOf: new Date(now).toISOString(), prices, observedAt, observedBySymbol, sources });
}

function requireExecutionQuote(quote) {
  if (quote?.suspended) throw new HttpError(409, 'stock_suspended');
  const observed = Date.parse(quote?.event_time), now = Date.now();
  if (!(Number.isFinite(quote?.price) && quote.price > 0 && observed <= now && observed >= now - 15 * 60000)) {
    throw new HttpError(409, 'fresh_quotes_required');
  }
  return quote;
}

async function fetchFreshReviewQuotes(client, group) {
  const symbols = PAPER_POOLS[group];
  const quotes = await Promise.all(symbols.map(symbol => client.getQuote(symbol, { requireProviderTimestamp: true })));
  const now = Date.now();
  const times = quotes.map(q => Date.parse(q?.event_time));
  if (!quotes.every((quote, i) => !quote?.suspended && Number.isFinite(quote?.price) && quote.price > 0
      && times[i] <= now && times[i] >= now - 15 * 60000)) return null;
  return {
    asOf: new Date(now).toISOString(),
    observedAt: new Date(Math.min(...times)).toISOString(),
    observedBySymbol: Object.fromEntries(symbols.map((symbol, i) => [symbol, quotes[i].event_time])),
    prices: Object.fromEntries(symbols.map((symbol, i) => [symbol, quotes[i].price])),
  };
}

function sendJson(res, statusCode, data) {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(data));
}

async function refreshSymbolsInBatches(desk, symbols, batchSize = 5) {
  let liveCount = 0;
  let fallbackCount = 0;
  for (let i = 0; i < symbols.length; i += batchSize) {
    const chunk = symbols.slice(i, i + batchSize);
    await Promise.all(
      chunk.map(async (sym) => {
        try {
          const res = await fetchHistoricalBarsWithFallback(desk.client, sym, '1d', {
            startDate: '2020-01-01',
            limit: 2000,
          });
          if (res.source !== 'local_cache') liveCount += 1;
          else fallbackCount += 1;
        } catch {
          fallbackCount += 1;
        }
      })
    );
  }
  return { total: symbols.length, liveCount, fallbackCount };
}

async function main() {
  const args = process.argv.slice(2);
  const addIdx = args.indexOf('--add');
  const discoverIdx = args.indexOf('--discover');
  const shouldRefresh = args.includes('--refresh');
  const shouldServe = args.includes('--serve');
  const skipHtmlSync = args.includes('--no-html-sync');
  const port = Number(process.env.QUANT_HUB_PORT || 3721);

  const desk = createMarketDesk({
    dbPath: './data/golden_triangle_cache.sqlite',
    enableLiveSources: true,
  });

  const statePath = path.resolve('./data/quant_hub_state.json');
  let prevState = {};
  try { prevState = JSON.parse(fs.readFileSync(statePath, 'utf8')) || {}; }
  catch (err) { if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err; }
  let customWatchlist = args.includes('--reset-watchlist') ? [...DEFAULT_WATCHLIST] : null;
  const customTrackOverrides = { ...(prevState.customTrackOverrides || {}) };

  if (shouldRefresh) {
    const allSyms = desk.db
      .prepare('SELECT DISTINCT symbol FROM market_bars ORDER BY symbol')
      .all()
      .map((r) => r.symbol);
    console.log(`[QuantHub] 正在联网刷新 ${allSyms.length} 只标的最新日线...`);
    const summary = await refreshSymbolsInBatches(desk, allSyms, 5);
    console.log(`[QuantHub] 行情刷新完成: live=${summary.liveCount}, fallback=${summary.fallbackCount}`);
  }

  if (addIdx !== -1 && args[addIdx + 1]) {
    const rawList = args[addIdx + 1].split(',').map(normalizeInputSymbol).filter(Boolean);
    customWatchlist = Array.from(new Set([...(prevState.defaultWatchlist || DEFAULT_WATCHLIST), ...rawList]));

    for (const sym of rawList) {
      console.log(`[QuantHub] 正在拉取新增自选标的 ${sym} 历史日线...`);
      await fetchHistoricalBarsWithFallback(desk.client, sym, '1d', {
        startDate: '2020-01-01',
        limit: 2000,
      });
    }
  }

  if (discoverIdx !== -1) {
    const targetRaw =
      args[discoverIdx + 1] && !args[discoverIdx + 1].startsWith('--')
        ? args[discoverIdx + 1].split(',').map(normalizeInputSymbol).filter(Boolean)
        : DEFAULT_DISCOVERY_CANDIDATES;
    console.log(`[QuantHub] 启动 Agent 寻宝筛选 (${targetRaw.length} 只候选标的)...`);
    for (const sym of targetRaw) {
      try {
        const fetched = await fetchHistoricalBarsWithFallback(desk.client, sym, '1d', {
          startDate: '2020-01-01',
          limit: 2000,
        });
        const evalRes = evaluateSymbolAcrossTracks(sym, fetched.bars);
        console.log(
          `  • ${sym} (${evalRes.name}): 推荐=${evalRes.recommended ? '✅' : '⚠️'} | 最适轨=${evalRes.bestTrack} | 胜率=${evalRes.bestMetrics.winRatePct}% | 全样本净收益=${evalRes.bestMetrics.cumNetPct}% | OOS净收益=${evalRes.bestMetrics.oosCumNetPct}% | MDD=${evalRes.bestMetrics.maxDrawdownPct}%`
        );
        if (evalRes.recommended) {
          customTrackOverrides[sym] = evalRes.bestTrack;
          customWatchlist = Array.from(
            new Set([...(customWatchlist || prevState.defaultWatchlist || DEFAULT_WATCHLIST), sym])
          );
        }
      } catch (err) {
        console.warn(`  × ${sym} 寻宝拉取失败: ${err.message}`);
      }
    }
  }

  const canFastBoot =
    shouldServe &&
    !shouldRefresh &&
    addIdx === -1 &&
    discoverIdx === -1 &&
    !args.includes('--reset-watchlist') &&
    Number(prevState.totalSymbols) > 0;

  let state = canFastBoot
    ? prevState
    : await buildQuantHubState(desk, { customWatchlist, customTrackOverrides });

  if (canFastBoot) {
    console.log(`[QuantHub] 秒速复用缓存状态 (${state.totalSymbols} 只标的)，立即启动本地服务...`);
  } else {
    console.log(`[QuantHub] 已同步 ${state.totalSymbols} 只标的至 ./data/quant_hub_state.json`);
    if (!skipHtmlSync) {
      const synced = syncHtmlSnapshot(state, ['./quant_command_center.html']);
      if (synced > 0) {
        console.log(`[QuantHub] 已同步更新 ${synced} 份前端 HTML 内嵌快照`);
      }
    }
  }

  if (shouldServe) {
    const autoIdx = args.indexOf('--auto-refresh');
    const autoArg = Number(args[autoIdx + 1] ?? 15);
    const autoRefreshMin = autoIdx < 0 ? 15 : Number.isFinite(autoArg) && autoArg > 0
      ? Math.min(autoArg, Math.floor(2 ** 31 / 60000) - 1) : 0;
    const { handler, triggerBackgroundPaperRefresh } = createQuantHubRequestHandler({ desk, initialState: state, autoRefreshMin, skipHtmlSync });
    const server = http.createServer(handler);

    server.listen(port, '127.0.0.1', () => {
      console.log(`[QuantHub] 本地可扩展量化服务已启动: http://127.0.0.1:${port}/?tab=paper`);
      if (autoRefreshMin > 0) {
        console.log(`[QuantHub] 后台自动刷新已开启：每 ${autoRefreshMin} 分钟自动同步蓝筹模拟盘最新行情`);
        if (scanNeedsRefresh(loadCachedScanResult())) void triggerBackgroundPaperRefresh();
        const timer = setInterval(triggerBackgroundPaperRefresh, autoRefreshMin * 60 * 1000);
        timer.unref?.();
      }
    });
  }
}

const paperWritePaths = new Set(['/api/paper/refresh', '/api/paper/scan', '/api/paper/trade',
  '/api/paper/review-resume', '/api/paper/init-benchmark']);
const hubPostPaths = new Set(['refresh', 'add-symbol', 'watchlist', 'discover', 'committee', 'evolution']
  .map(route => `/api/quant-hub/${route}`));

export function createQuantHubRequestHandler({
  desk, initialState = {}, autoRefreshMin = 15, skipHtmlSync = false,
  root = process.cwd(), dbPath = path.join(root, 'data/golden_triangle_cache.sqlite'),
}) {
  const statePath = path.join(root, 'data/quant_hub_state.json');
  let state = initialState, lastAutoRefreshAt = null, autoRefreshRunning = false;
  const paperQueue = serialQueue(), hubQueue = serialQueue();
  const refresh = options => refreshPaperBundle({ client: desk.client, root, dbPath, ...options });
  const triggerBackgroundPaperRefresh = async () => {
    if (autoRefreshRunning) return;
    autoRefreshRunning = true;
    try {
      await paperQueue(async () => {
        // Re-scan on a new completed session, not on every 15-minute heartbeat.
        const previous = loadCachedScanResult(root);
        const scanResult = autoRefreshMin > 0 && scanNeedsRefresh(previous)
          ? await scanBroadMarketOpportunities(desk.client, { market: 'ALL', root })
          : previous;
        const { bundle } = await refresh({ scanResult });
        lastAutoRefreshAt = bundle.bundledAt;
      });
    } catch (err) {
      console.warn(`[PaperAutoRefresh] 刷新失败: ${err.message}`);
    } finally {
      autoRefreshRunning = false;
    }
  };
  async function dispatch(req, res, reqPath, parsed) {
    if (req.method === 'GET' && (reqPath === '/' || reqPath === '/paper' || reqPath === '/paper_dashboard.html')) {
      const paperHtml = path.join(root, 'paper_dashboard.html');
      const fallbackHtml = path.join(root, 'quant_command_center.html');
      const target = fs.existsSync(paperHtml) ? paperHtml : fallbackHtml;
      if (fs.existsSync(target)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(fs.readFileSync(target, 'utf8'));
        return;
      }
    }

    if (req.method === 'GET' && (reqPath === '/pro' || reqPath === '/quant_command_center.html')) {
      const htmlPath = path.join(root, 'quant_command_center.html');
      if (fs.existsSync(htmlPath)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(fs.readFileSync(htmlPath, 'utf8'));
        return;
      }
    }

    if (req.method === 'GET' && reqPath === '/data/quant_hub_state.json') {
      if (fs.existsSync(statePath)) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(fs.readFileSync(statePath, 'utf8'));
        return;
      }
    }

    if (req.method === 'GET' && reqPath === '/api/three-bucket') {
      let data;
      try { data = JSON.parse(fs.readFileSync(path.join(root, 'data/three_bucket_dashboard.json'), 'utf8')); }
      catch (err) { if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err; }
      if (!Array.isArray(data?.symbolStatus)) data = buildThreeBucketDashboardData({ root, dbPath });
      return sendJson(res, 200, { ok: true, data });
    }

    if (req.method === 'GET' && reqPath === '/api/all-weather') {
      let data;
      try { data = JSON.parse(fs.readFileSync(path.join(root, 'data/all_weather_dashboard.json'), 'utf8')); }
      catch (err) { if (err.code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err; }
      if (!data?.strategies || !Array.isArray(data?.order)) data = buildAllWeatherDashboardData({ root, dbPath });
      return sendJson(res, 200, { ok: true, data });
    }

    if (req.method === 'GET' && reqPath === '/api/paper/state') {
      let bundle = loadPaperBundle(root, { checkLedger: true });
      if (!bundle) bundle = await paperQueue(async () => loadPaperBundle(root, { checkLedger: true })
        ?? (await refresh({ offline: true, includeThreeBucket: false })).bundle);
      return sendJson(res, 200, { ok: true, bundle, scan: bundle.scan, autoRefreshMin, lastAutoRefreshAt });
    }

    if (req.method === 'POST' && reqPath === '/api/paper/refresh') {
      const offline = readBoolean(parsed, 'offline');
      const doMark = readBoolean(parsed, 'doMark');
      const scanResult = readBoolean(parsed, 'includeScan')
        ? await scanBroadMarketOpportunities(desk.client, {
            market: parsed.market ?? 'ALL', concurrency: 5, useCacheOnly: offline, root,
          })
        : loadCachedScanResult(root);
      const { bundle, synced, threeBucket, allWeather } = await refresh({ offline, doMark, scanResult });
      lastAutoRefreshAt = bundle.bundledAt;
      return sendJson(res, 200, { ok: true, bundle, threeBucket, allWeather, scan: bundle.scan, synced, lastAutoRefreshAt });
    }

    if (req.method === 'POST' && reqPath === '/api/paper/scan') {
      const scanResult = await scanBroadMarketOpportunities(desk.client, {
        market: parsed.market ?? 'ALL', concurrency: 5, useCacheOnly: readBoolean(parsed, 'useCacheOnly'), root,
      });
      const { bundle } = await refresh({
        offline: true, preservePaperBoards: true, includeThreeBucket: false, scanResult,
      });
      return sendJson(res, 200, { ok: true, scan: scanResult, bundle });
    }

    if (req.method === 'POST' && reqPath === '/api/paper/evaluate') {
      const query = parsed.query ?? parsed.symbol;
      if (typeof query !== 'string' || !query.trim()) throw new HttpError(400, '请输入股票代码或名称');
      const stopMode = typeof parsed.stopMode === 'string' && ['auto', 's15', 's10', 'orig', 'us_tech'].includes(parsed.stopMode)
        ? parsed.stopMode
        : 'auto';
      const result = await searchAndEvaluateStock(desk.client, query.trim(), { stopMode });
      return sendJson(res, 200, { ok: true, ...result });
    }

    if (req.method === 'POST' && reqPath === '/api/paper/trade') {
      const group = paperGroup(parsed.group);
      const account = parsed.account ?? 'strategy', sleeve = parsed.sleeve ?? 'swing';
      const symbol = normalizeInputSymbol(parsed.symbol), side = parsed.side;
      const shares = paperNumber(parsed.shares);
      if (!PAPER_POOLS[group].includes(symbol) || !['strategy', 'benchmark'].includes(account)
          || !['buy', 'sell'].includes(side) || !['swing', 'core'].includes(sleeve)) throw new HttpError(400, 'invalid_trade');
      if (!Number.isSafeInteger(shares) || shares <= 0 || shares % parseSymbolMeta(symbol).lotSize) {
        throw new HttpError(400, 'invalid_lot');
      }
      const hasPrice = Object.hasOwn(parsed, 'price'), price = paperNumber(parsed.price);
      if (hasPrice && (!Number.isFinite(price) || price <= 0)) {
        throw new HttpError(400, 'invalid_trade_price');
      }
      const fill = requireExecutionQuote(hasPrice
        ? { price, event_time: parsed.observedAt, manual: true }
        : await desk.client.getQuote(symbol, { requireProviderTimestamp: true }));
      const result = await refresh({
        offline: true, includeThreeBucket: false,
        mutateAccount: { group, apply(accountState, reference, items) {
          if (items[symbol].suspended) throw new HttpError(409, 'stock_suspended');
          markForPaperEntry(accountState, reference, { [symbol]: fill });
          // Classify the first ticket only from a published, completed signal.
          // The request body and a manual fill cannot fabricate a strategy route.
          const row = loadPaperBundle(root, { checkLedger: true })?.paper?.[group]?.rows?.find(r => r.symbol === symbol);
          const entryRoute = account === 'strategy' && side === 'buy' && sleeve === 'swing' &&
            row?.status === 'buy' && row.entry?.confirmed &&
            row.latestDate === latestCompletedSession(group, Date.parse(fill.event_time))
            ? row.entry.route : null;
          applyTrade(accountState, { account, symbol, side, shares, sleeve, entryRoute });
          return { trade: accountState[account].trades.at(-1) };
        } },
      });
      return sendJson(res, 200, { ok: true, ...result.mutation, bundle: result.bundle,
        synced: result.synced, publicationFailed: Boolean(result.publicationFailed) });
    }

    if (req.method === 'POST' && reqPath === '/api/paper/review-resume') {
      const group = paperGroup(parsed.group);
      const reason = parsed.reason;
      if (typeof reason !== 'string' || [...reason.replace(/\s/g, '')].length < 6) {
        throw new HttpError(400, 'review_reason_too_short');
      }
      let fresh = null;
      const resume = () => refresh({
        offline: true, includeThreeBucket: false,
        mutateAccount: { group, apply(account, reference) {
          const now = Date.now(), current = Date.parse(account.quotes?.observedAt ?? account.quotes?.asOf);
          const observed = Date.parse(reference.observedAt);
          const newest = fresh && Date.parse(fresh.observedAt) >= observed ? fresh
            : Number.isFinite(observed) ? reference : fresh;
          if (newest && Date.parse(newest.observedAt) > (current || 0)
              && now - Date.parse(newest.observedAt) <= 15 * 60000) {
            markState(account, { ...newest, asOf: new Date(Math.max(now, (Date.parse(account.quotes?.asOf) || 0) + 1)).toISOString() });
          }
          reviewResume(account, reason, now);
          return { review: account.strategy.reviews.at(-1) };
        } },
      });
      let result;
      try { result = await resume(); }
      catch (err) {
        if (err.message !== 'fresh_quotes_required') throw err;
        fresh = await fetchFreshReviewQuotes(desk.client, group);
        if (!fresh) throw err;
        result = await resume();
      }
      return sendJson(res, 200, { ok: true, ...result.mutation, bundle: result.bundle,
        synced: result.synced, publicationFailed: Boolean(result.publicationFailed) });
    }

    if (req.method === 'POST' && reqPath === '/api/paper/init-benchmark') {
      const group = paperGroup(parsed.group);
      const quotes = Object.fromEntries(await Promise.all(PAPER_POOLS[group].map(async symbol =>
        [symbol, await desk.client.getQuote(symbol, { requireProviderTimestamp: true })])));
      const result = await refresh({
        offline: true, includeThreeBucket: false,
        mutateAccount: { group, apply(account, reference, items) {
          const bought = [];
          const perBudget = PAPER_INITIAL / PAPER_POOLS[group].length;
          const fills = {};
          for (const symbol of PAPER_POOLS[group]) {
            if (account.benchmark.positions[symbol] || items[symbol].suspended || quotes[symbol]?.suspended) continue;
            fills[symbol] = requireExecutionQuote(quotes[symbol]);
          }
          for (const [symbol, quote] of Object.entries(fills)) {
            const { market, lotSize: lot } = parseSymbolMeta(symbol);
            const price = quote.price;
            const budget = Math.min(perBudget, account.benchmark.cash);
            const shares = affordableShares({ market, price, budget, lot });
            if (!shares) continue;
            if (!bought.length) markForPaperEntry(account, reference, fills);
            applyTrade(account, { account: 'benchmark', symbol, side: 'buy', shares, sleeve: 'core' });
            bought.push({ symbol, shares, price });
          }
          return { bought, changed: bought.length > 0 };
        } },
      });
      return sendJson(res, 200, { ok: true, bought: result.mutation.bought, bundle: result.bundle,
        synced: result.synced, publicationFailed: Boolean(result.publicationFailed) });
    }

    if (req.method === 'GET' && reqPath === '/api/quant-hub/schema') {
      sendJson(res, 200, { ok: true, contract: QUANT_HUB_SCHEMA_CONTRACT });
      return;
    }

    if (req.method === 'GET' && reqPath === '/api/quant-hub/state') {
      state = await buildQuantHubState(desk, { statePath });
      sendJson(res, 200, { ok: true, state });
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/quant-hub/refresh') {
      const allSyms =
        Array.isArray(parsed.symbols) && parsed.symbols.length > 0
          ? parsed.symbols.map(normalizeInputSymbol).filter(Boolean)
          : desk.db
              .prepare('SELECT DISTINCT symbol FROM market_bars ORDER BY symbol')
              .all()
              .map((r) => r.symbol);
      const refreshSummary = await refreshSymbolsInBatches(desk, allSyms, 5);
      state = await buildQuantHubState(desk, { statePath });
      if (!skipHtmlSync) syncHtmlSnapshot(state, [path.join(root, 'quant_command_center.html')], root);
      sendJson(res, 200, { ok: true, refreshSummary, state });
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/quant-hub/add-symbol') {
      const sym = normalizeInputSymbol(parsed.symbol);
      if (!sym) throw new Error('missing_symbol');
      if (parsed.name != null && typeof parsed.name !== 'string') throw new HttpError(400, 'invalid_symbol_name');
      await fetchHistoricalBarsWithFallback(desk.client, sym, '1d', {
        startDate: '2020-01-01',
        limit: 2000,
      });
      const overridePatch =
        Object.hasOwn(PRESET_STRATEGIES, parsed.trackKey)
          ? { [sym]: parsed.trackKey }
          : undefined;
      state = await buildQuantHubState(desk, {
        statePath,
        customSymbolNames: parsed.name ? { [sym]: parsed.name } : undefined,
        customWatchlist: [...(state.defaultWatchlist || DEFAULT_WATCHLIST), sym],
        customTrackOverrides: overridePatch,
      });
      if (!skipHtmlSync) syncHtmlSnapshot(state, [path.join(root, 'quant_command_center.html')], root);
      sendJson(res, 200, { ok: true, addedSymbol: sym, state });
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/quant-hub/watchlist') {
      if (parsed.action != null && !['add', 'remove', 'set'].includes(parsed.action)) {
        throw new HttpError(400, 'invalid_watchlist_action');
      }
      if (parsed.action === 'set' && !Array.isArray(parsed.watchlist)) {
        throw new HttpError(400, 'invalid_watchlist');
      }
      const curSet = new Set(state.defaultWatchlist || DEFAULT_WATCHLIST);
      if (parsed.action === 'set' && Array.isArray(parsed.watchlist)) {
        const nextWl = parsed.watchlist.map(normalizeInputSymbol).filter(Boolean);
        state = await buildQuantHubState(desk, { statePath, customWatchlist: nextWl });
      } else {
        const sym = normalizeInputSymbol(parsed.symbol);
        if (!sym) throw new Error('missing_symbol');
        if (parsed.action === 'remove') curSet.delete(sym);
        else curSet.add(sym);
        state = await buildQuantHubState(desk, { statePath, customWatchlist: [...curSet] });
      }
      sendJson(res, 200, { ok: true, watchlist: state.defaultWatchlist, state });
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/quant-hub/discover') {
      const candidates =
        Array.isArray(parsed.symbols) && parsed.symbols.length > 0
          ? parsed.symbols.map(normalizeInputSymbol).filter(Boolean)
          : DEFAULT_DISCOVERY_CANDIDATES;
      const autoAdd = parsed.autoAddQualified !== false;
      const discoveries = [];
      const overrides = {};
      const nextWatchlist = new Set(state.defaultWatchlist || DEFAULT_WATCHLIST);

      for (const sym of candidates) {
        try {
          const fetched = await fetchHistoricalBarsWithFallback(desk.client, sym, '1d', {
            startDate: '2020-01-01',
            limit: 2000,
          });
          const evalRes = evaluateSymbolAcrossTracks(sym, fetched.bars);
          discoveries.push(evalRes);
          if (autoAdd && evalRes.recommended) {
            overrides[sym] = evalRes.bestTrack;
            nextWatchlist.add(sym);
          }
        } catch (err) {
          discoveries.push({ symbol: sym, error: err.message, recommended: false });
        }
      }

      state = await buildQuantHubState(desk, {
        statePath,
        customWatchlist: [...nextWatchlist],
        customTrackOverrides: overrides,
      });
      if (!skipHtmlSync) syncHtmlSnapshot(state, [path.join(root, 'quant_command_center.html')], root);
      sendJson(res, 200, { ok: true, discoveries, state });
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/quant-hub/committee') {
      const sym = normalizeInputSymbol(parsed.symbol);
      if (!sym) throw new HttpError(400, 'missing_symbol');
      const bars = desk.client.getBars(sym, '1d', { limit: 600 });
      const trackStrategy =
        Object.hasOwn(PRESET_STRATEGIES, parsed.trackKey)
          ? PRESET_STRATEGIES[parsed.trackKey]
          : null;
      const debate = await runGoldenTriangleCommittee({
        symbol: sym,
        bars,
        strategyDef: trackStrategy,
        useOptimalAssetRouting: !trackStrategy,
        enableDeepSeek: Boolean(parsed.enableDeepSeek),
        deepseekApiKey: parsed.deepseekApiKey || process.env.DEEPSEEK_API_KEY || '',
        deepseekModel: parsed.deepseekModel || 'deepseek-chat',
        researchService: desk.researchService,
        persistCard: Boolean(parsed.persistCard),
      });
      sendJson(res, 200, { ok: true, debate });
      return;
    }

    if (req.method === 'POST' && reqPath === '/api/quant-hub/evolution') {
      const symbols =
        Array.isArray(parsed.symbols) && parsed.symbols.length > 0
          ? parsed.symbols.map(normalizeInputSymbol).filter(Boolean)
          : VERIFIED_QUANT_POOLS.ashareSlowSwingPool;
      const maxRounds = parsed.maxRounds ?? 3;
      if (!Number.isSafeInteger(maxRounds) || maxRounds < 1) throw new HttpError(400, 'invalid_max_rounds');
      const barsBySymbol = {};
      for (const sym of symbols) {
        const bars = desk.client.getBars(sym, '1d', { limit: 2000 });
        if (bars.length > 0) barsBySymbol[sym] = bars;
      }
      const evolution = runRdAgentEvolutionLoop({
        strategyService: desk.strategyService,
        learningService: desk.learningService,
        researchService: desk.researchService,
        barsBySymbol,
        baseStrategyDef: PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING,
        maxRounds,
        autoPromoteWinner: true,
        recordLesson: true,
        origin: 'market-auto',
      });
      sendJson(res, 200, { ok: true, evolution });
      return;
    }

    sendJson(res, 404, { ok: false, error: 'not_found' });
  }

  async function handler(req, res) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    try {
      let reqPath;
      try { reqPath = new URL(req.url || '/', 'http://127.0.0.1').pathname; }
      catch { throw new HttpError(400, 'invalid_request_url'); }
      const paperWrite = req.method === 'POST' && paperWritePaths.has(reqPath);
      const hubWrite = req.method === 'POST' && hubPostPaths.has(reqPath);
      const parsed = paperWrite || hubWrite || (req.method === 'POST' && reqPath === '/api/paper/evaluate')
        ? await readJsonBody(req) : null;
      const run = () => { if (!res.destroyed) return dispatch(req, res, reqPath, parsed); };
      if (paperWrite) {
        await paperQueue(run);
      } else if (hubWrite || (req.method === 'GET' && reqPath === '/api/quant-hub/state')) {
        await hubQueue(run);
      } else await run();
    } catch (err) {
      sendApiError(res, err);
    }
  }
  return { handler, triggerBackgroundPaperRefresh };
}

const currentFilePath = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(currentFilePath) === path.resolve(process.argv[1])) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
