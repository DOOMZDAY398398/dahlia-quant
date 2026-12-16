import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import {
  createMarketDesk,
  fetchHistoricalBarsWithFallback,
  registerLiveMarketAdapters,
  parseSymbolMeta,
} from '../app/market/index.mjs';
import { affordableShares } from '../app/market/portfolio/rules.mjs';
import { INITIAL, POOLS, pauseIfBreached } from '../scripts/bluechip-engine.mjs';
import { entryBudget, routeExit } from '../scripts/swing-entry.mjs';
import { equity, markState } from './desk.mjs';
import {
  evaluateSingleSymbolModel,
  loadCachedScanResult, latestCompletedSession, SCAN_HISTORY, PAPER_TRANCHE,
  resolveAssetStopLossProfile,
} from './live-scanner.mjs';
import {
  computeMultiFactorAssessment,
  fetchBatchFundamentals,
  fetchBatchNewsFactors,
  fetchGlobalMacroSnapshot,
  loadCachedMacroSnapshot,
  stitchCompletedQuoteBar,
} from './multi-factor.mjs';
import { barAvailableMs, isSessionDate, normalizeDailyBars } from '../app/market/bar-dates.mjs';
import { SYMBOLS as THREE_BUCKET_SYMBOLS } from '../scripts/three-bucket-engine.mjs';
import { ALL_WEATHER_REQUIRED_SYMBOLS, ALL_WEATHER_STRATEGIES } from '../scripts/all-weather-engine.mjs';
import { refreshUsdCnyRates } from '../scripts/refresh-usd-cny.mjs';
import { readThreeBucketDashboardData, writeThreeBucketDashboardData } from '../scripts/export-three-bucket-bundle.mjs';
import { readAllWeatherDashboardData, writeAllWeatherDashboardData } from '../scripts/export-all-weather-bundle.mjs';
import { patchHtmlSnapshots, withWorkspaceWrite, writeFileAtomic } from '../scripts/workspace-snapshots.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const DB_FILE = 'data/golden_triangle_cache.sqlite';

function round(value, digits = 2) {
  if (!Number.isFinite(value)) return null;
  const p = 10 ** digits;
  return Math.round(value * p) / p;
}

function loadSnapshotBarsBySymbol(root) {
  const raw = JSON.parse(gunzipSync(fs.readFileSync(path.join(root, 'data/bluechip-snapshot.json.gz'))).toString('utf8'));
  return Map.groupBy(Array.isArray(raw) ? raw : raw.rows || [], r => r.symbol);
}

function toMarketItem(rows, market, source, asOfMs, live = false) {
  const completed = normalizeDailyBars(rows, market, { asOfMs, includeSuspended: true });
  const bars = completed.filter(b => !b.suspended);
  const last = bars.at(-1);
  return {
    bars, latestDate: last?.date ?? '--', sessionDate: completed.at(-1)?.date, price: last?.close ?? null,
    observedMs: last?.availableMs ?? null, source, live: live && Boolean(last),
    suspended: Boolean(completed.at(-1)?.suspended),
  };
}

function readCachedItem(client, symbol, asOfMs) {
  if (!client) return null;
  const market = parseSymbolMeta(symbol).market;
  const rows = client.getBars(symbol, '1d', { ...SCAN_HISTORY, asOfTime: new Date(asOfMs).toISOString() })
    .filter(row => {
      const day = String(row.event_time ?? '').slice(0, 10);
      return isSessionDate(day) && barAvailableMs(row, day, market) <= asOfMs;
    });
  const lastType = rows.at(-1)?.adj_type;
  const contiguous = rows.slice(rows.findLastIndex(row => row.adj_type !== lastType) + 1);
  return toMarketItem(contiguous, market, 'local_cache', asOfMs);
}

async function fetchLatestForSymbol(client, symbol, fallbackBars, { offline, asOfMs, requiredAdjustment, sourceOrder, adjustment }) {
  const market = parseSymbolMeta(symbol).market;
  const snapshot = toMarketItem(fallbackBars, market, 'local-snapshot', asOfMs);
  let live = null;
  if (!offline && client) {
    try {
      const res = await fetchHistoricalBarsWithFallback(client, symbol, '1d', {
        ...SCAN_HISTORY, requiredAdjustment, sourceOrder, adjustment,
      });
      live = toMarketItem(res.bars, market, res.source, Date.now(), res.source !== 'local_cache');
    } catch {
      // SQLite and the immutable snapshot remain available when all sources fail.
    }
  }
  const cached = readCachedItem(client, symbol, offline ? asOfMs : Date.now());
  return [live, cached, snapshot].filter(Boolean).reduce((best, item) => {
    if (!best) return item;
    if (item.sessionDate !== best.sessionDate) return (item.sessionDate ?? '') > (best.sessionDate ?? '') ? item : best;
    if (item.suspended !== best.suspended) return item.suspended ? item : best;
    return item.bars.length > best.bars.length && !best.live ? item : best;
  }, null);
}

function timingForMark(fetchedMap) {
  const items = Object.values(fetchedMap);
  const observed = items.every(item => item.observedMs !== null && !item.suspended)
    ? Math.min(...items.map(item => item.observedMs)) : null;
  return observed === null ? 'unavailable' : new Date(observed).toISOString();
}

export function buildPaperQuoteReference(fetchedMap) {
  return {
    prices: Object.fromEntries(Object.entries(fetchedMap).map(([sym, row]) => [sym, row.price])),
    observedAt: timingForMark(fetchedMap),
    observedBySymbol: Object.fromEntries(Object.entries(fetchedMap).map(([sym, row]) =>
      [sym, row.observedMs === null || row.suspended ? null : new Date(row.observedMs).toISOString()])),

  };
}

// Use the exact same close and verdict as the radar, including closes appended
// from a verified end-of-day quote that has not yet reached the bar database.
// Only the display uses this path. It is never a quote for a manual fill.
function alignDisplayItem(item, hit) {
  const ref = hit?.reference;
  if (!hit?.entry || !ref || !(ref.close > 0) || !Number.isFinite(ref.availableMs) || ref.availableMs > Date.now() ||
      (item.latestDate === hit.latestDate && Math.abs(item.price - ref.close) > 1e-7) ||
      hit.latestDate < (item.sessionDate ?? item.latestDate) ||
      (item.suspended && (item.sessionDate ?? item.latestDate) >= hit.latestDate)) return item;
  return { ...item, price: ref.close, latestDate: hit.latestDate, source: hit.source,
    live: !['local_cache', 'local-snapshot'].includes(hit.source),
    suspended: ref.suspended, scanEvaluation: hit };
}

export function buildDailyBoard(group, accountState, fetchedMap, symbolInfo, factorPack = null) {
  const symbols = POOLS[group];
  const items = Object.fromEntries(symbols.map(symbol => [symbol,
    alignDisplayItem(fetchedMap[symbol], factorPack?.scanMap?.get(symbol))]));
  const prices = Object.fromEntries(symbols.map(symbol => [symbol,
    items[symbol].price ?? accountState.quotes?.prices?.[symbol] ?? NaN]));
  const stratEq = equity(accountState.strategy, { prices });
  const peak = Math.max(INITIAL, accountState.strategy.peak || INITIAL, stratEq);
  const paused = !Number.isFinite(stratEq) || pauseIfBreached(stratEq, peak, accountState.strategy.paused);
  const rows = [];
  let liveCount = 0;
  let latestBarDate = '';

  for (const symbol of symbols) {
    const item = items[symbol];
    if (item.live) liveCount += 1;
    if (item.latestDate !== '--' && item.latestDate > latestBarDate) latestBarDate = item.latestDate;
    const pos = accountState.strategy.positions[symbol] || { core: 0, swing: 0 };
    const meta = parseSymbolMeta(symbol);
    const expected = latestCompletedSession(meta.market);
    const stale = item.latestDate !== expected;
    const stopProfile = resolveAssetStopLossProfile(symbol, item.bars, 'auto');
    let tierEval = item.scanEvaluation;
    let issue = null;
    if (!tierEval && !item.suspended) {
      try {
        const fundamentals = factorPack?.fundMap?.get(symbol);
        const news = factorPack?.newsMap?.get(symbol);
        const macro = factorPack?.macro;
        tierEval = evaluateSingleSymbolModel(symbol, symbolInfo?.[symbol]?.name || symbol, item.bars, {
          source: item.source, requireFresh: true, includeComparisons: false,
          factorContext: macro || fundamentals || news ? { macro, fundamentals, news } : null,
        });
      } catch (err) {
        issue = err.message;
      }
    }
    // Never let a cached approval override a newly observed hard risk.
    if (item.scanEvaluation && tierEval.verdict?.level === 'BUY_READY' &&
        (factorPack?.fundMap?.has(symbol) || factorPack?.newsMap?.has(symbol))) {
      const factors = computeMultiFactorAssessment({
        symbol, name: tierEval.name, isEtf: meta.isEtf, tech: tierEval,
        sim: tierEval.stats, verdict: tierEval.verdict, macro: factorPack.macro,
        news: factorPack.newsMap?.get(symbol) ?? tierEval.factors?.news,
        fundamentals: factorPack.fundMap?.get(symbol) ?? tierEval.factors?.fundamentals,
      });
      if (factors.verdictOverride) {
        tierEval = { ...tierEval, factors, verdict: { ...tierEval.verdict, ...factors.verdictOverride } };
        Object.assign(item.scanEvaluation, { factors, verdict: tierEval.verdict });
      }
    }
    const entry = tierEval?.entry ?? null;
    const route = pos.entryRoute ?? null;
    const avgCost = pos.swing > 0 ? pos.swingCost / pos.swing : null;
    const ma20 = tierEval?.reference?.ma20 ?? tierEval?.ma20 ?? null;
    const ma60 = tierEval?.reference?.ma60 ?? tierEval?.ma60 ?? null;
    const sellLine = avgCost && ma20 && route !== 'reclaim'
      ? Math.max(ma20, avgCost * (route === 'pullback' ? 1.01 : 1.03)) : null;
    const stopLine = avgCost && stopProfile.hardStopPct !== null ? avgCost * (1 + stopProfile.hardStopPct) : null;
    const specialExit = avgCost && ma20 && ma60 && routeExit(route, { close: item.price, average: ma20, ma60, avgCost });
    const paperFirstBudget = entryBudget(PAPER_TRANCHE, pos.swing ? route : entry?.route);
    const qty = affordableShares({
      market: meta.market, symbol, isEtf: meta.isEtf, price: item.price,
      budget: Math.min(accountState.strategy.cash, paperFirstBudget), lot: meta.lotSize,
    });

    let status = 'wait';
    let advice = tierEval?.verdict?.headline ?? '等待有效行情';
    if (item.suspended || !(item.price > 0) || stale) {
      status = 'unavailable';
      advice = item.suspended ? '停牌或无成交，展示最近有效收盘' :
        stale ? expected ? `行情日期与最近已收盘交易日 ${expected} 不符` : '交易日历待核实' : '暂无有效参考报价';
    } else if (stopLine && item.price <= stopLine) {
      status = 'sell';
      advice = `已触及${stopProfile.shortLabel}硬止损线(${round(stopLine, 2)})，次日核对退出`;
    } else if (!tierEval?.verdict) {
      status = 'caution';
      advice = `暂缓首买，${issue || '模型未返回有效结果'}`;
    } else if (specialExit || (sellLine && item.price > sellLine)) {
      status = 'sell';
      advice = specialExit?.reason ?? '收盘站上 20 日线且高于含费均价 3%，次日核对退出';
    } else if (pos.swing > 0) {
      status = 'hold';
      advice = route === 'reclaim'
        ? `趋势仓 ${pos.swing} 股，不加仓，收盘跌破 60 日线 ${round(ma60)} 时核对退出`
        : `持有波段仓 ${pos.swing} 股，止盈线 ${round(sellLine)}${stopLine ? ' / 止损线 ' + round(stopLine) : ''}`;
    } else if (paused) {
      status = 'paused';
      advice = '账户暂停新买，需复查净值及风控线';
    } else if (tierEval.verdict.level === 'CAUTION') {
      status = 'caution';
      advice = tierEval.verdict.badge;
    } else if (tierEval.verdict.level === 'BUY_READY' && entry?.confirmed) {
      status = qty > 0 ? 'buy' : 'caution';
      advice = qty > 0 ? `${entry.label}，${entry.reason}，次日核对`
        : `${entry.label}已触发，首笔预算或现金不足一手`;
    }

    rows.push({
      symbol,
      name: symbolInfo?.[symbol]?.name || symbol,
      description: symbolInfo?.[symbol]?.description || null,
      latestDate: item.latestDate, source: item.source, live: item.live,
      price: round(item.price, meta.tickDecimals),
      entry, positionRoute: route, paperFirstBudget: round(paperFirstBudget),
      dipLine: tierEval?.dipLine ?? null, ma20: tierEval?.ma20 ?? null,
      ma60: tierEval?.ma60 ?? null, dipPct: tierEval?.dipPct ?? null,
      gapToDipPct: tierEval?.gapToDipPct ?? null,
      sellLine: round(sellLine, meta.tickDecimals),
      stopLine: round(stopLine, meta.tickDecimals),
      stopProfile: {
        id: stopProfile.id,
        tier: stopProfile.tier,
        shortLabel: stopProfile.shortLabel,
        badgeCls: stopProfile.badgeCls,
      },
      coreShares: pos.core || 0,
      swingShares: pos.swing || 0,
      suggestedSwingShares: status === 'buy' ? qty : 0,
      status,
      advice,
      factors: tierEval?.factors
        ? {
            compositeScore: tierEval.factors.compositeScore,
            grade: tierEval.factors.grade,
            peTtm: tierEval.factors.fundamentals?.peTtm ?? null,
            dividendYieldPct: tierEval.factors.fundamentals?.dividendYieldPct ?? null,
            macroTag: tierEval.factors.macroTag ?? null,
          }
        : null,
    });
  }

  const quoteObj = { asOf: new Date().toISOString(), prices };
  const benchEq = equity(accountState.benchmark, quoteObj);
  const peakStopLine = peak * 0.95;
  const principalFloor = INITIAL * 0.95;
  const activeStopLine = Math.max(principalFloor, peakStopLine);

  return {
    group,
    currency: accountState.currency,
    refreshedAt: quoteObj.asOf,
    latestBarDate: latestBarDate || '--',
    liveCount,
    totalSymbols: symbols.length,
    macroSummary: factorPack?.macro?.headlineSummary || null,
    strategy: {
      cash: round(accountState.strategy.cash, 2),
      equity: round(stratEq, 2),
      netPct: round(((stratEq / INITIAL) - 1) * 100, 2),
      peak: round(peak, 2),
      principalFloor: round(principalFloor, 2),
      activeStopLine: round(activeStopLine, 2),
      bufferToStop: round(stratEq - activeStopLine, 2),
      bufferToFloor: round(stratEq - principalFloor, 2),
      paused,
      tradeCount: (accountState.strategy.trades || []).length,
      reviewCount: (accountState.strategy.reviews || []).length,
    },
    benchmark: {
      cash: round(accountState.benchmark.cash, 2),
      equity: round(benchEq, 2),
      netPct: round(((benchEq / INITIAL) - 1) * 100, 2),
      tradeCount: (accountState.benchmark.trades || []).length,
    },
    rows,
    quotesPayload: quoteObj,
  };
}

function writeDailyMarkdown(board, root) {
  const format = value => value?.toFixed(2) ?? '--';
  const unit = board.currency === 'USD' ? '$' : '¥';
  const title = board.group === 'US' ? '美股（美元账户）' : 'A 股（人民币账户）';
  const lines = [
    `# ${title} 每日模拟盘决策单`,
    '',
    `- 刷新时间：${board.refreshedAt}（行情截面截至：${board.latestBarDate}，在线拉取 ${board.liveCount}/${board.totalSymbols} 只）`,
    `- 策略账户净值：**${unit}${format(board.strategy.equity)}**（现金 ${unit}${format(board.strategy.cash)}，状态：${board.strategy.paused ? '已触发暂停，需人工复查解锁' : '正常可观察'}）`,
    `- 9.5 万本金护栏 / 当前 5% 停机线：${unit}${format(board.strategy.principalFloor)} / ${unit}${format(board.strategy.activeStopLine)}（当前缓冲：**${unit}${format(board.strategy.bufferToStop)}**）`,
    `- 躺平对照账户净值（同资金买入持有）：**${unit}${format(board.benchmark.equity)}**`,
    ...(board.macroSummary ? [`- 全球宏观背景：${board.macroSummary}`] : []),
    '',
    '| 标的 | 最新价 | 首买观察线 | 20日均价 | 距高点回撤 | 多因子/基本面 | 今日判断 |',
    '| --- | ---: | ---: | ---: | ---: | --- | --- |',
  ];
  for (const r of board.rows) {
    const mf = r.factors;
    const mfBits = [];
    if (mf?.compositeScore != null) mfBits.push(`${mf.compositeScore}分(${mf.grade})`);
    if (mf?.peTtm != null) mfBits.push(`PE ${mf.peTtm}`);
    if (mf?.dividendYieldPct != null) mfBits.push(`息 ${mf.dividendYieldPct}%`);
    if (!mfBits.length && mf?.macroTag) mfBits.push(mf.macroTag);
    const mfCell = mfBits.join(' · ') || '--';
    lines.push(
      `| ${r.symbol} ${r.name} | ${r.price?.toFixed(2) ?? '--'} | ${r.dipLine?.toFixed(3) ?? '--'} ${r.entry?.label ?? ''} | ${r.ma20?.toFixed(2) ?? '--'} | ${r.dipPct !== null ? `${r.dipPct}%` : '--'} | ${mfCell} | ${r.advice} |`
    );
  }
  lines.push('');
  lines.push('> 注：若某只标的显示 `local-snapshot`，表示当前离线使用了本地缓存收盘价；实际记账前请以实盘/券商最新报价复核。');
  const outPath = path.join(root, 'paper', `daily-${board.group.toLowerCase()}.md`);
  writeFileAtomic(outPath, `${lines.join('\n')}\n`);
  return outPath;
}

function compactVisualData(visual) {
  const compactCurves = {};
  for (const m of ['US', 'CN']) {
    compactCurves[m] = {
      pauseEvents: visual.equityCurves[m].pauseEvents || [],
      values: (visual.equityCurves[m].values || []).map((v) => ({
        d: v.date,
        ap: round(v.A_permanent, 0),
        bp: round(v.B_permanent, 0),
        a1: round(v.A_R1, 0),
        b1: round(v.B_R1, 0),
        a2: round(v.A_R2, 0),
        b2: round(v.B_R2, 0),
        bh: round(v.BH, 0),
      })),
    };
  }
  const compactSymbols = {};
  for (const [sym, item] of Object.entries(visual.symbols || {})) {
    compactSymbols[sym] = {
      market: item.market,
      name: item.name,
      bars: (item.bars || []).map((b) => [
        b.date,
        round(b.open, 2),
        round(b.close, 2),
        round(b.dipLine, 2),
        round(b.ma20, 2),
      ]),
      trades: (item.trades || []).map((t) => ({
        d: t.date,
        s: t.side === 'buy' ? 'B' : 'S',
        sl: t.sleeve,
        p: round(t.price, 2),
        q: t.shares,
        amt: round(t.amount, 2),
        fee: round(t.friction, 2),
        pnl: t.realizedPnl === null || t.realizedPnl === undefined ? null : round(t.realizedPnl, 2),
        r: t.reason,
      })),
    };
  }
  return {
    meta: visual.meta,
    comparison: visual.comparison,
    equityCurves: compactCurves,
    symbols: compactSymbols,
  };
}

function htmlFiles(root) {
  return [path.join(root, 'quant_command_center.html'), path.join(root, 'paper_dashboard.html')];
}

export function syncBluechipHtmlSnapshot(bundle, htmlPaths = htmlFiles(ROOT)) {
  return withWorkspaceWrite(() => (Array.isArray(htmlPaths) ? htmlPaths : [htmlPaths])
    .map(file => patchHtmlSnapshots(file, { BLUECHIP_PAPER: bundle })).some(Boolean));
}

export function getPaperAccountPath(group, root = ROOT) {
  if (!Object.hasOwn(POOLS, group)) throw new Error('unknown_market');
  return path.join(root, 'paper', `${group.toLowerCase()}-account.json`);
}

function savePaperAccount(group, state, root) {
  writeFileAtomic(getPaperAccountPath(group, root), JSON.stringify(state, null, 2) + '\n');
}

export function savePaperAccountAtomic(group, state) {
  return withWorkspaceWrite(() => savePaperAccount(group, state, ROOT));
}

function publishPaperBundle(root, bundle, threeBucket, allWeather = null) {
  const [command, paper] = htmlFiles(root);
  const paperMarkers = { BLUECHIP_PAPER: bundle };
  if (threeBucket) {
    writeThreeBucketDashboardData(threeBucket, root);
    paperMarkers.THREE_BUCKET = threeBucket;
  }
  writeFileAtomic(path.join(root, 'data/bluechip_paper_bundle.json'), JSON.stringify(bundle));
  const count = patchHtmlSnapshots(paper, paperMarkers, { requireAll: Boolean(threeBucket) });
  if (allWeather) {
    writeAllWeatherDashboardData(allWeather, { root, patchHtml: true });
  }
  const commandCount = patchHtmlSnapshots(command, { BLUECHIP_PAPER: bundle });
  return threeBucket ? count === 2 : count + commandCount > 0;
}

export async function refreshPaperBundle({
  client = null,
  offline = false,
  doMark = false,
  scanResult = null,
  preservePaperBoards = false,
  includeThreeBucket = !preservePaperBoards,
  mutateAccount = null,
  root = ROOT,
  dbPath = path.join(root, DB_FILE),
} = {}) {
  // A scan only skips the independent allocation dashboards. Rebuild the
  // paper rows as well, otherwise two parts of the UI show different sessions.
  if (preservePaperBoards) offline = true;
  const visual = JSON.parse(fs.readFileSync(path.join(root, 'research/bluechip-visual-data.json'), 'utf8'));
  const snapshotBars = loadSnapshotBarsBySymbol(root);
  const ownedDesk = !client && (!offline || fs.existsSync(dbPath)) ? createMarketDesk({ dbPath }) : null;
  if (ownedDesk && !offline) registerLiveMarketAdapters(ownedDesk.client, { timeoutMs: 8000 });
  const activeClient = client || ownedDesk?.client;
  const asOfMs = Date.now();
  const allPaperSymbols = [...POOLS.US, ...POOLS.CN];
  const fetched = {};
  try {
    const dashboardSymbols = new Set([...THREE_BUCKET_SYMBOLS, ...ALL_WEATHER_REQUIRED_SYMBOLS]);
    const symbols = includeThreeBucket && !offline
      ? [...new Set([...allPaperSymbols, ...dashboardSymbols])] : allPaperSymbols;
    const symbolInfo = visual.meta?.symbolInfo || {};
    let macro = null;
    let fundMap = new Map();
    let newsMap = new Map();
    const factorTask = offline
      ? Promise.resolve().then(() => {
          macro = loadCachedMacroSnapshot(root);
        })
      : Promise.allSettled([
          fetchGlobalMacroSnapshot({ root }),
          fetchBatchFundamentals(allPaperSymbols),
          fetchBatchNewsFactors(
            allPaperSymbols.map((s) => ({ symbol: s, name: symbolInfo?.[s]?.name || s })),
            { root, concurrency: 6 }
          ),
        ]).then(([mRes, fRes, nRes]) => {
          macro = mRes.status === 'fulfilled' ? mRes.value : loadCachedMacroSnapshot(root);
          if (fRes.status === 'fulfilled') fundMap = fRes.value;
          if (nRes.status === 'fulfilled') newsMap = nRes.value;
        });

    for (let i = 0; i < symbols.length; i += 5) {
      await Promise.all(symbols.slice(i, i + 5).map(async symbol => {
        const isUs = symbol.endsWith('.US');
        const cachedRows = !offline && includeThreeBucket && dashboardSymbols.has(symbol)
          ? (activeClient?.getBars(symbol, '1d', { limit: 2000, asOfTime: new Date(asOfMs).toISOString() }) || [])
          : [];
        const qfqRows = cachedRows.filter(r => r.adj_type === 'qfq');
        const cachedBar = qfqRows.at(-1) || cachedRows.at(-1) || null;
        const requireQfq = qfqRows.length > 0 || (ALL_WEATHER_REQUIRED_SYMBOLS.includes(symbol) && symbol !== 'GLD.US');
        const defaultQfqOrder = isUs ? ['tencent', 'eastmoney', 'yahoo'] : ['eastmoney', 'tencent', 'yahoo'];
        const preferred = ['tencent', 'eastmoney'].includes(cachedBar?.source) ? cachedBar.source : null;
        const sourceOrder = requireQfq
          ? (preferred ? [preferred, ...defaultQfqOrder.filter(s => s !== preferred)] : defaultQfqOrder)
          : preferred
            ? [preferred, ...(['eastmoney', 'tencent', 'yahoo', 'sina'].filter(s => s !== preferred))]
            : undefined;
        const useScaledHfq = !isUs && requireQfq && (preferred === 'eastmoney' || !preferred);
        fetched[symbol] = await fetchLatestForSymbol(activeClient, symbol, snapshotBars.get(symbol), {
          offline, asOfMs,
          requiredAdjustment: requireQfq ? 'qfq' : cachedBar?.adj_type,
          sourceOrder,
          adjustment: useScaledHfq ? 'mult_qfq' : undefined,
        });
      }));
    }
    await factorTask;
    if (!offline) {
      for (const symbol of allPaperSymbols) {
        const fundItem = fundMap.get(symbol);
        if (!fundItem?.quote || !fetched[symbol]?.bars?.length) continue;
        const stitched = stitchCompletedQuoteBar(fetched[symbol].bars, symbol, fundItem.quote, Date.now());
        if (stitched.length > fetched[symbol].bars.length) {
          const market = parseSymbolMeta(symbol).market;
          const completed = normalizeDailyBars(stitched, market, { asOfMs: Date.now(), includeSuspended: true });
          const bars = completed.filter((b) => !b.suspended);
          const last = bars.at(-1);
          if (last) {
            fetched[symbol] = {
              bars,
              latestDate: last.date, sessionDate: last.date,
              price: last.close,
              observedMs: last.availableMs,
              source: `${fetched[symbol].source}+quote`,
              live: true,
              suspended: Boolean(completed.at(-1)?.suspended),
            };
          }
        }
      }
    }

    if (!offline && includeThreeBucket && ALL_WEATHER_STRATEGIES.AW_GLOBAL_TREND.symbols.every(s => fetched[s]?.bars.length)) {
      // The FX updater takes the workspace lock internally. Recoverable provider
      // failures leave the most recent official observations available to the engine.
      try { await refreshUsdCnyRates({ root, asOfMs }); }
      catch (err) { console.warn('[全天候] 更新美元兑人民币参考汇率失败:', err.message); }
    }
    return withWorkspaceWrite(() => {
      const paper = {}, changed = new Map(), markdownBoards = [];
      const resolvedScan = scanResult || loadCachedScanResult(root);
      const scanMap = new Map((resolvedScan?.items || []).map(x => [x.symbol, x]));
      let mutation;
      for (const group of ['US', 'CN']) {
        const account = JSON.parse(fs.readFileSync(getPaperAccountPath(group, root), 'utf8'));
        if (account.group !== group) throw new Error('paper_account_market_mismatch');
        const bySymbol = Object.fromEntries(POOLS[group].map(sym => {
          const prepared = fetched[sym];
          // Another process can finish an online refresh while we prepare.
          const current = readCachedItem(activeClient, sym, Date.now());
          return [sym, current && ((current.sessionDate ?? '') > (prepared.sessionDate ?? '') ||
            (current.suspended && current.sessionDate === prepared.sessionDate)) ? current : prepared];
        }));
        const reference = buildPaperQuoteReference(bySymbol);
        if (mutateAccount?.group === group) {
          mutation = mutateAccount.apply(account, reference, bySymbol);
          if (mutation?.changed !== false) changed.set(group, account);
        }
        const observed = Date.parse(reference.observedAt);
        if (doMark && Object.values(bySymbol).every(row => row.live)
            && observed > (Date.parse(account.quotes?.asOf) || 0)) {
          markState(account, { ...reference, asOf: new Date().toISOString() });
          changed.set(group, account);
        }
        const board = buildDailyBoard(group, account, bySymbol, symbolInfo, { macro, fundMap, newsMap, scanMap });
        markdownBoards.push(board);
        const { quotesPayload: _omit, ...clean } = board;
        clean.trades = (account.strategy.trades || []).slice(-30).reverse();
        clean.reviews = (account.strategy.reviews || []).slice(-10).reverse();
        paper[group] = clean;
      }
      if (resolvedScan?.items) {
        for (const hit of resolvedScan.items) {
          const board = paper[hit.group];
          const row = board?.rows.find(r => r.symbol === hit.symbol);
          hit.paperBlockedReason = board?.strategy.paused ? '纸盘暂停新买'
            : row?.swingShares > 0 ? '已有波段仓'
            : row && row.latestDate !== hit.latestDate ? '收盘日期不同，请重新扫描'
            : hit.suggestedShares === 0 ? '首笔预算不足一手'
            : row && row.status !== 'buy' && hit.verdict?.level === 'BUY_READY' ? row.advice : null;
        }
      }
      const bundle = { bundledAt: new Date().toISOString(), ...compactVisualData(visual),
        paper, macro: scanResult?.macro || macro || resolvedScan?.macro || null, scan: resolvedScan };
      maskStaleEntries(bundle);
      const threeBucket = includeThreeBucket ? readThreeBucketDashboardData({ root, dbPath }) : null;
      let allWeather = null;
      if (includeThreeBucket && fs.existsSync(dbPath)) {
        try {
          const aw = readAllWeatherDashboardData({ root, dbPath });
          if (aw?.order?.some((id) => aw.strategies?.[id]?.available)) allWeather = aw;
        } catch {
          // Minimal fixture databases without All-Weather ETFs skip silently.
        }
      }

      // All calculation and validation precede the ledger write. A derived-file failure
      // after recording a trade must not tell the caller to retry the trade.
      const committed = [];
      try {
        for (const [group, account] of changed) {
          savePaperAccount(group, account, root);
          committed.push(group);
        }
        for (const board of markdownBoards) writeDailyMarkdown(board, root);
        const synced = publishPaperBundle(root, bundle, threeBucket, allWeather);
        return { bundle, threeBucket, allWeather, synced, mutation };
      } catch (err) {
        if (!mutateAccount || !committed.includes(mutateAccount.group)) throw err;
        console.error('[Paper] Ledger committed, snapshot publication failed:', err.message);
        return { bundle, threeBucket, synced: false, mutation, publicationFailed: true };
      }
    }, root);
  } finally {
    ownedDesk?.db.close();
  }
}

// A cached document may outlive its session even when its ledger is current.
export function maskStaleEntries(bundle, asOfMs = Date.now()) {
  const dates = { US: latestCompletedSession('US', asOfMs), CN: latestCompletedSession('CN', asOfMs) };
  for (const [group, board] of Object.entries(bundle?.paper || {})) {
    for (const row of board.rows || []) {
      if (row.latestDate !== dates[group] && row.status !== 'unavailable') {
        row.status = 'unavailable';
        row.suggestedSwingShares = 0;
        row.advice = '行情或交易日历待核实，暂缓首买';
      }
    }
  }
  const scan = bundle?.scan;
  if (!scan?.items) return bundle;
  for (const item of scan.items) {
    if (item.latestDate === dates[item.group] || item.verdict?.level === 'CAUTION') continue;
    item.verdict = { ...item.verdict, level: 'CAUTION', badge: '行情待更新',
      headline: `行情截至 ${item.latestDate}，等待最新已收盘行情和交易日历。` };
  }
  scan.buyReadyCount = scan.items.filter(x => x.verdict.level === 'BUY_READY').length;
  scan.budgetReadyCount = scan.items.filter(x => x.verdict.level === 'BUY_READY' && x.suggestedShares > 0).length;
  scan.nearBuyCount = scan.items.filter(x => x.verdict.level === 'NEAR_BUY').length;
  scan.cautionCount = scan.items.filter(x => x.verdict.level === 'CAUTION').length;
  return bundle;
}

export function loadPaperBundle(root = ROOT, { checkLedger = false } = {}) {
  try {
    const file = path.join(root, 'data/bluechip_paper_bundle.json');
    if (checkLedger) {
      const published = fs.statSync(file).mtimeMs;
      if (Object.keys(POOLS).some(group => fs.statSync(getPaperAccountPath(group, root)).mtimeMs > published)) return null;
    }
    const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
    return bundle?.paper ? maskStaleEntries(bundle) : null;
  } catch {
    return null;
  }
}

async function main() {
  const args = process.argv.slice(2);
  const offline = args.includes('--offline');
  const doMark = args.includes('--mark');
  const { bundle, synced } = await refreshPaperBundle({ offline, doMark });
  for (const group of ['US', 'CN']) {
    const b = bundle.paper[group];
    console.log(`[${group}] 刷新完成：在线 ${b.liveCount}/${b.totalSymbols}，截面 ${b.latestBarDate} -> paper/daily-${group.toLowerCase()}.md`);
  }
  console.log(`Bundle 已输出：${path.relative(ROOT, path.join(ROOT, 'data/bluechip_paper_bundle.json'))} (${(fs.statSync(path.join(ROOT, 'data/bluechip_paper_bundle.json')).size / 1024).toFixed(1)} KB) | HTML 内嵌同步：${synced ? '已更新' : '等待 HTML 标记植入'}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
