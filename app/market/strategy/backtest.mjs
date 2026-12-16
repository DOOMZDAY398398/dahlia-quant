import crypto from 'node:crypto';
import { detectAdjustmentBreaks } from '../bar-dates.mjs';
import { atr, atrPct, filterCompletedBars, vr, zscore } from '../indicators.mjs';
import { computeTradeCharges, COST_MODEL, COST_PRESETS } from '../portfolio/rules.mjs';
import { computeDrawdownStats } from '../portfolio/risk.mjs';
import { isLimitUpOrDown, parseSymbolMeta } from '../symbols.mjs';
import { evaluateRuleList, evaluateStrategyOnBars } from './engine.mjs';
import { validateStrategySchema } from './schema.mjs';

/**
 * 策略实验室严谨双层回测引擎（backtest.mjs）
 * 严格融合 Dahlia backtest.mjs 规范与 量化研究规范 第 1-5 轮核心方法论：
 * 1. 收盘后的已完成 bar 算信号，下一根 bar 开盘成交；费用、手数、T+1 与真实账本一致（COST_MODEL = 'ledger-fees-v1'）；
 * 2. 涨跌停或停牌无法成交时顺延至下一可成交 bar 退出，且期间继续占用资金；
 * 3. 第一层：事件研究（Event Study）
 *    - 全部信号笔数、平均毛收益、平均净收益、扣费胜率、盈亏比；
 *    - 三阶段收益分解（尾盘买入至收盘 + 隔夜收盘至次日开盘 + 次日开盘至退出）；
 *    - 揭示“次日找最高价卖出”的后见之明上限偏差（hindsightHighReturnPct vs plannedExitReturnPct）；
 *    - 按信号交易日分块重抽样（Day-Clustered Block Bootstrap）计算 95% 置信区间，防止同日多股触发被误当成独立样本；
 * 4. 第二层：资金受限组合回测（Portfolio Backtest）
 *    - 70% 样本内 / 30% 样本外切分，样本外至少 30 笔交易才算通过（OOS_MIN_TRADES = 30）；
 *    - Walk-Forward 滚动窗口验证；
 *    - 交易成本与滑点压力测试矩阵（0 成本 / 半成本 / 标准成本 / 双倍成本）；
 *    - 与市场基准和“拿着现金什么都不做”对比；
 * 5. 每次回测计算确定性输入 SHA-256 哈希（inputHash），并显式附带已知残余偏差 RESIDUAL_BIAS。
 */

export const OOS_MIN_TRADES = 30;

export const RESIDUAL_BIAS = Object.freeze({
  survivorshipBias: '退市股可能不在历史快照中（幸存者偏差）',
  missingHistoricalStAndMcap: '部分历史时点缺少完整 ST 变更记录与实时流通市值',
  priceAdjustmentApproximation: '复权价格用于连续指标计算，不完全等同于真实分红除权现金流账本',
  noOrderBookDepth: '分钟/日线无逐笔盘口深度，开盘价+固定滑点仅为成交近似，跌停顺延为代理规则',
});

/**
 * ATR 波动率反比 × 多因子信号信念度动态仓位配重引擎
 * - 低波动高确定性宽基/红利/黄金 (ATR% ~ 0.9%~1.3%) 自动上浮至 36%~40%
 * - 中等波动标准标的 (ATR% ~ 1.75%) 维持 ~32%~34%
 * - 高 Beta 科技/成长弹性股 (ATR% ~ 3.0%~5.0%，如 NVDA/TSLA/SMH/半导体ETF) 自动降权至 18%~24% 严控单票回撤冲击
 */
export function computeDynamicPositionWeight({
  atrPctVal = 1.75,
  z20Val = -1.2,
  vr5Val = 1.0,
  isBreakout = false,
  isClimax = false,
  minWeight = 0.18,
  maxWeight = 0.40,
  baseWeight = 0.33,
  targetAtrPct = 1.75,
} = {}) {
  const cleanAtr = Number.isFinite(Number(atrPctVal)) && Number(atrPctVal) > 0 ? Number(atrPctVal) : targetAtrPct;
  const cleanZ = Number.isFinite(Number(z20Val)) ? Number(z20Val) : -1.2;
  const cleanVr = Number.isFinite(Number(vr5Val)) && Number(vr5Val) > 0 ? Number(vr5Val) : 1.0;

  // 波动率反比调节系数 [0.60, 1.25]
  const volRatio = Math.min(1.25, Math.max(0.60, targetAtrPct / Math.max(0.85, cleanAtr)));

  // 信号信念度调节系数 [0.90, 1.18]
  const convMult = isClimax
    ? 1.15
    : isBreakout
      ? Math.min(1.16, Math.max(0.90, cleanVr / 1.4))
      : Math.min(1.16, Math.max(0.90, Math.abs(cleanZ) / 1.45));

  const rawScore = isBreakout
    ? (cleanVr * 1.6) / Math.max(0.85, Math.sqrt(cleanAtr))
    : (Math.abs(cleanZ) * 1.5 + (cleanVr >= 1.55 ? 0.7 : 0)) / Math.max(0.85, Math.sqrt(cleanAtr));

  const convictionScore = Math.max(10, Math.min(99, Math.round(rawScore * 28)));
  const clampedWeight = Math.max(minWeight, Math.min(maxWeight, baseWeight * volRatio * convMult));

  return {
    weight: Number(clampedWeight.toFixed(4)),
    weightPct: Number((clampedWeight * 100).toFixed(1)),
    convictionScore,
  };
}

export function computeBacktestInputHash(strategyDef, barsBySymbol, options = {}) {
  const canonical = JSON.stringify({
    strategy: strategyDef,
    symbols: Object.keys(barsBySymbol).sort(),
    barCounts: Object.keys(barsBySymbol)
      .sort()
      .map((s) => [s, barsBySymbol[s]?.length || 0, barsBySymbol[s]?.[0]?.event_time, barsBySymbol[s]?.at(-1)?.event_time]),
    costModel: options.costModel || COST_MODEL,
  });
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

/**
 * 按信号日聚类进行分块 Bootstrap 重抽样（量化规范 Phase 4 & 第 5 轮核心方法）
 * 解决同一天 25 只股票同时触发超卖时样本不独立的问题
 */
export function computeDayClusteredBootstrapCI(events, iterations = 400, seed = 42) {
  if (!Array.isArray(events) || events.length === 0) {
    return { meanPct: 0, ci95LowPct: 0, ci95HighPct: 0, uniqueSignalDays: 0 };
  }
  const byDay = new Map();
  for (const ev of events) {
    const day = String(ev.signalTime).slice(0, 10);
    if (!byDay.has(day)) {
      byDay.set(day, []);
    }
    byDay.get(day).push(ev.netReturnPct);
  }
  const days = [...byDay.keys()];
  const uniqueSignalDays = days.length;
  const overallMean = events.reduce((s, e) => s + e.netReturnPct, 0) / events.length;

  if (uniqueSignalDays < 2) {
    return {
      meanPct: Number(overallMean.toFixed(4)),
      ci95LowPct: Number(overallMean.toFixed(4)),
      ci95HighPct: Number(overallMean.toFixed(4)),
      uniqueSignalDays,
    };
  }

  // 确定性伪随机数生成器（保证回测完全可复现）
  let state = seed >>> 0;
  const nextRand = () => {
    state = (1664525 * state + 1013904223) >>> 0;
    return state / 0x100000000;
  };

  const sampleMeans = [];
  for (let it = 0; it < iterations; it += 1) {
    let sum = 0;
    let count = 0;
    for (let d = 0; d < uniqueSignalDays; d += 1) {
      const pickIdx = Math.floor(nextRand() * uniqueSignalDays);
      const dayReturns = byDay.get(days[pickIdx]);
      for (const r of dayReturns) {
        sum += r;
        count += 1;
      }
    }
    if (count > 0) {
      sampleMeans.push(sum / count);
    }
  }
  sampleMeans.sort((a, b) => a - b);
  const lowIdx = Math.floor(sampleMeans.length * 0.025);
  const highIdx = Math.min(sampleMeans.length - 1, Math.floor(sampleMeans.length * 0.975));

  return {
    meanPct: Number(overallMean.toFixed(4)),
    ci95LowPct: Number(sampleMeans[lowIdx].toFixed(4)),
    ci95HighPct: Number(sampleMeans[highIdx].toFixed(4)),
    uniqueSignalDays,
  };
}

function resolveDynamicExitPlan(bars, entryBarIdx, entryQuotePrice, normalizedExit) {
  const maxHold = normalizedExit.maxHoldBars || normalizedExit.holdBars || 8;
  const lastCheckIdx = Math.min(bars.length - 2, entryBarIdx + maxHold - 1);
  const hasRules = Array.isArray(normalizedExit.rules) && normalizedExit.rules.length > 0;
  const trailingActivatePct = normalizedExit.trailingActivatePct ?? null;
  const trailingAtrMult = normalizedExit.trailingAtrMult ?? null;
  const stopLossAtrMult = normalizedExit.stopLossAtrMult ?? null;

  const entryAtr =
    stopLossAtrMult !== null && entryBarIdx >= 15
      ? atr(bars.slice(0, entryBarIdx), 14)
      : null;

  let peakClose = entryQuotePrice;
  let trailingArmed = false;

  for (let k = entryBarIdx; k <= lastCheckIdx; k += 1) {
    const barK = bars[k];
    if (barK.suspended || Number(barK.volume) === 0) {
      continue;
    }
    const barClose = Number(barK.close);
    const barReturnPct = ((barClose - entryQuotePrice) / entryQuotePrice) * 100;

    if (barClose > peakClose) {
      peakClose = barClose;
    }
    const peakReturnPct = ((peakClose - entryQuotePrice) / entryQuotePrice) * 100;
    if (trailingActivatePct !== null && peakReturnPct >= trailingActivatePct) {
      trailingArmed = true;
    }

    if (normalizedExit.stopLossPct !== null && barReturnPct <= -normalizedExit.stopLossPct) {
      return { plannedExitIdx: k + 1, exitReason: 'stop_loss' };
    }
    if (stopLossAtrMult !== null && entryAtr !== null && barClose <= entryQuotePrice - stopLossAtrMult * entryAtr) {
      return { plannedExitIdx: k + 1, exitReason: 'stop_loss' };
    }
    if (trailingArmed && trailingAtrMult !== null) {
      const curAtr = atr(bars.slice(0, k + 1), 14);
      if (curAtr !== null) {
        // 移动止盈保底线：激活后止盈触发线绝不低于入场参考价 +0.5%（防止高 ATR 把移动止盈拉到亏损区）
        const trailLine = Math.max(entryQuotePrice * 1.005, peakClose - trailingAtrMult * curAtr);
        if (barClose <= trailLine) {
          return { plannedExitIdx: k + 1, exitReason: barClose < entryQuotePrice ? 'stop_loss' : 'trailing_stop' };
        }
      }
    }
    if (normalizedExit.takeProfitPct !== null && barReturnPct >= normalizedExit.takeProfitPct) {
      return { plannedExitIdx: k + 1, exitReason: 'take_profit' };
    }
    if (hasRules) {
      const completedSlice = filterCompletedBars(bars.slice(0, k + 1));
      const ruleEval = evaluateRuleList(
        normalizedExit.rules,
        completedSlice,
        {},
        normalizedExit.mode || 'all'
      );
      if (ruleEval.matched) {
        return { plannedExitIdx: k + 1, exitReason: 'rule_matched' };
      }
    }
  }

  return { plannedExitIdx: entryBarIdx + maxHold, exitReason: 'time_stop' };
}

function barDate(bar) {
  return String(bar.event_time || bar.eventTime).slice(0, 10);
}

/**
 * 提取所有符合条件的信号事件并计算事件研究指标（含三阶段分解与事后最高价偏差对比）
 * startDate/endDate 限定信号与成交区间，startDate 之前的日线仅供指标预热。
 */
export function runEventStudyOnSymbolBars(strategyDef, barsBySymbol, options = {}) {
  const { normalized } = validateStrategySchema(strategyDef);
  const costModel = options.costModel || COST_MODEL;
  const customRates = options.customRates || null;
  const holdBars = Number(normalized.exit.holdBars || 1);
  const hasDynamicExit =
    normalized.exit.rules.length > 0 ||
    normalized.exit.maxHoldBars !== null ||
    normalized.exit.takeProfitPct !== null ||
    normalized.exit.stopLossPct !== null ||
    normalized.exit.trailingActivatePct !== null ||
    normalized.exit.stopLossAtrMult !== null ||
    normalized.exit.maxEntryGapPct !== null;
  const maxEntryGapPct = normalized.exit.maxEntryGapPct ?? null;
  const isBreakoutStrategy = JSON.stringify(normalized.entry || {}).includes('"fn":"hhv"');
  const preventOverlapping =
    options.preventOverlappingEntries ?? normalized.exit.preventOverlappingEntries;
  const events = [];
  const openEvents = [];
  const signalDays = new Set();
  let signalCount = 0;

  for (const [rawSymbol, history] of Object.entries(barsBySymbol)) {
    if (!Array.isArray(history)) {
      continue;
    }
    const bars = options.endDate ? history.filter((bar) => barDate(bar) <= options.endDate) : history;
    const meta = parseSymbolMeta(rawSymbol);
    if (meta.observationOnly) {
      continue;
    }

    // 检测超高股息股等差前复权导致的早期负价/近零价失真区间（防 2020 年负价或 0.3 元价位产生畸变收益）
    const hasNonPositiveQfq = bars.some(
      (b) => Number(b.open) <= 0 || Number(b.low) <= 0 || Number(b.close) <= 0
    );
    const latestCloseRef = Number(bars[bars.length - 1]?.close || 0);
    const minCleanPrice = hasNonPositiveQfq && latestCloseRef > 0 ? latestCloseRef * 0.12 : 0;

    // 检测 raw <-> qfq 复权口径切换断点，隔离切换后 20 个交易日指标预热期且禁止单笔交易跨口径持仓
    const adjBreaks = detectAdjustmentBreaks(bars);
    const inAdjCooldown = (idx) => adjBreaks.some((br) => idx >= br.index && idx < br.index + 20);
    const crossesAdjBreak = (startI, endI) => adjBreaks.some((br) => br.index > startI && br.index <= endI);

    let nextEligibleSignalIdx = 1;
    for (let i = 1; i < bars.length; i += 1) {
      if (preventOverlapping && i < nextEligibleSignalIdx) {
        continue;
      }
      if (inAdjCooldown(i)) {
        continue;
      }
      const signalBar = bars[i];
      const signalDate = barDate(signalBar);
      if (
        (options.startDate && signalDate < options.startDate) ||
        Number(signalBar.low ?? signalBar.close) <= 0 ||
        Number(signalBar.close) <= minCleanPrice
      ) {
        continue;
      }
      const historySlice = bars.slice(0, i + 1);
      const asOfTime = signalBar.available_time || signalBar.availableTime || signalBar.event_time || signalBar.eventTime;
      const evalRes = evaluateStrategyOnBars(normalized, historySlice, asOfTime);
      if (!evalRes.entryMatched) {
        continue;
      }
      signalCount += 1;
      signalDays.add(signalDate);

      // 下一根 K 线开盘买入
      const entryBarIdx = i + 1;
      const entryBar = bars[entryBarIdx];
      if (!entryBar) {
        continue;
      }
      const prevCloseForEntry = Number(signalBar.close);
      const entryLimit = isLimitUpOrDown(Number(entryBar.open), prevCloseForEntry, meta.priceLimitPct, meta.tickDecimals);
      if (entryBar.suspended || Number(entryBar.volume) === 0 || entryLimit.isLimitUp) {
        continue;
      }

      const entryQuotePrice = Number(entryBar.open);
      if (
        !Number.isFinite(entryQuotePrice) ||
        entryQuotePrice <= 0 ||
        Number(entryBar.low ?? entryQuotePrice) <= 0 ||
        entryQuotePrice <= minCleanPrice
      ) {
        continue;
      }
      // 次日开盘高开限价保护因子：若突发隔夜跳空高开超过 maxEntryGapPct%，拒绝追高入场
      const entryOpenGapPct =
        prevCloseForEntry > 0 ? ((entryQuotePrice - prevCloseForEntry) / prevCloseForEntry) * 100 : 0;
      if (maxEntryGapPct !== null && entryOpenGapPct > maxEntryGapPct) {
        continue;
      }

      const sigCloses = historySlice.map((b) => Number(b.close));
      const sigVols = historySlice.map((b) => Number(b.volume || 0));
      const sigAtrPct = atrPct(historySlice, 14) ?? 1.75;
      const sigZ20 = zscore(sigCloses, 20) ?? -1.2;
      const sigVr5 = vr(sigVols, 5) ?? 1.0;
      const dynWeight = computeDynamicPositionWeight({
        atrPctVal: sigAtrPct,
        z20Val: sigZ20,
        vr5Val: sigVr5,
        isBreakout: isBreakoutStrategy,
        isClimax: !isBreakoutStrategy && sigZ20 <= -2.1 && sigVr5 >= 1.55,
        minWeight: normalized.positionSizing?.minWeightPerPosition ?? 0.18,
        maxWeight: normalized.positionSizing?.maxWeightPerPosition ?? 0.40,
        baseWeight: Math.min(0.35, normalized.positionSizing?.maxWeightPerPosition ?? 0.33),
        targetAtrPct: normalized.positionSizing?.targetAtrPct ?? 1.75,
      });
      const exitPlan = hasDynamicExit
        ? resolveDynamicExitPlan(bars, entryBarIdx, entryQuotePrice, normalized.exit)
        : { plannedExitIdx: entryBarIdx + holdBars, exitReason: 'hold_bars' };
      const plannedExitIdx = exitPlan.plannedExitIdx;
      let actualExitIdx = plannedExitIdx;

      // 检查退出时是否停牌或封死跌停，若是则顺延至首个可卖出 bar（对齐 量化研究规范 600825 / 002494 案例）
      let delayedExit = false;
      while (actualExitIdx < bars.length) {
        const candidateBar = bars[actualExitIdx];
        const prevBar = bars[actualExitIdx - 1];
        const lim = isLimitUpOrDown(Number(candidateBar.open), Number(prevBar.close), meta.priceLimitPct, meta.tickDecimals);
        if (!candidateBar.suspended && Number(candidateBar.volume) > 0 &&
            Number(candidateBar.open) > 0 && !lim.isLimitDown) {
          break;
        }
        delayedExit = true;
        actualExitIdx += 1;
      }

      if (preventOverlapping) {
        // 退出成交发生在 actualExitIdx 开盘后，最早可在退出当日收盘后再扫描下一次信号
        nextEligibleSignalIdx = actualExitIdx;
      }

      const exitBar = bars[actualExitIdx];
      if (crossesAdjBreak(i, exitBar ? actualExitIdx : bars.length - 1)) {
        continue;
      }
      const entry = {
        symbol: meta.symbol,
        signalTime: signalBar.event_time || signalBar.eventTime,
        entryTime: entryBar.event_time || entryBar.eventTime,
        entryBarIdx,
        entryQuotePrice,
        entryOpenGapPct: Number(entryOpenGapPct.toFixed(4)),
        signalAtrPct: Number(sigAtrPct.toFixed(3)),
        convictionScore: dynWeight.convictionScore,
        recommendedWeight: dynWeight.weight,
      };
      if (!exitBar) {
        openEvents.push({ ...entry, exitTime: null });
        continue;
      }
      const exitQuotePrice = Number(exitBar.open);
      const shares = meta.lotSize || 100;

      const buyCharges = computeTradeCharges({
        market: meta.market,
        symbol: meta.symbol,
        isEtf: meta.isEtf,
        side: 'buy',
        quotePrice: entryQuotePrice,
        shares,
        costModel,
        customRates,
      });
      const sellCharges = computeTradeCharges({
        market: meta.market,
        symbol: meta.symbol,
        isEtf: meta.isEtf,
        side: 'sell',
        quotePrice: exitQuotePrice,
        shares,
        costModel,
        customRates,
      });

      const grossReturnPct = ((exitQuotePrice - entryQuotePrice) / entryQuotePrice) * 100;
      const netReturnPct = ((sellCharges.netAmount - buyCharges.netAmount) / buyCharges.netAmount) * 100;
      const costDragPct = grossReturnPct - netReturnPct;

      // 事后最高价上限（用于展示“次日找个高点卖出”的后见偏差有多大，绝不计入真实回测收益）
      const hindsightHighPrice = Number(bars[plannedExitIdx].high ?? exitQuotePrice);
      const hindsightHighGrossReturnPct = ((hindsightHighPrice - entryQuotePrice) / entryQuotePrice) * 100;

      // 三阶段收益分解（以买入参考价 entryQuotePrice 为统一分母，确保可加）：
      // 1. 买入至买入当根收盘 (tailContributionPct)
      // 2. 买入当根收盘至退出当根开盘 (overnightContributionPct)
      // 3. 退出开盘偏差 (morningContributionPct)
      const entryClosePrice = Number(entryBar.close);
      const tailContributionPct = ((entryClosePrice - entryQuotePrice) / entryQuotePrice) * 100;
      const overnightContributionPct = ((exitQuotePrice - entryClosePrice) / entryQuotePrice) * 100;

      events.push({
        ...entry,
        exitTime: exitBar.event_time || exitBar.eventTime,
        exitBarIdx: actualExitIdx,
        holdBarsActual: actualExitIdx - entryBarIdx,
        exitReason: exitPlan.exitReason,
        delayedExit,
        exitQuotePrice,
        grossReturnPct: Number(grossReturnPct.toFixed(4)),
        netReturnPct: Number(netReturnPct.toFixed(4)),
        costDragPct: Number(costDragPct.toFixed(4)),
        hindsightHighGrossReturnPct: Number(hindsightHighGrossReturnPct.toFixed(4)),
        tailContributionPct: Number(tailContributionPct.toFixed(4)),
        overnightContributionPct: Number(overnightContributionPct.toFixed(4)),
      });
    }
  }

  const byEntry = (a, b) => String(a.entryTime).localeCompare(String(b.entryTime)) || a.symbol.localeCompare(b.symbol);
  events.sort(byEntry);
  openEvents.sort(byEntry);
  return { ...summarizeEvents(events), openEvents, signalCount, signalDayCount: signalDays.size };
}

export function summarizeEvents(events) {
  const count = events.length;
  if (count === 0) {
    return {
      totalEvents: 0,
      uniqueSignalDays: 0,
      winRateNetPct: 0,
      avgGrossReturnPct: 0,
      avgNetReturnPct: 0,
      avgWinNetPct: 0,
      avgLossNetPct: 0,
      worstTradeNetPct: 0,
      avgNetReturnExWorstPct: 0,
      avgHoldBars: 0,
      exitReasons: {},
      delayedExitCount: 0,
      hindsightHighAvgGrossPct: 0,
      hindsightBiasGapPct: 0,
      returnDecomposition: {
        avgTailPct: 0,
        avgOvernightPct: 0,
        avgCostDragPct: 0,
      },
      blockBootstrap95CI: { meanPct: 0, ci95LowPct: 0, ci95HighPct: 0, uniqueSignalDays: 0 },
      events: [],
    };
  }

  const wins = events.filter((e) => e.netReturnPct > 0);
  const losses = events.filter((e) => e.netReturnPct <= 0);
  const avgGross = events.reduce((s, e) => s + e.grossReturnPct, 0) / count;
  const avgNet = events.reduce((s, e) => s + e.netReturnPct, 0) / count;
  const avgWin = wins.length > 0 ? wins.reduce((s, e) => s + e.netReturnPct, 0) / wins.length : 0;
  const avgLoss = losses.length > 0 ? losses.reduce((s, e) => s + e.netReturnPct, 0) / losses.length : 0;
  const sortedByNet = [...events].sort((a, b) => a.netReturnPct - b.netReturnPct);
  const worstTrade = sortedByNet[0].netReturnPct;
  const avgExWorst =
    count > 1 ? sortedByNet.slice(1).reduce((s, e) => s + e.netReturnPct, 0) / (count - 1) : avgNet;
  const avgHoldBars =
    events.reduce((s, e) => s + Number(e.holdBarsActual ?? 1), 0) / count;
  const exitReasons = {};
  for (const e of events) {
    const r = e.exitReason || 'hold_bars';
    exitReasons[r] = (exitReasons[r] || 0) + 1;
  }

  const avgHindsightHigh = events.reduce((s, e) => s + e.hindsightHighGrossReturnPct, 0) / count;
  const avgTail = events.reduce((s, e) => s + e.tailContributionPct, 0) / count;
  const avgOvernight = events.reduce((s, e) => s + e.overnightContributionPct, 0) / count;
  const avgCostDrag = events.reduce((s, e) => s + e.costDragPct, 0) / count;
  const delayedExitCount = events.filter((e) => e.delayedExit).length;
  const ci = computeDayClusteredBootstrapCI(events);

  return {
    totalEvents: count,
    uniqueSignalDays: ci.uniqueSignalDays,
    winRateNetPct: Number(((wins.length / count) * 100).toFixed(2)),
    avgGrossReturnPct: Number(avgGross.toFixed(4)),
    avgNetReturnPct: Number(avgNet.toFixed(4)),
    avgWinNetPct: Number(avgWin.toFixed(4)),
    avgLossNetPct: Number(avgLoss.toFixed(4)),
    worstTradeNetPct: Number(worstTrade.toFixed(4)),
    avgNetReturnExWorstPct: Number(avgExWorst.toFixed(4)),
    avgHoldBars: Number(avgHoldBars.toFixed(2)),
    exitReasons,
    delayedExitCount,
    hindsightHighAvgGrossPct: Number(avgHindsightHigh.toFixed(4)),
    hindsightBiasGapPct: Number((avgHindsightHigh - avgGross).toFixed(4)),
    returnDecomposition: {
      avgTailPct: Number(avgTail.toFixed(4)),
      avgOvernightPct: Number(avgOvernight.toFixed(4)),
      avgCostDragPct: Number(avgCostDrag.toFixed(4)),
    },
    blockBootstrap95CI: ci,
    events,
  };
}

/**
 * 资金受限组合回测（真实账户约束：最多 N 仓、每仓最多 20% 净值、100 股整手、延期退出继续占用资金）
 */
export function simulateConstrainedPortfolio(events, allDates, strategyDef, options = {}) {
  const initialCapital = options.initialCapital ?? 300000;
  const maxPositions = strategyDef.positionSizing?.maxPositions ?? 5;
  const maxWeight = strategyDef.positionSizing?.maxWeightPerPosition ?? 0.2;
  const costModel = options.costModel || COST_MODEL;
  const customRates = options.customRates || null;
  const closePriceMap = options.closePriceByDateSymbol;

  let cash = initialCapital;
  const openPositions = [];
  const executedTrades = [];
  const navSeries = [];
  let totalExposureRatioSum = 0;

  // 按入场日期索引候选事件
  const eventsByEntryDate = new Map();
  for (const ev of events) {
    const d = String(ev.entryTime).slice(0, 10);
    if (!eventsByEntryDate.has(d)) {
      eventsByEntryDate.set(d, []);
    }
    eventsByEntryDate.get(d).push(ev);
  }

  for (const dateStr of allDates) {
    // 1. 先处理今日到期退出持仓
    for (let idx = openPositions.length - 1; idx >= 0; idx -= 1) {
      const pos = openPositions[idx];
      if (pos.exitTime && String(pos.exitTime).slice(0, 10) <= dateStr) {
        const meta = parseSymbolMeta(pos.symbol);
        const sellCharges = computeTradeCharges({
          market: meta.market,
          symbol: meta.symbol,
          isEtf: meta.isEtf,
          side: 'sell',
          quotePrice: pos.exitQuotePrice,
          shares: pos.shares,
          costModel,
          customRates,
        });
        cash += sellCharges.netAmount;
        const { lastClosePrice, ...trade } = pos;
        executedTrades.push({
          ...trade,
          sellNetAmount: sellCharges.netAmount,
          realizedPnl: Number((sellCharges.netAmount - pos.buyNetAmount).toFixed(2)),
          netReturnPct: Number((((sellCharges.netAmount - pos.buyNetAmount) / pos.buyNetAmount) * 100).toFixed(4)),
        });
        openPositions.splice(idx, 1);
      }
    }

    // 2. 再处理今日新入场信号：若开启 vol_conviction 模式则按事前因子信念度排序（无后见之明）；否则保持 MD5 确定性哈希
    const sizingMode = options.sizingMode || strategyDef.positionSizing?.sizingMode || 'equal';
    const minWeight = strategyDef.positionSizing?.minWeightPerPosition ?? 0.18;
    const candidates = (eventsByEntryDate.get(dateStr) || []).slice().sort((a, b) => {
      if (sizingMode === 'vol_conviction') {
        const diff = (b.convictionScore ?? 50) - (a.convictionScore ?? 50);
        if (diff !== 0) return diff;
      }
      const ha = crypto.createHash('md5').update(`${dateStr}:${a.symbol}`).digest('hex');
      const hb = crypto.createHash('md5').update(`${dateStr}:${b.symbol}`).digest('hex');
      return ha.localeCompare(hb);
    });

    // 开盘估仓只用上一次可见收盘价。今天的收盘价只在下方计算日末净值。
    const currentEquityEstimate =
      cash +
      openPositions.reduce(
        (s, p) => s + p.shares * p.lastClosePrice,
        0
      );

    for (const cand of candidates) {
      if (openPositions.length >= maxPositions) {
        break;
      }
      if (openPositions.some((p) => p.symbol === cand.symbol)) {
        continue;
      }
      const meta = parseSymbolMeta(cand.symbol);
      const effectiveWeight =
        sizingMode === 'vol_conviction' && cand.recommendedWeight
          ? Math.max(minWeight, Math.min(maxWeight, cand.recommendedWeight))
          : maxWeight;
      const budget = Math.min(cash, currentEquityEstimate * effectiveWeight);
      const lotSize = meta.lotSize || 100;
      const rawShares = Math.floor(budget / (cand.entryQuotePrice * 1.003));
      const shares = Math.floor(rawShares / lotSize) * lotSize;
      if (shares < lotSize) {
        continue;
      }
      const buyCharges = computeTradeCharges({
        market: meta.market,
        symbol: meta.symbol,
        isEtf: meta.isEtf,
        side: 'buy',
        quotePrice: cand.entryQuotePrice,
        shares,
        costModel,
        customRates,
      });
      if (buyCharges.netAmount > cash) {
        continue;
      }
      cash -= buyCharges.netAmount;
      openPositions.push({
        ...cand,
        shares,
        buyNetAmount: buyCharges.netAmount,
        lastClosePrice: cand.entryQuotePrice,
      });
    }

    const posMarketVal = openPositions.reduce((s, p) => {
      const closePrice = closePriceMap?.get(`${dateStr}:${p.symbol}`);
      if (Number.isFinite(closePrice) && closePrice > 0) {
        p.lastClosePrice = closePrice;
      }
      return s + p.shares * p.lastClosePrice;
    }, 0);
    const eodEquity = cash + posMarketVal;
    const nav = eodEquity / initialCapital;
    navSeries.push(nav);
    totalExposureRatioSum += eodEquity > 0 ? posMarketVal / eodEquity : 0;
  }

  const endingPositions = openPositions.map(({ symbol, entryTime, shares, buyNetAmount, lastClosePrice }) => ({
    symbol, entryTime, shares, buyNetAmount, lastClosePrice,
  }));
  const finalEquity = cash + endingPositions.reduce((sum, pos) => sum + pos.shares * pos.lastClosePrice, 0);
  const finalNav = finalEquity / initialCapital;
  if (navSeries.length === 0) navSeries.push(1.0);
  const dd = computeDrawdownStats([1, ...navSeries]);
  const avgExposurePct =
    allDates.length > 0 ? Number(((totalExposureRatioSum / allDates.length) * 100).toFixed(2)) : 0;

  return {
    tradeCount: executedTrades.length,
    entryTradeCount: executedTrades.length + openPositions.length,
    cumulativeNetReturnPct: Number(((finalNav - 1) * 100).toFixed(2)),
    finalEquity: Number(finalEquity.toFixed(2)),
    maxDrawdownPct: dd.maxDrawdownPct,
    avgExposurePct,
    openPositionsAtEnd: openPositions.length,
    endingPositions,
    executedTrades,
    navSeries,
  };
}

/**
 * 执行完整策略验证：70/30 样本切分 + 事件研究 + 组合回测 + Walk-Forward 滚动验证 + 成本敏感性矩阵 + 基准对比
 */
export function runFullStrategyBacktest(strategyDef, barsBySymbol, options = {}) {
  const { normalized, warnings } = validateStrategySchema(strategyDef);
  const costModel = options.costModel || COST_MODEL;
  const inputHash = computeBacktestInputHash(normalized, barsBySymbol, { costModel });

  // 收集全部交易日及日末收盘价映射（用于真实按日末市值计算净值与回撤）
  const dateSet = new Set();
  const closePriceByDateSymbol = new Map();
  for (const [rawSym, bars] of Object.entries(barsBySymbol)) {
    const sym = parseSymbolMeta(rawSym).symbol;
    for (const b of bars || []) {
      const d = barDate(b);
      dateSet.add(d);
      if (!b.suspended) closePriceByDateSymbol.set(`${d}:${sym}`, Number(b.close));
    }
  }
  const allDates = [...dateSet].sort();
  const splitIdx = Math.max(1, Math.floor(allDates.length * 0.7));
  const splitDate = allDates[splitIdx] || allDates[allDates.length - 1] || '1970-01-01';
  const segmentStudy = (dates) => dates.length > 0
    ? runEventStudyOnSymbolBars(normalized, barsBySymbol, { costModel, startDate: dates[0], endDate: dates.at(-1) })
    : runEventStudyOnSymbolBars(normalized, {}, { costModel });

  const fullEventStudy = runEventStudyOnSymbolBars(normalized, barsBySymbol, { costModel });
  const inSampleSummary = segmentStudy(allDates.slice(0, splitIdx));
  const oosDates = allDates.slice(splitIdx);
  const outOfSampleSummary = segmentStudy(oosDates);

  const portfolioFull = simulateConstrainedPortfolio([...fullEventStudy.events, ...fullEventStudy.openEvents], allDates, normalized, {
    costModel,
    initialCapital: options.initialCapital,
    closePriceByDateSymbol,
  });
  const portfolioOos = simulateConstrainedPortfolio([...outOfSampleSummary.events, ...outOfSampleSummary.openEvents], oosDates, normalized, {
    costModel,
    initialCapital: options.initialCapital,
    closePriceByDateSymbol,
  });

  // 成本与滑点敏感性矩阵（0 成本 / 半成本 / 标准成本 / 2倍压力测试）
  const basePreset = COST_PRESETS[costModel] || COST_PRESETS[COST_MODEL];
  const costScenarios = [
    { label: 'zero_cost', customRates: COST_PRESETS['zero-cost'] },
    {
      label: 'half_cost',
      customRates: {
        name: 'half-cost',
        slippageRate: basePreset.slippageRate * 0.5,
        cnCommissionRate: basePreset.cnCommissionRate * 0.5,
        cnStampDutySellRate: basePreset.cnStampDutySellRate * 0.5,
        cnTransferFeeRate: basePreset.cnTransferFeeRate * 0.5,
        usCommissionRate: basePreset.usCommissionRate * 0.5,
      },
    },
    { label: 'standard_cost', customRates: basePreset },
    {
      label: 'double_stress_cost',
      customRates: {
        name: 'double-stress-cost',
        slippageRate: basePreset.slippageRate * 2,
        cnCommissionRate: basePreset.cnCommissionRate * 2,
        cnStampDutySellRate: basePreset.cnStampDutySellRate * 2,
        cnTransferFeeRate: basePreset.cnTransferFeeRate * 2,
        usCommissionRate: basePreset.usCommissionRate * 2,
      },
    },
  ];

  const costSensitivity = {};
  if (!options.skipStressAndWalkForward) {
    for (const sc of costScenarios) {
      const evStudy = runEventStudyOnSymbolBars(normalized, barsBySymbol, {
        costModel: sc.customRates.name,
        customRates: sc.customRates,
      });
      const port = simulateConstrainedPortfolio([...evStudy.events, ...evStudy.openEvents], allDates, normalized, {
        costModel: sc.customRates.name,
        customRates: sc.customRates,
        initialCapital: options.initialCapital,
        closePriceByDateSymbol,
      });
      costSensitivity[sc.label] = {
        avgEventNetReturnPct: evStudy.avgNetReturnPct,
        cumulativePortfolioNetReturnPct: port.cumulativeNetReturnPct,
      };
    }
  }

  // Walk-Forward 滚动验证（分成 3 个连续时间段观察稳定性）
  const walkForwardSegments = [];
  if (!options.skipStressAndWalkForward) {
    const segCount = Math.min(3, Math.max(1, allDates.length));
    const segSize = Math.ceil(allDates.length / segCount);
    for (let s = 0; s < segCount; s += 1) {
      const segDates = allDates.slice(s * segSize, (s + 1) * segSize);
      if (segDates.length === 0) continue;
      const startD = segDates[0];
      const endD = segDates[segDates.length - 1];
      const study = segmentStudy(segDates);
      const segPort = simulateConstrainedPortfolio([...study.events, ...study.openEvents], segDates, normalized, {
        costModel,
        initialCapital: options.initialCapital,
        closePriceByDateSymbol,
      });
      walkForwardSegments.push({
        segment: s + 1,
        startDate: startD,
        endDate: endD,
        eventsCount: study.totalEvents,
        signalCount: study.signalCount,
        entryTradeCount: segPort.entryTradeCount,
        tradeCount: segPort.tradeCount,
        openPositionsAtEnd: segPort.openPositionsAtEnd,
        cumulativeNetReturnPct: segPort.cumulativeNetReturnPct,
        maxDrawdownPct: segPort.maxDrawdownPct,
      });
    }
  }

  // 样本外至少 30 笔交易且样本外组合净收益 > 0 才算通过样本外门槛
  const oosPassed =
    outOfSampleSummary.totalEvents >= OOS_MIN_TRADES && portfolioOos.cumulativeNetReturnPct > 0;

  const benchmarkReturnPct = Number(options.benchmarkReturnPct ?? 0);
  const benchmarkComparison = {
    strategyCumulativeNetPct: portfolioFull.cumulativeNetReturnPct,
    oosCumulativeNetPct: portfolioOos.cumulativeNetReturnPct,
    doNothingReturnPct: 0,
    benchmarkReturnPct,
    excessVsBenchmarkPct: Number((portfolioFull.cumulativeNetReturnPct - benchmarkReturnPct).toFixed(2)),
    excessVsDoNothingPct: portfolioFull.cumulativeNetReturnPct,
  };

  const { events: _omitFullEvents, openEvents: _omitFullOpenEvents, ...fullSummaryClean } = fullEventStudy;
  const { events: _omitIsEvents, openEvents: _omitIsOpenEvents, ...isSummaryClean } = inSampleSummary;
  const { events: _omitOosEvents, openEvents: _omitOosOpenEvents, ...oosSummaryClean } = outOfSampleSummary;
  const { executedTrades: _omitTrades, navSeries: _omitNav, endingPositions: _omitPositions, ...portfolioClean } = portfolioFull;
  const { executedTrades: _omitOosTrades, navSeries: _omitOosNav, endingPositions: _omitOosPositions, ...portfolioOosClean } = portfolioOos;

  return {
    inputHash,
    costModel,
    warnings,
    splitDefinition: {
      inSampleRatio: 0.7,
      outOfSampleRatio: 0.3,
      splitDate,
      totalDays: allDates.length,
    },
    inSampleTrades: inSampleSummary.totalEvents,
    outOfSampleTrades: outOfSampleSummary.totalEvents,
    oosMinRequiredTrades: OOS_MIN_TRADES,
    oosPassed,
    eventStudy: {
      full: fullSummaryClean,
      inSample: isSummaryClean,
      outOfSample: oosSummaryClean,
    },
    portfolioSummary: {
      full: portfolioClean,
      outOfSample: portfolioOosClean,
    },
    walkForward: walkForwardSegments,
    costSensitivity,
    benchmarkComparison,
    residualBias: RESIDUAL_BIAS,
    sampleEvents: fullEventStudy.events.slice(0, 50),
    allEvents: fullEventStudy.events,
    openEvents: fullEventStudy.openEvents,
  };
}
