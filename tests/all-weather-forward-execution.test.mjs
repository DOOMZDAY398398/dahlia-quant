import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exchangeSession } from '../app/market/exchange-sessions.mjs';
import { recordAllWeatherOosSnapshot } from '../scripts/all-weather-oos.mjs';
import { runAllWeatherStrategy } from '../scripts/all-weather-engine.mjs';

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aw-forward-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function execution(date, price = 100, changes = {}) {
  return {
    version: 'test-v2', date, currency: 'USD', sessionComplete: true,
    sessionOpenAt: date + 'T14:30:00Z', sessionCloseAt: date + 'T21:00:00Z',
    shares: { 'X.US': .5 }, closes: { 'X.US': price }, cash: 50, cashByCurrency: { USD: 50 },
    nav: .5 * price + 50, benchmarkNav: price, fx: null, trades: [], plan: {}, ...changes,
  };
}

function observe(root, current, previous, time = current.date + 'T21:05:00Z', pendingThroughDate) {
  return recordAllWeatherOosSnapshot({
    root, observedAt: time, strategies: { A: { available: true, latest: { date: current.date },
      oosInput: { execution: current, previousExecution: previous, pendingThroughDate },
    } },
  }).A;
}

test('前向账本单独冻结，重复与乱序刷新保持原记录，费用与收盘股数来自实际成交', t => {
  const root = workspace(t);
  const dir = path.join(root, 'paper');
  fs.mkdirSync(dir);
  const v1 = path.join(dir,'all-weather-oos-ledger.json');
  const v2 = path.join(dir,'all-weather-oos-ledger-v2.json');
  fs.writeFileSync(v1,'{"version":1,"strategies":{}}');
  const first = execution('2024-01-08');
  assert.equal(observe(root, first, null).returnCount, 0);
  const frozen = fs.readFileSync(v2,'utf8');
  assert.equal(observe(root, first, null).status,'awaiting_next_session');
  observe(root, execution('2024-01-05'), null);
  assert.equal(fs.readFileSync(v2,'utf8'), frozen);
  assert.equal(fs.readFileSync(v1,'utf8'), '{"version":1,"strategies":{}}');

  const second = execution('2024-01-09',110,{shares:{'X.US':.4},cash:60.97,cashByCurrency:{USD:60.97},nav:104.97,
    trades:[{symbol:'X.US',side:'sell',shares:.1,price:110,fee:.03,fxRate:1,currency:'USD'}]});
  const s = observe(root, second, first);
  assert.equal(s.status,'tracking');
  assert.equal(s.returnCount,1);
  assert.ok(Math.abs(s.oosReturnPct - 4.97) < 1e-10);
  assert.ok(Math.abs(s.bhReturnPct - 10) < 1e-10);
  assert.deepEqual(s.latestExecution.trades, second.trades);
  assert.ok(Math.abs(s.latestWeights['X.US'] - 44/104.97) < 1e-12);
  assert.ok(Math.abs(s.cashWeight - 60.97/104.97) < 1e-12);
  const ledger = JSON.parse(fs.readFileSync(v2));
  ledger.strategies.A.entries[0].execution.cash = 1;
  fs.writeFileSync(v2,JSON.stringify(ledger));
  assert.throws(() => observe(root,second,first),/integrity/);
});

test('不锁未收市或行情未齐，自首次观察前已开市、漏观、历史或规则变更之日重新起段', t => {
  const root=workspace(t);
  const first=execution('2024-01-08'), second=execution('2024-01-09',103);
  assert.equal(observe(root,first,null,'2024-01-08T15:00:00Z').daysTracked,0);
  assert.equal(observe(root,{...first,sessionComplete:false},null).status,'awaiting_complete_session');
  const initial=observe(root,first,null,'2024-01-09T17:00:00Z','2024-01-09');
  assert.equal(initial.status,'awaiting_complete_session');
  assert.equal(initial.latestLockedDate,'2024-01-08');
  const late=observe(root,second,first);
  assert.equal(late.segmentReason,'late_freeze'); assert.equal(late.returnCount,0);
  const third=execution('2024-01-10',110);
  const changed=observe(root,third,{...second,plan:{'X.US':1}});
  assert.equal(changed.segmentReason,'history_revised'); assert.equal(changed.returnCount,0);
  const fixed=execution('2024-01-10',111);
  assert.equal(observe(root,fixed,second).segmentCount,4);
  assert.equal(observe(root,fixed,second).segmentCount,4);
  const newer={...fixed,version:'test-v3'};
  assert.equal(observe(root,newer,second).segmentReason,'version_changed');
  const skipped=execution('2024-01-12',115,{version:'test-v3'});
  const gap=observe(root,skipped,execution('2024-01-11',113,{version:'test-v3'}));
  assert.equal(gap.segmentReason,'missed_sessions'); assert.equal(gap.returnCount,0);
  assert.equal(gap.segmentCount,6);
  const ledger=JSON.parse(fs.readFileSync(path.join(root,'paper/all-weather-oos-ledger-v2.json')));
  assert.equal(ledger.strategies.A.entries[0].observedAt, '2024-01-09T17:00:00.000Z');
  assert.deepEqual(ledger.strategies.A.entries[0].execution,first);
});

test('真实月度引擎逐日截断回放，前向成交、净值、费用、现金与持仓和连续回测一致', t => {
  const root=workspace(t);
  const dates=[];
  for (let ms=Date.parse('2022-01-03'); dates.length<295; ms+=86400000) {
    const date=new Date(ms);
    if (date.getUTCDay()>0 && date.getUTCDay()<6) dates.push(date.toISOString().slice(0,10));
  }
  const syms=['SPY.US','QQQ.US','GLD.US','TLT.US'];
  const barsBySymbol=Object.fromEntries(syms.map((s,j)=>[s,dates.map((date,i)=>{
    const open=100*Math.exp(.0003*i+.06*Math.sin(i/(11+3*j)+j));
    const close=open*(1+.003*Math.cos(i/(3+j)));
    return {date,open,close,volume:10};
  })]));
  const run=endDate=>runAllWeatherStrategy({strategyId:'AW_US_TREND',endDate,includeDaily:true,
    barsBySymbol:Object.fromEntries(Object.entries(barsBySymbol).map(([s,rows])=>[s,rows.filter(r=>r.date<=endDate)])),
    asOfMs:Date.parse(endDate+'T23:59:59Z')});
  const full=run(dates.at(-1)).daily;
  let firstNav,firstBh, traded=false, idle=false;
  const start=249;
  for (const date of dates.slice(start)) {
    const r=run(date);
    const daily=full.find(d=>d.date===date);
    const e=r.oosInput.execution;
    const s=recordAllWeatherOosSnapshot({root,strategies:{AW_US_TREND:r},observedAt:date+'T23:59:59Z'}).AW_US_TREND;
    firstNav??=daily.nav; firstBh??=daily.bhNav;
    assert.equal(e.date,date);
    assert.equal(s.returnCount,dates.indexOf(date)-start);
    assert.equal(s.segmentCount,1);
    assert.ok(Math.abs((1+s.oosReturnPct/100)-daily.nav/firstNav)<1e-10);
    assert.ok(Math.abs((1+s.bhReturnPct/100)-daily.bhNav/firstBh)<1e-10);
    assert.deepEqual(s.latestExecution,e);
    assert.ok(Math.abs(e.cash + Object.entries(e.shares).reduce((p,[sym,n])=>p+n*e.closes[sym],0) - daily.nav)<1e-10);
    if (date!==dates[start] && e.trades.length) traded ||= e.trades.some(t=>t.fee>0);
    else if (!e.trades.length) idle=true;
  }
  assert.ok(traded && idle);
});

test('全部标的一同漏报交易日时开启新段，周末和权威日历确认的休市日保持连续', t => {
  const root = workspace(t);
  const wed = execution('2026-11-25');
  const fri = execution('2026-11-27',103);
  const mon = execution('2026-11-30',105);
  const wed2 = execution('2026-12-02',110);
  observe(root,wed,null);
  assert.equal(observe(root,fri,wed).returnCount,1); // US Thanksgiving
  assert.equal(observe(root,mon,fri).returnCount,2);
  const missing = observe(root,wed2,mon);
  assert.equal(missing.returnCount,0);
  assert.equal(missing.segmentReason,'missed_sessions');
  assert.equal(missing.gapDate,'2026-12-01');

  const both=workspace(t);
  const global=(e,prev)=>recordAllWeatherOosSnapshot({root:both,observedAt:e.date+'T23:55:00Z',
    strategies:{AW_GLOBAL_TREND:{available:true,oosInput:{execution:e,previousExecution:prev}}}}).AW_GLOBAL_TREND;
  global(wed,null);
  const cross = global(fri,wed);
  assert.equal(cross.segmentReason,'missed_sessions');
  assert.equal(cross.gapDate,'2026-11-26'); // China trades while US is closed
});

test('全球组合在单边休市前后逐日截断行情和汇率，与完整回测的双币资金、份额及成交一致', t => {
  const root=workspace(t);
  const symbols=['VOO.US','QQQ.US','512890.SH','518880.SH','511010.SH'];
  const bars=Object.fromEntries(symbols.map(s=>[s,[]]));
  const rates=[], dates=[];
  for (let ms=Date.parse('2025-12-29'), i=0; ms<=Date.parse('2026-11-30'); ms+=86400000,i++) {
    const date=new Date(ms).toISOString().slice(0,10);
    if (new Date(ms).getUTCDay()%6===0) continue;
    rates.push([date,1.10,7.5+.15*Math.sin(i/50)]);
    for (const [j,s] of symbols.entries()) {
      if (exchangeSession(s.endsWith('.US')?'US':'CN',date).status!=='open') continue;
      const open=100*Math.exp(.0003*i+.09*Math.sin(i/(13+3*j)+j));
      bars[s].push({date,open,close:open*(1+.002*Math.cos(i/5+j)),volume:100});
    }
    if (symbols.some(s=>bars[s].at(-1)?.date===date)) dates.push(date);
  }
  function run(end) {
    return runAllWeatherStrategy({
      strategyId:'AW_GLOBAL_TREND',useProxy:false,includeDaily:true,asOfMs:Date.parse(end+'T23:30:00Z'),
      barsBySymbol:Object.fromEntries(symbols.map(s=>[s,bars[s].filter(b=>b.date<=end)])),
      fxRates:{through:end,source:'fixture',rows:rates.filter(r=>r[0]<=end)},
    });
  }
  const historical=run(dates.at(-1)).daily;
  const slice=dates.filter(d=>d>='2026-10-22');
  let first, converted=false, settledLater=false;
  for (const [idx,date] of slice.entries()) {
    const model=run(date);
    const s=recordAllWeatherOosSnapshot({root,strategies:{AW_GLOBAL_TREND:model},observedAt:date+'T23:30:00Z'}).AW_GLOBAL_TREND;
    const expected=historical.find(d=>d.date===date);
    first??=expected;
    assert.equal(s.latestLockedDate,date);
    assert.equal(s.returnCount,idx);
    assert.equal(s.segmentCount,1);
    assert.deepEqual(s.latestExecution,expected.execution);
    assert.ok(Math.abs(1+s.oosReturnPct/100-expected.nav/first.nav)<1e-12);
    assert.ok(Math.abs(s.cashWeight+Object.values(s.latestWeights).reduce((a,b)=>a+b,0)-1)<1e-12);
    converted ||= expected.execution.conversions.length>0;
    settledLater ||= expected.execution.receivables.length>0;
  }
  assert.ok(slice.includes('2026-11-26') && converted && settledLater);
});
