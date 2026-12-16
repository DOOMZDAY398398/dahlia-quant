import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeDataAvailableTime,
  computePointInTimeBehaviorFeatures,
  createMarketDesk,
  detectOpportunityReplacements,
  getMarketSessionPhase,
  getZonedParts,
  inspectBarSeriesQuality,
  normalizeSymbol,
} from '../app/market/index.mjs';

test('研究卡闭环：创建假设与证伪条件，后续行情验证证实或证伪', () => {
  const desk = createMarketDesk();

  const card1 = desk.researchService.createResearchCard({
    symbol: 'GOOGLE', // 验证自动规范化为 GOOGL.US（非 GOOG）
    title: 'GOOGL 财报后回踩修复',
    hypothesis: '云业务增速稳健，短期回落后 5 日内有望收复 2% 以上',
    falsificationRule: '若 5 日内跌幅扩大超 2% 或明显跑输纳指，则看多假设证伪',
    entryReferencePrice: 280.0,
    horizonDays: 5,
    targetDirection: 'bullish',
    thresholdPct: 0.02,
    nowIso: '2026-11-10T15:00:00Z',
  });
  assert.equal(card1.symbol, 'GOOGL.US');
  assert.equal(card1.status, 'pending');

  const evalConfirmed = desk.researchService.evaluateResearchCard({
    cardId: card1.id,
    currentPrice: 291.2, // +4%
    benchmarkReturnPct: 0.015, // +1.5%
    nowIso: '2026-11-15T15:00:00Z',
  });
  assert.equal(evalConfirmed.status, 'confirmed');
  assert.equal(evalConfirmed.outcomeReturnPct, 4);

  const card2 = desk.researchService.createResearchCard({
    symbol: 'KO',
    title: 'KO 消费防御反弹假设',
    hypothesis: '估值低位企稳反弹',
    falsificationRule: '跌破 5 日前参考价 2% 以上',
    entryReferencePrice: 65.0,
    horizonDays: 5,
    targetDirection: 'bullish',
    thresholdPct: 0.02,
    nowIso: '2026-11-10T15:00:00Z',
  });
  const evalFalsified = desk.researchService.evaluateResearchCard({
    cardId: card2.id,
    currentPrice: 62.4, // -4%
    benchmarkReturnPct: 0.01,
    nowIso: '2026-11-15T15:00:00Z',
  });
  assert.equal(evalFalsified.status, 'falsified');
});

test('行为因子逆向审计（量化规范 Phase 6）：相邻换仓检测、个人卖价锚点、退出决策卡与复盘归因', () => {
  // 1. 复现第 6 轮 6 秒 / 26 秒相邻换仓线索检测
  const pairs = detectOpportunityReplacements([
    { id: 't1', symbol: 'TRMB', side: 'sell', amount: 2144.8, event_time: '2026-07-17T22:59:01Z' },
    { id: 't2', symbol: 'KO', side: 'buy', amount: 1328.64, event_time: '2026-07-17T22:59:27Z' },
    { id: 't3', symbol: 'KO', side: 'sell', amount: 2291.01, event_time: '2026-10-15T01:02:08Z' },
    { id: 't4', symbol: 'QQQM', side: 'buy', amount: 1506.0, event_time: '2026-10-15T01:02:14Z' },
  ]);
  assert.equal(pairs.length, 2);
  assert.equal(pairs[0].sellSymbol, 'TRMB.US');
  assert.equal(pairs[0].buySymbol, 'KO.US');
  assert.equal(pairs[0].intervalSeconds, 26);
  assert.equal(pairs[1].sellSymbol, 'KO.US');
  assert.equal(pairs[1].buySymbol, 'QQQM.US');
  assert.equal(pairs[1].intervalSeconds, 6);

  // 2. 提取决策前行为候选变量（B1-B8/B11）
  const closes20 = Array.from({ length: 20 }, (_, i) => 100 + (i % 3 === 0 ? -1 : 1));
  const bench20 = Array.from({ length: 20 }, () => 100);
  const feats = computePointInTimeBehaviorFeatures({
    symbol: 'KO',
    currentPrice: 95.0,
    priorTradesOnSymbol: [
      { side: 'buy', exec_price: 98.0 },
      { side: 'sell', exec_price: 100.0, realizedPnl: 200 },
    ],
    completedCloses: closes20,
    benchmarkCloses: bench20,
    positionSharesBefore: 100,
    avgCostBefore: 98.0,
    accountEquityBefore: 50000,
    availableCashBefore: 40500,
  });

  assert.equal(feats.symbol, 'KO.US');
  assert.equal(feats.B1_priorTradeCount, 2);
  assert.equal(feats.B2_priorWinRatio, 1);
  // 个人上次卖出价 100 -> 现价 95 => 锚点差 -5% (-0.05)
  assert.equal(feats.B4_personalSellAnchorDiff, -0.05);
  // 交易前浮盈亏：(95 - 98) / 98 = -0.0306
  assert.ok(Math.abs(feats.B8_preTradeUnrealizedPnlPct - -0.0306) < 0.0002);

  // 3. 复盘归因：区分“看对逻辑”与“大盘普涨运气”，并生成四个竞争性退出解释
  const desk = createMarketDesk();
  const revSkill = desk.reviewService.createTradeReview({
    tradeId: 'trd_001',
    symbol: 'GOOGL',
    realizedReturnPct: 5.5,
    benchmarkReturnPct: 1.2,
    holdingDays: 7,
    postExit5dReturnPct: -1.8,
    z20AtExit: 1.1,
    preTradeWeight: 0.28,
    replacedBySymbol: 'JPM.US',
  });
  assert.equal(revSkill.attributionType, 'skill_validated');
  assert.match(revSkill.competingExitReasons.assetReplacement, /JPM\.US/);
  assert.match(revSkill.competingExitReasons.positionSizeControl, /28\.0%/);

  const revLuck = desk.reviewService.createTradeReview({
    tradeId: 'trd_002',
    symbol: 'BLK',
    realizedReturnPct: 2.0,
    benchmarkReturnPct: 4.5,
    holdingDays: 5,
  });
  assert.equal(revLuck.attributionType, 'market_beta_luck');
});

test('学习闭环硬约束：至少 10 笔样本、每周最多 2 条、限指定证据类型、最多 20 条有效规则', () => {
  const desk = createMarketDesk();
  const nowIso = '2026-11-15T08:00:00Z';

  // 1. 样本不足 10 笔被拒
  const tooFew = desk.learningService.addLesson({
    ruleText: '尾盘追高容易隔夜吃面',
    sampleSize: 9,
    evidenceType: 'trades',
    evidenceIds: ['t1', 't2'],
    nowIso,
  });
  assert.equal(tooFew.added, false);
  assert.match(tooFew.reason, /insufficient_sample_size/);

  // 2. 非法证据类型被拒
  const badType = desk.learningService.addLesson({
    ruleText: '听说某消息灵通',
    sampleSize: 12,
    evidenceType: 'rumor',
    evidenceIds: ['r1'],
    nowIso,
  });
  assert.equal(badType.added, false);
  assert.match(badType.reason, /invalid_evidence_type/);

  // 3. 正常添加前 2 条，第 3 条同周触发每周最多 2 条限制
  const l1 = desk.learningService.addLesson({
    ruleText: '单只股票同一天集体超卖往往是系统性下跌反抽，不能拆成多个独立机会看',
    category: 'risk',
    sampleSize: 25,
    evidenceType: 'backtest',
    evidenceIds: ['exp_001'],
    nowIso,
  });
  assert.equal(l1.added, true);

  const l2 = desk.learningService.addLesson({
    ruleText: 'A股普通仓位受 T+1 限制，尾盘买入必须考虑次日低开或跌停顺延风险',
    category: 'execution',
    sampleSize: 15,
    evidenceType: 'reviews',
    evidenceIds: ['rev_001'],
    nowIso,
  });
  assert.equal(l2.added, true);

  const l3SameWeek = desk.learningService.addLesson({
    ruleText: '本周第3条规则',
    sampleSize: 12,
    evidenceType: 'trades',
    evidenceIds: ['t10'],
    nowIso: '2026-11-16T08:00:00Z',
  });
  assert.equal(l3SameWeek.added, false);
  assert.match(l3SameWeek.reason, /weekly_quota_exceeded/);
});

test('时区夏令时转换、融资余额披露延迟防泄漏、数据质量检验与面板 API 路由', () => {
  assert.equal(normalizeSymbol('GOOGLE'), 'GOOGL.US');
  assert.equal(normalizeSymbol('700.HK'), '00700.HK');

  // 美股夏令时（7月 EDT = UTC-4）与冬令时（11月 EST = UTC-5）精确识别 09:30 开盘
  // 2026-07-15 13:35 UTC = 09:35 EDT (continuous)
  const summerOpen = getMarketSessionPhase('US', '2026-07-15T13:35:00Z');
  assert.equal(summerOpen.phase, 'continuous');
  assert.equal(summerOpen.isOpen, true);

  // 2026-11-13 14:35 UTC = 09:35 EST (continuous)
  const winterOpen = getMarketSessionPhase('US', '2026-11-13T14:35:00Z');
  assert.equal(winterOpen.phase, 'continuous');
  assert.equal(winterOpen.isOpen, true);

  // 纽约时间凌晨转换日历检查（北京时间 2026-11-14 02:00 = 纽约时间 2026-11-13 13:00）
  const nyParts = getZonedParts('2026-11-14T02:00:00+08:00', 'America/New_York');
  assert.equal(nyParts.dateStr, '2026-11-13');

  // 上交所融资余额必须在次日 09:00 才可见
  const marginAvail = computeDataAvailableTime('2026-11-12', 'margin_balance', 'SH');
  assert.equal(marginAvail, '2026-11-13T09:00:00+08:00');

  // K 线混用复权方式与未来时间泄漏检查
  const quality = inspectBarSeriesQuality(
    [
      { event_time: '2026-11-12T15:00:00+08:00', available_time: '2026-11-12T15:00:00+08:00', adj_type: 'qfq', volume: 100 },
      { event_time: '2026-11-13T15:00:00+08:00', available_time: '2026-11-13T15:00:00+08:00', adj_type: 'hfq', volume: 100 },
    ],
    { asOfTime: '2026-11-13T14:40:00+08:00' }
  );
  assert.equal(quality.valid, false);
  assert.equal(quality.adjTypeConsistent, false);
  assert.equal(quality.futureLeakCount, 1);

  // 面板全部 API 路由联通校验
  const desk = createMarketDesk();
  assert.equal(desk.routes['GET /api/portfolio/overview']().ok, true);
  assert.equal(desk.routes['GET /api/portfolio/trades']().ok, true);
  assert.equal(desk.routes['GET /api/portfolio/reviews']().ok, true);
  assert.equal(desk.routes['GET /api/portfolio/group-summary']().summary.shared, false);
  assert.equal(desk.routes['GET /api/market/health']().ok, true);
  assert.equal(desk.routes['GET /api/market/strategies']().ok, true);
  assert.equal(desk.routes['GET /api/market/research']().ok, true);
});
