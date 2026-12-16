import { parseSymbolMeta } from '../symbols.mjs';
import { dailyCloseTime, isSessionDate } from '../bar-dates.mjs';

/**
 * 行情与新闻源适配器集合（eastmoney、tencent 备用、yahoo、moomoo 只读、jin10、wallstreetcn、rss）
 * 硬边界 1：moomoo / longbridge 严格只读，任何试图调用下单、转账、换汇或读取凭据的行为直接抛出安全异常。
 */

const FORBIDDEN_BROKER_ACTIONS = new Set([
  'placeOrder',
  'cancelOrder',
  'modifyOrder',
  'transferFunds',
  'exchangeCurrency',
  'withdraw',
  'readCredentials',
]);

export function createReadOnlyMoomooAdapter(provider = {}) {
  return Object.freeze({
    name: 'moomoo',
    readOnly: true,
    async fetchQuote(symbol, options = {}) {
      if (typeof provider.fetchQuote === 'function') {
        return provider.fetchQuote(symbol, options);
      }
      throw new Error('moomoo_readonly_offline');
    },
    async fetchBars(symbol, timeframe, options = {}) {
      if (typeof provider.fetchBars === 'function') {
        return provider.fetchBars(symbol, timeframe, options);
      }
      throw new Error('moomoo_readonly_offline');
    },
    assertReadOnly(action) {
      if (FORBIDDEN_BROKER_ACTIONS.has(action)) {
        throw new Error(`hard_boundary_violation:broker_action_forbidden:${action}`);
      }
      return true;
    },
  });
}

/**
 * 计算 K 线或财务/融资数据的现实可见时间（available_time），严防未来信息泄漏
 * - 日线（1d）：A 股 15:00 收盘后可见，美股 16:00 ET 收盘后可见
 * - 分钟线（5m/10m/15m/30m/60m）：该根 K 线结束时刻可见
 * - 融资融券余额（margin_balance）：上交所/深交所次一交易日开市前（09:00）才公布前一交易日数据（量化规范 Phase 1核实）
 */
export function computeDataAvailableTime(eventTimeIso, dataType = '1d', market = 'SH') {
  if (dataType === 'margin_balance') {
    const dt = new Date(eventTimeIso);
    const nextDay = new Date(dt.getTime() + 24 * 60 * 60 * 1000);
    const yyyyMmDd = nextDay.toISOString().slice(0, 10);
    return `${yyyyMmDd}T09:00:00+08:00`;
  }
  if (dataType === '1d') {
    if (isSessionDate(eventTimeIso)) {
      return dailyCloseTime(eventTimeIso, market);
    }
  }
  return eventTimeIso;
}

/**
 * K 线序列完整性、停牌、缺 bar 与复权一致性检查
 */
export function inspectBarSeriesQuality(bars, options = {}) {
  if (!Array.isArray(bars) || bars.length === 0) {
    return {
      valid: false,
      totalBars: 0,
      suspendedCount: 0,
      missingGapCount: 0,
      adjTypeConsistent: true,
      futureLeakCount: 0,
      issues: ['empty_bars'],
    };
  }

  const asOfMs = options.asOfTime ? new Date(options.asOfTime).getTime() : Infinity;
  let suspendedCount = 0;
  let missingGapCount = 0;
  let futureLeakCount = 0;
  const adjTypes = new Set();
  const issues = [];
  let invalidCount = 0;

  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i];
    if (!b || typeof b !== 'object') { invalidCount++; continue; }
    if (!b.suspended && ![b.open, b.high, b.low, b.close].every(v => Number.isFinite(Number(v)) && Number(v) > 0)) invalidCount++;
    if (!Number.isFinite(Date.parse(b.event_time || b.eventTime))) invalidCount++;
    if (b.volume != null && (!Number.isFinite(Number(b.volume)) || Number(b.volume) < 0)) invalidCount++;
    if (b.amount != null && (!Number.isFinite(Number(b.amount)) || Number(b.amount) < 0)) invalidCount++;
    if (b.suspended || Number(b.volume) === 0) {
      suspendedCount += 1;
    }
    if (b.adj_type || b.adjType) {
      adjTypes.add(b.adj_type || b.adjType);
    }
    const availMs = new Date(b.available_time || b.availableTime || b.event_time || b.eventTime).getTime();
    if (!Number.isFinite(availMs)) invalidCount++;
    if (availMs > asOfMs) {
      futureLeakCount += 1;
    }
    if (i > 0 && options.expectedStepMs) {
      const prevMs = new Date(bars[i - 1]?.event_time || bars[i - 1]?.eventTime).getTime();
      const curMs = new Date(b.event_time || b.eventTime).getTime();
      if (curMs - prevMs > options.expectedStepMs * 1.5) {
        missingGapCount += 1;
      }
    }
  }

  if (invalidCount) issues.push(`invalid_bars:${invalidCount}`);
  const adjTypeConsistent = adjTypes.size <= 1;
  if (!adjTypeConsistent) {
    issues.push(`mixed_adjustment_types:${[...adjTypes].join(',')}`);
  }
  if (futureLeakCount > 0) {
    issues.push(`future_bars_detected:${futureLeakCount}`);
  }

  return {
    valid: adjTypeConsistent && futureLeakCount === 0 && invalidCount === 0,
    totalBars: bars.length,
    suspendedCount,
    missingGapCount,
    adjTypeConsistent,
    futureLeakCount,
    issues,
  };
}

export function normalizeQuotePayload(raw, sourceName, nowIso = new Date().toISOString()) {
  const meta = parseSymbolMeta(raw.symbol);
  const eventTime = raw.eventTime || raw.event_time || nowIso;
  const availableTime = raw.availableTime || raw.available_time || eventTime;
  const price = Number(raw.price);
  if (!(price > 0) || !Number.isFinite(price)) throw new Error('invalid_quote_price');
  const eventMs = Date.parse(eventTime), availableMs = Date.parse(availableTime);
  if (!Number.isFinite(eventMs) || !Number.isFinite(availableMs)
      || eventMs > availableMs || availableMs > Date.parse(nowIso)) throw new Error('invalid_quote_time');
  const positive = (v) => Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : price;
  const nonnegative = (v) => Number.isFinite(Number(v)) && Number(v) >= 0 ? Number(v) : 0;
  return {
    symbol: meta.symbol,
    market: meta.market,
    currency: meta.currency,
    price,
    prev_close: positive(raw.prevClose ?? raw.prev_close),
    open: positive(raw.open),
    high: positive(raw.high),
    low: positive(raw.low),
    volume: nonnegative(raw.volume),
    amount: nonnegative(raw.amount),
    suspended: raw.suspended ? 1 : 0,
    event_time: eventTime,
    available_time: availableTime,
    recorded_time: nowIso,
    source: sourceName,
  };
}

export {
  createEastmoneyAdapter,
  createStooqAdapter,
  createTencentAdapter,
  createYahooAdapter,
  fetchHistoricalBarsWithFallback,
  registerLiveMarketAdapters,
  rescaleHfqBarsToCurrentPrice,
} from './live.mjs';
