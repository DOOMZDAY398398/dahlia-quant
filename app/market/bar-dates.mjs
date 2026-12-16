import { exchangeSession } from './exchange-sessions.mjs';

const newYorkHour = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23',
});

export function isSessionDate(date) {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const parsed = new Date(date);
  return Number.isFinite(+parsed) && parsed.toISOString().slice(0, 10) === date;
}

export function dailyCloseTime(date, market) {
  if (market === 'US') {
    const official = exchangeSession(market, date);
    const offset = 21 - Number(newYorkHour.format(new Date(`${date}T21:00:00Z`)));
    const hour = official.closeAt ? Number(official.closeAt.slice(11, 13)) - offset : 16;
    return `${date}T${hour}:00:00-0${offset}:00`;
  }
  return `${date}T${market === 'HK' ? '16' : '15'}:00:00+08:00`;
}

export function barAvailableMs(bar, date, market) {
  const close = Date.parse(dailyCloseTime(date, market));
  const available = bar.available_time ?? bar.availableTime;
  const event = bar.event_time ?? bar.eventTime;
  const eventMs = event == null || isSessionDate(event) ? close : Date.parse(event);
  return Math.max(close, eventMs, available == null ? close : Date.parse(available));
}

// Shared by daily research and the paper desk. Zero-volume placeholders are not tradable sessions.
export function normalizeDailyBars(rows, market, { asOfMs = Date.now(), includeSuspended = false } = {}) {
  const byDate = new Map();
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row) continue;
    const eventTime = row.event_time || row.eventTime || row.date;
    const date = String(eventTime ?? '').slice(0, 10);
    if (!isSessionDate(date)) continue;
    const availableMs = barAvailableMs(row, date, market);
    if (!Number.isFinite(availableMs) || availableMs > asOfMs) continue;
    const open = Number(row.open), close = Number(row.close);
    const volume = Number(row.volume ?? 1);
    const suspended = Boolean(row.suspended) || volume === 0;
    if (!Number.isFinite(volume) || volume < 0) continue;
    if (!suspended && ![open, close].every(v => Number.isFinite(v) && v > 0)) continue;
    const rank = Date.parse(row.recorded_time ?? row.recordedTime ?? eventTime);
    if (byDate.get(date)?.rank > rank) continue;
    const high = Number(row.high), low = Number(row.low);
    byDate.set(date, {
      date, open, close, volume, suspended, availableMs, rank,
      adjType: row.adj_type ?? row.adjType ?? null,
      high: Number.isFinite(high) ? Math.max(high, open, close) : Math.max(open, close),
      low: Number.isFinite(low) && low > 0 ? Math.min(low, open, close) : Math.min(open, close),
    });
  }
  return [...byDate.values()].filter(row => includeSuspended || !row.suspended)
    .sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * 截取末尾连续同一复权口径 (adj_type / adjType) 的 K 线，避免 raw <-> qfq 切换制造假断崖
 */
export function sliceContiguousAdjustment(bars) {
  if (!Array.isArray(bars) || bars.length === 0) return [];
  const getAdj = (b) => b?.adj_type ?? b?.adjType ?? null;
  let lastAdj = null;
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    const a = getAdj(bars[i]);
    if (a) {
      lastAdj = a;
      break;
    }
  }
  if (!lastAdj) return bars;
  let startIdx = 0;
  for (let i = bars.length - 1; i >= 0; i -= 1) {
    const a = getAdj(bars[i]);
    if (a && a !== lastAdj) {
      startIdx = i + 1;
      break;
    }
  }
  return startIdx > 0 ? bars.slice(startIdx) : bars;
}

/**
 * 检出 K 线序列中所有复权口径切换断点索引
 */
export function detectAdjustmentBreaks(bars) {
  if (!Array.isArray(bars) || bars.length < 2) return [];
  const getAdj = (b) => b?.adj_type ?? b?.adjType ?? null;
  const breaks = [];
  for (let i = 1; i < bars.length; i += 1) {
    const prevAdj = getAdj(bars[i - 1]);
    const nextAdj = getAdj(bars[i]);
    if (prevAdj && nextAdj && prevAdj !== nextAdj) {
      const prevClose = Number(bars[i - 1]?.close);
      const nextClose = Number(bars[i]?.close);
      breaks.push({
        index: i,
        prevDate: String(bars[i - 1]?.date ?? bars[i - 1]?.event_time ?? '').slice(0, 10),
        date: String(bars[i]?.date ?? bars[i]?.event_time ?? '').slice(0, 10),
        prevAdj,
        nextAdj,
        jumpPct: prevClose > 0 && Number.isFinite(nextClose) ? ((nextClose - prevClose) / prevClose) * 100 : null,
      });
    }
  }
  return breaks;
}
