import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { computeTradeCharges, COST_MODEL } from '../app/market/portfolio/rules.mjs';
import { parseSymbolMeta } from '../app/market/symbols.mjs';
import { withWorkspaceWrite, writeFileAtomic } from '../scripts/workspace-snapshots.mjs';
import { INITIAL, POOLS, pauseIfBreached } from '../scripts/bluechip-engine.mjs';
import { entryBudget } from '../scripts/swing-entry.mjs';

export function newState(group) {
  if (!Object.hasOwn(POOLS, group)) throw new Error('unknown_market');
  const makeAccount = () => ({ cash: INITIAL, peak: INITIAL, paused: false, positions: {}, trades: [], reviews: [] });
  return { group, currency: group === 'US' ? 'USD' : 'CNY', quotes: null, strategy: makeAccount(), benchmark: makeAccount() };
}
export function equity(account, quotes) {
  return account.cash + Object.entries(account.positions).reduce((sum, [symbol, p]) =>
    sum + ((p.core + p.swing) ? (p.core + p.swing) * (quotes?.prices?.[symbol] ?? NaN) : 0), 0);
}
export function markState(state, quotes) {
  verifyReviews(state.strategy);
  const time = Date.parse(quotes?.asOf);
  if (!Number.isFinite(time) || time > Date.now() + 60000) throw new Error('invalid_quote_time');
  if (state.quotes && time <= Date.parse(state.quotes.asOf)) throw new Error('quote_time_must_advance');
  for (const symbol of POOLS[state.group]) {
    if (!(Number.isFinite(quotes.prices?.[symbol]) && quotes.prices[symbol] > 0)) throw new Error(`missing_price:${symbol}`);
  }
  const account = state.strategy;
  const value = equity(account, quotes);
  if (!Number.isFinite(value) || !Number.isFinite(equity(state.benchmark, quotes))) throw new Error('invalid_account_equity');
  state.quotes = quotes;
  account.peak = Math.max(account.peak, value);
  account.paused = pauseIfBreached(value, account.peak, account.paused);
  return state;
}
function reviewDigest(entry) {
  const { hash, ...payload } = entry;
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}
export function verifyReviews(account) {
  let previousHash = null;
  for (const entry of account.reviews ?? []) {
    if (entry.previousHash !== previousHash || entry.hash !== reviewDigest(entry)) {
      throw new Error('review_audit_chain_invalid');
    }
    previousHash = entry.hash;
  }
}
export function reviewResume(state, reason, now = Date.now()) {
  const account = state.strategy;
  verifyReviews(account);
  if (!account.paused) throw new Error('account_not_paused');
  if (typeof reason !== 'string' || [...reason.trim().replace(/\s/g, '')].length < 6) {
    throw new Error('review_reason_too_short');
  }
  const observedAt = Date.parse(state.quotes?.observedAt ?? state.quotes?.asOf);
  if (!Number.isFinite(observedAt) || now - observedAt > 15 * 60000 || now < observedAt) {
    throw new Error('fresh_quotes_required');
  }
  const value = equity(account, state.quotes);
  if (!(value > INITIAL * 0.95)) throw new Error('below_initial_capital_guard');
  const reviews = account.reviews ?? [];
  const entry = {
    timestamp: new Date(now).toISOString(),
    equity: value,
    peak: account.peak,
    reason: reason.trim(),
    previousHash: reviews.at(-1)?.hash ?? null,
  };
  entry.hash = reviewDigest(entry);
  account.reviews = [...reviews, entry];
  account.peak = value;
  account.paused = false;
  return state;
}
export function applyTrade(state, { account: name, symbol, side, shares, sleeve, entryRoute = null }) {
  verifyReviews(state.strategy);
  if (!['strategy','benchmark'].includes(name) || !Object.hasOwn(POOLS, state.group) || !POOLS[state.group].includes(symbol)
      || !['buy','sell'].includes(side) || !['core','swing'].includes(sleeve)) throw new Error('invalid_trade');
  const quotes = state.quotes;
  const observedAt = quotes?.observedBySymbol
    ? quotes.observedBySymbol[symbol] : quotes?.observedAt ?? quotes?.asOf;
  const quoteTime = Date.parse(observedAt);
  const age = Date.now() - quoteTime;
  if (!Number.isFinite(age) || age > 15 * 60000 || age < 0) throw new Error('fresh_quotes_required');
  const account = state[name], meta = parseSymbolMeta(symbol);
  if (!Number.isSafeInteger(shares) || shares <= 0 || shares % meta.lotSize) throw new Error('invalid_lot');
  if (name === 'benchmark' && (side !== 'buy' || sleeve !== 'core' || account.positions[symbol])) throw new Error('benchmark_buy_once');
  const position = account.positions[symbol] ?? { core: 0, swing: 0, swingCost: 0, firstPrice: 0, tranches: 0, firstTime: null };
  const route = position.tranches ? position.entryRoute : entryRoute;
  if (name === 'strategy') {
    if (side === 'buy' && sleeve === 'swing') {
      if (route && !['classic', meta.market === 'US' ? 'reclaim' : 'pullback'].includes(route)) {
        throw new Error('invalid_entry_route');
      }
      if (position.tranches && route === 'reclaim') throw new Error('trend_position_single_ticket');
    }
    if (side === 'buy' && pauseIfBreached(equity(account, state.quotes), account.peak, account.paused)) throw new Error('risk_pause');
    if (side === 'sell' && sleeve === 'core') throw new Error('core_is_long_term');
    if (side === 'sell' && meta.tPlusOne && position.lastBuyDay === new Date(state.quotes.asOf).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' })) throw new Error('t_plus_one');
    if (side === 'buy' && sleeve === 'core' && position.core) throw new Error('core_buy_once');
    if (side === 'buy' && sleeve === 'swing' && (position.tranches >= 2 ||
        (position.tranches && state.quotes.prices[symbol] <= position.firstPrice))) throw new Error('no_averaging_down');
  }
  if (side === 'sell' && shares !== position[sleeve]) throw new Error('sell_entire_sleeve');
  const quotePrice = state.quotes.prices[symbol];
  if (!Number.isFinite(quotePrice) || quotePrice <= 0) throw new Error(`missing_price:${symbol}`);
  const charges = computeTradeCharges({ market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf, side, quotePrice, shares, costModel: COST_MODEL });
  if (!(charges.execPrice > 0) || !(charges.netAmount > 0)
      || !Number.isFinite(charges.netAmount) || !Number.isFinite(charges.totalFriction)) throw new Error('invalid_trade_amount');
  const budget = name === 'benchmark' ? INITIAL / 6 : sleeve === 'core' ? INITIAL * 0.6 / 6 : entryBudget(INITIAL * 0.4 / 12, route);
  if (side === 'buy' && (charges.netAmount > account.cash || charges.netAmount > budget + 1e-6)) throw new Error('cash_or_budget_exceeded');
  const cashAfter = account.cash + (side === 'buy' ? -charges.netAmount : charges.netAmount);
  const sharesAfter = position[sleeve] + (side === 'buy' ? shares : -shares);
  if (!Number.isFinite(cashAfter) || !Number.isSafeInteger(sharesAfter)) throw new Error('invalid_trade_amount');
  account.cash = cashAfter;
  position[sleeve] = sharesAfter;
  if (sleeve === 'swing') {
    if (side === 'buy') {
      if (!position.tranches) { position.firstPrice = charges.execPrice; position.firstTime = state.quotes.asOf; if (route) position.entryRoute = route; }
      position.tranches += 1; position.swingCost += charges.netAmount;
      position.lastBuyDay = new Date(state.quotes.asOf).toLocaleDateString('en-CA', { timeZone: 'Asia/Shanghai' });
    } else { position.swingCost = 0; position.firstPrice = 0; position.firstTime = null; position.tranches = 0; delete position.entryRoute; }
  }
  account.positions[symbol] = position;
  account.trades.push({ timestamp: state.quotes.asOf, quoteObservedAt: new Date(quoteTime).toISOString(),
    priceSource: state.quotes.sources?.[symbol] || 'quoted',
    symbol, side, shares, sleeve, ...(sleeve === 'swing' && route ? { entryRoute: route } : {}), ...charges });
  if (name === 'strategy') account.paused = pauseIfBreached(equity(account, state.quotes), account.peak, account.paused);
  return state;
}
function main() {
  const [command, group, ...args] = process.argv.slice(2);
  if (!Object.hasOwn(POOLS, group)) throw new Error('usage: node paper/desk.mjs init|mark|trade|review-resume|status US|CN ...');
  const file = fileURLToPath(new URL(`./${group.toLowerCase()}-account.json`, import.meta.url));
  const execute = () => {
    if (command === 'init') {
      writeFileSync(file, JSON.stringify(newState(group), null, 2) + '\n', { flag: 'wx' });
      return;
    }
    const state = JSON.parse(readFileSync(file));
    verifyReviews(state.strategy);
    if (command === 'mark') markState(state, JSON.parse(readFileSync(args[0])));
    else if (command === 'review-resume') reviewResume(state, args[0]);
    else if (command === 'trade') {
      const [account, symbol, side, shares, sleeve, entryRoute] = args;
      applyTrade(state, { account, symbol, side, shares: Number(shares), sleeve, entryRoute });
    } else if (command !== 'status') throw new Error('unknown_command');
    if (command !== 'status') writeFileAtomic(file, JSON.stringify(state, null, 2) + '\n');
    console.log(JSON.stringify(state, null, 2));
  };
  if (command === 'status') execute();
  else withWorkspaceWrite(execute);
}
if (process.argv[1]) {
  let script;
  try { script = realpathSync(process.argv[1]); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  if (script && import.meta.url === pathToFileURL(script).href) main();
}
