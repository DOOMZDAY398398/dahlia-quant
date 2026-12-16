// Every input ends at a completed close. Fills belong to a later session.
export const CLASSIC_DROP = 0.08;
export const DEFAULT_ENTRY_MODE = 'adaptive';

export function atDrawdown(close, high, fraction) {
  if (!(close > 0 && high > 0)) return false;
  // 92 / 100 - 1 is slightly greater than -0.08.
  return close <= high * (1 - fraction) + 4 * Number.EPSILON * high;
}

export function trueRange(bar, prior) {
  const high = Number.isFinite(bar.high) ? bar.high : Math.max(bar.open ?? bar.close, bar.close);
  const low = Number.isFinite(bar.low) ? bar.low : Math.min(bar.open ?? bar.close, bar.close);
  return prior > 0 ? Math.max(high - low, Math.abs(high - prior), Math.abs(low - prior)) : high - low;
}

// A shares: look for a discounted price below the local mean and a higher close.
// In a weak tape or when the ATR discount is already 8%, do not move the old line.
function mainlandPullback(s, { ma60, priorMa60, atr14 }) {
  if (!(ma60 > priorMa60 && s.average > ma60 && s.close >= ma60 && atr14 > 0)) return null;
  const discount = Math.max(0.03, 2 * atr14 / s.close);
  const line = Math.min(s.high * (1 - discount), s.average - 0.5 * atr14);
  if (!(line > s.high * (1 - CLASSIC_DROP))) return null;
  return {
    route: 'pullback', label: 'A 股回踩企稳', direction: 'below', line, needsTurn: true,
    rationale: '60 日线向上，回踩至 20 日线下方的折价区后收盘转强',
  };
}

// US: trend resumption. A crossover is an event, not a standing buy alert.
// Require the prior close to have been below its own mean. Do not chase a gap.
function usReclaim(s, { ma60, priorMa60, priorMa20, atr14 }) {
  if (!(ma60 > priorMa60 && s.average > ma60 && s.close >= ma60 &&
      s.prior <= priorMa20 && s.close <= s.average + atr14 && atr14 > 0)) return null;
  return {
    route: 'reclaim', label: '美股趋势重启', direction: 'above', line: s.average, needsTurn: true,
    rationale: '中期趋势向上，收盘重新站上 20 日线且未偏离超过 1 倍 ATR',
  };
}

export function firstEntry(s, indicators) {
  const { market, ma120, priorMa120, profile = {}, mode = DEFAULT_ENTRY_MODE } = indicators;
  if (!['adaptive', 'classic'].includes(mode)) throw new Error('invalid_entry_mode');
  const classicLine = s.high * (1 - CLASSIC_DROP);
  const deep = atDrawdown(s.close, s.high, CLASSIC_DROP);
  let setup = null;
  if (mode === 'adaptive' && !deep) {
    if (market === 'US') setup = usReclaim(s, indicators);
    else if (market === 'SH' || market === 'SZ' || market === 'CN') setup = mainlandPullback(s, indicators);
  }
  const { route, label, direction, line, needsTurn, rationale } = setup ?? {
    route: 'classic', label: '经典回调', direction: 'below', line: classicLine,
    needsTurn: profile.rightTurnEntry, rationale: '回调达到 8%' + (profile.rightTurnEntry ? '，半年线条件和收盘转强均满足' : ''),
  };
  const above = direction === 'above';
  const reached = above ? s.close > line : deep || s.close <= line;
  const trendOk = !profile.trendFilterMa || s.close > ma120 || ma120 > priorMa120;
  const turnOk = !needsTurn || s.close > s.prior;
  const gapPct = (s.close / line - 1) * (above ? -100 : 100);
  const reason = !reached ? above ? '等待收盘重新站上 20 日线' : `距${label}线还差 ${gapPct.toFixed(2)}%`
    : !trendOk ? '半年线走弱，收盘未站回半年线'
    : !turnOk ? '已到观察线，等待收盘高于前收' : rationale;
  return {
    mode, route, label, direction, dropPct: Number(((1 - line / s.high) * 100).toFixed(2)),
    line, classicLine, gapPct: reached ? Math.min(0, gapPct) : gapPct,
    reached, trendOk, turnOk, confirmed: reached && trendOk && turnOk, reason,
  };
}

// Shared by CLI and multi-asset replays. The scanner supplies rolling indicators.
export function entryFromBars(bars, s, options) {
  if (!s || bars.length < 61) return null;
  const mean = (n, lag = 0) => bars.length < n + lag ? NaN :
    bars.slice(-n - lag, lag ? -lag : undefined).reduce((a, b) => a + b.close, 0) / n;
  let atr14 = 0;
  for (let i = bars.length - 14; i < bars.length; i++) atr14 += trueRange(bars[i], bars[i - 1].close);
  return firstEntry(s, {
    ma60: mean(60), priorMa60: mean(60, 5), priorMa20: mean(20, 1), atr14: atr14 / 14,
    ma120: mean(120), priorMa120: mean(120, 5), ...options,
  });
}

// Only the additional US signal uses a half-sized ticket. Its exit follows
// the trend instead of capping it at +3%. Original hard stops take priority.
export function entryBudget(trancheBudget, route) {
  return route === 'reclaim' ? trancheBudget / 2 : trancheBudget;
}

export function routeExit(route, { close, average, ma60, avgCost }) {
  if (route === 'reclaim' && close < ma60) {
    return { kind: 'time', reason: '美股趋势仓收盘跌破 60 日线，次日开盘退出' };
  }
  if (route === 'pullback' && close >= average && close >= avgCost * 1.01) {
    return { kind: 'tp', reason: '回踩仓重回 20 日线且高于含费均价至少 1%，次日开盘退出' };
  }
  return null;
}
