import { isSessionDate } from '../app/market/bar-dates.mjs';
import { COST_MODEL, COST_PRESETS, computeTradeCharges } from '../app/market/portfolio/rules.mjs';

export const CORE_SYMBOLS = Object.freeze(['VOO.US', 'GOOGL.US', 'KO.US', 'AAPL.US', 'BRK.B.US']);
export const GAMBLE_SYMBOLS = Object.freeze(['NVDA.US', 'TSLA.US', 'SMH.US']);
export const SYMBOLS = Object.freeze([...CORE_SYMBOLS, ...GAMBLE_SYMBOLS]);
export const STRATEGIES = Object.freeze(['BH_100', 'BH_70_30', 'TB_CORE', 'TB_BARBELL']);
// 南方东英美元货币市场基金（moomoo 现金宝）按历年美元利率周期参考年化收益率
export const CSOP_USD_MMF_RATES = Object.freeze({
  2020: 0.0045,
  2021: 0.0020,
  2022: 0.0185,
  2023: 0.0543,
  2024: 0.0528,
  2025: 0.0415,
  2026: 0.0360,
});
const CORE_WEIGHTS = [0.70, 0.075, 0.075, 0.075, 0.075];
const REASONS = {
  initial_core: '按固定权重建立长期底仓',
  dca_weighted: '月初新钱按基准权重买入',
  dca_deepest: '月初新钱投向前收盘距60日收盘高点跌幅最大的核心股',
  swing_dip: '前收盘距60日收盘高点回调至少6%，买第一笔',
  swing_rebound: '前收盘站上首笔成交价且离60日收盘高点仍有至少3%，买第二笔',
  gamble_dip: '前收盘回调至少10%，近5个交易日至少一天收阳或收盘较前日反弹',
  crisis_dip: 'VOO前收盘距60日收盘高点回调至少12%，从弹药池买入',
  trailing_stop: '移动止盈已激活，前收盘从持仓最高收盘价回撤达到卖出线',
  hard_stop: '前收盘比该笔含买入费用成本低至少12%，开盘止损',
  gamble_cap_trim: '前收盘赌博仓超出持仓上限，在次日开盘减仓',
};
const EPS = 1e-10;

function calendar(bars, end) {
  const byDay = new Map();
  for (const bar of bars) {
    if (!SYMBOLS.includes(bar.symbol)) continue;
    const date = bar.date ?? bar.event_time?.slice(0, 10);
    if (!isSessionDate(date)) throw new Error('Invalid bar date');
    if (date > end) continue;
    if (!byDay.has(date)) byDay.set(date, new Map());
    const session = byDay.get(date);
    if (session.has(bar.symbol)) throw new Error(`Duplicate bar: ${date} ${bar.symbol}`);
    const suspended = Boolean(bar.suspended) || Number(bar.volume) === 0;
    if (!suspended && (![bar.open, bar.close].every(Number.isFinite) || bar.open <= 0 || bar.close <= 0)) {
      throw new Error(`Invalid open/close: ${date} ${bar.symbol}`);
    }
    session.set(bar.symbol, { ...bar, suspended });
  }
  return [...byDay].filter(([, session]) => [...session.values()].some(b => !b.suspended)).sort(([a], [b]) => a.localeCompare(b));
}

export function firstEntrySignal(symbol, signal) {
  const gamble = GAMBLE_SYMBOLS.includes(symbol);
  const triggerDropPct = gamble ? 10 : 6;
  const dipReached = Boolean(signal && signal.dip + EPS >= triggerDropPct / 100);
  const waitingForRebound = dipReached && gamble && !signal.rebound;
  return { triggerDropPct, waitingForRebound, ready: dipReached && !waitingForRebound };
}

export function latestThreeBucketSignal(bars) {
  const history = { lastClose: null, date: null, bars: [], signal: null };
  for (const bar of bars.slice(-60)) observeHistory(history, bar.date, bar);
  return history.signal;
}

function observeHistory(history, date, bar) {
  if (!bar || bar.suspended) return;
  const up = bar.close > bar.open || (history.lastClose !== null && bar.close > history.lastClose);
  history.bars.push({ close: bar.close, up });
  if (history.bars.length > 60) history.bars.shift();
  history.lastClose = bar.close;
  history.date = date;
  if (history.bars.length === 60) {
    const high60 = Math.max(...history.bars.map(b => b.close));
    history.signal = { date, close: bar.close, high60, dip: 1 - bar.close / high60,
      rebound: history.bars.slice(-5).some(b => b.up) };
  }
}

// Largest integer in [0, limit] satisfying a monotone budget/weight constraint.
function affordable(limit, fits) {
  let lo = 0;
  let hi = limit;
  while (lo < hi) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    if (fits(mid)) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

const epoch = date => Date.parse(date + 'T00:00:00Z') / 86400000;

function moneyWeightedReturn(flows, end, endEquity) {
  const last = epoch(end);
  const terms = flows.map(({ date, amount }) => ({ years: (last - epoch(date)) / 365, amount }));
  if (terms.every(t => t.years === 0)) return null;
  // Solve in log(1+r) so negative annual returns remain above -100%.
  const difference = logRate => terms.reduce((pv, t) => pv + t.amount * Math.exp(logRate * t.years), -endEquity);
  let lo = -1, hi = 1;
  while (difference(lo) > 0 && lo > -2048) lo *= 2;
  while (difference(hi) < 0 && hi < 2048) hi *= 2;
  if (difference(lo) > 0 || difference(hi) < 0) return null;
  for (let i = 0; i < 100; i++) {
    const mid = (lo + hi) / 2;
    if (difference(mid) > 0) hi = mid;
    else lo = mid;
  }
  const pct = 100 * Math.expm1((lo + hi) / 2);
  return Number.isFinite(pct) ? pct : null;
}

export function runThreeBucket({ bars, start, end, strategy, mode = 'lumpSum',
  annualCashRate = 0.04, cashRateSchedule = null, costMultiplier = 1, initialCapital = 100000, monthlyContribution = 2000 }) {
  if (!STRATEGIES.includes(strategy) || !['lumpSum', 'dca'].includes(mode)) throw new Error('Invalid strategy or mode');
  if (!Array.isArray(bars) || !isSessionDate(start) || !isSessionDate(end) || !(start <= end) || !(initialCapital > 0) || ![initialCapital, monthlyContribution, annualCashRate, costMultiplier]
    .every(n => Number.isFinite(n) && n >= 0)) throw new Error('Invalid date range, capital or rate');
  if (cashRateSchedule !== null) {
    const proto = typeof cashRateSchedule === 'object' ? Object.getPrototypeOf(cashRateSchedule) : undefined;
    if (typeof cashRateSchedule !== 'object' || (proto !== Object.prototype && proto !== null)
        || Reflect.ownKeys(cashRateSchedule).some(year =>
          typeof year !== 'string' || !/^[1-9]\d{3}(?:-(?:0[1-9]|1[0-2]))?$/.test(year)
          || !Number.isFinite(cashRateSchedule[year]) || cashRateSchedule[year] < 0)) {
      throw new Error('Invalid cash rate schedule');
    }
  }


  const benchmark = strategy.startsWith('BH_');
  const barbell = strategy === 'TB_BARBELL';
  const coreWeight = benchmark ? (strategy === 'BH_100' ? 1 : 0.7) : 0.5;
  const swingWeight = benchmark ? 0 : barbell ? 0.1 : 0.2;
  const charges = (side, quotePrice, shares) => computeTradeCharges({
    market: 'US', side, quotePrice, shares, customRates: rates,
  });
  const preset = COST_PRESETS[COST_MODEL];
  const rates = { ...preset, slippageRate: preset.slippageRate * costMultiplier,
    usCommissionRate: preset.usCommissionRate * costMultiplier };
  if (rates.slippageRate >= 1 || rates.usCommissionRate >= 1) throw new Error('Invalid cost multiplier');
  const histories = Object.fromEntries(SYMBOLS.map(s => [s, { lastClose: null, date: null, bars: [], signal: null }]));
  const wallet = Object.fromEntries([...CORE_SYMBOLS, 'crisis', 'swing', 'gamble', 'pendingCore'].map(k => [k, 0]));
  const positions = new Map();
  const curve = [], trades = [], flows = [];
  const stats = { contributed: 0, interest: 0, realizedPnl: 0, fees: 0, slippage: 0, buyCount: 0, sellCount: 0 };
  let units = 0, peakNav = 1, maxDrawdown = 0, previousDate = null;
  let capSignal = null;
  const pendingFixed = new Map();
  let session, day, sold;
  const positionKey = (bucket, symbol) => bucket + '/' + symbol;
  const account = (bucket, symbol) => bucket === 'core' ? symbol : bucket;
  const openBar = symbol => {
    const bar = session.get(symbol);
    return bar && !bar.suspended ? bar : null;
  };
  const signal = symbol => {
    const observed = histories[symbol].signal;
    return observed?.date === previousDate ? observed : null;
  };
  const mark = (symbol, phase) => openBar(symbol)?.[phase] ?? histories[symbol].lastClose ?? 0;
  const cashBalance = () => Object.values(wallet).reduce((sum, cash) => sum + cash, 0);
  function valuation(phase) {
    const value = { core: 0, swing: 0, gamble: 0, crisis: 0 };
    for (const p of positions.values()) value[p.bucket] += p.shares * mark(p.symbol, phase);
    const invested = Object.values(value).reduce((sum, v) => sum + v, 0);
    return { value, invested, equity: cashBalance() + invested };
  }
  function observeDay() {
    for (const symbol of SYMBOLS) observeHistory(histories[symbol], day, session.get(symbol));
    previousDate = day;
  }
  function ranked(symbols) {
    return symbols.filter(s => signal(s)).sort((a, b) => signal(b).dip - signal(a).dip);
  }
  function record(side, p, fill, reasonCode, basis, entryDate, realizedPnl) {
    const fixed = reasonCode === 'initial_core' || reasonCode === 'dca_weighted';
    const sig = fixed ? null : signal(p.symbol);
    const after = valuation('open');
    trades.push({ date: day, side, bucket: p.bucket, symbol: p.symbol, price: fill.execPrice,
      shares: fill.shares, amount: fill.grossAmount, fee: fill.totalFee, realizedPnl,
      reason: REASONS[reasonCode], reasonCode, signalDate: fixed ? null : previousDate,
      signalClose: fixed ? null : histories[p.symbol].lastClose, high60: sig?.high60 ?? null,
      signalDrawdownPct: sig ? sig.dip * 100 : null, quote: fill.quotePrice, slippage: fill.slippageCost,
      netAmount: fill.netAmount, entryDate, averageCost: basis, peakClose: p.peakClose,
      peakDate: p.peakDate, activationDate: p.activationDate, equityAfter: after.equity,
      bucketValueAfter: after.value[p.bucket], positionValueAfter: p.shares * mark(p.symbol, 'open') });
    stats.fees += fill.totalFee;
    stats.slippage += fill.slippageCost;
    if (side === 'buy') stats.buyCount++;
    else stats.sellCount++;
  }
  function buy(bucket, symbol, budget, reasonCode, groupCap = Infinity, singleCap = Infinity) {
    const bar = openBar(symbol);
    const key = positionKey(bucket, symbol), a = account(bucket, symbol);
    if (!bar || sold.has(key)) return;
    budget = Math.min(budget, wallet[a]);
    const book = valuation('open');
    let p = positions.get(key);
    const existing = p?.shares ?? 0;
    const count = affordable(Math.min(Math.floor(budget / bar.open), Number.MAX_SAFE_INTEGER), n => {
      const fill = charges('buy', bar.open, n);
      const equityAfter = book.equity + n * bar.open - fill.netAmount;
      return fill.netAmount <= budget
        && (singleCap === Infinity || (existing + n) * bar.open <= singleCap * equityAfter + EPS)
        && (groupCap === Infinity || book.value[bucket] + n * bar.open <= groupCap * equityAfter + EPS);
    });
    if (!count) return;
    const fill = charges('buy', bar.open, count);
    if (!(fill.netAmount > 0)) return;
    if (!p) {
      p = { bucket, symbol, shares: 0, cost: 0, lots: [], tranches: 0, firstPrice: fill.execPrice,
        peakClose: null, peakDate: null, activationDate: null };
      positions.set(key, p);
    }
    wallet[a] -= fill.netAmount;
    p.cost += fill.netAmount;
    p.shares += count;
    p.tranches++;
    p.lots.push({ date: day, shares: count, cost: fill.netAmount });
    record('buy', p, fill, reasonCode, p.cost / p.shares, p.lots[0].date, null);
  }
  function sell(p, count, reasonCode, lots = p.lots) {
    const bar = openBar(p.symbol);
    if (!bar || !count) return;
    const fill = charges('sell', bar.open, count);
    let remaining = count, basis = 0;
    const entryDate = lots[0].date;
    for (const lot of lots) {
      const taken = Math.min(lot.shares, remaining);
      const cost = taken === lot.shares ? lot.cost : lot.cost * taken / lot.shares;
      basis += cost;
      lot.shares -= taken;
      lot.cost -= cost;
      remaining -= taken;
      if (!remaining) break;
    }
    if (remaining) throw new Error('Sell exceeds lots');
    const realized = fill.netAmount - basis;
    p.lots = p.lots.filter(lot => lot.shares);
    p.shares -= count;
    p.cost -= basis;
    const key = positionKey(p.bucket, p.symbol);
    if (!p.shares) positions.delete(key);
    wallet[p.bucket] += fill.netAmount;
    stats.realizedPnl += realized;
    sold.add(key);
    record('sell', p, fill, reasonCode, basis / count, entryDate, realized);
  }
  function exits() {
    for (const p of positions.values()) {
      const h = histories[p.symbol];
      if (p.bucket === 'core' || h.date !== previousDate || !openBar(p.symbol)) continue;
      const gambling = p.bucket === 'gamble';
      const fromPeak = p.peakClose === null ? 0 : 1 - h.lastClose / p.peakClose;
      // Evaluate both instructions against the same closing holdings and cost base.
      const trailTriggered = p.activationDate && fromPeak + EPS >= (gambling ? 0.07 : 0.05) &&
        (gambling || h.lastClose > 1.03 * p.cost / p.shares);
      if (p.bucket !== 'crisis') {
        const stopped = p.lots.filter(lot => h.lastClose <= 0.88 * lot.cost / lot.shares + EPS);
        if (stopped.length) sell(p, stopped.reduce((n, lot) => n + lot.shares, 0), 'hard_stop', stopped);
      }
      if (trailTriggered && p.shares) sell(p, p.shares, 'trailing_stop');
    }
  }
  // A prior close must breach a cap to emit a trim instruction. Opening quotes
  // only size that instruction; a new opening gap can drift until the next check.
  function trim(p, fraction, wholeGroup) {
    const bar = openBar(p.symbol);
    if (!bar) return;
    const book = valuation('open');
    const marked = wholeGroup ? book.value.gamble : p.shares * bar.open;
    if (marked <= book.equity * fraction + EPS) return;
    const underCap = n => {
      const proceeds = charges('sell', bar.open, n).netAmount;
      return marked - n * bar.open <= fraction * (book.equity + proceeds - n * bar.open) + EPS;
    };
    const count = underCap(p.shares) ? 1 + affordable(p.shares - 1, n => !underCap(n)) : p.shares;
    sell(p, count, 'gamble_cap_trim');
  }
  function reduceGambleRisk() {
    if (!capSignal) return;
    for (const symbol of capSignal.singles) {
      const p = positions.get(positionKey('gamble', symbol));
      if (p) trim(p, 0.05, false);
    }
    if (capSignal.group) {
      for (const symbol of capSignal.order) {
        const p = positions.get(positionKey('gamble', symbol));
        if (p) trim(p, 0.10, true);
      }
    }
  }
  function entries() {
    const crisis = signal(CORE_SYMBOLS[0]);
    if (crisis?.dip + EPS >= 0.12 && !positions.has(positionKey('crisis', CORE_SYMBOLS[0]))) {
      buy('crisis', CORE_SYMBOLS[0], Math.min(wallet.crisis / 2, valuation('open').equity * 0.15), 'crisis_dip', 0.15);
    }
    for (const symbol of ranked(CORE_SYMBOLS)) {
      const s = signal(symbol), p = positions.get(positionKey('swing', symbol));
      const first = !p && firstEntrySignal(symbol, s).ready;
      const second = p?.tranches === 1 && s.close > p.firstPrice && s.dip + EPS >= 0.03;
      if (first || second) buy('swing', symbol, valuation('open').equity * 0.04,
        first ? 'swing_dip' : 'swing_rebound', swingWeight, 0.08);
    }
    if (!barbell) return;
    for (const symbol of ranked(GAMBLE_SYMBOLS)) {
      const s = signal(symbol);
      if (firstEntrySignal(symbol, s).ready && !positions.has(positionKey('gamble', symbol))) {
        buy('gamble', symbol, wallet.gamble, 'gamble_dip', 0.10, 0.05);
      }
    }
  }
  function allocate(amount, initial) {
    if (!amount) return;
    if (benchmark || initial) {
      for (const [i, symbol] of CORE_SYMBOLS.entries()) {
        const portion = amount * coreWeight * CORE_WEIGHTS[i];
        wallet[symbol] += portion;
        if (!pendingFixed.has(symbol)) pendingFixed.set(symbol, []);
        const orders = pendingFixed.get(symbol);
        if (initial || !orders.some(order => order.reason === 'dca_weighted')) {
          orders.push({ budget: initial ? portion : Infinity, reason: initial ? 'initial_core' : 'dca_weighted' });
        }
      }
    } else {
      wallet.pendingCore += amount * coreWeight;
    }
    wallet.swing += amount * swingWeight;
    wallet.gamble += amount * (barbell ? 0.10 : 0);
    wallet.crisis += amount * (strategy === 'BH_100' ? 0 : 0.30);
  }
  function updatePeaks() {
    for (const p of positions.values()) {
      const bar = openBar(p.symbol);
      if (p.bucket === 'core' || !bar) continue;
      if (p.peakClose === null || bar.close > p.peakClose) {
        p.peakClose = bar.close;
        p.peakDate = day;
      }
      if (!p.activationDate) {
        const ratio = bar.close / (p.cost / p.shares);
        const armed = p.bucket === 'swing' ? ratio > 1.10 + EPS : ratio + EPS >= (p.bucket === 'gamble' ? 1.15 : 1.10);
        if (armed) p.activationDate = day;
      }
    }
  }
  for ([day, session] of calendar(bars, end)) {
    if (day < start) { observeDay(); continue; }
    const initial = curve.length === 0;
    const firstSessionOfMonth = previousDate?.slice(0, 7) !== day.slice(0, 7);
    const dca = mode === 'dca' && firstSessionOfMonth ? monthlyContribution : 0;
    const contribution = (initial ? initialCapital : 0) + dca;
    const issuePrice = initial ? 1 : valuation('open').equity / units;
    units += contribution / issuePrice;
    if (contribution) flows.push({ date: day, amount: contribution });
    stats.contributed += contribution;
    sold = new Set();
    if (initial) allocate(initialCapital, true);
    if (dca) allocate(dca, false);
    exits();
    for (const reason of ['initial_core', 'dca_weighted']) {
      for (const [symbol, orders] of pendingFixed) {
        if (!openBar(symbol)) continue;
        const index = orders.findIndex(order => order.reason === reason);
        if (index >= 0) buy('core', symbol, orders.splice(index, 1)[0].budget, reason);
        if (!orders.length) pendingFixed.delete(symbol);
      }
    }
    if (wallet.pendingCore > 0) {
      const target = ranked(CORE_SYMBOLS).find(openBar);
      if (target) {
        wallet[target] += wallet.pendingCore;
        wallet.pendingCore = 0;
        buy('core', target, Infinity, 'dca_deepest');
      }
    }
    if (barbell) reduceGambleRisk();
    if (!benchmark) entries();
    updatePeaks();
    let dailyInterest = 0;
    const dayYear = Number(day.slice(0, 4));
    const dayMonth = day.slice(0, 7);
    const dayAnnualRate = cashRateSchedule
      ? Object.hasOwn(cashRateSchedule, dayMonth)
        ? cashRateSchedule[dayMonth]
        : Object.hasOwn(cashRateSchedule, dayYear)
          ? cashRateSchedule[dayYear]
          : annualCashRate
      : annualCashRate;
    for (const a of Object.keys(wallet)) {
      const interest = wallet[a] * dayAnnualRate / 252;
      dailyInterest += interest;
      wallet[a] += interest;
    }
    stats.interest += dailyInterest;
    const { value, equity, invested } = valuation('close');
    if (!(equity > 0) || !Number.isFinite(equity) || !(units > 0) || !Number.isFinite(units)) {
      throw new Error(`Invalid portfolio value on ${day}`);
    }
    const unitNav = equity / units;
    peakNav = Math.max(peakNav, unitNav);
    maxDrawdown = Math.max(maxDrawdown, 1 - unitNav / peakNav);
    curve.push({ date: day, equity, unitNav, contribution, contributed: stats.contributed, cash: cashBalance(),
      interest: stats.interest, dailyInterest, realizedPnl: stats.realizedPnl, lockedCashFlow: stats.interest + stats.realizedPnl,
      exposurePct: (invested / equity) * 100, marketValues: value });
    if (barbell) {
      const closeValue = symbol => (positions.get(positionKey('gamble', symbol))?.shares ?? 0) * mark(symbol, 'close');
      const order = [...GAMBLE_SYMBOLS].sort((a, b) => closeValue(b) - closeValue(a));
      capSignal = { singles: order.filter(s => closeValue(s) > equity * 0.05 + EPS),
        group: value.gamble > equity * 0.10 + EPS, order };
    }
    observeDay();
  }
  if (!curve.length) throw new Error('No sessions in requested window');
  const last = curve.at(-1);
  const years = (epoch(last.date) - epoch(curve[0].date)) / 365;
  const rawAnnual = years > 0 ? last.unitNav ** (1 / years) - 1 : null;
  const annual = rawAnnual !== null && Number.isFinite(rawAnnual * 100) ? rawAnnual : null;
  const calmar = maxDrawdown > EPS && annual !== null ? annual / maxDrawdown : null;
  return { summary: { strategy, mode, annualCashRate, costMultiplier, start: curve[0].date, end: last.date,
    sessions: curve.length, ...stats, endEquity: last.equity, investedMultiple: last.equity / stats.contributed,
    totalReturnPct: 100 * (last.equity / stats.contributed - 1), twrPct: 100 * (last.unitNav - 1),
    cagrPct: annual === null ? null : annual * 100, xirrPct: moneyWeightedReturn(flows, last.date, last.equity),
    maxDrawdownPct: maxDrawdown * 100, calmar: Number.isFinite(calmar) ? calmar : null,
    lockedCashFlow: last.lockedCashFlow, cash: last.cash,
    averageExposurePct: curve.reduce((total, p) => total + p.exposurePct, 0) / curve.length },
  curve, trades };
}
