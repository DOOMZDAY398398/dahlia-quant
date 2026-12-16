import assert from 'node:assert/strict';
import test from 'node:test';
import { exchangeSession } from '../app/market/exchange-sessions.mjs';
import { pauseIfBreached, signal, POOLS, createRiskReview, observeRiskOpen, observeRiskClose } from '../scripts/bluechip-engine.mjs';
import { newState, markState, applyTrade, equity, reviewResume, verifyReviews } from '../paper/desk.mjs';
import {
  resolveStockQuery,
  evaluateSingleSymbolModel,
  resolveAssetStopLossProfile,
} from '../paper/live-scanner.mjs';
import {
  computeMultiFactorAssessment,
  stitchCompletedQuoteBar,
} from '../paper/multi-factor.mjs';

const quote = (group, price, time = Date.now()) => ({
  asOf: new Date(time).toISOString(), prices: Object.fromEntries(POOLS[group].map((symbol) => [symbol, price])),
});
test('5% 初始或峰值回撤触发后持续暂停', () => {
  assert.equal(pauseIfBreached(95000,100000), true);
  assert.equal(pauseIfBreached(104500,110000), true);
  assert.equal(pauseIfBreached(120000,120000,true), true);
  assert.equal(pauseIfBreached(95000.01,100000), false);
});
test('历史信号只使用输入时点以前数据', () => {
  const rows = Array.from({length: 61},(_,i) => ({ close: i === 60 ? 90 : 100 }));
  assert.ok(Math.abs(signal(rows).dip + 0.1) < 1e-12);
  assert.equal(signal(rows.slice(0,60)), null);
});
test('模拟账本新报价触发锁定，暂停后仍可卖出波段仓', () => {
  const state = newState('US'), now = Date.now();
  markState(state, quote('US',100,now-3000));
  applyTrade(state, {account:'strategy',symbol:'KO.US',side:'buy',shares:33,sleeve:'swing'});
  markState(state, quote('US',200,now-2000));
  markState(state, quote('US',40,now-1000));
  assert.equal(state.strategy.paused,true);
  assert.throws(() => applyTrade(state,{account:'strategy',symbol:'JNJ.US',side:'buy',shares:1,sleeve:'swing'}), /risk_pause/);
  applyTrade(state,{account:'strategy',symbol:'KO.US',side:'sell',shares:33,sleeve:'swing'});
  assert.equal(state.strategy.positions['KO.US'].swing,0);
  assert.equal(state.strategy.paused,true);
});
test('模拟账本拒绝过时报价与逆势加仓', () => {
  const state = newState('US'), now = Date.now();
  markState(state,quote('US',100,now-1600000));
  assert.throws(() => applyTrade(state,{account:'strategy',symbol:'KO.US',side:'buy',shares:1,sleeve:'swing'}), /fresh_quotes/);
  markState(state,quote('US',100,now-1000));
  applyTrade(state,{account:'strategy',symbol:'KO.US',side:'buy',shares:1,sleeve:'swing'});
  assert.throws(() => applyTrade(state,{account:'strategy',symbol:'KO.US',side:'buy',shares:1,sleeve:'swing'}), /no_averaging_down/);
  assert.ok(equity(state.strategy,state.quotes)<100000);
});

test('新记账时间无法替代目标证券旧的或未提供的行情时间', () => {
  const state = newState('US'), now = Date.now();
  const q = quote('US', 100, now - 10);
  q.observedAt = q.asOf;
  q.observedBySymbol = { 'KO.US': new Date(now - 16 * 60000).toISOString() };
  markState(state, q);
  for (const symbol of ['KO.US', 'JNJ.US']) {
    assert.throws(() => applyTrade(state, {account:'strategy',symbol,side:'buy',shares:1,sleeve:'swing'}), /fresh_quotes/);
  }
  assert.equal(state.strategy.trades.length, 0);
});

test('R1 本金线暂停后至少经过五个交易日，收盘达到恢复线才恢复', () => {
  const risk = createRiskReview('R1');
  observeRiskOpen(risk, 95000, 120000, 0, '2025-01-01');
  observeRiskClose(risk, 95000, 120000, 0, '2025-01-01');
  for (let day = 1; day <= 4; day += 1) observeRiskClose(risk, 97000, 120000, day, String(day));
  assert.equal(risk.paused, true);
  observeRiskClose(risk, 96499, 120000, 5, '5');
  assert.equal(risk.paused, true);
  observeRiskClose(risk, 96500, 120000, 6, '6');
  assert.equal(risk.paused, false);
  observeRiskOpen(risk, 96000, 120000, 7, '7');
  assert.equal(risk.paused, false);
  observeRiskOpen(risk, 95000, 120000, 8, '8');
  assert.equal(risk.paused, true);
});

test('R2 十日冷静后无新低可恢复，同一回撤不重复暂停，新低重新触发', () => {
  const risk = createRiskReview('R2');
  observeRiskOpen(risk, 114000, 120000, 0, '0');
  observeRiskClose(risk, 110000, 120000, 0, '0');
  for (let day = 1; day <= 9; day += 1) observeRiskClose(risk, 111000, 120000, day, String(day));
  assert.equal(risk.paused, true);
  observeRiskClose(risk, 111000, 120000, 10, '10');
  assert.equal(risk.paused, false);
  observeRiskOpen(risk, 111000, 120000, 11, '11');
  assert.equal(risk.paused, false);
  observeRiskOpen(risk, 109999, 120000, 12, '12');
  assert.equal(risk.paused, true);
  assert.deepEqual(risk.events.map((e) => e.type), ['pause','resume','pause']);
});

test('人工复查要求暂停、新报价、理由和本金护栏，重置峰值并检测记录篡改', () => {
  const state = newState('US'), now = Date.now();
  markState(state, quote('US',100,now-2000));
  assert.throws(() => reviewResume(state,'完整复核风险原因', now), /account_not_paused/);
  state.strategy.paused = true;
  assert.throws(() => reviewResume(state,'理由短', now), /review_reason_too_short/);
  state.strategy.cash = 95000;
  assert.throws(() => reviewResume(state,'完整复核风险原因', now), /below_initial_capital_guard/);
  state.strategy.cash = 96000;
  state.strategy.peak = 110000;
  reviewResume(state,'完整复核风险原因', now);
  assert.equal(state.strategy.paused, false);
  assert.equal(state.strategy.peak, 96000);
  assert.equal(state.strategy.reviews[0].peak, 110000);
  assert.equal(state.strategy.reviews[0].equity, 96000);
  verifyReviews(state.strategy);
  state.strategy.reviews[0].reason = '修改已记录的原因';
  assert.throws(() => verifyReviews(state.strategy), /review_audit_chain_invalid/);
});

test('R2 止跌恢复后回落到本金保护线必须再次暂停', () => {
  const risk = createRiskReview('R2');
  observeRiskOpen(risk, 94000, 120000, 0, '0');
  observeRiskClose(risk, 94000, 120000, 0, '0');
  for (let day = 1; day <= 9; day += 1) observeRiskClose(risk, 94000, 120000, day, String(day));
  observeRiskClose(risk, 94000, 120000, 10, '10');
  assert.equal(risk.paused, true);
  observeRiskClose(risk, 96000, 120000, 11, '11');
  assert.equal(risk.paused, false);
  observeRiskOpen(risk, 95000, 120000, 12, '12');
  assert.equal(risk.paused, true);
});

test('R2 新低重置止跌天数，且回撤收窄到 3% 可在满十日后恢复', () => {
  const risk = createRiskReview('R2');
  observeRiskOpen(risk, 95000, 100000, 0, '0');
  observeRiskClose(risk, 95000, 100000, 0, '0');
  for (let day = 1; day <= 8; day += 1) observeRiskClose(risk, 96000, 100000, day, String(day));
  observeRiskClose(risk, 94500, 100000, 9, '9');
  observeRiskClose(risk, 96000, 100000, 10, '10');
  assert.equal(risk.paused, true);
  observeRiskClose(risk, 97000, 100000, 11, '11');
  assert.equal(risk.paused, false);
});
test('两次人工复查按顺序链接，过时报价不能解除暂停', () => {
  const state = newState('US'), now = Date.now();
  markState(state, quote('US',100,now-1000));
  state.strategy.paused = true;
  assert.throws(() => reviewResume(state, '已核验风险和持仓', now + 16 * 60000), /fresh_quotes_required/);
  reviewResume(state, '已核验风险和持仓', now);
  state.strategy.paused = true;
  reviewResume(state, '已重新评估风险和持仓', now + 1000);
  assert.equal(state.strategy.reviews.length, 2);
  assert.equal(state.strategy.reviews[1].previousHash, state.strategy.reviews[0].hash);
  verifyReviews(state.strategy);
  state.strategy.reviews.reverse();
  assert.throws(() => verifyReviews(state.strategy), /review_audit_chain_invalid/);
});

test('股票名称与代码解析支持中英文简称及直输代码（离线兜底）', async () => {
  const noFetch = async () => { throw new Error('offline'); };
  const r1 = await resolveStockQuery('茅台', { fetchImpl: noFetch });
  assert.equal(r1.symbol, '600519.SH');
  const r2 = await resolveStockQuery('伯克希尔', { fetchImpl: noFetch });
  assert.equal(r2.symbol, 'BRK.B.US');
  const r3 = await resolveStockQuery('300750', { fetchImpl: noFetch });
  assert.equal(r3.symbol, '300750.SZ');
  const r4 = await resolveStockQuery('PLTR', { fetchImpl: noFetch });
  assert.equal(r4.symbol, 'PLTR.US');
});

test('单只标的蓝筹波段模型评估输出买卖点、净盈亏与能不能买结论', () => {
  const bars = [];
  const baseDate = new Date('2024-09-01T00:00:00Z');
  for (let i = 0; i < 140; i += 1) {
    const d = new Date(baseDate.getTime() + i * 86400000).toISOString().slice(0, 10);
    // 前 70 天在 100 附近，第 75 天跌到 90（-10%触发首买），随后涨回 102（站上MA20且盈超3%卖出），末期回调到 91（触发今日观察）
    let px = 100;
    if (i >= 70 && i <= 76) px = 100 - (i - 69) * 1.5;
    else if (i > 76 && i <= 95) px = 90 + (i - 76) * 0.7;
    else if (i > 95 && i <= 125) px = 102;
    else if (i > 125) px = 102 - (i - 125) * 0.75;
    bars.push({ date: d, open: px, high: px * 1.01, low: px * 0.99, close: px, volume: 10000 });
  }
  const ev = evaluateSingleSymbolModel('AAPL.US', '苹果', bars, { evalStartDate: bars[65].date, source: 'test' });
  assert.equal(ev.symbol, 'AAPL.US');
  assert.ok(ev.stats.buys >= 1);
  assert.ok(ev.stats.sells >= 1);
  assert.ok(ev.stats.swingNetPct > 0);
  assert.equal(ev.verdict.level, 'BUY_READY');
  assert.equal(ev.bars.length, 140 - 65);
  assert.ok(ev.trades.length >= 2);
});

test('账本拒绝非法时间、超安全整数和零成本成交，不修改现金持仓', () => {
  const state = newState('CN');
  const input = { account: 'strategy', symbol: '600900.SH', side: 'buy', sleeve: 'swing' };
  state.quotes = { asOf: '坏日期', prices: quote('CN', 10).prices };
  assert.throws(() => applyTrade(state, { ...input, shares: 100 }), /fresh_quotes_required/);
  state.quotes = null;
  markState(state, quote('CN', 1e-10));
  assert.throws(() => applyTrade(state, { ...input, shares: 100 }), /invalid_trade_amount/);
  assert.throws(() => applyTrade(state, { ...input, shares: 9007199254741000 }), /invalid_lot/);
  assert.equal(state.strategy.cash, 100000);
  assert.deepEqual(state.strategy.positions, {});
  state.strategy.positions[input.symbol] = { core: 0, swing: 0 };
  assert.equal(equity(state.strategy, null), 100000);
});

test('扫描只用关盘后的有效日线，乱序重复记录按写入时间去重并识别停牌', () => {
  const rows = Array.from({ length: 75 }, (_, i) => {
    const date = new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10);
    return { date, open: 30, close: 30, volume: 1000 };
  });
  const last = rows.at(-1).date;
  const asOfMs = Date.parse('2025-03-18T03:30Z'); // 11:30 CST, third added session not closed
  const data = [
    { date: '2025-03-18', open: 1, close: 1, volume: 1000 },
    { ...rows.at(-1), close: 15, recorded_time: '2025-03-16T09:00Z' },
    { ...rows.at(-1), close: 30, recorded_time: '2025-03-16T10:00Z' },
    { date: '2025-03-17', open: 0, close: 0, volume: 0 },
    { date: '2025-02-30', open: 20, close: 20, volume: 1000 },
    ...rows.slice(0, -1).reverse(),
    { ...rows.at(-1), close: Infinity, recorded_time: '2025-03-16T11:00Z' },
  ];
  const ev = evaluateSingleSymbolModel('600900.SH', '长江电力', data, { asOfMs });
  assert.equal(ev.latestDate, last);
  assert.equal(ev.price, 30);
  assert.equal(ev.suggestedShares, 100);
  assert.equal(ev.verdict.level, 'CAUTION');
  assert.match(ev.verdict.headline, /停牌/);
  assert.throws(() => evaluateSingleSymbolModel('600900.SH', '长江电力', data,
    { evalStartDate: '2025-03-18', asOfMs }), /invalid_evaluation_date/);
});

test('三档止损自动分档准确：长牛宽基免硬止损、A股红利宽护栏、个股与美股高波严格止损', () => {
  assert.equal(resolveAssetStopLossProfile('VOO.US').id, 'TIER1_CORE_NO_STOP');
  assert.equal(resolveAssetStopLossProfile('SPY.US').id, 'TIER1_CORE_NO_STOP');
  assert.equal(resolveAssetStopLossProfile('KO.US').id, 'TIER1_CORE_NO_STOP');
  assert.equal(resolveAssetStopLossProfile('600900.SH').id, 'TIER2_DEFENSIVE_WIDE');
  assert.equal(resolveAssetStopLossProfile('510300.SH').id, 'TIER2_DEFENSIVE_WIDE');
  assert.equal(resolveAssetStopLossProfile('300750.SZ').id, 'TIER3_CN_STRICT_S15');
  assert.equal(resolveAssetStopLossProfile('002594.SZ').id, 'TIER3_CN_STRICT_S15');
  assert.equal(resolveAssetStopLossProfile('600276.SH').id, 'TIER3_CN_STRICT_S15');
  assert.equal(resolveAssetStopLossProfile('NVDA.US').id, 'TIER3_US_TECH_TRAIL');
  assert.equal(resolveAssetStopLossProfile('TSLA.US').id, 'TIER3_US_TECH_TRAIL');

  // 未知美股高波动（ATR% >= 2.2%）自动归入美股高波移盈档，低波归入一档
  const hiVolBars = Array.from({ length: 20 }, (_, i) => ({
    date: `2025-01-${String(i + 1).padStart(2, '0')}`,
    open: 100, high: 104, low: 96, close: 100, volume: 1000,
  }));
  const loVolBars = Array.from({ length: 20 }, (_, i) => ({
    date: `2025-01-${String(i + 1).padStart(2, '0')}`,
    open: 100, high: 100.5, low: 99.5, close: 100, volume: 1000,
  }));
  assert.equal(resolveAssetStopLossProfile('PLTR.US', hiVolBars).id, 'TIER3_US_TECH_TRAIL');
  assert.equal(resolveAssetStopLossProfile('CL.US', loVolBars).id, 'TIER1_CORE_NO_STOP');
});

test('三档个股 S15 在单边腰斩行情下触发 -10% 硬止损并锁仓至站回 60 日线，同时输出四模式对比', () => {
  const bars = [];
  // Every price observation is a session. The old calendar-day fixture put
  // the only right-turn signal on a Saturday and its purchase on a Sunday.
  const sessions = Array.from({ length: 365 }, (_, i) =>
    new Date(Date.UTC(2025, 0, i + 1)).toISOString().slice(0, 10))
    .filter(date => exchangeSession('SZ', date).status === 'open');
  for (let i = 0; i < 200; i += 1) {
    const d = sessions[i];
    // 前 120 天稳步上升 100 -> 130（形成多头半年线），第 121-125 天回调到 117（-10%），第 126 天收阳右转 119 触发 S15 首买，随后一路单边下跌到 70
    let px = 100 + i * 0.25;
    if (i > 120 && i <= 125) px = 130 - (i - 120) * 2.6;
    else if (i === 126) px = 118.5;
    else if (i > 126) px = Math.max(68, 118.5 - (i - 126) * 0.9);
    bars.push({ date: d, open: px, high: px * 1.01, low: px * 0.99, close: px, volume: 10000 });
  }
  const ev = evaluateSingleSymbolModel('300750.SZ', '宁德时代', bars, {
    evalStartDate: bars[115].date,
    source: 'test',
  });
  assert.equal(ev.stopProfile.id, 'TIER3_CN_STRICT_S15');
  assert.equal(ev.trades[0].d, sessions[127]);
  assert.ok(ev.stats.stopCount >= 1, '应触发至少一次 -10% 硬止损');
  assert.ok(ev.trades.some((t) => t.k === 'sl'), '成交记录应标记硬止损类型 sl');
  assert.equal(ev.stats.lockedAtEnd, true, '止损后未站回 60 日均线应保持锁仓');
  assert.equal(ev.verdict.level, 'CAUTION');
  assert.match(ev.verdict.badge, /止损锁仓/);
  assert.ok(ev.modeComparisons?.auto && ev.modeComparisons?.s15 && ev.modeComparisons?.s10 && ev.modeComparisons?.orig);
  // 相比 S0 原版无止损，S15 最大回撤必须大幅收窄且净收益更好
  assert.ok(ev.modeComparisons.s15.stats.swingMaxDdPct < ev.modeComparisons.orig.stats.swingMaxDdPct);
  assert.ok(ev.modeComparisons.s15.stats.swingNetPct > ev.modeComparisons.orig.stats.swingNetPct);
});

test('单股评估自动截断混用 raw/qfq 复权断点并兼容偏晚的 evalStartDate', () => {
  const bars = [];
  const baseDate = new Date('2024-01-01T00:00:00Z');
  for (let i = 0; i < 150; i += 1) {
    const d = new Date(baseDate.getTime() + i * 86400000).toISOString().slice(0, 10);
    // 前 50 根为 raw 300 元，第 50 根切换为 qfq 100 元（模拟 3:1 送转断崖 -66.7%）
    const isRaw = i < 50;
    const px = isRaw ? 300 : 100;
    bars.push({
      date: d, open: px, high: px * 1.01, low: px * 0.99, close: px, volume: 10000,
      adj_type: isRaw ? 'raw' : 'qfq',
    });
  }
  const ev = evaluateSingleSymbolModel('002594.SZ', '比亚迪', bars, {
    evalStartDate: bars[10].date,
    source: 'test',
  });
  // 截断 raw 后仅剩 100 根 qfq 100 元平稳序列，回撤应为 0% 而非 -66.7% 假暴跌
  assert.equal(ev.dipPct, 0);
  assert.equal(ev.stats.stopCount, 0);

  // evalStartDate 距末根 K 线仅差 2 天也不应抛“历史 K 线不足”崩溃
  const lateEv = evaluateSingleSymbolModel('002594.SZ', '比亚迪', bars, {
    evalStartDate: bars.at(-2).date,
    source: 'test',
  });
  assert.ok(lateEv.bars.length >= 6);
});

test('多因子评估：低估值高股息+低中债利率加分，ETF免PE惩罚，消息/亏损硬红线拦截BUY_READY', () => {
  const bars = [];
  const baseDate = new Date('2024-09-01T00:00:00Z');
  for (let i = 0; i < 140; i += 1) {
    const d = new Date(baseDate.getTime() + i * 86400000).toISOString().slice(0, 10);
    let px = 100;
    if (i >= 70 && i <= 76) px = 100 - (i - 69) * 1.5;
    else if (i > 76 && i <= 95) px = 90 + (i - 76) * 0.7;
    else if (i > 95 && i <= 125) px = 102;
    else if (i > 125) px = 102 - (i - 125) * 0.75;
    bars.push({ date: d, open: px, high: px * 1.01, low: px * 0.99, close: px, volume: 10000 });
  }
  const macro = { us10yPct: 4.15, cn10yPct: 1.70, vix: 16.5, fedTone: 'neutral', wtiOil: { price: 82, chgPct: 1.1 } };

  // 1) 优质高股息 A 股：低 PE + 高股息 + 低利率环境 -> 保留 BUY_READY 且基本面高分
  const goodCn = evaluateSingleSymbolModel('600900.SH', '长江电力', bars, {
    evalStartDate: bars[65].date,
    source: 'test',
    factorContext: {
      macro,
      fundamentals: { industry: '电力', peTtm: 11.5, pb: 1.6, dividendYieldPct: 4.8, roePct: 19, profitYoYPct: 16 },
      news: { newsScore: 72, hardRisk: false, positiveCount: 2, negativeCount: 0, headlines: [{ date: '2026-12-06', title: '长江电力宣布年度分红预案', sentiment: 'positive' }] },
    },
  });
  assert.equal(goodCn.verdict.level, 'BUY_READY');
  assert.ok(goodCn.factors.scores.fundamental >= 85);
  assert.equal(goodCn.factors.fundamentals.equityBondSpreadPct, 3.1);
  assert.ok(goodCn.factors.compositeScore >= 70);

  // 2) ETF 免 PE 惩罚
  const etfEv = evaluateSingleSymbolModel('XLE.US', '能源ETF', bars, {
    evalStartDate: bars[65].date,
    source: 'test',
    factorContext: { macro, fundamentals: null, news: { newsScore: 50, hardRisk: false, headlines: [] } },
  });
  assert.equal(etfEv.factors.isEtf, true);
  assert.equal(etfEv.factors.scores.fundamental, null);
  assert.ok(etfEv.factors.scores.macro > 50);

  // 3) 重大负面公告（立案调查）一票否决 BUY_READY -> CAUTION
  const redNewsEv = evaluateSingleSymbolModel('AAPL.US', '苹果', bars, {
    evalStartDate: bars[65].date,
    source: 'test',
    factorContext: {
      macro,
      fundamentals: { industry: '信息技术', peTtm: 25, pb: 8, roePct: 22 },
      news: { newsScore: 18, hardRisk: true, negativeCount: 1, headlines: [{ date: '2026-12-06', title: '涉嫌信披违规被证监会立案调查', sentiment: 'red_flag' }] },
    },
  });
  assert.equal(redNewsEv.verdict.level, 'CAUTION');
  assert.match(redNewsEv.verdict.badge, /消息排雷/);

  // 4) 亏损股（PE < 0）一票否决 BUY_READY -> CAUTION
  const lossEv = evaluateSingleSymbolModel('AAPL.US', '苹果', bars, {
    evalStartDate: bars[65].date,
    source: 'test',
    factorContext: {
      macro,
      fundamentals: { industry: '信息技术', peTtm: -12.4, profitYoYPct: -45 },
      news: { newsScore: 50, hardRisk: false, headlines: [] },
    },
  });
  assert.equal(lossEv.verdict.level, 'CAUTION');
  assert.match(lossEv.verdict.badge, /基本面预警/);

  // 5) 多因子绝不把技术面 CAUTION 放水成 BUY_READY
  const keepCaution = computeMultiFactorAssessment({
    symbol: '600900.SH',
    name: '长江电力',
    tech: { dipPct: -25, vsMa120Pct: -18 },
    verdict: { level: 'CAUTION', badge: '弱势禁抄底', headline: '低于半年线' },
    sim: { swingNetPct: -5, winRatePct: 30, swingMaxDdPct: 20, lockedAtEnd: true },
    macro,
    fundamentals: { peTtm: 10, dividendYieldPct: 5, roePct: 20 },
    news: { newsScore: 80, hardRisk: false, headlines: [] },
  });
  assert.equal(keepCaution.verdictOverride, null);
});

test('盘后日线补齐：收盘后且昨收连续则补齐当日日线，未收盘或除权跳空则跳过', () => {
  const prevBars = [
    { symbol: '600039.SH', date: '2026-12-04', event_time: '2026-12-04T15:00:00+08:00', open: 8.2, high: 8.35, low: 8.18, close: 8.28, volume: 100000, adj_type: 'qfq' },
  ];
  const quote = { quoteDate: '2026-12-07', price: 8.45, prevClose: 8.28, open: 8.30, high: 8.48, low: 8.26, volume: 250000 };

  // 未收盘前 (14:00 CST) 不补齐
  const beforeClose = stitchCompletedQuoteBar(prevBars, '600039.SH', quote, Date.parse('2026-12-07T14:00:00+08:00'));
  assert.equal(beforeClose.length, 1);

  // 收盘后 (15:30 CST) 成功补齐
  const afterClose = stitchCompletedQuoteBar(prevBars, '600039.SH', quote, Date.parse('2026-12-07T15:30:00+08:00'));
  assert.equal(afterClose.length, 2);
  assert.equal(afterClose[1].date, '2026-12-07');
  assert.equal(afterClose[1].close, 8.45);
  assert.equal(afterClose[1].source, 'live_quote_close');

  // 若昨收相对前日收盘出现 >1.5% 除权跳空，则跳过补齐
  const exDivQuote = { ...quote, prevClose: 7.50 };
  const skipped = stitchCompletedQuoteBar(prevBars, '600039.SH', exDivQuote, Date.parse('2026-12-07T15:30:00+08:00'));
  assert.equal(skipped.length, 1);
});
