import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeDailyBars } from '../app/market/bar-dates.mjs';
import { exchangeSession, calendarBarStatus, usEquityBankHoliday } from '../app/market/exchange-sessions.mjs';

test('中美单边休市、国内周末调休、美股半日与夏令时', () => {
  assert.equal(exchangeSession('US', '2026-11-26').status, 'closed');
  assert.equal(exchangeSession('SH', '2026-11-26').closeAt, '2026-11-26T07:00:00.000Z');
  assert.equal(exchangeSession('SZ', '2026-10-06').status, 'closed');
  assert.equal(exchangeSession('CN', '2026-10-10').status, 'closed');
  assert.deepEqual(exchangeSession('US', '2026-11-27'), {
    status: 'open', openAt: '2026-11-27T14:30:00.000Z', closeAt: '2026-11-27T18:00:00.000Z',
  });
  assert.equal(exchangeSession('US', '2025-07-03').closeAt, '2025-07-03T17:00:00.000Z');
  assert.equal(exchangeSession('US', '2025-01-09').status, 'closed');
  assert.equal(exchangeSession('US', '2026-07-02').closeAt, '2026-07-02T20:00:00.000Z');
  assert.equal(exchangeSession('US', '2027-12-31').status, 'open');
});

test('缺失行情、明确停牌、不同日期的行情与未知日历能分别识别', () => {
  const date = '2026-11-26', q = { date, open: 1, close: 1 };
  assert.equal(calendarBarStatus('CN', date, q), 'traded');
  assert.equal(calendarBarStatus('CN', date, { ...q, volume: 0 }), 'suspended');
  assert.equal(calendarBarStatus('CN', date, { date, suspended: true }), 'suspended');
  assert.equal(calendarBarStatus('CN', date), 'missing');
  assert.equal(calendarBarStatus('CN', date, { ...q, date: '2026-11-25' }), 'missing');
  assert.equal(calendarBarStatus('US', date), 'closed');
  assert.equal(calendarBarStatus('CN', '2027-01-04'), 'unknown');
  assert.equal(exchangeSession('US', '2026-02-31').status, 'unknown');
});

test('美股半日收盘可以确定日期行情，供应商较晚时间仍限制可见性', () => {
  const date = '2026-11-27', bar = { date, open: 10, close: 11 };
  const at = ts => ({ asOfMs: Date.parse(date + 'T' + ts + 'Z') });
  assert.equal(normalizeDailyBars([bar], 'US', at('17:59:59')).length, 0);
  assert.equal(normalizeDailyBars([bar], 'US', at('18:00:00')).length, 1);
  const late = { ...bar, event_time: date + 'T16:00:00-05:00' };
  assert.equal(normalizeDailyBars([late], 'US', at('18:01:00')).length, 0);
  assert.equal(normalizeDailyBars([late], 'US', at('21:00:00')).length, 1);
  assert.equal(normalizeDailyBars([{ ...bar, available_time: date+'T21:00:00Z' }], 'US', at('19:00:00')).length, 0);
});

test('股市照常交易的银行假日不推进美国证券现金交收', () => {
  for (const date of ['2026-10-12', '2026-11-11', '2018-11-12']) assert.ok(usEquityBankHoliday(date));
  for (const date of ['2026-10-13', '2026-11-12', '2028-11-10']) assert.equal(usEquityBankHoliday(date), false);
  assert.equal(exchangeSession('US', '2026-10-12').status, 'open');
});
