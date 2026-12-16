import assert from 'node:assert/strict';
import test from 'node:test';
import { entryFromBars, entryBudget, routeExit, atDrawdown, firstEntry } from '../scripts/swing-entry.mjs';
import { signal, runPortfolio, POOLS } from '../scripts/bluechip-engine.mjs';
import { newState, markState, applyTrade } from '../paper/desk.mjs';

const prices = last => Array.from({ length: 150 }, (_, i) => {
  const close = i === 149 ? last : i === 148 ? 95 : 70 + i * 0.2;
  return { open: close, high: close + 0.3, low: close - 0.3, close, volume: 10000 };
});
function assess(market, last, mode = 'adaptive') {
  const bars = prices(last);
  return entryFromBars(bars, signal(bars), { market, mode });
}

test('精确落在 8% 或 5% 边界可触发，一分钱以外不放宽', () => {
  assert(atDrawdown(92,100,.08));
  assert(atDrawdown(95,100,.05));
  assert(!atDrawdown(92.01,100,.08));
  assert(!atDrawdown(0,100,.08));
});

test('相同行情走不同入场路径，原始模式仍可复算', () => {
  const cn = assess('SH', 95.5);
  const us = assess('US', 97.6);
  assert.equal(cn.route, 'pullback');
  assert.equal(cn.direction, 'below');
  assert(cn.confirmed && cn.dropPct >= 3 && cn.dropPct < 8);
  assert.equal(us.route, 'reclaim');
  assert.equal(us.direction, 'above');
  assert(us.confirmed);
  assert(!assess('US', 95.5).confirmed);
  assert(!assess('SZ', 97.6).confirmed);
  assert(!assess('SH', 95.5,'classic').confirmed);
  assert(!assess('US', 97.6,'classic').confirmed);
  assert(!assess('SH', 94.9).confirmed);
  assert(!assess('US', 101).confirmed);
  assert.throws(() => assess('US', 95,'typo'), /invalid_entry_mode/);
});

test('走弱或异常波动时不前移折价线，趋势不能连日重复报', () => {
  const s = { high: 100, close: 96, prior: 95, average: 98 };
  const indicators = { market: 'SH', ma60: 94, priorMa60: 95, atr14: 1 };
  assert(!firstEntry(s, indicators).confirmed);
  assert(!firstEntry(s, { ...indicators, priorMa60: 93, atr14: 5 }).confirmed);
  assert(!firstEntry({ ...s, average: 95.5 }, { ...indicators, market: 'US', priorMa60: 93, priorMa20: 94 }).confirmed);
});

test('美股趋势仓只开半笔且跌破 60 日线退出，A 股回踩须修复至均线并覆盖收益线', () => {
  assert.equal(entryBudget(3000, 'reclaim'), 1500);
  assert.equal(entryBudget(3000, 'pullback'), 3000);
  assert.equal(routeExit('reclaim', { close: 105, ma60: 95 }), null);
  assert.equal(routeExit('reclaim', { close: 94, ma60: 95 }).kind, 'time');
  const args = { close: 101, average: 101, avgCost: 100 };
  assert.equal(routeExit('pullback', args).kind, 'tp');
  assert.equal(routeExit('pullback', { ...args, average: 102 }), null);
  assert.equal(routeExit('pullback', { ...args, avgCost: 101 }), null);
  assert.equal(routeExit('classic', args), null);
});

test('模拟帐本按路径执行额度、禁加仓、平仓清理及市场隔离', () => {
  const account = newState('US'), now = Date.now();
  const mark = (price, ms) => markState(account, { asOf: new Date(now - ms).toISOString(),
    prices: Object.fromEntries(POOLS.US.map(s => [s, price])) });
  mark(100, 4000);
  const order = { account: 'strategy', sleeve: 'swing', symbol: 'KO.US', side: 'buy', shares: 17, entryRoute: 'reclaim' };
  assert.throws(() => applyTrade(account, order), /budget/);
  assert.throws(() => applyTrade(account, { ...order, entryRoute: 'pullback' }), /invalid_entry_route/);
  applyTrade(account, { ...order, shares: 16 });
  mark(102, 3000);
  assert.throws(() => applyTrade(account, { ...order, entryRoute: 'classic', shares: 1 }), /single_ticket/);
  applyTrade(account, { ...order, side: 'sell', shares: 16 });
  assert.equal(account.strategy.trades.at(-1).entryRoute, 'reclaim');
  assert.equal(account.strategy.positions['KO.US'].entryRoute, undefined);
  assert.equal(account.strategy.trades.length, 2);
});

test('组合研究可选分市场模式，只在下一次开盘成交，不改历史对照默认设置', () => {
  const rows = [...prices(97.6), ...prices(97.6).slice(-1)].map((b, i) => ({
    ...b, symbol: 'KO.US', event_time: new Date(Date.UTC(2025, 0, i + 1)).toISOString(),
  }));
  const args = [rows, ['KO.US'], '2025-04-01', '2025-06-01', 'B', 1, 'permanent'];
  assert.equal(runPortfolio(...args).buys, 0);
  assert.equal(runPortfolio(...args, 'adaptive').ledger[0].date, rows.at(-1).event_time.slice(0, 10));
});

test('组合分市场回放缺失交易日不追旧买点', () => {
  const rows = prices(97.6).map((b, i) => ({
    ...b, symbol: 'KO.US', event_time: new Date(Date.UTC(2025, 0, i + 1)).toISOString(),
  }));
  const last = rows.at(-1);
  rows.push({ ...last, symbol: 'SPY.US', event_time: '2025-05-31T20:00:00Z' });
  rows.push({ ...last, event_time: '2025-06-01T20:00:00Z' });
  const result = runPortfolio(rows,['KO.US','SPY.US'],'2025-04-01','2025-06-01','B',1,'permanent','adaptive');
  assert.equal(result.buys,0);
});
