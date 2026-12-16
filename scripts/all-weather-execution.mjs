import {exchangeSession, usEquityBankHoliday} from '../app/market/exchange-sessions.mjs';
import {dailyCloseTime} from '../app/market/bar-dates.mjs';
import {knownTargetClosure,loadUsdCnyRates} from './refresh-usd-cny.mjs';
export {loadUsdCnyRates};

const DAY = 86400000;
const isUS = s => s.endsWith('.US');
const FX_SPREAD = 0.0005;

export function ratesForSession(data, date, asOfMs) {
  if (!data?.rows?.length || date > data.through) return null;
  const rows = data.rows;
  let lo = 0, hi = rows.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (rows[mid][0] < date) lo = mid + 1;
    else hi = mid;
  }
  const prior = rows[lo - 1];
  if (!prior || Date.parse(date) - Date.parse(prior[0]) > 7 * DAY) return null;
  // Both market opens precede our conservative 17:00 UTC ECB publication cutoff.
  if (asOfMs < Date.parse(date+'T17:00:00Z')) return null;
  const todayFix = rows[lo]?.[0] === date;
  // The official archive can confirm past non-publication once a later fix exists.
  // Never treat an unconfirmed, missing observation at the current edge as a holiday.
  if (!todayFix && !rows[lo] && !knownTargetClosure(date)) return null;
  const close = todayFix ? rows[lo] : prior;
  return {pair:'USDCNY', source:data.source, openDate:prior[0], openRate:prior[2]/prior[1], closeDate:close[0], closeRate:close[2]/close[1]};
}

export function sessionTimes(date, symbols, global = false) {
  const us = symbols.some(isUS), cn = symbols.some(s => !isUS(s));
  const usSession = us ? exchangeSession('US',date) : null;
  const regularClose = us ? Date.parse(dailyCloseTime(date,'US')) : null;
  const usClose = usSession?.closeAt ? Date.parse(usSession.closeAt) : regularClose;
  const end = Math.max(us ? usClose : Date.parse(date+'T07:00:00Z'), global ? Date.parse(date+'T17:00:00Z') : 0);
  return {
    sessionOpenAt: cn ? date+'T01:30:00.000Z' : (usSession?.openAt || new Date(regularClose - 6.5*3600000).toISOString()),
    sessionCloseAt: new Date(end).toISOString(),
  };
}

// US sale settlement transitions: SEC Release 34-80295 (2017-09-05), then T+1
// from 2024-05-28. CNY proceeds conservatively wait until the next domestic session.
// A credit can only be used once its own market opens on the settlement date.
// One irrevocable FX instruction is sized before either market opens, priced at the
// subsequent ECB fixing plus a modelled 5 bp spread, and credited after today's trades.
export function createGlobalBook(symbols) {
  const settled = {CNY:1, USD:0};
  let receivables = [];
  const localSessions = {CNY:0,USD:0};
  const shares = Object.fromEntries(symbols.map(s => [s,0]));
  function balances() {
    const cash = {...settled};
    for (const r of receivables) cash[r.currency] += r.amount;
    return cash;
  }
  const value = (map, rate) => map.CNY + map.USD * rate;

  function step({date, i, matrix, fx, target, pending, feeOf, feeMultiplier, sessionMarkets}) {
    const openSymbols = symbols.filter(s => matrix.tradable[s][i]);

    const startCash = balances();
    let prevEquity = value(startCash,fx.openRate), usSharesValue = 0;
    for (const s of symbols) {
      const mv = shares[s] * matrix.close[s][i-1] * (isUS(s) ? fx.openRate : 1);
      prevEquity += mv;
      if (isUS(s)) usSharesValue += mv;
    }
    let fxOrder = null;
    if (target && pending.size) {
      const usdWeight = symbols.filter(isUS).reduce((sum,s) => sum + (target[s] || 0),0);
      const delta = prevEquity * usdWeight - usSharesValue - startCash.USD * fx.openRate;
      if (Math.abs(delta) > prevEquity * 0.005) {
        const currency = delta > 0 ? 'CNY' : 'USD';
        const amount = Math.min(settled[currency], Math.abs(delta) / (currency === 'USD' ? fx.openRate : 1));
        if (amount > 0) { settled[currency] -= amount; fxOrder = {currency,amount}; }
      }
    }
    const trades = [];
    let turnover = 0;
    // A US opening price or a US sale can never enter the preceding China auction.
    for (const currency of ['CNY','USD']) {
      const marketOpen = sessionMarkets ? sessionMarkets.has(currency) : openSymbols.some(s => isUS(s) === (currency === 'USD'));
      if (!marketOpen) continue;
      // Exchanges can trade on a bank holiday even though cash does not settle.
      if (currency !== 'USD' || !usEquityBankHoliday(date)) localSessions[currency]++;
      const matured = r => r.currency === currency && r.due <= localSessions[currency];
      for (const r of receivables) if (matured(r)) settled[currency] += r.amount;
      receivables = receivables.filter(r => !matured(r));
      const rate = currency === 'USD' ? fx.openRate : 1;
      const orders = openSymbols.filter(s => (isUS(s) === (currency === 'USD')) && pending.has(s));
      const buys = [];
      for (const s of orders) {
        const price = matrix.open[s][i];
        const diff = prevEquity * (target[s] || 0) / rate - shares[s] * price;
        if (Math.abs(diff) * rate <= prevEquity * 0.005) { pending.delete(s); continue; }
        if (diff > 0) { buys.push({s,price,want:diff}); continue; }
        const qty = Math.min(shares[s],-diff/price);
        const gross = qty * price, fee = gross*feeOf(s);
        shares[s] -= qty;
        const lag = currency === 'CNY' || date >= '2024-05-28' ? 1 : date >= '2017-09-05' ? 2 : 3;
        receivables.push({currency,amount:gross-fee,due:localSessions[currency]+lag});
        trades.push({symbol:s,side:'sell',shares:qty,price,fee,fxRate:rate,currency});
        turnover += gross*rate/prevEquity;
        pending.delete(s);
      }
      const cost = buys.reduce((sum,b) => sum+b.want*(1+feeOf(b.s)),0);
      const scale = cost > 0 ? Math.min(1, settled[currency]/cost) : 0;
      for (const b of buys) {
        const gross = Math.min(b.want*scale,settled[currency]/(1+feeOf(b.s)));
        if (gross <= 0) continue;
        const fee = gross*feeOf(b.s), qty = gross/b.price;
        settled[currency] = Math.max(0,settled[currency]-gross-fee);
        shares[b.s] += qty;
        trades.push({symbol:b.s,side:'buy',shares:qty,price:b.price,fee,fxRate:rate,currency});
        turnover += gross*rate/prevEquity;
        if ((b.want-gross)*rate <= prevEquity*0.005) pending.delete(b.s);
      }
    }
    const conversions = [];
    if (fxOrder) {
      const {currency,amount} = fxOrder;
      if (fx.closeDate === date) {
        const other = currency === 'USD' ? 'CNY' : 'USD';
        const converted = currency === 'USD' ? amount*fx.closeRate : amount/fx.closeRate;
        const fee = converted*FX_SPREAD*feeMultiplier;
        settled[other] += converted-fee;
        conversions.push({from:currency,to:other,amount,received:converted-fee,fee,rate:fx.closeRate,fixDate:date});
      } else settled[currency] += amount;
    }
    const cashByCurrency = balances(), cash = value(cashByCurrency,fx.closeRate);
    let nav = cash;
    for (const s of symbols) nav += shares[s]*matrix.close[s][i]*(isUS(s)?fx.closeRate:1);
    return {nav,turnover,shares:{...shares},cash,cashByCurrency,settledCash:{...settled},receivables:receivables.map(r=>({...r,localSessionsRemaining:r.due-localSessions[r.currency]})),trades,conversions};
  }
  return {step};
}
