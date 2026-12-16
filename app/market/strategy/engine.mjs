import {
  atr,
  atrPct,
  bodyRet,
  boll,
  compareValues,
  deltaRsi,
  ema,
  evaluateMaSlopeState,
  filterCompletedBars,
  gapRet,
  hhv,
  ibs,
  llv,
  ma,
  relativeStrengthWindow,
  ret,
  rsi,
  rvolSameWindow,
  std,
  vr,
  zscore,
} from '../indicators.mjs';
import { validateStrategySchema } from './schema.mjs';

/**
 * 策略信号声明式求值引擎（engine.mjs）
 * 严格遵守：
 * 1. 达莉娅或用户写的策略只会被拿来和 schema.mjs 的算子表比对求值，永远不会执行任意 JS 代码；
 * 2. 只使用 available_time <= asOfTime 的已完成 K 线。
 */

export function evaluateOperandOnBars(operand, bars, context = {}) {
  if (typeof operand === 'number') {
    return operand;
  }
  if (Array.isArray(operand)) {
    return operand;
  }
  if (!operand || typeof operand !== 'object') {
    return null;
  }

  const lag = Number(operand.lag || 0);
  const workingBars = lag > 0 ? bars.slice(0, Math.max(0, bars.length - lag)) : bars;
  if (workingBars.length === 0) {
    return null;
  }

  const closes = workingBars.map((b) => Number(b.close));
  const volumes = workingBars.map((b) => Number(b.volume || 0));
  const amounts = workingBars.map((b) => Number(b.amount || 0));
  const lastBar = workingBars[workingBars.length - 1];
  const defaultPeriodByFn = {
    boll_pct_b: 20,
    boll_bw: 20,
    boll_lower: 20,
    boll_upper: 20,
    zscore: 20,
    std: 20,
    ret: 1,
    vr: 5,
    ma_slope: 5,
    ma_just_turned_up: 5,
  };
  const period = Number(operand.period || defaultPeriodByFn[operand.fn] || 14);

  switch (operand.fn) {
    case 'close':
      return Number(lastBar.close);
    case 'open':
      return Number(lastBar.open);
    case 'high':
      return Number(lastBar.high);
    case 'low':
      return Number(lastBar.low);
    case 'volume':
      return Number(lastBar.volume || 0);
    case 'amount':
      return Number(lastBar.amount || 0);
    case 'ma':
      return ma(closes, period);
    case 'ema':
      return ema(closes, period);
    case 'std':
      return std(closes, period);
    case 'rsi':
      return rsi(closes, period, { method: 'wilder' });
    case 'delta_rsi':
      return deltaRsi(closes, period, Number(operand.deltaLag || 3), { method: 'wilder' });
    case 'atr':
      return atr(workingBars, period);
    case 'atr_pct':
      return atrPct(workingBars, period);
    case 'ibs':
      return ibs(lastBar);
    case 'body_ret':
      return bodyRet(lastBar);
    case 'gap_ret':
      return gapRet(workingBars);
    case 'ret':
      return ret(closes, period);
    case 'vr':
      return vr(volumes, period);
    case 'rvol_window': {
      const curAmt = amounts[amounts.length - 1];
      const histAmounts = amounts.slice(Math.max(0, amounts.length - 1 - period), amounts.length - 1);
      return rvolSameWindow(curAmt, histAmounts);
    }
    case 'rs_window': {
      const stockRet = ret(closes, period);
      const benchRet = context.benchmarkReturn ?? 0;
      return relativeStrengthWindow(stockRet, benchRet);
    }
    case 'hhv':
      return hhv(closes, period);
    case 'llv':
      return llv(closes, period);
    case 'boll_pct_b': {
      const b = boll(closes, period, Number(operand.mult || 2));
      return b ? b.pctB : null;
    }
    case 'boll_bw': {
      const b = boll(closes, period, Number(operand.mult || 2));
      return b ? b.bandwidth : null;
    }
    case 'boll_lower': {
      const b = boll(closes, period, Number(operand.mult || 2));
      return b ? b.lower : null;
    }
    case 'boll_upper': {
      const b = boll(closes, period, Number(operand.mult || 2));
      return b ? b.upper : null;
    }
    case 'zscore':
      return zscore(closes, period);
    case 'ma_slope': {
      const state = evaluateMaSlopeState(closes, period);
      return state.slope;
    }
    case 'ma_just_turned_up': {
      const state = evaluateMaSlopeState(closes, period);
      return state.isJustTurnedUp ? 1 : 0;
    }
    default:
      throw new Error(`unknown_operand_fn:${operand.fn}`);
  }
}

export function evaluateRuleList(rules, bars, context = {}, mode = 'all') {
  if (!Array.isArray(rules) || rules.length === 0) {
    return { matched: false, details: [] };
  }
  const details = [];
  let anyMatched = false;

  for (const rule of rules) {
    let passed = false;
    let detail;
    if (Array.isArray(rule.any)) {
      const sub = evaluateRuleList(rule.any, bars, context, 'any');
      passed = sub.matched;
      detail = { group: 'any', passed, children: sub.details };
    } else if (Array.isArray(rule.all)) {
      const sub = evaluateRuleList(rule.all, bars, context, 'all');
      passed = sub.matched;
      detail = { group: 'all', passed, children: sub.details };
    } else {
      const leftVal = evaluateOperandOnBars(rule.left, bars, context);
      const rightVal = evaluateOperandOnBars(rule.right, bars, context);
      let prevLeft = null;
      let prevRight = null;
      if (rule.op === 'crossUp' || rule.op === 'crossDown') {
        const prevBars = bars.slice(0, -1);
        prevLeft = evaluateOperandOnBars(rule.left, prevBars, context);
        prevRight = evaluateOperandOnBars(rule.right, prevBars, context);
      }
      passed = compareValues(rule.op, leftVal, rightVal, prevLeft, prevRight);
      detail = {
        op: rule.op,
        leftVal,
        rightVal,
        passed,
      };
    }

    details.push(detail);
    if (passed) {
      anyMatched = true;
      if (mode === 'any') {
        return { matched: true, details };
      }
    } else if (mode !== 'any') {
      return { matched: false, details };
    }
  }
  return { matched: mode === 'any' ? anyMatched : true, details };
}

export function evaluateStrategyOnBars(strategyDef, rawBars, asOfTimeIso, context = {}) {
  const { normalized } = validateStrategySchema(strategyDef);
  const completedBars = filterCompletedBars(rawBars, asOfTimeIso);
  const entryEval = evaluateRuleList(
    normalized.entry.rules,
    completedBars,
    context,
    normalized.entry?.mode || 'all'
  );
  const exitEval =
    normalized.exit.rules && normalized.exit.rules.length > 0
      ? evaluateRuleList(normalized.exit.rules, completedBars, context, normalized.exit?.mode || 'all')
      : { matched: false, details: [] };

  return {
    entryMatched: entryEval.matched,
    entryDetails: entryEval.details,
    exitMatched: exitEval.matched,
    exitDetails: exitEval.details,
    completedBarCount: completedBars.length,
    lastCompletedBar: completedBars[completedBars.length - 1] || null,
  };
}
