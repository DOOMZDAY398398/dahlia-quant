/**
 * 各市场交易日历、交易时段与三类时间（event_time / available_time / recorded_time）转换
 * 遵循 量化规范 Phase 6与拓展方案 3.3 节：
 * 纽约交易日依据 America/New_York 时区动态换算（自动兼容冬令时/夏令时），绝不使用全年固定小时差。
 */

const FORMATTERS = new Map();

function getFormatter(timeZone) {
  if (!FORMATTERS.has(timeZone)) {
    FORMATTERS.set(
      timeZone,
      new Intl.DateTimeFormat('en-CA', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        weekday: 'short',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      })
    );
  }
  return FORMATTERS.get(timeZone);
}

export function getZonedParts(timestamp, timeZone = 'Asia/Shanghai') {
  const date = timestamp instanceof Date ? timestamp : new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`invalid_timestamp:${timestamp}`);
  }
  const parts = getFormatter(timeZone).formatToParts(date);
  const map = {};
  for (const part of parts) {
    if (part.type !== 'literal') {
      map[part.type] = part.value;
    }
  }
  const hour = Number(map.hour === '24' ? '0' : map.hour);
  const minute = Number(map.minute);
  const second = Number(map.second);
  return {
    dateStr: `${map.year}-${map.month}-${map.day}`,
    weekday: map.weekday,
    hour,
    minute,
    second,
    hhmm: hour * 100 + minute,
    timeZone,
  };
}

export function isWeekendInZone(timestamp, timeZone = 'Asia/Shanghai') {
  const { weekday } = getZonedParts(timestamp, timeZone);
  return weekday === 'Sat' || weekday === 'Sun';
}

/**
 * 判断市场当前处于哪个时段：
 * - closed: 休市
 * - pre_open: 盘前
 * - continuous: 连续竞价盘中
 * - tail_window: 尾盘观察窗口（如 A 股 14:30-15:00、美股 15:30-16:00）
 * - midday_break: 午间休市
 * - after_hours: 盘后结算时段
 */
export function getMarketSessionPhase(market, timestamp) {
  const tz = market === 'US' ? 'America/New_York' : 'Asia/Shanghai';
  const parts = getZonedParts(timestamp, tz);
  if (parts.weekday === 'Sat' || parts.weekday === 'Sun') {
    return { phase: 'closed', isOpen: false, localDate: parts.dateStr, hhmm: parts.hhmm, timeZone: tz };
  }

  if (market === 'SH' || market === 'SZ') {
    const t = parts.hhmm;
    if (t >= 915 && t < 930) {
      return { phase: 'pre_open', isOpen: false, localDate: parts.dateStr, hhmm: t, timeZone: tz };
    }
    if (t >= 930 && t <= 1130) {
      return { phase: 'continuous', isOpen: true, localDate: parts.dateStr, hhmm: t, timeZone: tz };
    }
    if (t > 1130 && t < 1300) {
      return { phase: 'midday_break', isOpen: false, localDate: parts.dateStr, hhmm: t, timeZone: tz };
    }
    if (t >= 1300 && t < 1430) {
      return { phase: 'continuous', isOpen: true, localDate: parts.dateStr, hhmm: t, timeZone: tz };
    }
    if (t >= 1430 && t <= 1500) {
      return { phase: 'tail_window', isOpen: true, localDate: parts.dateStr, hhmm: t, timeZone: tz };
    }
    if (t > 1500 && t <= 1600) {
      return { phase: 'after_hours', isOpen: false, localDate: parts.dateStr, hhmm: t, timeZone: tz };
    }
    return { phase: 'closed', isOpen: false, localDate: parts.dateStr, hhmm: t, timeZone: tz };
  }

  if (market === 'US') {
    const t = parts.hhmm;
    if (t >= 400 && t < 930) {
      return { phase: 'pre_open', isOpen: false, localDate: parts.dateStr, hhmm: t, timeZone: tz };
    }
    if (t >= 930 && t < 1530) {
      return { phase: 'continuous', isOpen: true, localDate: parts.dateStr, hhmm: t, timeZone: tz };
    }
    if (t >= 1530 && t <= 1600) {
      return { phase: 'tail_window', isOpen: true, localDate: parts.dateStr, hhmm: t, timeZone: tz };
    }
    if (t > 1600 && t <= 2000) {
      return { phase: 'after_hours', isOpen: false, localDate: parts.dateStr, hhmm: t, timeZone: tz };
    }
    return { phase: 'closed', isOpen: false, localDate: parts.dateStr, hhmm: t, timeZone: tz };
  }

  return { phase: 'closed', isOpen: false, localDate: parts.dateStr, hhmm: parts.hhmm, timeZone: tz };
}

/**
 * 判断 A 股 T+1 持仓在当前时间点是否已解锁可卖
 */
export function isTPlusOneLocked(lastBuyAtIso, nowIso, market = 'SH') {
  if (market !== 'SH' && market !== 'SZ') {
    return false;
  }
  if (!lastBuyAtIso) {
    return false;
  }
  const buyDate = getZonedParts(lastBuyAtIso, 'Asia/Shanghai').dateStr;
  const nowDate = getZonedParts(nowIso, 'Asia/Shanghai').dateStr;
  return buyDate >= nowDate;
}

/**
 * 判断行情是否已过期（默认超过 5 分钟 = 300,000 ms 不允许成交）
 */
export function isQuoteStale(quoteAvailableTimeIso, nowIso, maxStaleMs = 5 * 60 * 1000) {
  const quoteMs = new Date(quoteAvailableTimeIso).getTime();
  const nowMs = new Date(nowIso).getTime();
  if (Number.isNaN(quoteMs) || Number.isNaN(nowMs)) {
    return true;
  }
  return nowMs - quoteMs > maxStaleMs || quoteMs > nowMs;
}
