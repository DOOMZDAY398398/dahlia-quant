import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSingleSymbolModel, latestCompletedSession, scanNeedsRefresh } from '../paper/live-scanner.mjs';
import { buildDailyBoard, maskStaleEntries } from '../paper/refresh-live.mjs';
import { newState } from '../paper/desk.mjs';
import { POOLS } from '../scripts/bluechip-engine.mjs';

const now = Date.parse('2026-12-12T08:30:00Z');
function series(last, scale = 1, flat = false) {
  return Array.from({ length: 150 }, (_, i) => {
    const close = (i === 149 ? last : flat ? 100 : i === 148 ? 95 : 70 + i * .2) * scale;
    return { date: new Date(Date.UTC(2026,11,11 + i - 149)).toISOString().slice(0,10),
      open: close, close, high: close + .3 * scale, low: close - .3 * scale, adj_type: 'qfq', volume: 100 };
  });
}
const evaluate = (symbol, b, options) => evaluateSingleSymbolModel(symbol, symbol, b, {
  asOfMs: now, includeComparisons: false, ...options,
});
function quotes(group, bars) {
  return Object.fromEntries(POOLS[group].map(symbol => [symbol, {
    bars, price: bars.at(-1).close, latestDate: bars.at(-1).date, source: 'test', live: false,
  }]));
}

test('跨市场入场、图线、模式对比和次日撮合一致，消息红线仍可否决', () => {
  for (const [symbol, last, scale, route] of [['600900.SH',95.5,.2,'pullback'], ['KO.US',97.6,1,'reclaim']]) {
    const bars = series(last,scale);
    const model = evaluate(symbol,bars,{includeComparisons:true});
    assert.equal(model.entry.route, route);
    assert.equal(model.verdict.level, 'BUY_READY');
    assert.equal(model.modeComparisons.auto.entry.route, route);
    assert.equal(model.stats.buys, 0);
    assert(Math.abs(model.bars.at(-1)[3] - model.entry.line) <= 0.000051);
    assert.equal(evaluate(symbol,bars,{entryMode:'classic'}).stats.buys, 0);
    assert.notEqual(evaluate(symbol,bars,{entryMode:'classic'}).verdict.level,'BUY_READY');
    const risk = evaluate(symbol,bars,{factorContext:{news:{hardRisk:true}}});
    assert.equal(risk.verdict.level, 'CAUTION');
    const next = { ...bars.at(-1), date:'2026-12-14', close: 200 * scale };
    const after = evaluate(symbol,[...bars,next],{asOfMs:Date.parse('2026-12-15')});
    assert.equal(after.trades[0].signalDate, '2026-12-11');
    assert.equal(after.trades[0].d, '2026-12-14');
    assert.equal(after.trades[0].route, route);
    assert.equal(after.trades[0].q % (route === 'pullback' ? 100 : 1), 0);
    assert(after.trades[0].amt <= (route === 'pullback' ? 50000 : 25000));
  }
});

test('精确 8% 不再误判，数据口径断点和单边暴跌不会被当成买点', () => {
  const b = series(92,1,true);
  const ev = evaluate('KO.US',b);
  assert.equal(ev.verdict.level,'BUY_READY');
  assert.equal(ev.gapToDipPct,0);
  assert.equal(evaluate('KO.US',series(80,1,true)).verdict.level,'CAUTION');
  b.at(-1).adj_type = 'raw';
  assert.throws(() => evaluate('KO.US',b), /复权/);
});

test('同日旧扫描不得绕过新公告、最新停牌、账户停机、持仓与整手预算', t => {
  t.mock.method(Date,'now',()=>now);
  const bars = series(95.5,.2);
  const cn = newState('CN');
  const build = (rows,extra={}) => buildDailyBoard('CN',cn,rows,{},extra).rows[0];
  const input = quotes('CN',bars);
  const good = build(input);
  assert.equal(good.status, 'buy');
  assert.equal(good.suggestedSwingShares, 100);
  assert.equal(good.entry.route, 'pullback');
  const hit = evaluate('600900.SH',bars);
  const scanMap = new Map([[hit.symbol,hit]]);
  assert.equal(build(input,{scanMap,newsMap:new Map([[hit.symbol,{hardRisk:true}]])}).status,'caution');
  assert.equal(build(quotes('CN',series(95.5))).suggestedSwingShares,0);
  assert.match(build(quotes('CN',series(95.5))).advice,/一手/);
  const suspended = quotes('CN',bars);
  suspended[hit.symbol].suspended = true;
  assert.equal(build(suspended,{scanMap}).status,'unavailable');
  assert.equal(build(quotes('CN',bars.slice(-62))).status,'caution');
  cn.strategy.cash = 94999;
  assert.equal(build(input).status,'paused');
  cn.strategy.cash = 100000;
  cn.strategy.positions[hit.symbol] = { swing:100,core:0,swingCost:1900,entryRoute:'pullback',tranches:1 };
  assert.equal(build(input).status,'hold');
  assert.equal(build(quotes('CN',series(100,.2))).status,'sell');
});

test('补齐行情直接同步日表，绝不覆盖执行用行情，陈旧信息跨日失效', t => {
  t.mock.method(Date,'now',()=>now);
  const b = series(97.6);
  const hit = evaluate('KO.US',b,{source:'test+quote'});
  const input = quotes('US',b.slice(0,-1));
  const board = buildDailyBoard('US',newState('US'),input,{}, {scanMap:new Map([[hit.symbol,hit]])});
  assert.equal(input[hit.symbol].latestDate,'2026-12-10');
  assert.equal(board.rows[0].latestDate,'2026-12-11');
  assert.equal(board.rows[0].status,'buy');
  assert.equal(board.rows[0].paperFirstBudget,1666.67);
  const bundle = { paper:{US:board},scan:{market:'ALL',items:[hit],scannedAt:new Date(now).toISOString()} };
  assert(!scanNeedsRefresh(bundle.scan,now));
  const monday = Date.parse('2026-12-14T22:00:00Z');
  assert(scanNeedsRefresh(bundle.scan,monday));
  maskStaleEntries(bundle,monday);
  assert.equal(bundle.scan.buyReadyCount,0);
  assert.equal(board.rows[0].status,'unavailable');
  assert.equal(board.rows[0].suggestedSwingShares,0);
});

test('美股盘中只看前收，已过收盘时间仍缺日线、周末伪日线和未知日历均不放行',()=>{
  assert.equal(latestCompletedSession('US',Date.parse('2026-12-11T20:00Z')),'2026-12-10');
  const plus = { requireFresh:true, asOfMs:Date.parse('2026-12-13T10:00:00Z') };
  const bars = series(92,1,true);
  assert.equal(evaluate('KO.US',bars,plus).verdict.level,'BUY_READY');
  bars.at(-1).date = '2026-12-12';
  assert.equal(evaluate('KO.US',bars,plus).verdict.level,'CAUTION');
  bars.at(-1).date = '2026-12-11';
  assert.equal(evaluate('600900.SH',bars,{...plus,asOfMs:Date.parse('2099-01-12')}).verdict.level,'CAUTION');
  assert.equal(evaluate('KO.US',bars,{...plus,asOfMs:Date.parse('2026-12-14T22:00Z')}).verdict.level,'CAUTION');
});

test('未知美股的末段波幅不会改写历史止损', () => {
  const bars = series(105,1,true);
  for (let i=85;i<115;i++) {
    const c = i===85 ? 90 : i===86 ? 89 : 73;
    Object.assign(bars[i], {open:c,close:c,high:c+.5,low:c-.5});
  }
  const first = evaluate('PLTR.US',bars);
  for (const b of bars.slice(-5)) Object.assign(b,{high:145,low:60});
  const second = evaluate('PLTR.US',bars);
  assert(first.trades.length);
  assert.deepEqual(first.trades,second.trades);
});

test('媒体栏目“调查”本身不构成监管调查，标题实际提及立案仍拦截',async()=>{
  const {classifyHeadlineSentiment: assess}=await import('../paper/multi-factor.mjs');
  const verdict = title => assess(title, '2026-12-11', now).hardRisk;
  assert(!verdict('调查|食品包装新规倒计时'));
  assert(verdict('调查｜某公司收到监管部门立案通知'));
  assert(verdict('证券监管机构对公司展开调查'));
});

test('首买只保留到下一次开市，法定长假顺延，缺失交易日、停牌与迟到行情过期', () => {
  const asOfMs = Date.parse('2026-12-16T03:00:00Z');
  function attempt(last, day, options = {}) {
    const b = series(95.5,.2);
    const shift = Date.parse(last) - Date.parse(b.at(-1).date);
    for (const r of b) r.date = new Date(Date.parse(r.date)+shift).toISOString().slice(0,10);
    if (options.late) b.at(-1).available_time = day + 'T07:00:00Z';
    if (options.suspended) b.push({...b.at(-1), date:'2026-12-14', suspended:1, volume:0});
    b.push({...b.at(-1), date:day, volume:100, suspended:0});
    return evaluate('600900.SH',b,{asOfMs,evalStartDate:b[80].date}).trades.filter(t=>t.s==='B');
  }
  assert.equal(attempt('2026-09-30','2026-10-08').length,1);
  assert.equal(attempt('2026-12-11','2026-12-14').length,1);
  assert.equal(attempt('2026-12-11','2026-12-14',{late:true}).length,0);
  assert.equal(attempt('2026-12-11','2026-12-15').length,0);
  assert.equal(attempt('2026-12-11','2026-12-15',{suspended:true}).length,0);
  assert.equal(attempt('2021-11-26','2021-12-13').length,0);
});
