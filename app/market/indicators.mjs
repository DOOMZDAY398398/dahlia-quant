/**
 * 技术指标与特征计算引擎（严格无未来函数）
 * 融合 Dahlia indicators.mjs 与 量化研究规范 第 1-4 轮数学规范：
 * 1. 布林带 BOLL(20, 2) 使用总体标准差（population std），拆分为 %B 与带宽 BW；
 * 2. 显式验证同周期下 %B = 0.5 + Z20 / 4，防止同源特征重复计分；
 * 3. RSI(14) 默认使用 Wilder 平滑，并提供 ΔRSI_k（如 ΔRSI_3 = RSI_t - RSI_{t-3}）；
 * 4. 区分“均线持续向上（slope > 0）”与“均线刚刚拐头向上（slope_t > 0 && slope_{t-1} <= 0）”；
 * 5. 尾盘相对成交额 RVOL 使用过去 N 日同一时间窗口成交额的中位数作分母。
 */

export function filterCompletedBars(bars, asOfTimeIso) {
  if (!Array.isArray(bars)) {
    return [];
  }
  if (!asOfTimeIso) {
    return bars.filter((b) => !b.suspended);
  }
  const cutoff = new Date(asOfTimeIso).getTime();
  return bars.filter((b) => {
    if (b.suspended) {
      return false;
    }
    const avail = new Date(b.available_time || b.availableTime || b.event_time || b.eventTime).getTime();
    return avail <= cutoff;
  });
}

export function ma(values, period) {
  if (!Array.isArray(values) || period <= 0 || values.length < period) {
    return null;
  }
  let sum = 0;
  for (let i = values.length - period; i < values.length; i += 1) {
    sum += Number(values[i]);
  }
  return sum / period;
}

export function maSeries(values, period) {
  if (!Array.isArray(values) || period <= 0) {
    return [];
  }
  const result = new Array(values.length).fill(null);
  let rollingSum = 0;
  for (let i = 0; i < values.length; i += 1) {
    rollingSum += Number(values[i]);
    if (i >= period) {
      rollingSum -= Number(values[i - period]);
    }
    if (i >= period - 1) {
      result[i] = rollingSum / period;
    }
  }
  return result;
}

export function emaSeries(values, period) {
  if (!Array.isArray(values) || period <= 0 || values.length === 0) {
    return [];
  }
  const k = 2 / (period + 1);
  const result = new Array(values.length).fill(null);
  let prev = Number(values[0]);
  result[0] = prev;
  for (let i = 1; i < values.length; i += 1) {
    prev = Number(values[i]) * k + prev * (1 - k);
    result[i] = prev;
  }
  return result;
}

export function ema(values, period) {
  const series = emaSeries(values, period);
  return series.length >= period ? series[series.length - 1] : null;
}

export function std(values, period, options = {}) {
  if (!Array.isArray(values) || period <= 0 || values.length < period) {
    return null;
  }
  const mean = ma(values, period);
  let sqDiffSum = 0;
  for (let i = values.length - period; i < values.length; i += 1) {
    const diff = Number(values[i]) - mean;
    sqDiffSum += diff * diff;
  }
  const denom = options.sample && period > 1 ? period - 1 : period;
  return Math.sqrt(sqDiffSum / denom);
}

/**
 * 布林带 BOLL(period=20, mult=2)
 * 采用总体标准差，返回中轨 M、上轨 U、下轨 L、布林位置 %B、标准化带宽 BW 及等价 Z 分数
 */
export function boll(values, period = 20, mult = 2) {
  if (!Array.isArray(values) || values.length < period) {
    return null;
  }
  const middle = ma(values, period);
  const sigma = std(values, period, { sample: false });
  if (middle === null || sigma === null) {
    return null;
  }
  const upper = middle + mult * sigma;
  const lower = middle - mult * sigma;
  const price = Number(values[values.length - 1]);
  const bandSpan = upper - lower;
  const pctB = bandSpan > 0 ? (price - lower) / bandSpan : 0.5;
  const bandwidth = middle !== 0 ? bandSpan / middle : 0;
  const zScore = sigma > 0 ? (price - middle) / sigma : 0;
  return {
    middle,
    upper,
    lower,
    sigma,
    pctB,
    bandwidth,
    zScore,
  };
}

export function zscore(values, period = 20) {
  const res = boll(values, period, 2);
  return res ? res.zScore : null;
}

/**
 * RSI(period=14)
 * 默认使用 Wilder 平滑（量化研究规范 第 3-4 轮明确要求）
 */
export function rsiSeries(values, period = 14, options = {}) {
  if (!Array.isArray(values) || values.length <= period) {
    return new Array(values ? values.length : 0).fill(null);
  }
  const method = options.method || 'wilder';
  const out = new Array(values.length).fill(null);

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i += 1) {
    const diff = Number(values[i]) - Number(values[i - 1]);
    if (diff >= 0) {
      gainSum += diff;
    } else {
      lossSum -= diff;
    }
  }
  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  out[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < values.length; i += 1) {
    const diff = Number(values[i]) - Number(values[i - 1]);
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? -diff : 0;
    if (method === 'sma') {
      let g = 0;
      let l = 0;
      for (let j = i - period + 1; j <= i; j += 1) {
        const d = Number(values[j]) - Number(values[j - 1]);
        if (d > 0) g += d;
        else l -= d;
      }
      avgGain = g / period;
      avgLoss = l / period;
    } else {
      avgGain = (avgGain * (period - 1) + gain) / period;
      avgLoss = (avgLoss * (period - 1) + loss) / period;
    }
    out[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return out;
}

export function rsi(values, period = 14, options = {}) {
  const series = rsiSeries(values, period, options);
  return series.length > period ? series[series.length - 1] : null;
}

/**
 * 计算 RSI 的 k 周期变化量 ΔRSI_k = RSI_t - RSI_{t-k}
 */
export function deltaRsi(values, period = 14, lag = 3, options = {}) {
  const series = rsiSeries(values, period, options);
  const idx = series.length - 1;
  if (idx < lag || series[idx] === null || series[idx - lag] === null) {
    return null;
  }
  return series[idx] - series[idx - lag];
}

export function atr(bars, period = 14) {
  if (!Array.isArray(bars) || bars.length < period + 1) {
    return null;
  }
  const trs = [];
  for (let i = 1; i < bars.length; i += 1) {
    const cur = bars[i];
    const prevClose = Number(bars[i - 1]?.close);
    const close = Number(cur?.close);
    const open = Number.isFinite(Number(cur?.open)) ? Number(cur.open) : close;
    if (!Number.isFinite(prevClose) || !Number.isFinite(close)) {
      return null;
    }
    const rawHigh = Number(cur?.high);
    const rawLow = Number(cur?.low);
    const high = Number.isFinite(rawHigh) ? Math.max(rawHigh, open, close) : Math.max(open, close);
    const low = Number.isFinite(rawLow) && rawLow > 0 ? Math.min(rawLow, open, close) : Math.min(open, close);
    const tr = Math.max(high - low, Math.abs(high - prevClose), Math.abs(low - prevClose));
    if (!Number.isFinite(tr)) {
      return null;
    }
    trs.push(tr);
  }
  const res = ma(trs, period);
  return Number.isFinite(res) ? res : null;
}

/**
 * 归一化波动率百分比 ATR% = ATR(period) / Close * 100（用于波动率目标风险平价动态仓位配重）
 */
export function atrPct(bars, period = 14) {
  const atrVal = atr(bars, period);
  if (atrVal === null || !Array.isArray(bars) || bars.length === 0) {
    return null;
  }
  const close = Number(bars[bars.length - 1].close);
  return close > 0 ? (atrVal / close) * 100 : null;
}

/**
 * 日内收盘强弱位 Internal Bar Strength: IBS = (Close - Low) / (High - Low) ∈ [0, 1]
 * - IBS <= 0.25 代表日内恐慌砸盘收于全天最低端（极值洗盘特征）
 * - IBS >= 0.55 代表买盘承接有力、收于全天中上端（真突破/真承接特征）
 */
export function ibs(bar) {
  if (!bar) return null;
  const rawHigh = Number(bar.high);
  const rawLow = Number(bar.low);
  const close = Number(bar.close);
  if (!Number.isFinite(rawHigh) || !Number.isFinite(rawLow) || !Number.isFinite(close)) {
    return null;
  }
  const open = Number.isFinite(Number(bar.open)) ? Number(bar.open) : close;
  const high = Math.max(rawHigh, open, close);
  const low = rawLow > 0 ? Math.min(rawLow, open, close) : Math.min(open, close);
  const span = high - low;
  if (span <= 1e-12) {
    return 0.5;
  }
  return Math.max(0, Math.min(1, (close - low) / span));
}

/**
 * 日内 K 线实体涨跌幅 body_ret = (Close - Open) / Open
 * 用于区分“低开高走真阳线承接 (>0)”与“突发利好大幅高开低走假阳真阴派发 (<0)”
 */
export function bodyRet(bar) {
  if (!bar) return null;
  const open = Number(bar.open);
  const close = Number(bar.close);
  if (!Number.isFinite(open) || !Number.isFinite(close) || open <= 0) {
    return null;
  }
  return (close - open) / open;
}

/**
 * 隔夜跳空幅度 gap_ret = (Open_t - Close_{t-1}) / Close_{t-1}
 */
export function gapRet(bars) {
  if (!Array.isArray(bars) || bars.length < 2) {
    return null;
  }
  const prevClose = Number(bars[bars.length - 2].close);
  const curOpen = Number(bars[bars.length - 1].open);
  if (!Number.isFinite(prevClose) || !Number.isFinite(curOpen) || prevClose <= 0) {
    return null;
  }
  return (curOpen - prevClose) / prevClose;
}

export function ret(values, period = 1) {
  if (!Array.isArray(values) || values.length <= period) {
    return null;
  }
  const prev = Number(values[values.length - 1 - period]);
  const cur = Number(values[values.length - 1]);
  if (prev === 0) {
    return null;
  }
  return (cur - prev) / prev;
}

export function vr(volumes, period = 5) {
  if (!Array.isArray(volumes) || volumes.length < period + 1) {
    return null;
  }
  const cur = Number(volumes[volumes.length - 1]);
  const priorSlice = volumes.slice(volumes.length - 1 - period, volumes.length - 1);
  const avgPrior = ma(priorSlice, period);
  return avgPrior && avgPrior > 0 ? cur / avgPrior : null;
}

export function median(values) {
  if (!Array.isArray(values) || values.length === 0) {
    return null;
  }
  const sorted = [...values].map(Number).sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

/**
 * 同时间窗口相对成交额 RVOL^{amount}_{30}（量化规范 Phase 3 F5 因子）
 * 比较当前窗口（如 14:10-14:40）成交额与过去 N 日同一时间窗口成交额的中位数
 */
export function rvolSameWindow(currentWindowAmount, historicalSameWindowAmounts) {
  const med = median(historicalSameWindowAmounts);
  if (med === null || med <= 0) {
    return null;
  }
  return Number(currentWindowAmount) / med;
}

/**
 * 相对市场基准同期涨幅 RS_30（量化规范 Phase 3 F6 因子）
 */
export function relativeStrengthWindow(stockReturn, benchmarkReturn) {
  if (stockReturn === null || benchmarkReturn === null) {
    return null;
  }
  return Number(stockReturn) - Number(benchmarkReturn);
}

export function hhv(values, period) {
  if (!Array.isArray(values) || values.length < period || period <= 0) {
    return null;
  }
  let maxVal = -Infinity;
  for (let i = values.length - period; i < values.length; i += 1) {
    maxVal = Math.max(maxVal, Number(values[i]));
  }
  return maxVal;
}

export function llv(values, period) {
  if (!Array.isArray(values) || values.length < period || period <= 0) {
    return null;
  }
  let minVal = Infinity;
  for (let i = values.length - period; i < values.length; i += 1) {
    minVal = Math.min(minVal, Number(values[i]));
  }
  return minVal;
}

/**
 * 严格区分“MA5持续向上”与“MA5刚刚拐头向上”（量化规范 Phase 1核心辨析）：
 * MA5_t - MA5_{t-1} = (C_t - C_{t-5}) / 5
 * - rising: 当前斜率 > 0
 * - justTurnedUp: 当前斜率 > 0 且上一根斜率 <= 0
 */
export function evaluateMaSlopeState(values, period = 5) {
  const series = maSeries(values, period);
  const n = series.length;
  if (n < period + 2) {
    return { currentMa: null, prevMa: null, slope: null, prevSlope: null, isRising: false, isJustTurnedUp: false };
  }
  const curMa = series[n - 1];
  const prevMa = series[n - 2];
  const prevPrevMa = series[n - 3];
  const slope = curMa - prevMa;
  const prevSlope = prevMa - prevPrevMa;
  return {
    currentMa: curMa,
    prevMa,
    slope,
    prevSlope,
    isRising: slope > 1e-12,
    isJustTurnedUp: slope > 1e-12 && prevSlope <= 1e-12,
  };
}

export function compareValues(op, left, right, prevLeft = null, prevRight = null) {
  if (left === null || left === undefined || right === null || right === undefined) {
    return false;
  }
  switch (op) {
    case 'above':
    case 'gt':
      return Number(left) > Number(right);
    case 'gte':
      return Number(left) >= Number(right);
    case 'below':
    case 'lt':
      return Number(left) < Number(right);
    case 'lte':
      return Number(left) <= Number(right);
    case 'crossUp':
      return (
        prevLeft !== null &&
        prevRight !== null &&
        Number(prevLeft) <= Number(prevRight) &&
        Number(left) > Number(right)
      );
    case 'crossDown':
      return (
        prevLeft !== null &&
        prevRight !== null &&
        Number(prevLeft) >= Number(prevRight) &&
        Number(left) < Number(right)
      );
    case 'between':
      return Array.isArray(right) && Number(left) >= Number(right[0]) && Number(left) <= Number(right[1]);
    default:
      throw new Error(`unsupported_operator:${op}`);
  }
}
