// Weekday closures from the exchanges. Weekends, including mainland makeup workdays, are closed.
// SSE 2025: https://www.sse.com.cn/disclosure/announcement/general/c/c_20241223_10767108.shtml
// SSE 2026: https://www.sse.com.cn/disclosure/dealinstruc/closed/c/c_20251222_10802510.shtml
// SZSE: https://www.szse.cn/disclosure/notice/t20241223_611283.html
// https://www.szse.cn/disclosure/notice/general/t20251222_618087.html
// NYSE: https://ir.theice.com/press/news-details/2024/NYSE-Group-Announces-2025-2026-and-2027-Holiday-and-Early-Closings-Calendar/default.aspx
// https://ir.theice.com/press/news-details/2025/NYSE-Group-Announces-2026-2027-and-2028-Holiday-and-Early-Closings-Calendar/default.aspx
// Additional 2025-01-09 closure: https://www.nyse.com/publicdocs/nyse/markets/american-options/rule-interpretations/2025/National_Day_of_Mourning_20250102.pdf
const closedDates = {
  CN: {
    2025: '01-01 01-28 01-29 01-30 01-31 02-03 02-04 04-04 05-01 05-02 05-05 06-02 10-01 10-02 10-03 10-06 10-07 10-08',
    2026: '01-01 01-02 02-16 02-17 02-18 02-19 02-20 02-23 04-06 05-01 05-04 05-05 06-19 09-25 10-01 10-02 10-05 10-06 10-07',
    // 待上交所/深交所 12 月中下旬发布 2027 年官方休市安排后补充 2027 条目；未发布前保持 unknown 以免误判停市日。
  },
  US: {
    2025: '01-01 01-09 01-20 02-17 04-18 05-26 06-19 07-04 09-01 11-27 12-25',
    2026: '01-01 01-19 02-16 04-03 05-25 06-19 07-03 09-07 11-26 12-25',
    2027: '01-01 01-18 02-15 03-26 05-31 06-18 07-05 09-06 11-25 12-24',
    2028: '01-17 02-21 04-14 05-29 06-19 07-04 09-04 11-23 12-25',
  },
};
const earlyClose = new Set([
  '2025-07-03', '2025-11-28', '2025-12-24', '2026-11-27', '2026-12-24',
  '2027-11-26', '2028-07-03', '2028-11-24',
]);
const nyHour = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' });
const closed = Object.freeze({ status: 'closed', openAt: null, closeAt: null });
const unknown = Object.freeze({ status: 'unknown', openAt: null, closeAt: null });
const cache = new Map();

export function exchangeSession(market, date) {
  const region = market === 'SH' || market === 'SZ' ? 'CN' : market;
  if (!Object.hasOwn(closedDates, region) || typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return unknown;
  const key = region + date;
  if (cache.has(key)) return cache.get(key);
  const day = new Date(date);
  if (!Number.isFinite(+day) || day.toISOString().slice(0, 10) !== date) return unknown;
  if ([0, 6].includes(day.getUTCDay())) return closed;
  const holidays = closedDates[region][date.slice(0, 4)];
  if (!holidays) return unknown;
  if (holidays.includes(date.slice(5))) return closed;
  let openAt = date + 'T01:30:00.000Z', closeAt = date + 'T07:00:00.000Z';
  if (region === 'US') {
    const offset = 21 - Number(nyHour.format(new Date(date + 'T21:00:00Z')));
    openAt = date + 'T' + (9 + offset) + ':30:00.000Z';
    closeAt = date + 'T' + ((earlyClose.has(date) ? 13 : 16) + offset) + ':00:00.000Z';
  }
  const session = Object.freeze({ status: 'open', openAt, closeAt });
  cache.set(key, session);
  return session;
}

// A holiday or a documented suspension is evidence. An absent/malformed quote is not.
export function calendarBarStatus(market, date, bar) {
  const schedule = exchangeSession(market, date);
  if (schedule.status === 'closed') return 'closed';
  const barDate = bar?.date ?? bar?.event_time?.slice(0, 10);
  if (bar && (barDate === undefined || barDate === date)) {
    if (bar.suspended === true || bar.suspended === 1 || (bar.volume != null && Number(bar.volume) === 0)) return 'suspended';
    if ([bar.open, bar.close].every(p => Number.isFinite(p) && p > 0)) return 'traded';
  }
  return schedule.status === 'open' ? 'missing' : 'unknown';
}

// On otherwise open equity sessions, these bank holidays do not advance cash settlement.
// NYSE Rule 12 and Federal Reserve K.8: https://www.federalreserve.gov/aboutthefed/k8.htm
export function usEquityBankHoliday(date) {
  const weekday = new Date(date).getUTCDay();
  const monthDay = date.slice(5);
  const columbusDay = weekday === 1 && monthDay >= '10-08' && monthDay <= '10-14';
  const veteransDay = monthDay === '11-11' || (weekday === 1 && monthDay === '11-12');
  return columbusDay || veteransDay;
}
