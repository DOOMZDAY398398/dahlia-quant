import assert from 'node:assert/strict';
import test from 'node:test';
import {createGlobalBook, ratesForSession, sessionTimes, loadUsdCnyRates} from '../scripts/all-weather-execution.mjs';
import {runAllWeatherStrategy} from '../scripts/all-weather-engine.mjs';
import {exchangeSession} from '../app/market/exchange-sessions.mjs';

test('China cannot fund its open from the future US sale; local settlement and subsequent FX fixing are separate events', () => {
  const symbols = ['QQQ.US','510300.SH'], book = createGlobalBook(symbols);
  const dates = ['2026-11-17','2026-11-18','2026-11-19','2026-11-20','2026-11-23','2026-11-24','2026-11-25'];
  const matrix = {open:{},close:{},tradable:{}};
  for (const s of symbols) {
    matrix.open[s] = dates.map(() => 100);
    matrix.close[s] = dates.map(() => 100);
    matrix.tradable[s] = dates.map(() => 1);
  }
  const pending = new Set(symbols);
  let target = {'QQQ.US':1,'510300.SH':0};
  const advance = i => book.step({
    date:dates[i],i,matrix,target,pending,feeOf:()=>0,feeMultiplier:1,
    fx:{openRate:7,closeRate:7,closeDate:dates[i]},
  });
  const first = advance(1);
  assert.equal(first.trades.length,0);
  assert.equal(first.conversions[0].from,'CNY');
  assert.equal(advance(2).trades[0].symbol,'QQQ.US');
  target = {'QQQ.US':0,'510300.SH':1};
  symbols.forEach(s=>pending.add(s));
  const sold = advance(3);
  assert.deepEqual(sold.trades.map(t=>[t.symbol,t.side]),[['QQQ.US','sell']]);
  assert.equal(sold.settledCash.USD,0);
  assert.equal(sold.receivables[0].localSessionsRemaining,1);
  const mature = advance(4);
  assert.ok(mature.settledCash.USD > 0);
  assert.equal(mature.conversions.length,0);
  const convert = advance(5);
  assert.equal(convert.conversions[0].from,'USD');
  assert.equal(convert.trades.length,0);
  const funded = advance(6);
  assert.equal(funded.trades[0].symbol,'510300.SH');
  assert.ok(funded.settledCash.CNY >= 0);
});

test('global CNY mark uses the published fixing, a missing normal-day fixing is not inferred at the edge',()=>{
  const data={through:'2026-11-26',source:'fixture',rows:[['2026-11-25',1,7],['2026-11-26',1,7.2]]};
  assert.equal(ratesForSession(data,'2026-11-26',Date.parse('2026-11-26T16:59Z')),null);
  const fx=ratesForSession(data,'2026-11-26',Date.parse('2026-11-26T17:00Z'));
  assert.equal(fx.openRate,7);
  assert.equal(fx.closeRate,7.2);
  assert.equal(ratesForSession({...data,rows:data.rows.slice(0,1)},'2026-11-26',Infinity),null);
  assert.equal(sessionTimes('2026-11-26',['510300.SH'],true).sessionCloseAt,'2026-11-26T17:00:00.000Z');
});

test('forward state includes the actual holiday session, excludes partial days and matches a subsequent replay',()=>{
  const syms=['VOO.US','QQQ.US','512890.SH','518880.SH','511010.SH'];
  const barsBySymbol=Object.fromEntries(syms.map(s=>[s,[]]));
  const fxRates=loadUsdCnyRates();
  for(let ms=Date.parse('2025-05-01');ms<=Date.parse('2026-11-27');ms+=86400000){
    const date=new Date(ms).toISOString().slice(0,10);
    for(const s of syms){
      if(exchangeSession(s.endsWith('.US')?'US':'CN',date).status!=='open') continue;
      barsBySymbol[s].push({date,open:100,close:100,volume:100});
    }
  }
  const run=(cutoff, asOfMs=Infinity, bars=barsBySymbol)=>runAllWeatherStrategy({strategyId:'AW_GLOBAL_TREND',barsBySymbol:bars,fxRates,endDate:cutoff,asOfMs});
  const beforeFix=run('2026-11-26',Date.parse('2026-11-26T10:00Z'));
  assert.equal(beforeFix.latest.date,'2026-11-25');
  const holiday=run('2026-11-26');
  assert.equal(holiday.latest.date,'2026-11-26');
  assert.equal(holiday.oosInput.execution.sessionCloseAt,'2026-11-26T17:00:00.000Z');
  assert.deepEqual(holiday.oosInput.execution,run('2026-11-27').oosInput.previousExecution);
  const gap={...barsBySymbol,'VOO.US':barsBySymbol['VOO.US'].slice(0,-1)};
  assert.equal(run('2026-11-27',Infinity,gap).latest.date,'2026-11-26');
  const unavailable=runAllWeatherStrategy({strategyId:'AW_GLOBAL_TREND',barsBySymbol,fxRates:null});
  assert.equal(unavailable.reason,'usd_cny_rate_unavailable');
});

test('US receivables follow the settlement regime on the sale date and count only US sessions', () => {
  for (const [date, lag] of [['2017-09-01',3],['2017-09-05',2],['2024-05-24',2],['2024-05-28',1]]) {
    const symbols=['VOO.US','510300.SH'], book=createGlobalBook(symbols);
    const matrix={open:{},close:{},tradable:{}};
    for (const s of symbols) {
      matrix.open[s]=[1,1]; matrix.close[s]=[1,1]; matrix.tradable[s]=[1,1];
    }
    const pending=new Set(symbols);
    const args={date,i:1,matrix,fx:{openRate:7,closeRate:7,closeDate:date},pending,feeOf:()=>0,feeMultiplier:0};
    const usd={'VOO.US':1,'510300.SH':0}, cny={'VOO.US':0,'510300.SH':1};
    book.step({...args,target:usd});
    book.step({...args,target:usd});
    symbols.forEach(s=>pending.add(s));
    const sold=book.step({...args,target:cny});
    assert.equal(sold.receivables[0].localSessionsRemaining,lag,date);
    const chinaOnly=book.step({...args,target:cny,sessionMarkets:new Set(['CNY'])});
    assert.equal(chinaOnly.receivables[0].localSessionsRemaining,lag,date);
    for(const holiday of ['2026-10-12','2026-11-11']) {
      const openWithoutSettlement=book.step({...args,date:holiday,target:cny,sessionMarkets:new Set(['USD'])});
      assert.equal(openWithoutSettlement.receivables[0].localSessionsRemaining,lag,holiday);
    }
    for(let day=1;day<=lag;day++){
      const settled=book.step({...args,target:cny,sessionMarkets:new Set(['USD'])});
      if(day<lag) assert.equal(settled.settledCash.USD,0,date);
      else assert.ok(settled.settledCash.USD>0,date);
    }
  }
});
