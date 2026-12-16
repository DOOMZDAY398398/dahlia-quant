import { computeTradeCharges, COST_PRESETS } from '../app/market/portfolio/rules.mjs';
import { entryFromBars, entryBudget, routeExit, atDrawdown } from './swing-entry.mjs';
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
export function createRiskReview(mode) {
  if (!['permanent', 'R1', 'R2'].includes(mode)) throw new Error('invalid_risk_mode');
  return { mode, paused: false, pauseIndex: null, lowClose: null, stableDays: 0,
    armed: true, episodeLow: null, events: [] };
}

export function observeRiskOpen(risk, equity, peak, index, day) {
  if (risk.paused) return;
  const boundary = risk.mode === 'R1' ? INITIAL * 0.95 : Math.max(INITIAL, peak) * 0.95;
  if (risk.mode === 'R2' && !risk.armed && equity > boundary) risk.armed = true;
  const newLow = risk.mode === 'R2' && risk.episodeLow !== null && equity < risk.episodeLow;
  if (equity <= boundary && (risk.armed || newLow || equity <= INITIAL * 0.95)) {
    risk.paused = true;
    risk.pauseIndex = index;
    risk.lowClose = null;
    risk.stableDays = 0;
    risk.events.push({ date: day, phase: 'open', type: 'pause', equity, peak });
  }
}

export function observeRiskClose(risk, equity, peak, index, day) {
  const before = risk.events.length;
  observeRiskOpen(risk, equity, peak, index, day);
  if (risk.events.length > before) risk.events.at(-1).phase = 'close';
  if (!risk.paused || risk.mode === 'permanent') return;
  if (risk.lowClose === null) {
    risk.lowClose = equity;
  } else if (equity < risk.lowClose) {
    risk.lowClose = equity;
    risk.stableDays = 0;
  } else {
    risk.stableDays += 1;
  }
  const elapsed = index - risk.pauseIndex;
  const recovered = risk.mode === 'R1'
    ? elapsed >= 5 && equity >= INITIAL * 0.965
    : elapsed >= 10 && equity > INITIAL * 0.95 &&
      (risk.stableDays >= 3 || equity >= peak * 0.97);
  if (recovered) {
    risk.events.push({ date: day, phase: 'close', type: 'resume', equity, peak });
    risk.paused = false;
    risk.episodeLow = risk.lowClose;
    risk.armed = risk.mode === 'R1' || equity > peak * 0.95;
  }
}

// Historical A/B research retains its original entry style unless explicitly
// comparing the regional rules. This is separate from the scanner's tier model.
export function runPortfolio(rows, symbols, start, end, strategy, scale = 1, riskMode = 'permanent', entryMode = 'classic') {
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
  let cash = INITIAL, peak = INITIAL, cost = 0, turnover = 0, buys = 0, sells = 0, swingBuys = 0, triggers = 0;
  const nav = [], ledger = [];
  const rates = ratesFor(scale);
  const risk = createRiskReview(riskMode);
  function trade(symbol, bar, side, shares, sleeve, date, reason, realizedPnl = null) {
    const meta = parseSymbolMeta(symbol);
    const charges = computeTradeCharges({ market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf, side, quotePrice: bar.open, shares, customRates: rates });
    if (side === 'buy' && charges.netAmount > cash + 1e-6) return null;
    cash += side === 'buy' ? -charges.netAmount : charges.netAmount;
    cost += charges.totalFriction; turnover += charges.grossAmount;
    if (side === 'buy') buys += 1; else sells += 1;
    ledger.push({ date, symbol, side, sleeve, shares, quote: bar.open, price: charges.execPrice,
      amount: charges.grossAmount, net: charges.netAmount, friction: charges.totalFriction, reason, realizedPnl });
    return charges;
  }
  for (const [idx, day] of dates.entries()) {
    const today = daily.get(day);
    let openEquity = cash;
    for (const [symbol, p] of positions) {
      const bar = today.get(symbol);
      openEquity += (p.core + p.swing) * (bar?.open ?? p.lastMark ?? 0);
    }
    if (strategy !== 'BH') observeRiskOpen(risk, openEquity, peak, idx, day);
    const soldToday = new Set();
    for (const symbol of symbols) {
      const bar = today.get(symbol), p = positions.get(symbol), bars = history.get(symbol), s = signal(bars);
      if (!bar || bar.suspended || bar.volume <= 0 || bar.open <= 0 || !s) continue;
      const meta = parseSymbolMeta(symbol), limit = isLimitUpOrDown(bar.open, bars.at(-1).close, meta.priceLimitPct, meta.tickDecimals);
      const exit = p.swing && p.route && routeExit(p.route, { ...s,
        ma60: bars.slice(-60).reduce((sum, b) => sum + b.close, 0) / 60, avgCost: p.swingCost / p.swing });
      const fixedExit = p.route !== 'reclaim' && p.swing && s.close > s.average && s.close > (p.swingCost / p.swing) * 1.03;
      if (strategy !== 'BH' && (fixedExit || exit) && !limit.isLimitDown) {
        const costs = computeTradeCharges({ market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf, side: 'sell', quotePrice: bar.open,
          shares: p.swing, customRates: rates });
        trade(symbol, bar, 'sell', p.swing, 'swing', day, exit?.reason ?? '前收盘站上20日均线且高于含费成本3%，次日开盘卖出',
          costs.netAmount - p.swingCost);
        p.swing = 0; p.swingCost = 0; p.firstPrice = 0; p.tranches = 0; p.route = null;
        soldToday.add(symbol);
      }
    }
    for (const symbol of symbols) {
      const bar = today.get(symbol), p = positions.get(symbol), bars = history.get(symbol), s = signal(bars);
      if (strategy !== 'BH') {
        const currentOpenEquity = cash + [...positions].reduce((sum, [key, pos]) =>
          sum + (pos.core + pos.swing) * (today.get(key)?.open ?? pos.lastMark ?? 0), 0);
        observeRiskOpen(risk, currentOpenEquity, peak, idx, day);
      }
      if (!bar || bar.suspended || bar.volume <= 0 || bar.open <= 0 || !s) continue;
      const meta = parseSymbolMeta(symbol), limit = isLimitUpOrDown(bar.open, bars.at(-1).close, meta.priceLimitPct, meta.tickDecimals);
      if (limit.isLimitUp) continue;
      const lot = meta.lotSize;
      const buyBudget = (budget, sleeve, reason, route = null) => {
        let shares = Math.floor(budget / bar.open / lot) * lot;
        while (shares > 0) {
          const charges = computeTradeCharges({ market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf, side: 'buy', quotePrice: bar.open, shares, customRates: rates });
          if (charges.netAmount <= Math.min(budget, cash) + 1e-6) break;
          shares -= lot;
        }
        if (shares < lot) return;
        const result = trade(symbol, bar, 'buy', shares, sleeve, day, reason);
        if (!result) return;
        if (sleeve === 'core') p.core += shares;
        else {
          if (!p.swing) { p.firstPrice = result.execPrice; p.firstDate = day; p.route = route; }
          p.swing += shares; p.swingCost += result.netAmount; p.tranches += 1; swingBuys += 1;
        }
      };
      if (idx === 0 && (strategy === 'BH' || (strategy === 'A' && !risk.paused))) {
        buyBudget(INITIAL * (strategy === 'BH' ? 1 / symbols.length : 0.6 / symbols.length), 'core',
          strategy === 'BH' ? '首日等额买入持有对照' : '首日建立长期底仓');
      }
      if (strategy === 'BH' || risk.paused || soldToday.has(symbol)) continue;
      // The research pool supplies the calendar even for older snapshots.
      // Do not carry a signal through a missed session or a suspended bar.
      if (entryMode === 'adaptive') {
        const prior = bars.at(-1);
        const signalDate = prior.event_time.slice(0, 10);
        if (prior.suspended || prior.volume === 0 || (idx && signalDate !== dates[idx - 1]) ||
            Date.parse(day) - Date.parse(signalDate) > 14 * 86400000) continue;
      }
      const entry = !p.tranches && entryFromBars(bars, s, { market: meta.market, mode: entryMode });
      const first = entry?.confirmed;
      const second = p.tranches === 1 && p.route !== 'reclaim' && day > p.firstDate && s.close > p.firstPrice &&
        bar.open > p.firstPrice && s.close > s.prior && atDrawdown(s.close, s.high, 0.05);
      if (first || second) {
        triggers += 1;
        const reason = first
          ? `${entry.label}，${entry.reason}，次日开盘买入第一笔`
          : `前收盘较60日高点回调${(-s.dip * 100).toFixed(2)}%，价格反弹且高于首笔，次日开盘买入第二笔`;
        const tranche = INITIAL * (strategy === 'A' ? 0.4 : 1) / symbols.length / 2;
        buyBudget(entryBudget(tranche, entry?.route), 'swing', reason, entry?.route);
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
    if (strategy !== 'BH') observeRiskClose(risk, equity, peak, idx, day);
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
    cost, buys, sells, swingBuys, triggers,
    pauseDate: risk.events.find((event) => event.type === 'pause')?.date ?? null,
    pauseCount: risk.events.filter((event) => event.type === 'pause').length,
    resumeCount: risk.events.filter((event) => event.type === 'resume').length,
    pauseEvents: risk.events,
    exposurePct: nav.reduce((a, x) => a + x.exposure, 0) / nav.length * 100,
    cash, endEquity, ledger, nav,
  };
}
