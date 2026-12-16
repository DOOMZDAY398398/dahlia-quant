import { filterCompletedBars } from '../indicators.mjs';
import { runRdAgentEvolutionLoop } from '../rdagent/loop.mjs';
import { computeDynamicPositionWeight } from '../strategy/backtest.mjs';
import { evaluateOperandOnBars, evaluateStrategyOnBars } from '../strategy/engine.mjs';
import {
  PRESET_STRATEGIES,
  resolveOptimalStrategyForSymbol,
  VERIFIED_QUANT_POOLS,
} from '../strategy/schema.mjs';
import { parseSymbolMeta } from '../symbols.mjs';

/**
 * TradingAgents 黄金三角投委会（Zero-API 本地确定性规则 + DeepSeek API 双模驱动）
 *
 * 已修复审计发现的 3 项关键问题：
 * 1. 修正 takeProfitPct / stopLossPct 百分数单位换算（schema 中 4.5 代表 4.5%，10.0 代表 10.0%）；
 * 2. 兼容 deepseek-reasoner (R1)：对 reasoner 模型不传 temperature 与 response_format，支持从文本安全提取 JSON 并保留 reasoningContent；
 * 3. computeGoldenTriangleSnapshot 先执行 filterCompletedBars(bars, asOfTimeIso) 严防未来函数泄漏，
 *    且将 AVOID_BEAR_SHALLOW_DIP 硬风控否决优先级置于 WAIT_RIGHT_TURN 之前。
 */

const LEVERAGED_ETFS_BLACKLIST = new Set([
  'SNXX.US',
  'SNDQ.US',
  'SOXS.US',
  'SOXL.US',
  'TSLL.US',
  'NVDL.US',
  'AAPU.US',
  'UDOW.US',
  'TQQQ.US',
  'SQQQ.US',
]);

const FALSIFIED_MEAN_REVERSION_SET = new Set(VERIFIED_QUANT_POOLS.falsifiedBlacklist);

/**
 * 将 schema.mjs 中的百分比数值（如 4.5 表示 4.5%，或兼容传入 0.045 小数）统一换算为 { pctPoints, ratio }
 */
export function normalizePctConfig(rawVal, defaultPctPoints) {
  if (rawVal === undefined || rawVal === null || !Number.isFinite(Number(rawVal))) {
    return {
      pctPoints: defaultPctPoints,
      ratio: defaultPctPoints / 100,
    };
  }
  const num = Math.abs(Number(rawVal));
  // schema.mjs 约定 takeProfitPct/stopLossPct 为百分数（如 3.8, 4.5, 10.0, 12.0）；若小于 0.5 视作小数比例兼容
  const pctPoints = num < 0.5 ? num * 100 : num;
  return {
    pctPoints: Number(pctPoints.toFixed(4)),
    ratio: Number((pctPoints / 100).toFixed(6)),
  };
}

function extractExitZThreshold(strategyDef, fallback = 0.15) {
  const rules = strategyDef?.exit?.rules || [];
  for (const r of rules) {
    if (r?.left?.fn === 'zscore' && typeof r.right === 'number') return r.right;
    if (Array.isArray(r?.all)) {
      const hit = r.all.find((sub) => sub?.left?.fn === 'zscore' && typeof sub.right === 'number');
      if (hit) return hit.right;
    }
    if (Array.isArray(r?.any)) {
      const hit = r.any.find((sub) => sub?.left?.fn === 'zscore' && typeof sub.right === 'number');
      if (hit) return hit.right;
    }
  }
  return fallback;
}

export function computeGoldenTriangleSnapshot(
  symbol,
  bars,
  strategyDef = PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME,
  asOfTimeIso
) {
  const meta = parseSymbolMeta(symbol);
  const completedBars = filterCompletedBars(bars, asOfTimeIso);
  const evalRes = evaluateStrategyOnBars(strategyDef, completedBars, asOfTimeIso);

  const close = evaluateOperandOnBars({ fn: 'close' }, completedBars);
  const z20 = evaluateOperandOnBars({ fn: 'zscore', period: 20 }, completedBars);
  const prevZ20 = evaluateOperandOnBars({ fn: 'zscore', period: 20, lag: 1 }, completedBars);
  const rsi14 = evaluateOperandOnBars({ fn: 'rsi', period: 14 }, completedBars);
  const prevRsi14 = evaluateOperandOnBars({ fn: 'rsi', period: 14, lag: 1 }, completedBars);
  const deltaRsi2 = evaluateOperandOnBars({ fn: 'delta_rsi', period: 14, deltaLag: 2 }, completedBars);
  const deltaRsi3 = evaluateOperandOnBars({ fn: 'delta_rsi', period: 14, deltaLag: 3 }, completedBars);
  const ret1d = evaluateOperandOnBars({ fn: 'ret', period: 1 }, completedBars);
  const ma20 = evaluateOperandOnBars({ fn: 'ma', period: 20 }, completedBars);
  const ma20Slope = evaluateOperandOnBars({ fn: 'ma_slope', period: 20 }, completedBars);
  const ma60 = evaluateOperandOnBars({ fn: 'ma', period: 60 }, completedBars);
  const ma120 = evaluateOperandOnBars({ fn: 'ma', period: 120 }, completedBars);
  const ma120Slope = evaluateOperandOnBars({ fn: 'ma_slope', period: 120 }, completedBars);
  const ma200 = evaluateOperandOnBars({ fn: 'ma', period: 200 }, completedBars);
  const ma200Slope = evaluateOperandOnBars({ fn: 'ma_slope', period: 200 }, completedBars);
  const atr14 = evaluateOperandOnBars({ fn: 'atr', period: 14 }, completedBars);
  const atrPct14 = evaluateOperandOnBars({ fn: 'atr_pct', period: 14 }, completedBars);
  const ibsVal = evaluateOperandOnBars({ fn: 'ibs' }, completedBars);
  const bodyRet1d = evaluateOperandOnBars({ fn: 'body_ret' }, completedBars);
  const gapRet1d = evaluateOperandOnBars({ fn: 'gap_ret' }, completedBars);
  const hhv20Prev = evaluateOperandOnBars({ fn: 'hhv', period: 20, lag: 1 }, completedBars);
  const vr5 = evaluateOperandOnBars({ fn: 'vr', period: 5 }, completedBars);

  const aboveMa120 = close !== null && ma120 !== null ? close > ma120 : false;
  const ma120Rising = ma120Slope !== null ? ma120Slope > 0 : false;

  const entryJson = JSON.stringify(strategyDef?.entry || {});
  const usesDeltaRsi2 = entryJson.includes('"deltaLag":2');
  const usesZeroRetTurn = entryJson.includes('"fn":"ret","timeframe":"1d","period":1},"right":0}');
  const turnUpConfirmed = usesDeltaRsi2
    ? (deltaRsi2 !== null && deltaRsi2 > 0) || (ret1d !== null && ret1d > 0)
    : usesZeroRetTurn
      ? (deltaRsi3 !== null && deltaRsi3 > 0) || (ret1d !== null && ret1d > 0)
      : (deltaRsi3 !== null && deltaRsi3 > 0) || (ret1d !== null && ret1d > 0.002);
  const isBreakoutStrategy = entryJson.includes('"fn":"hhv"');
  const hasLagMemory = !isBreakoutStrategy && entryJson.includes('"lag":1');
  const hasClimaxSpring =
    !isBreakoutStrategy && entryJson.includes('"period":200') && entryJson.includes('"fn":"vr"');
  const climaxSpringTriggered =
    hasClimaxSpring &&
    ((ma200Slope !== null && ma200Slope > 0) || (close !== null && ma200 !== null && close > ma200)) &&
    z20 !== null &&
    z20 <= -2.1 &&
    rsi14 !== null &&
    rsi14 <= 28 &&
    vr5 !== null &&
    vr5 >= 1.55;
  const usesMa120Slope = entryJson.includes('"fn":"ma_slope"') && entryJson.includes('"period":120');
  const requiresBothMa120AndSlope =
    usesMa120Slope && !entryJson.includes('{"any":[{"op":"gt","left":{"fn":"close"');
  const hasUnderwaterPanicChannel = entryJson.includes('"right":-2');
  const bullTrendMatched = isBreakoutStrategy
    ? close !== null && ma60 !== null && ma20 !== null && ma20Slope !== null
      ? close > ma60 && ma20 > ma60 && ma20Slope > 0
      : false
    : requiresBothMa120AndSlope
      ? aboveMa120 && ma120Rising
      : usesMa120Slope
        ? aboveMa120 || ma120Rising
        : aboveMa120;

  const lagPanicMemoryMatched =
    hasLagMemory &&
    prevZ20 !== null &&
    prevZ20 <= -2.0 &&
    prevRsi14 !== null &&
    prevRsi14 <= 30 &&
    ret1d !== null &&
    ret1d > 0.002 &&
    z20 !== null &&
    z20 <= -0.4;

  const lagBullMemoryMatched =
    hasLagMemory &&
    bullTrendMatched &&
    prevZ20 !== null &&
    prevZ20 <= -1.1 &&
    ret1d !== null &&
    ret1d > 0.002 &&
    z20 !== null &&
    z20 <= -0.4;

  let regime = isBreakoutStrategy ? 'SUB_MA60_TREND_OFF' : 'SUB_MA120_BEAR_OR_CHOP';
  if (bullTrendMatched) {
    regime = 'BULL_TREND_REGIME';
  } else if (
    !isBreakoutStrategy &&
    (climaxSpringTriggered ||
      (hasUnderwaterPanicChannel &&
        ((z20 !== null && z20 <= -2.0 && rsi14 !== null && rsi14 <= 30) || lagPanicMemoryMatched)))
  ) {
    regime = 'BEAR_EXTREME_CAPITULATION';
  }

  return {
    symbol: meta.symbol,
    market: meta.market,
    barCount: evalRes.completedBarCount,
    lastBar: evalRes.lastCompletedBar,
    close: close !== null ? Number(close.toFixed(4)) : null,
    z20: z20 !== null ? Number(z20.toFixed(3)) : null,
    prevZ20: prevZ20 !== null ? Number(prevZ20.toFixed(3)) : null,
    rsi14: rsi14 !== null ? Number(rsi14.toFixed(2)) : null,
    prevRsi14: prevRsi14 !== null ? Number(prevRsi14.toFixed(2)) : null,
    deltaRsi3: deltaRsi3 !== null ? Number(deltaRsi3.toFixed(2)) : null,
    ret1dPct: ret1d !== null ? Number((ret1d * 100).toFixed(2)) : null,
    bodyRetPct: bodyRet1d !== null ? Number((bodyRet1d * 100).toFixed(2)) : null,
    gapRetPct: gapRet1d !== null ? Number((gapRet1d * 100).toFixed(2)) : null,
    ibs: ibsVal !== null ? Number(ibsVal.toFixed(3)) : null,
    ma20: ma20 !== null ? Number(ma20.toFixed(4)) : null,
    ma20Slope: ma20Slope !== null ? Number(ma20Slope.toFixed(6)) : null,
    ma60: ma60 !== null ? Number(ma60.toFixed(4)) : null,
    ma120: ma120 !== null ? Number(ma120.toFixed(4)) : null,
    ma120Slope: ma120Slope !== null ? Number(ma120Slope.toFixed(6)) : null,
    ma200: ma200 !== null ? Number(ma200.toFixed(4)) : null,
    ma200Slope: ma200Slope !== null ? Number(ma200Slope.toFixed(6)) : null,
    atr14: atr14 !== null ? Number(atr14.toFixed(4)) : null,
    atrPct14: atrPct14 !== null ? Number(atrPct14.toFixed(3)) : null,
    hhv20Prev: hhv20Prev !== null ? Number(hhv20Prev.toFixed(4)) : null,
    vr5: vr5 !== null ? Number(vr5.toFixed(2)) : null,
    aboveMa120,
    ma120Rising,
    turnUpConfirmed,
    isBreakoutStrategy,
    hasLagMemory,
    hasClimaxSpring,
    climaxSpringTriggered,
    lagMemoryTriggered: lagBullMemoryMatched || lagPanicMemoryMatched,
    regime,
    entryMatched: evalRes.entryMatched,
    exitMatched: evalRes.exitMatched,
  };
}

export function runDeterministicCommitteeDebate(
  snapshot,
  strategyDef = PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME
) {
  const isLeveraged = LEVERAGED_ETFS_BLACKLIST.has(snapshot.symbol);
  const isFalsifiedPool = FALSIFIED_MEAN_REVERSION_SET.has(snapshot.symbol);
  const entryJson = JSON.stringify(strategyDef?.entry || {});
  const isBreakout = Boolean(snapshot.isBreakoutStrategy || entryJson.includes('"fn":"hhv"'));
  const z = snapshot.z20 ?? 0;
  const prevZ = snapshot.prevZ20 ?? null;
  const rsiVal = snapshot.rsi14 ?? 50;
  const dRsi = snapshot.deltaRsi3 ?? 0;
  const vr5Val = snapshot.vr5 ?? null;
  const hhv20Prev = snapshot.hhv20Prev ?? null;

  const tpCfg = normalizePctConfig(strategyDef.exit?.takeProfitPct, isBreakout ? 18.0 : 4.5);
  const slCfg = normalizePctConfig(strategyDef.exit?.stopLossPct, isBreakout ? 7.5 : 10.0);
  const maxHoldBars = Number(strategyDef.exit?.maxHoldBars || (isBreakout ? 25 : 14));
  const exitZThreshold = extractExitZThreshold(strategyDef, isBreakout ? -0.5 : 0.15);
  const trailingActivatePct = strategyDef.exit?.trailingActivatePct ?? null;
  const trailingAtrMult = strategyDef.exit?.trailingAtrMult ?? null;
  const maxEntryGapPct = strategyDef.exit?.maxEntryGapPct ?? null;
  const trailingDesc =
    trailingActivatePct && trailingAtrMult
      ? ` / 移动锁盈 +${trailingActivatePct}% 启动 (${trailingAtrMult}×ATR)`
      : '';
  const gapLimitDesc = maxEntryGapPct ? ` / 开盘高开超 +${maxEntryGapPct}% 限价弃追` : '';

  const sizingMode = strategyDef.positionSizing?.sizingMode || 'equal';
  const stratMaxWeight = strategyDef.positionSizing?.maxWeightPerPosition ?? 0.33;
  const dynWeightRaw = computeDynamicPositionWeight({
    atrPctVal: snapshot.atrPct14 ?? 1.75,
    z20Val: z,
    vr5Val: vr5Val ?? 1.0,
    isBreakout,
    isClimax: Boolean(snapshot.climaxSpringTriggered),
    minWeight: strategyDef.positionSizing?.minWeightPerPosition ?? 0.18,
    maxWeight: stratMaxWeight,
    baseWeight: Math.min(0.33, stratMaxWeight),
    targetAtrPct: strategyDef.positionSizing?.targetAtrPct ?? 1.75,
  });
  const dynWeight = sizingMode === 'equal'
    ? {
        ...dynWeightRaw,
        weight: Number(stratMaxWeight.toFixed(4)),
        weightPct: Number((stratMaxWeight * 100).toFixed(1)),
      }
    : dynWeightRaw;

  const stopPrice =
    snapshot.close !== null ? Number((snapshot.close * (1 - slCfg.ratio)).toFixed(3)) : null;
  const takeProfitPrice =
    snapshot.close !== null ? Number((snapshot.close * (1 + tpCfg.ratio)).toFixed(3)) : null;
  const entryLimitCeiling =
    snapshot.close !== null && maxEntryGapPct
      ? Number((snapshot.close * (1 + maxEntryGapPct / 100)).toFixed(3))
      : null;

  // === 分支 A：纯右侧趋势突破引擎 (R1) 投委会辩论 ===
  if (isBreakout) {
    const nearBreakout =
      snapshot.regime === 'BULL_TREND_REGIME' &&
      snapshot.close !== null &&
      hhv20Prev !== null &&
      snapshot.close >= hhv20Prev * 0.965 &&
      snapshot.close <= hhv20Prev;

    const regimeAgent = {
      role: 'RegimeAnalyst',
      title: '趋势结构状态官',
      regime: snapshot.regime,
      stance: snapshot.regime === 'BULL_TREND_REGIME' ? 'bullish' : 'defensive',
      summary:
        snapshot.regime === 'BULL_TREND_REGIME'
          ? `多头排列成立：收盘价 (${snapshot.close}) > MA60 (${snapshot.ma60}) 且 MA20 (${snapshot.ma20}) > MA60 且 MA20 斜率向上，处于右侧主升浪可突破区。`
          : `趋势尚未多头排列（收盘价 ${snapshot.close}，MA20 ${snapshot.ma20}，MA60 ${snapshot.ma60}），高 Beta 资产在非多头阶段严禁盲目抄底或抢跑。`,
    };

    const quantAgent = {
      role: 'LeftToRightQuant',
      title: '右侧放量突破信号官',
      entryMatched: snapshot.entryMatched,
      exitMatched: snapshot.exitMatched,
      turnUpConfirmed: snapshot.turnUpConfirmed,
      summary: snapshot.entryMatched
        ? `右侧放量突破已触发：收盘价 (${snapshot.close}) 站上 20 日前高 (${hhv20Prev})，5 日量比 VR5=${vr5Val} >= 1.25，RSI14=${rsiVal} 处于强势非极端区 [52, 78]。`
        : nearBreakout
          ? `蓄势逼近突破位：当前距 20 日前高 (${hhv20Prev}) 不足 3.5%（VR5=${vr5Val}，RSI14=${rsiVal}），等待放量收破前高触发右侧买点。`
          : snapshot.exitMatched
            ? `趋势跌破保护位（Z20=${z} <= ${exitZThreshold}）：若已持仓应严格按右侧纪律止盈/止损退守，空仓继续耐心观望。`
            : `当前未触发突破（收盘 ${snapshot.close} vs 20日前高 ${hhv20Prev}，量比 VR5=${vr5Val}，RSI14=${rsiVal}），等待趋势与量能共振。`,
    };

    const vetoes = [];
    if (isLeveraged) {
      vetoes.push(
        'VETO_LEVERAGED_ETF: 2x/3x 杠杆或反向 ETF 存在波动率损耗与情绪化超短冲动风险，禁止纳入策略池。'
      );
    }
    if (isFalsifiedPool) {
      vetoes.push(
        `VETO_FALSIFIED_POOL: ${snapshot.symbol} 在 2020-2026 跨市场多轨实证中期望均为负，已列入策略淘汰池。`
      );
    }
    if (snapshot.regime !== 'BULL_TREND_REGIME') {
      vetoes.push(
        `VETO_TREND_NOT_ALIGNED: 右侧 R1 引擎要求 Close > MA60 且 MA20 > MA60 且 MA20 斜率向上，当前趋势未就绪，严禁左侧抄底。`
      );
    }
    if (
      snapshot.regime === 'BULL_TREND_REGIME' &&
      snapshot.close !== null &&
      hhv20Prev !== null &&
      snapshot.close > hhv20Prev &&
      vr5Val !== null &&
      vr5Val < 1.25
    ) {
      vetoes.push(
        `VETO_LOW_VOLUME_BREAKOUT: 虽价格越过 20 日前高 (${hhv20Prev})，但 5 日量比 VR5=${vr5Val} < 1.25，量能不足易成假突破。`
      );
    }

    const riskAgent = {
      role: 'SkepticalRiskAuditor',
      title: '反FOMO与风控否决官',
      hasVeto: vetoes.length > 0,
      vetoes,
      stopLossRule: `固定止损 -${slCfg.pctPoints.toFixed(1)}%${trailingDesc} / 最长 ${maxHoldBars} 交易日`,
      summary:
        vetoes.length > 0
          ? `触发 ${vetoes.length} 项硬风控否决：${vetoes.join(' ')}`
          : '趋势排列与量能纪律均通过审计，严格以 ATR 吊灯移动止盈锁定主升浪利润。',
    };

    let action = 'HOLD_OR_WAIT';
    let targetDirection = 'bullish';
    if (isLeveraged) {
      action = 'EXCLUDE_LEVERAGED_TICKER';
      targetDirection = 'bearish';
    } else if (isFalsifiedPool) {
      action = 'EXCLUDE_FALSIFIED_TICKER';
      targetDirection = 'bearish';
    } else if (snapshot.entryMatched && vetoes.length === 0) {
      action = 'BUY_BREAKOUT';
      targetDirection = 'bullish';
    } else if (nearBreakout) {
      action = 'WAIT_BREAKOUT';
      targetDirection = 'bullish';
    } else if (snapshot.exitMatched) {
      action = 'TREND_BREAKDOWN_EXIT';
      targetDirection = 'bearish';
    }

    const hypothesis =
      action === 'BUY_BREAKOUT'
        ? `${snapshot.symbol} 触发右侧放量突破（Close=${snapshot.close} > HHV20=${hhv20Prev}, VR5=${vr5Val}, RSI14=${rsiVal}），次日开盘顺势介入，盈利达 +${trailingActivatePct || 4}% 后启用 ${trailingAtrMult || 1.8}×ATR 吊灯移动止盈捕捉主升浪。`
        : action === 'WAIT_BREAKOUT'
          ? `${snapshot.symbol} 多头排列完好且距 20 日前高 (${hhv20Prev}) 仅一步之遥，纳入右侧突破雷达，放量收破即执行。`
          : action === 'TREND_BREAKDOWN_EXIT'
            ? `${snapshot.symbol} 当前 Z20=${z} <= ${exitZThreshold} 处于均线下方弱势区，右侧趋势未成或已破位，持仓退守、空仓观望。`
            : `${snapshot.symbol} 当前处于右侧等待状态（Close=${snapshot.close} vs HHV20=${hhv20Prev}，状态=${snapshot.regime}）。`;

    const falsificationRule =
      action === 'BUY_BREAKOUT'
        ? `收盘跌破止损价 ${stopPrice}（-${slCfg.pctPoints.toFixed(1)}%）、跌穿 Z20 <= ${exitZThreshold}，或触发 ${trailingAtrMult || 1.8}×ATR 吊灯回撤保护则离场。`
        : `若后续 5 个交易日走势与 ${action} 判断相反超过 3.0%，则触发复盘重审。`;

    return {
      symbol: snapshot.symbol,
      market: snapshot.market,
      strategyName: strategyDef.name,
      engineMode: 'deterministic_quant_v1',
      action,
      targetDirection,
      snapshot,
      agents: { regimeAgent, quantAgent, riskAgent },
      pmDecision: {
        action,
        hypothesis,
        falsificationRule,
        entryReferencePrice: snapshot.close,
        takeProfitPct: tpCfg.pctPoints,
        stopLossPct: slCfg.pctPoints,
        takeProfitPrice,
        stopPrice,
        trailingActivatePct,
        trailingAtrMult,
        maxEntryGapPct,
        entryLimitCeiling,
        recommendedWeightPct: dynWeight.weightPct,
        convictionScore: dynWeight.convictionScore,
        maxHoldBars,
      },
    };
  }

  // === 分支 B：均值回归与恐慌放量弹簧引擎 (B1/B2/B3/H2/H3/H4/H5) 投委会辩论 ===
  const regimeAgent = {
    role: 'RegimeAnalyst',
    title: '大势与周期状态官',
    regime: snapshot.regime,
    stance:
      snapshot.regime === 'BULL_TREND_REGIME'
        ? 'bullish'
        : snapshot.regime === 'BEAR_EXTREME_CAPITULATION'
          ? 'contrarian_watch'
          : 'defensive',
    summary:
      snapshot.regime === 'BULL_TREND_REGIME'
        ? `当前收盘价 (${snapshot.close}) 处于 MA120 (${snapshot.ma120}) 多头保护或长均线斜率向上环境，属于水上顺势回踩可狙击区。`
        : snapshot.regime === 'BEAR_EXTREME_CAPITULATION'
          ? snapshot.climaxSpringTriggered
            ? `长牛底座（MA200=${snapshot.ma200}）完好，今日出现恐慌放量血筹出清（Z20=${z}, RSI=${rsiVal}, VR5=${vr5Val} >= 1.55），触发 H5 极值弹簧通道 C。`
            : snapshot.lagMemoryTriggered
              ? `前一日已触及水下极端恐慌区（前日 Z20=${prevZ}、RSI=${snapshot.prevRsi14}），今日放量/收阳 V 反（+${snapshot.ret1dPct}%），符合跨日记忆通道 B 狙击条件。`
              : `虽然处于 MA120 (${snapshot.ma120}) 下方，但 Z20=${z}、RSI14=${rsiVal} 已进入极端恐慌洗盘区（通道 B 候选）。`
          : `当前收盘价 (${snapshot.close}) 位于 MA120 (${snapshot.ma120}) 下方且长均线走平/向下，实证表明此区间浅超卖（Z20 > -2.0）抄底易接飞刀。`,
  };

  // 2. 左转右波段信号官 (LeftToRightQuant)
  const quantAgent = {
    role: 'LeftToRightQuant',
    title: '左转右波段信号官',
    entryMatched: snapshot.entryMatched,
    exitMatched: snapshot.exitMatched,
    turnUpConfirmed: snapshot.turnUpConfirmed,
    summary: snapshot.entryMatched
      ? snapshot.climaxSpringTriggered
        ? `H5 恐慌放量极值弹簧触发：Z20=${z} <= -2.1，RSI14=${rsiVal} <= 28，且 5 日量比 VR5=${vr5Val} >= 1.55（恐慌盘集中涌出），无需苦等次日阳线即可捕获 V 反起点（建议仓位 ${dynWeight.weightPct}%${entryLimitCeiling ? `，次日开盘限价上限 ${entryLimitCeiling}` : ''}）。`
        : snapshot.lagMemoryTriggered
          ? `跨日记忆触发 V 反买点：前一日已跌入超卖区（前日 Z20=${prevZ}），今日收阳右转（+${snapshot.ret1dPct}%）且收盘未追高（当前 Z20=${z} <= -0.4），建议动态仓位 ${dynWeight.weightPct}%。`
          : `策略入场信号已触发：Z20=${z}，RSI14=${rsiVal}，且左转右拐头已确认（ΔRSI_3=${dRsi}，单日涨幅=${snapshot.ret1dPct}%），建议动态仓位 ${dynWeight.weightPct}%。`
      : snapshot.exitMatched
        ? `止盈/均值回归退出已触发：Z20=${z} >= ${exitZThreshold}（或触及 +${tpCfg.pctPoints}% 止盈线），符合“卖飞无所谓、落袋为安”纪律。`
        : z <= -1.1 && !snapshot.turnUpConfirmed
          ? `价格已进入超卖区（Z20=${z}, RSI14=${rsiVal}, VR5=${vr5Val ?? '--'}），但动量仍在左侧下坠且未达放量极值弹簧门槛，尚未出现右转拐点。`
          : z <= -1.1 && snapshot.turnUpConfirmed
            ? `价格已处超卖区（Z20=${z}）且出现右转拐头（ΔRSI_3=${dRsi}），但尚未满足当前轨道的大势或 RSI 门槛（RSI14=${rsiVal}, 状态=${snapshot.regime}）。`
            : `当前处于波段中间区（Z20=${z}, RSI14=${rsiVal}），既未到击球下轨也未到止盈上轨。`,
  };

  // 3. 反FOMO与风控否决官 (SkepticalRiskAuditor)
  const vetoes = [];
  if (isLeveraged) {
    vetoes.push(
      'VETO_LEVERAGED_ETF: 2x/3x 杠杆或反向 ETF 存在波动率损耗与情绪化超短冲动风险，禁止纳入黄金三角波段池。'
    );
  }
  if (isFalsifiedPool) {
    vetoes.push(
      `VETO_FALSIFIED_POOL: ${snapshot.symbol} 在 2020-2026 跨市场实证中均值回归期望为负（单边趋势/高Beta或纯利率驱动），已列入策略淘汰池。`
    );
  }
  if (snapshot.regime === 'SUB_MA120_BEAR_OR_CHOP' && z <= -1.1 && !snapshot.entryMatched) {
    vetoes.push(
      `VETO_BEAR_SHALLOW_DIP: 位于 MA120 (${snapshot.ma120}) 下方且未同时满足极端恐慌双门槛（需 Z20 <= -2.0 且 RSI14 <= 30，当前 Z20=${z}, RSI14=${rsiVal}），H0->H5 演化证明此类水下浅抄底胜率低、回撤大。`
    );
  }
  if (z <= -1.1 && !snapshot.turnUpConfirmed && !snapshot.climaxSpringTriggered && !snapshot.entryMatched) {
    vetoes.push(`VETO_FALLING_KNIFE: 虽已超卖 (Z20=${z})，但 ΔRSI_3=${dRsi} 未拐头且未触发长牛放量弹簧，严禁纯左侧盲接飞刀。`);
  }

  const riskAgent = {
    role: 'SkepticalRiskAuditor',
    title: '反FOMO与风控否决官',
    hasVeto: vetoes.length > 0,
    vetoes,
    stopLossRule: `灾难风控线 -${slCfg.pctPoints.toFixed(1)}%${trailingDesc}${gapLimitDesc} / 时间止损 ${maxHoldBars} 交易日`,
    summary:
      vetoes.length > 0
        ? `触发 ${vetoes.length} 项硬风控否决：${vetoes.join(' ')}`
        : '未触发硬风控否决，符合双栖状态门禁与波动率动态配重纪律。',
  };

  // 4. 投委会主席 (PortfolioManager) —— 硬风控否决优先级严格高于 WAIT_RIGHT_TURN
  let action = 'HOLD_OR_WAIT';
  let targetDirection = 'bullish';
  if (isLeveraged) {
    action = 'EXCLUDE_LEVERAGED_TICKER';
    targetDirection = 'bearish';
  } else if (isFalsifiedPool) {
    action = 'EXCLUDE_FALSIFIED_TICKER';
    targetDirection = 'bearish';
  } else if (snapshot.exitMatched) {
    action = 'TAKE_PROFIT_EXIT';
    targetDirection = 'bearish';
  } else if (snapshot.entryMatched && vetoes.length === 0) {
    action = 'BUY_SWING_DIP';
    targetDirection = 'bullish';
  } else if (snapshot.regime === 'SUB_MA120_BEAR_OR_CHOP' && z <= -1.1) {
    action = 'AVOID_BEAR_SHALLOW_DIP';
    targetDirection = 'bearish';
  } else if (z <= -1.1 && !snapshot.turnUpConfirmed) {
    action = 'WAIT_RIGHT_TURN';
    targetDirection = 'bullish';
  }

  const hypothesis =
    action === 'BUY_SWING_DIP'
      ? snapshot.climaxSpringTriggered
        ? `${snapshot.symbol} 触发 H5 恐慌放量极值弹簧（Z20=${z}, RSI14=${rsiVal}, VR5=${vr5Val} >= 1.55，长牛底座 MA200=${snapshot.ma200}），血筹出清后预期 ${maxHoldBars} 个交易日内向 20 日均线（${snapshot.ma20}）或 +${tpCfg.pctPoints}%（${takeProfitPrice}）均值回归${trailingDesc ? '，并启用 ATR 移动锁盈' : ''}。`
        : snapshot.lagMemoryTriggered
          ? `${snapshot.symbol} 触发跨日记忆 V 反入场（前日 Z20=${prevZ}，今日 Z20=${z} 收涨 +${snapshot.ret1dPct}%），预期 ${maxHoldBars} 个交易日内向 20 日均线（${snapshot.ma20}）或 +${tpCfg.pctPoints}%（${takeProfitPrice}）均值回归${trailingDesc ? '，并启用 ATR 移动锁盈' : ''}。`
          : `${snapshot.symbol} 触发波段入场（Z20=${z}, RSI14=${rsiVal}, ΔRSI_3=${dRsi}, 单日涨跌=${snapshot.ret1dPct}%），预期 ${maxHoldBars} 个交易日内向 20 日均线（${snapshot.ma20}）或 +${tpCfg.pctPoints}%（${takeProfitPrice}）均值回归。`
      : action === 'TAKE_PROFIT_EXIT'
        ? `${snapshot.symbol} 已回归均值上轨（Z20=${z} >= ${exitZThreshold}），短线波段动能兑现，按“卖飞无所谓”纪律次日开盘止盈离场。`
        : `${snapshot.symbol} 当前处于 ${action} 状态（Z20=${z}, MA120=${snapshot.ma120}），服从风控与左转右纪律。`;

  const falsificationRule =
    action === 'BUY_SWING_DIP'
      ? `收盘跌破灾难止损价 ${stopPrice}（-${slCfg.pctPoints.toFixed(1)}%），或持仓满 ${maxHoldBars} 个交易日仍未触发 Z20 >= ${exitZThreshold} 则证伪离场。`
      : `若后续 5 个交易日走势与 ${action} 判断相反超过 2.5%，则触发复盘重审。`;

  return {
    symbol: snapshot.symbol,
    market: snapshot.market,
    strategyName: strategyDef.name,
    engineMode: 'deterministic_quant_v1',
    action,
    targetDirection,
    snapshot,
    agents: {
      regimeAgent,
      quantAgent,
      riskAgent,
    },
    pmDecision: {
      action,
      hypothesis,
      falsificationRule,
      entryReferencePrice: snapshot.close,
      takeProfitPct: tpCfg.pctPoints,
      stopLossPct: slCfg.pctPoints,
      takeProfitPrice,
      stopPrice,
      trailingActivatePct,
      trailingAtrMult,
      maxEntryGapPct,
      entryLimitCeiling,
      recommendedWeightPct: dynWeight.weightPct,
      convictionScore: dynWeight.convictionScore,
      maxHoldBars,
    },
  };
}

function extractJsonObjectFromText(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) {
    throw new Error('empty_deepseek_response_content');
  }
  try {
    return JSON.parse(trimmed);
  } catch {
    const match = trimmed.match(/\{[\s\S]*\}/);
    if (match) {
      return JSON.parse(match[0]);
    }
    throw new Error('deepseek_invalid_json_payload');
  }
}

/**
 * 调用 DeepSeek API（https://api.deepseek.com/chat/completions）进行多智能体补充推演
 * 完美兼容 deepseek-chat (V3) 与 deepseek-reasoner (R1)：
 * - 对 deepseek-reasoner 自动省略不支持的 temperature 与 response_format 参数，并提取 reasoning_content。
 */
export async function callDeepSeekCommitteeCompletion({
  snapshot,
  deterministicDebate,
  apiKey,
  model = 'deepseek-chat',
  baseUrl = 'https://api.deepseek.com',
  fetchImpl = globalThis.fetch,
  timeoutMs = 15000,
}) {
  if (!apiKey || typeof fetchImpl !== 'function') {
    return null;
  }

  const isReasoner = String(model).toLowerCase().includes('reasoner');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const systemPrompt = [
    '你是黄金三角量化投委会（TradingAgents-GT）的首席总结官。',
    '你必须严格基于输入的客观数值与策略规则（严禁编造价格，严禁推翻风控官的 VETO 否决项），',
    '仅输出合法 JSON 对象（不要输出多余解释）：{"bullArgument":"...","bearArgument":"...","pmVerdict":"..."}。',
  ].join('');

  const userPayload = JSON.stringify({
    symbol: snapshot.symbol,
    close: snapshot.close,
    z20: snapshot.z20,
    rsi14: snapshot.rsi14,
    deltaRsi3: snapshot.deltaRsi3,
    ma60: snapshot.ma60,
    ma120: snapshot.ma120,
    regime: snapshot.regime,
    h3Action: deterministicDebate.action,
    vetoes: deterministicDebate.agents.riskAgent.vetoes,
  });

  const requestBody = {
    model,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPayload },
    ],
  };

  // deepseek-reasoner 不支持 temperature 与 response_format 参数
  if (!isReasoner) {
    requestBody.temperature = 0.2;
    requestBody.response_format = { type: 'json_object' };
  }

  try {
    const res = await fetchImpl(`${baseUrl.replace(/\/$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(requestBody),
      signal: controller.signal,
    });

    if (!res.ok) {
      return { error: `deepseek_http_${res.status}` };
    }
    const data = await res.json();
    const msg = data?.choices?.[0]?.message || {};
    const parsed = extractJsonObjectFromText(msg.content || '');
    return {
      provider: 'deepseek',
      model,
      bullArgument: parsed.bullArgument || null,
      bearArgument: parsed.bearArgument || null,
      pmVerdict: parsed.pmVerdict || null,
      reasoningContent: msg.reasoning_content || null,
    };
  } catch (err) {
    return { error: err?.message || 'deepseek_request_failed' };
  } finally {
    clearTimeout(timer);
  }
}

export async function runGoldenTriangleCommittee({
  symbol,
  bars,
  strategyDef = null,
  useOptimalAssetRouting = true,
  asOfTimeIso,
  deepseekApiKey = process.env.DEEPSEEK_API_KEY || '',
  deepseekModel = 'deepseek-chat',
  enableDeepSeek = false,
  fetchImpl,
  researchService = null,
  persistCard = false,
  nowIso = new Date().toISOString(),
}) {
  const routed = resolveOptimalStrategyForSymbol(symbol);
  const activeStrategy =
    strategyDef ||
    (useOptimalAssetRouting ? routed.strategyDef : PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME);

  const snapshot = computeGoldenTriangleSnapshot(symbol, bars, activeStrategy, asOfTimeIso);
  const debate = runDeterministicCommitteeDebate(snapshot, activeStrategy);
  debate.routedPresetKey = strategyDef ? 'CUSTOM' : routed.presetKey;

  let deepseekCommentary = null;
  if (enableDeepSeek && deepseekApiKey) {
    deepseekCommentary = await callDeepSeekCommitteeCompletion({
      snapshot,
      deterministicDebate: debate,
      apiKey: deepseekApiKey,
      model: deepseekModel,
      fetchImpl,
    });
    if (deepseekCommentary && !deepseekCommentary.error) {
      debate.engineMode = `deepseek_${deepseekModel}_plus_quant_gate`;
      debate.deepseekCommentary = deepseekCommentary;
    } else if (deepseekCommentary?.error) {
      debate.deepseekFallbackReason = deepseekCommentary.error;
    }
  }

  if (persistCard && researchService && snapshot.close && snapshot.close > 0) {
    const card = researchService.createResearchCard({
      symbol: snapshot.symbol,
      title: `[TradingAgents-${debate.routedPresetKey}] ${snapshot.symbol} ${debate.action} (Z20=${snapshot.z20})`,
      hypothesis: debate.pmDecision.hypothesis,
      falsificationRule: debate.pmDecision.falsificationRule,
      entryReferencePrice: snapshot.close,
      horizonDays: debate.pmDecision.maxHoldBars || 14,
      targetDirection: debate.targetDirection,
      thresholdPct: 0.025,
      nowIso,
    });
    debate.researchCard = card;
  }

  return debate;
}

/**
 * 独立量化双引擎闭环流水线（无需依赖外部宿主 Agent，直接串联 RD-Agent 策略自我进化 -> TradingAgents 投委会开会）
 *
 * 工作流：
 * Step 1 (RD-Agent): 针对传入的标的池历史 K 线运行 4 轮自我演化与样本外门禁检验，选出最优策略（或叠加品种分轨配置）；
 * Step 2 (TradingAgents): 拿进化胜出的策略与最新 K 线截面召开 4 角色投委会会议（支持本地零成本 + DeepSeek V3/R1），直接签发买卖/观望/否决研究卡。
 */
export async function runSelfEvolvingQuantPipeline({
  strategyService,
  learningService,
  researchService,
  barsBySymbol,
  baseStrategyDef = PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING,
  maxRounds = 3,
  useSymbolSpecificTrack = true,
  enableDeepSeek = false,
  deepseekApiKey = process.env.DEEPSEEK_API_KEY || '',
  deepseekModel = 'deepseek-chat',
  fetchImpl,
  persistCards = true,
  asOfTimeIso,
  nowIso = new Date().toISOString(),
}) {
  // Step 1: RD-Agent 策略自我迭代演化（自动剔除已证实负期望淘汰池与杠杆ETF，防止反面对照样本污染组合演化）
  const cleanEvolutionBars = {};
  for (const [sym, b] of Object.entries(barsBySymbol)) {
    const cleanSym = parseSymbolMeta(sym).symbol;
    if (!FALSIFIED_MEAN_REVERSION_SET.has(cleanSym) && !LEVERAGED_ETFS_BLACKLIST.has(cleanSym)) {
      cleanEvolutionBars[sym] = b;
    }
  }
  const evolutionBarsInput =
    Object.keys(cleanEvolutionBars).length > 0 ? cleanEvolutionBars : barsBySymbol;

  const evolution = runRdAgentEvolutionLoop({
    strategyService,
    learningService,
    researchService,
    barsBySymbol: evolutionBarsInput,
    baseStrategyDef,
    maxRounds,
    autoPromoteWinner: true,
    recordLesson: true,
    origin: 'market-auto',
    nowIso,
  });

  const evolvedStrategyDef =
    evolution.bestCandidate.strategyDef || PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME;

  // Step 2: TradingAgents 投委会逐标的对最新行情开会表决
  const committeeMeetings = [];
  for (const [symbol, bars] of Object.entries(barsBySymbol)) {
    if (!Array.isArray(bars) || bars.length === 0) continue;
    const routed = resolveOptimalStrategyForSymbol(symbol);
    // 若开启分品种最优轨道且该品种在实证分轨表中有专属定制（如四川路桥 B1 T=14、长江电力 B2 T=22），优先采用专属轨；否则采用 RD-Agent 刚演化胜出的策略
    const hasDedicatedTrack = Boolean(VERIFIED_QUANT_POOLS.strategyTrackBySymbol[routed.symbol || String(symbol).trim().toUpperCase()]);
    const chosenStrategy =
      useSymbolSpecificTrack && hasDedicatedTrack ? routed.strategyDef : evolvedStrategyDef;

    const meeting = await runGoldenTriangleCommittee({
      symbol,
      bars,
      strategyDef: chosenStrategy,
      asOfTimeIso,
      enableDeepSeek,
      deepseekApiKey,
      deepseekModel,
      fetchImpl,
      researchService,
      persistCard: persistCards,
      nowIso,
    });
    meeting.routedPresetKey = routed.isFalsified
      ? 'FALSIFIED_BLACKLIST'
      : useSymbolSpecificTrack && hasDedicatedTrack
        ? routed.presetKey
        : 'RD_AGENT_EVOLVED_WINNER';
    committeeMeetings.push(meeting);
  }

  return {
    pipelineMode: enableDeepSeek && deepseekApiKey ? `rdagent_plus_deepseek_${deepseekModel}` : 'rdagent_plus_zero_api_committee',
    evolutionSummary: {
      roundsRun: evolution.roundsRun,
      baselineOosPassed: evolution.baseline.oosPassed,
      winnerName: evolution.bestCandidate.name,
      winnerOosPassed: evolution.bestCandidate.oosPassed,
      winnerOosTrades: evolution.bestCandidate.outOfSampleTrades,
      winnerOosWinRatePct: evolution.bestCandidate.oosWinRatePct,
      winnerOosNetReturnPct: evolution.bestCandidate.portfolioOosNetPct,
      promotedToLive: Boolean(evolution.promotionResult?.promoted),
    },
    committeeMeetings,
    actionableBuys: committeeMeetings
      .filter((m) => m.action === 'BUY_SWING_DIP' || m.action === 'BUY_BREAKOUT')
      .map((m) => m.symbol),
    actionableExits: committeeMeetings
      .filter((m) => m.action === 'TAKE_PROFIT_EXIT' || m.action === 'TREND_BREAKDOWN_EXIT')
      .map((m) => m.symbol),
    vetoedOrWaiting: committeeMeetings
      .filter(
        (m) =>
          m.action !== 'BUY_SWING_DIP' &&
          m.action !== 'BUY_BREAKOUT' &&
          m.action !== 'TAKE_PROFIT_EXIT' &&
          m.action !== 'TREND_BREAKDOWN_EXIT'
      )
      .map((m) => ({ symbol: m.symbol, action: m.action })),
  };
}
