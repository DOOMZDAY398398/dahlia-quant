import assert from 'node:assert/strict';
import test from 'node:test';
import { computeTradeCharges, COST_PRESETS } from '../app/market/portfolio/rules.mjs';
import { runThreeBucket } from '../scripts/three-bucket-engine.mjs';

const coreSymbols = ['VOO.US', 'GOOGL.US', 'KO.US', 'AAPL.US', 'BRK.B.US'];
const gambleSymbols = ['NVDA.US', 'TSLA.US', 'SMH.US'];
const symbols = [...coreSymbols, ...gambleSymbols];
const sessions = [
  '2025-01-02', '2025-01-03', '2025-01-06', '2025-01-07', '2025-01-08',
  '2025-01-10', '2025-01-13', '2025-01-14', '2025-01-15',
];

// The 65 identical prior closes supply the full historical signal window.
function fixture(days, quote = () => 100) {
  const warmup = [];
  for (const d = new Date('2024-12-31T00:00:00Z'); warmup.length < 65; d.setUTCDate(d.getUTCDate() - 1)) {
    const date = d.toISOString().slice(0, 10);
    if (d.getUTCDay() !== 0 && d.getUTCDay() !== 6 && !['2024-11-28', '2024-12-25'].includes(date)) {
      warmup.unshift(date);
    }
  }
  return [...warmup, ...days].flatMap((date, index) => symbols.map(symbol => {
    const value = quote(symbol, index - warmup.length);
    const bar = typeof value === 'number' ? { open: value, close: value } : value;
    return { date, symbol, volume: 100_000, high: Math.max(bar.open, bar.close),
      low: Math.min(bar.open, bar.close), ...bar };
  }));
}

function simulate(bars, days, options = {}) {
  return runThreeBucket({ bars, start: days[0], end: days.at(-1), strategy: 'TB_CORE',
    annualCashRate: 0, ...options });
}

function near(actual, expected, tolerance = 0.00015) {
  assert.ok(Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `expected ${actual} to be within ${tolerance} of ${expected}`);
}

function sleeve(result, bucket, symbol) {
  return result.trades.filter(t => t.bucket === bucket && (!symbol || t.symbol === symbol));
}

test('当日收盘和未来涨跌不能改变此前的成交，昨日回调在次开盘买入', () => {
  const days = sessions.slice(0, 5);
  const quotes = [93, { open: 91, close: 94 }, 98, 130, 75];
  const make = prices => fixture(days, (symbol, i) => symbol === 'AAPL.US' && i >= 0 ? prices[i] : 100);
  const original = simulate(make(quotes), days);
  const revised = simulate(make([93, { open: 91, high: 180, low: 51, close: 55 }, 150, 200, 300]), days);
  const throughEntry = result => result.trades.filter(t => t.date <= days[1]);
  assert.deepEqual(throughEntry(original), throughEntry(revised));
  const entries = sleeve(original, 'swing', 'AAPL.US');
  assert.equal(entries[0].date, days[1]);
  assert.equal(entries[0].signalDate, days[0]);
  assert.equal(entries[0].side, 'buy');
  assert.equal(entries[0].quote, 91);
  const truncated = simulate(make(quotes).filter(b => b.date <= days[1]), days.slice(0, 2));
  assert.deepEqual(truncated.curve, original.curve.slice(0, 2));
  assert.deepEqual(truncated.trades, throughEntry(original));
});

test('蓝筹仅在反弹站上第一笔成交价且仍回调时二买，随后单只不能超 8%', () => {
  const days = sessions.slice(0, 5);
  const quotes = [93, { open: 92, close: 92 }, { open: 92, close: 94 }, 95, 94];
  const bars = fixture(days, (symbol, i) => symbol === 'KO.US' && i >= 0 ? quotes[i] : 100);
  const result = simulate(bars, days);
  const buys = sleeve(result, 'swing', 'KO.US').filter(t => t.side === 'buy');
  assert.deepEqual(buys.map(t => t.date), [days[1], days[3]]);
  assert.equal(buys[1].signalDate, days[2]);
  const allTrades = result.trades.filter(t => t.date <= days[3]);
  const cash = 100_000 - allTrades.reduce((sum, t) => sum + t.netAmount, 0);
  const stock = allTrades.reduce((sum, t) => sum + t.shares * (t.symbol === 'KO.US' ? 95 : 100), 0);
  const swing = buys.reduce((sum, t) => sum + t.shares * 95, 0);
  assert.ok(swing <= (cash + stock) * 0.08);
  assert.ok(buys[0].netAmount < 4_100 && swing > (cash + stock) * 0.075);
});

test('涨超 10% 才激活蓝筹移动止盈，收盘最高价回落 5% 后按次开盘扣双边费用', () => {
  const days = sessions.slice(0, 6);
  function replay(peak, multiplier = 1) {
    const quotes = [93, { open: 100, close: peak }, peak, peak * 0.96, peak * 0.948, { open: 102, close: 95 }];
    const bars = fixture(days, (symbol, i) => symbol === 'KO.US' && i >= 0 ? quotes[i] : 100);
    return simulate(bars, days, { costMultiplier: multiplier });
  }
  // 110.05 clears a fee-free 10% trigger, but falls short on the actual acquisition cost.
  assert.deepEqual(sleeve(replay(110.05), 'swing', 'KO.US').filter(t => t.side === 'sell'), []);
  for (const multiplier of [1, 2]) {
    const result = replay(116, multiplier);
    const trades = sleeve(result, 'swing', 'KO.US');
    const sales = trades.filter(t => t.side === 'sell');
    assert.equal(sales.length, 1);
    const sale = sales[0];
    assert.equal(sale.date, days[5]);
    assert.equal(sale.signalDate, days[4]);
    assert.equal(sale.quote, 102);
    near(sale.peakClose, 116);
    const buys = trades.filter(t => t.side === 'buy');
    assert.equal(buys.reduce((n, t) => n + t.shares, 0), sale.shares);
    const base = COST_PRESETS['ledger-fees-v1'];
    const customRates = { ...base, slippageRate: base.slippageRate * multiplier,
      usCommissionRate: base.usCommissionRate * multiplier };
    for (const t of [...buys, sale]) {
      const charge = computeTradeCharges({ market: 'US', side: t.side,
        quotePrice: t.quote, shares: t.shares, customRates });
      assert.equal(t.price, charge.execPrice);
      near(t.fee, charge.totalFee);
      near(t.netAmount, charge.netAmount);
    }
    const realized = sale.netAmount - buys.reduce((sum, t) => sum + t.netAmount, 0);
    near(sale.realizedPnl, realized);
    near(result.summary.lockedCashFlow, realized);
    near(result.curve.at(-1).lockedCashFlow, realized);
  }
});

test('赌博仓要求五日内有企稳，三个同时回调时总买入最多 10%、单只 5%，跌破成本 12% 后跳空止损', () => {
  const days = sessions.slice(0, 5);
  const quotes = [88, { open: 87, close: 88 }, { open: 88, close: 78 }, { open: 78, close: 76 }, 70];
  const bars = fixture(days, (symbol, i) => gambleSymbols.includes(symbol) && i >= 0 ? quotes[i] : 100);
  const result = simulate(bars, days, { strategy: 'TB_BARBELL' });
  const trades = sleeve(result, 'gamble');
  assert.deepEqual(trades.filter(t => t.date < days[2]), []);
  const buys = trades.filter(t => t.date === days[2] && t.side === 'buy');
  const spent = buys.reduce((sum, t) => sum + t.netAmount, 0);
  assert.ok(spent > 9_700 && spent <= 10_000);
  for (const buy of buys) {
    assert.ok(Number.isInteger(buy.shares) && buy.shares > 0);
    assert.ok(buy.netAmount <= 5_000);
    const sales = trades.filter(t => t.symbol === buy.symbol && t.side === 'sell');
    assert.equal(sales.length, 1);
    const sale = sales[0];
    assert.equal(sale.date, days[4]); // 78 is above 88% of the basis, 76 is below.
    assert.equal(sale.signalDate, days[3]);
    assert.equal(sale.quote, 70);
    assert.equal(sale.shares, buy.shares);
    near(sale.realizedPnl, sale.netAmount - buy.netAmount);
    assert.ok(sale.realizedPnl / buy.netAmount < -0.18);
    assert.ok(!trades.some(t => t.symbol === buy.symbol && t.date === sale.date && t.side === 'buy'));
  }
});

test('危机仓只在 VOO 较 60 日高点跌满 12% 后启用，随后移动止盈，始终保留底仓', () => {
  const days = sessions.slice(0, 7);
  const quotes = [89, { open: 89, close: 87 }, { open: 86, close: 94 }, 103, 98, 97, 95];
  const bars = fixture(days, (symbol, i) => symbol === 'VOO.US' && i >= 0 ? quotes[i] : 100);
  const result = simulate(bars, days);
  const trades = sleeve(result, 'crisis');
  assert.deepEqual(trades.map(t => [t.side, t.date]), [['buy', days[2]], ['sell', days[6]]]);
  assert.equal(trades[0].symbol, 'VOO.US');
  assert.equal(trades[0].signalDate, days[1]);
  const coreShares = sleeve(result, 'core', 'VOO.US')[0].shares;
  const swingShares = sleeve(result, 'swing', 'VOO.US').filter(t => t.date < days[2])
    .reduce((sum, t) => sum + t.shares, 0);
  const openEquity = result.curve[1].equity - (coreShares + swingShares); // VOO opens at 86 after a close at 87.
  assert.ok(trades[0].netAmount <= openEquity * 0.15 + 0.01);
  assert.equal(trades[1].shares, trades[0].shares);
  assert.ok(trades[1].realizedPnl > 0);
  assert.ok(sleeve(result, 'core').every(t => t.side === 'buy'));
});

test('4% 仅按实际闲置现金逐交易日复利；含首月的 DCA 于每月首个交易日入账', () => {
  const days = ['2025-01-02', '2025-01-31', '2025-02-03', '2025-02-04'];
  // At this price no bucket can afford one share. Every dollar and every accrual is observable.
  const bars = fixture(days, () => 250_000);
  for (const mode of ['lumpSum', 'dca']) {
    const contributions = mode === 'dca' ? [102_000, 0, 2_000, 0] : [100_000, 0, 0, 0];
    for (const annualCashRate of [0, 0.04]) {
      const { curve, trades, summary } = simulate(bars, days, { mode, annualCashRate });
      assert.equal(trades.length, 0);
      let cash = 0, interest = 0;
      for (const [i, point] of curve.entries()) {
        cash += contributions[i];
        const dailyInterest = cash * annualCashRate / 252;
        cash += dailyInterest;
        interest += dailyInterest;
        assert.equal(point.contribution, contributions[i]);
        near(point.dailyInterest, dailyInterest);
        near(point.cash, cash);
        near(point.equity, cash);
        near(point.lockedCashFlow, interest);
      }
      near(summary.contributed, contributions.reduce((a, b) => a + b, 0));
      near(summary.interest, interest);
      near(summary.realizedPnl, 0);
      near(summary.lockedCashFlow, interest);
      near(summary.maxDrawdownPct, 0);
      near(summary.twrPct, ((1 + annualCashRate / 252) ** days.length - 1) * 100);
    }
  }
});

test('每月新增底仓钱买昨日回调最深的股票，当日收盘大跌不能抢走额度', () => {
  const days = ['2025-01-02', '2025-01-31', '2025-02-03', '2025-02-04'];
  const bars = fixture(days, (symbol, i) => {
    if (symbol === 'AAPL.US' && i === 1) return 95;
    if (symbol === 'KO.US' && i === 2) return { open: 100, close: 70 };
    return 100;
  });
  const result = simulate(bars, days, { mode: 'dca' });
  const topups = sleeve(result, 'core').filter(t => t.date === days[2]);
  assert.equal(topups.length, 1);
  assert.equal(topups[0].symbol, 'AAPL.US');
  assert.ok(topups[0].shares >= 9 && topups[0].shares <= 10);
  assert.equal(result.summary.contributed, 104_000);
});

test('两个死拿基准以指定权重建立底仓，只买整数股，30% 现金对照单独保留', () => {
  const days = sessions.slice(0, 3), bars = fixture(days);
  for (const [strategy, stockFraction] of [['BH_100', 1], ['BH_70_30', 0.7]]) {
    const result = simulate(bars, days, { strategy });
    assert.equal(result.trades.length, coreSymbols.length);
    for (const symbol of coreSymbols) {
      const t = result.trades.find(trade => trade.symbol === symbol);
      const budget = 100_000 * stockFraction * (symbol === 'VOO.US' ? 0.7 : 0.075);
      assert.equal(t.date, days[0]);
      assert.equal(t.side, 'buy');
      assert.equal(t.bucket, 'core');
      assert.ok(Number.isInteger(t.shares) && t.shares > 0);
      assert.ok(t.netAmount <= budget && budget - t.netAmount < 101);
    }
    const spend = result.trades.reduce((sum, t) => sum + t.netAmount, 0);
    near(result.curve.at(-1).cash, 100_000 - spend);
    assert.ok(result.curve.at(-1).cash >= 100_000 * (1 - stockFraction) - 0.01);
  }
});

test('赌博仓收盘上涨超限后次开盘减仓，剩余仓位从收盘峰值回落 7% 止盈', () => {
  const days = sessions.slice(0, 5);
  const quotes = [{ open: 87, close: 89 }, { open: 89, close: 110 }, { open: 111, close: 104 },
    { open: 104, close: 102 }, { open: 97, close: 97 }];
  const bars = fixture(days, (symbol, i) => symbol === 'NVDA.US' && i >= 0 ? quotes[i] : 100);
  const result = simulate(bars, days, { strategy: 'TB_BARBELL' });
  const trades = sleeve(result, 'gamble', 'NVDA.US');
  const entry = trades.find(t => t.side === 'buy');
  const trim = trades.find(t => t.reasonCode === 'gamble_cap_trim');
  const exit = trades.find(t => t.reasonCode === 'trailing_stop');
  assert.equal(entry.date, days[1]);
  assert.equal(trim.date, days[2]);
  assert.equal(trim.signalDate, days[1]);
  assert.ok(trim.shares > 0 && trim.shares < entry.shares);
  assert.equal(exit.date, days[4]);
  assert.equal(exit.signalDate, days[3]);
  near(exit.peakClose, 110);
  assert.equal(trim.shares + exit.shares, entry.shares);
  near(trim.realizedPnl + exit.realizedPnl, trim.netAmount + exit.netAmount - entry.netAmount);
});

test('投入倍数、时间加权收益与回撤能逐日还原，月初注资不掩盖净值回撤', () => {
  const days = ['2025-01-02', '2025-01-31', '2025-02-03', '2025-02-04'];
  const prices = [100, 105, 90, 92];
  const bars = fixture(days, (_symbol, i) => i < 0 ? 100 : prices[i]);
  const { curve, trades, summary } = simulate(bars, days, { strategy: 'BH_100', mode: 'dca' });
  let cash = 0, shares = 0, units = 0, unit = 1, peak = 1, maxDrawdown = 0;
  for (const [i, point] of curve.entries()) {
    // New money arrives at the open, after the existing shares absorbed any overnight gap.
    const preDepositEquity = cash + shares * prices[i];
    const issuePrice = units ? preDepositEquity / units : 1;
    units += point.contribution / issuePrice;
    unit = point.equity / units;
    peak = Math.max(peak, unit);
    maxDrawdown = Math.max(maxDrawdown, 1 - unit / peak);
    near(point.unitNav, unit);
    cash = point.cash;
    for (const fill of trades.filter(t => t.date === point.date)) shares += fill.shares;
  }
  near(summary.maxDrawdownPct, maxDrawdown * 100);
  near(summary.investedMultiple, curve.at(-1).equity / 104_000);
  near(summary.totalReturnPct, (curve.at(-1).equity / 104_000 - 1) * 100);
  near(summary.twrPct, (unit - 1) * 100);
  assert.ok(maxDrawdown > 1 - curve[2].equity / curve[1].equity);
});

test('蓝筹二买后单笔跌 12% 只止损该笔，未触线的第一笔继续持有', () => {
  const days = sessions.slice(0, 5);
  const quotes = [93, { open: 80, close: 85 }, 96, { open: 96, close: 84 }, 82];
  const bars = fixture(days, (symbol, i) => symbol === 'BRK.B.US' && i >= 0 ? quotes[i] : 100);
  const result = simulate(bars, days);
  const trades = sleeve(result, 'swing', 'BRK.B.US');
  assert.deepEqual(trades.map(t => [t.date, t.side]),
    [[days[1], 'buy'], [days[2], 'buy'], [days[4], 'sell']]);
  const [first, second, stop] = trades;
  assert.ok(84 / (second.netAmount / second.shares) < 0.88);
  assert.ok(84 / (first.netAmount / first.shares) > 0.88);
  assert.equal(stop.shares, second.shares);
  assert.equal(stop.reasonCode, 'hard_stop');
  near(stop.realizedPnl, stop.netAmount - second.netAmount);
});

test('赌博仓跟踪止盈激活后跳水，同一收盘也跌破 12% 止损线时优先记硬止损', () => {
  const days = sessions.slice(0, 4);
  const quotes = [{ open: 87, close: 89 }, { open: 89, close: 105 },
    { open: 89, close: 76 }, { open: 72, close: 72 }];
  const bars = fixture(days, (symbol, i) => symbol === 'NVDA.US' && i >= 0 ? quotes[i] : 100);
  const result = simulate(bars, days, { strategy: 'TB_BARBELL' });
  const trades = sleeve(result, 'gamble', 'NVDA.US');
  assert.deepEqual(trades.map(t => [t.date, t.side]), [[days[1], 'buy'], [days[3], 'sell']]);
  const [buy, sale] = trades;
  const cost = buy.netAmount / buy.shares;
  assert.ok(105 / cost >= 1.15 && 1 - 76 / 105 >= 0.07 && 76 / cost <= 0.88);
  assert.equal(sale.activationDate, days[1]);
  assert.equal(sale.reasonCode, 'hard_stop');
  assert.equal(sale.signalDate, days[2]);
  assert.equal(sale.quote, 72);
  assert.equal(sale.shares, buy.shares);
  near(sale.realizedPnl, sale.netAmount - buy.netAmount);
});

test('三桶只接受有效年份和非负有限利率；缺省年份使用默认利率', () => {
  const days = sessions.slice(0, 2);
  const bars = fixture(days, () => 1e6);
  for (const schedule of [0, 2, '2025', [], new Date(), { 25: 0.04 }, { '02025': 0.04 },
    { '2025-00': 0.04 }, { '2025-13': 0.04 }, { 2025: -0.01 }, { 2025: Infinity }, { 2025: '0.04' }, { [Symbol()]: 0.04 }]) {
    assert.throws(() => simulate(bars, days, { cashRateSchedule: schedule }), /cash rate schedule/);
  }
  const run = simulate(bars, days, { cashRateSchedule: { 2025: 0.05 } });
  near(run.curve[0].dailyInterest, 100000 * 0.05 / 252);
  const monthlyRun = simulate(bars, days, { cashRateSchedule: { 2025: 0.05, '2025-01': 0.03 } });
  near(monthlyRun.curve[0].dailyInterest, 100000 * 0.03 / 252);
  const fallback = simulate(bars, days, { cashRateSchedule: { 2024: 0.05 }, annualCashRate: 0.02 });
  near(fallback.curve[0].dailyInterest, 100000 * 0.02 / 252);
});

test('三桶拒绝重复及无效日历日期，停牌首日的固定建仓顺延，不捏造停牌交易日', () => {
  const days = sessions.slice(0, 3);
  const bars = days.flatMap((date, i) => coreSymbols.map(symbol => ({
    symbol, date, open: 100, close: 100, volume: i === 1 || (i === 0 && symbol === 'VOO.US') ? 0 : 1000,
  })));
  assert.throws(() => simulate([...bars, bars[0]], days), /Duplicate bar/);
  assert.throws(() => simulate([{ ...bars[0], date: '2025-02-30' }], days), /Invalid bar date/);
  assert.throws(() => simulate([], days), /No sessions/);
  const first = simulate(bars.slice().reverse(), days, { strategy: 'BH_100' });
  assert.deepEqual(first.curve.map(p => p.date), [days[0], days[2]]);
  assert.equal(first.trades.find(t => t.symbol === 'VOO.US').date, days[2]);
  const dca = simulate(bars, days, { mode: 'dca' });
  assert.equal(dca.summary.contributed, 102000);
  assert.ok(dca.curve.every(p => Number.isFinite(p.unitNav) && Number.isFinite(p.exposurePct)));
  assert.ok(!dca.trades.some(t => t.reasonCode === 'dca_deepest'));
});

test('极短区间超大的年化收益不输出 Infinity', () => {
  const days = sessions.slice(0, 2);
  const bars = fixture(days, (_symbol, i) => i === 1 ? { open: 100, close: 10000 } : 100);
  const run = simulate(bars, days, { strategy: 'BH_100' });
  assert.equal(run.summary.cagrPct, null);
  assert.equal(run.summary.calmar, null);
  assert.ok(Number.isFinite(run.summary.totalReturnPct));
});
