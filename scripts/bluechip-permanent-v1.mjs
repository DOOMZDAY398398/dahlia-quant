import { computeTradeCharges, COST_PRESETS } from '../app/market/portfolio/rules.mjs';
import { parseSymbolMeta, isLimitUpOrDown } from '../app/market/symbols.mjs';

export const POOLS = {
  US: ['KO.US', 'GOOGL.US', 'JNJ.US', 'SPY.US', 'XLF.US', 'IAU.US'],
  CN: ['600900.SH', '601088.SH', '600036.SH', '000333.SZ', '510300.SH', '518880.SH'],
};
export const INITIAL = 100000;
export function pauseIfBreached(equity, peak, paused = false) {
  return paused || equity <= 0.95 * Math.max(INITIAL, peak);
}
export function signal(bars) {
  if (bars.length < 61) return null;
  const recent = bars.slice(-60);
  const close = recent.at(-1).close;
  const prior = recent.at(-2).close;
  const high = Math.max(...recent.map((bar) => bar.close));
  const average = recent.slice(-20).reduce((sum, bar) => sum + bar.close, 0) / 20;
  return { close, prior, high, average, dip: close / high - 1 };
}
export function ratesFor(scale) {
  const original = COST_PRESETS['ledger-fees-v1'];
  return Object.fromEntries(Object.entries(original).map(([key, value]) => [key, key === 'name' ? `scale-${scale}` : value * scale]));
}
export function runPortfolio(rows, symbols, start, end, strategy, scale = 1) {
  const records = new Map(symbols.map((s) => [s, []]));
  const daily = new Map();
  for (const row of rows) {
    if (!records.has(row.symbol)) continue;
    records.get(row.symbol).push(row);
    const day = row.event_time.slice(0, 10);
    if (!daily.has(day)) daily.set(day, new Map());
    daily.get(day).set(row.symbol, row);
  }
  const dates = [...daily.keys()].filter((day) => day >= start && day <= end).sort();
  const history = new Map(symbols.map((s) => [s, records.get(s).filter((r) => r.event_time.slice(0, 10) < start)]));
  const positions = new Map(symbols.map((s) => [s, { core: 0, swing: 0, swingCost: 0, firstPrice: 0, firstDate: '', tranches: 0, lastMark: null }]));
  let cash = INITIAL, peak = INITIAL, paused = false, pauseDate = null, cost = 0, turnover = 0, buys = 0, sells = 0, swingBuys = 0, triggers = 0;
  const nav = [], ledger = [];
  const rates = ratesFor(scale);
  function trade(symbol, bar, side, shares, sleeve, date) {
    const meta = parseSymbolMeta(symbol);
    const charges = computeTradeCharges({ market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf, side, quotePrice: bar.open, shares, customRates: rates });
    if (side === 'buy' && charges.netAmount > cash + 1e-6) return null;
    cash += side === 'buy' ? -charges.netAmount : charges.netAmount;
    cost += charges.totalFriction; turnover += charges.grossAmount;
    if (side === 'buy') buys += 1; else sells += 1;
    ledger.push({ date, symbol, side, sleeve, shares, quote: bar.open, net: charges.netAmount, friction: charges.totalFriction });
    return charges;
  }
  for (const [idx, day] of dates.entries()) {
    const today = daily.get(day);
    let openEquity = cash;
    for (const [symbol, p] of positions) {
      const bar = today.get(symbol);
      openEquity += (p.core + p.swing) * (bar?.open ?? p.lastMark ?? 0);
    }
    if (strategy !== 'BH' && pauseIfBreached(openEquity, peak, paused)) {
      if (!paused) pauseDate = day;
      paused = true;
    }
    const soldToday = new Set();
    for (const symbol of symbols) {
      const bar = today.get(symbol), p = positions.get(symbol), bars = history.get(symbol), s = signal(bars);
      if (!bar || bar.suspended || bar.volume <= 0 || bar.open <= 0 || !s) continue;
      const meta = parseSymbolMeta(symbol), limit = isLimitUpOrDown(bar.open, bars.at(-1).close, meta.priceLimitPct, meta.tickDecimals);
      if (strategy !== 'BH' && p.swing && s.close > s.average && s.close > (p.swingCost / p.swing) * 1.03 && !limit.isLimitDown) {
        trade(symbol, bar, 'sell', p.swing, 'swing', day);
        p.swing = 0; p.swingCost = 0; p.firstPrice = 0; p.tranches = 0;
        soldToday.add(symbol);
      }
    }
    for (const symbol of symbols) {
      const bar = today.get(symbol), p = positions.get(symbol), bars = history.get(symbol), s = signal(bars);
      if (strategy !== 'BH') {
        const currentOpenEquity = cash + [...positions].reduce((sum, [key, pos]) =>
          sum + (pos.core + pos.swing) * (today.get(key)?.open ?? pos.lastMark ?? 0), 0);
        if (pauseIfBreached(currentOpenEquity, peak, paused)) {
          if (!paused) pauseDate = day;
          paused = true;
        }
      }
      if (!bar || bar.suspended || bar.volume <= 0 || bar.open <= 0 || !s) continue;
      const meta = parseSymbolMeta(symbol), limit = isLimitUpOrDown(bar.open, bars.at(-1).close, meta.priceLimitPct, meta.tickDecimals);
      if (limit.isLimitUp) continue;
      const lot = meta.lotSize;
      const buyBudget = (budget, sleeve) => {
        let shares = Math.floor(budget / bar.open / lot) * lot;
        while (shares > 0) {
          const charges = computeTradeCharges({ market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf, side: 'buy', quotePrice: bar.open, shares, customRates: rates });
          if (charges.netAmount <= Math.min(budget, cash) + 1e-6) break;
          shares -= lot;
        }
        if (shares < lot) return;
        const result = trade(symbol, bar, 'buy', shares, sleeve, day);
        if (!result) return;
        if (sleeve === 'core') p.core += shares;
        else {
          if (!p.swing) { p.firstPrice = result.execPrice; p.firstDate = day; }
          p.swing += shares; p.swingCost += result.netAmount; p.tranches += 1; swingBuys += 1;
        }
      };
      if (idx === 0 && (strategy === 'BH' || (strategy === 'A' && !paused))) {
        buyBudget(INITIAL * (strategy === 'BH' ? 1 / symbols.length : 0.6 / symbols.length), 'core');
      }
      if (strategy === 'BH' || paused || soldToday.has(symbol)) continue;
      const first = p.tranches === 0 && s.dip <= -0.08;
      const second = p.tranches === 1 && day > p.firstDate && s.close > p.firstPrice && bar.open > p.firstPrice && s.close > s.prior && s.dip <= -0.05;
      if (first || second) {
        triggers += 1;
        buyBudget(INITIAL * (strategy === 'A' ? 0.4 : 1) / symbols.length / 2, 'swing');
      }
    }
    let equity = cash, invested = 0;
    for (const symbol of symbols) {
      const bar = today.get(symbol), p = positions.get(symbol);
      if (bar && !bar.suspended && bar.close > 0) p.lastMark = bar.close;
      invested += (p.core + p.swing) * (p.lastMark ?? 0);
      if (bar) history.get(symbol).push(bar);
    }
    equity += invested;
    peak = Math.max(peak, equity);
    if (strategy !== 'BH' && pauseIfBreached(equity, peak, paused)) {
      if (!paused) pauseDate = day;
      paused = true;
    }
    nav.push({ day, equity, exposure: invested / equity });
  }
  let high = INITIAL, dd = 0;
  for (const point of nav) { high = Math.max(high, point.equity); dd = Math.max(dd, (high - point.equity) / high); }
  const endEquity = nav.at(-1).equity, years = dates.length / 252;
  const annual = (endEquity / INITIAL) ** (1 / years) - 1;
  return {
    start: dates[0], end: dates.at(-1), sessions: dates.length, netPct: (endEquity / INITIAL - 1) * 100,
    maxDrawdownPct: dd * 100, annualReturnPct: annual * 100, calmar: dd ? annual / dd : null,
    turnoverAnnualPct: turnover / (nav.reduce((a, x) => a + x.equity, 0) / nav.length) * 252 / nav.length * 100,
    cost, buys, sells, swingBuys, triggers, pauseDate,
    exposurePct: nav.reduce((a, x) => a + x.exposure, 0) / nav.length * 100,
    cash, endEquity, ledger, nav,
  };
}
