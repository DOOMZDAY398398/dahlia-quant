import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertStrategyAccess,
  computeDayClusteredBootstrapCI,
  createMarketDesk,
  OOS_MIN_TRADES,
  PRESET_STRATEGIES,
  RESIDUAL_BIAS,
  runEventStudyOnSymbolBars,
  runFullStrategyBacktest,
  simulateConstrainedPortfolio,
  validateStrategySchema,
} from '../app/market/index.mjs';

function buildSyntheticBars({
  symbol = '600000.SH',
  days = 140,
  basePrice = 10,
  pattern = 'choppy_loss',
  injectLimitDownAtIdx = null,
}) {
  const bars = [];
  let close = basePrice;
  const startDate = new Date('2025-01-02T00:00:00Z');

  for (let i = 0; i < days; i += 1) {
    const dt = new Date(startDate.getTime() + i * 24 * 60 * 60 * 1000);
    const dateStr = dt.toISOString().slice(0, 10);
    const prevClose = close;

    let open = prevClose;
    let nextClose = prevClose;
    let high = prevClose * 1.01;
    let low = prevClose * 0.99;

    if (pattern === 'alternating_up_edge') {
      if (i % 2 === 0) {
        // 偶数日收盘上涨触发信号（次日开盘入场），且当日开盘跳空高开（供上一笔交易次日高价卖出）
        open = prevClose * 1.02;
        nextClose = prevClose * 1.008;
        high = open * 1.01;
        low = nextClose * 0.99;
      } else {
        // 奇数日平低开入场，收盘微跌（避免重复触发信号），准备下一交易日高开退出
        open = prevClose * 0.999;
        nextClose = prevClose * 0.995;
        high = prevClose * 1.005;
        low = nextClose * 0.99;
      }
    } else if (pattern === 'choppy_loss') {
      if (i % 2 === 0) {
        open = prevClose * 0.998;
        nextClose = prevClose * 1.004;
        high = nextClose * 1.015;
        low = open * 0.995;
      } else {
        open = prevClose * 0.992;
        nextClose = prevClose * 0.996;
        high = prevClose * 1.012;
        low = open * 0.99;
      }
    }

    if (injectLimitDownAtIdx !== null && i === injectLimitDownAtIdx) {
      open = Number((prevClose * 0.90).toFixed(2));
      nextClose = open;
      high = open;
      low = open;
    }

    close = Number(nextClose.toFixed(4));
    bars.push({
      symbol,
      timeframe: '1d',
      event_time: `${dateStr}T15:00:00+08:00`,
      available_time: `${dateStr}T15:00:00+08:00`,
      open: Number(open.toFixed(4)),
      high: Number(high.toFixed(4)),
      low: Number(low.toFixed(4)),
      close,
      volume: 100000,
      amount: 100000 * close,
      adj_type: 'qfq',
      suspended: 0,
    });
  }
  return bars;
}

test('策略安全校验：拒绝 eval/Function/require/import/process 等代码注入，并检测 %B 与 Z20 共线重复', () => {
  const malicious = {
    ...PRESET_STRATEGIES.TAIL_MA5_RISING,
    hypothesis: 'require("fs").readFileSync("/etc/passwd")',
  };
  assert.throws(() => validateStrategySchema(malicious), /strategy_security_rejected:forbidden_token_require/);

  const evalPayload = {
    ...PRESET_STRATEGIES.TAIL_MA5_RISING,
    name: 'test eval()',
  };
  assert.throws(() => validateStrategySchema(evalPayload), /strategy_security_rejected:forbidden_token_eval/);

  const collinearStrategy = {
    name: '同源共线检测示例',
    timeframe: '1d',
    hypothesis: '测试重复使用 %B 和 Z20 是否发出共线警告',
    competingExplanation: '同一周期下 %B = 0.5 + Z20 / 4，两者完全线性等价',
    entry: {
      rules: [
        { op: 'lt', left: { fn: 'boll_pct_b', timeframe: '1d', period: 20 }, right: 0.2 },
        { op: 'lt', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -1.2 },
      ],
    },
  };
  const checked = validateStrategySchema(collinearStrategy);
  assert.equal(checked.valid, true);
  assert.equal(checked.warnings.length, 1);
  assert.match(checked.warnings[0], /boll_pct_b_and_zscore_are_linearly_identical/);
});

test('时点正确股票池（PointInTimeUniverse）：拒信未来数据、剔除港股观察池与退市/ST股', () => {
  const desk = createMarketDesk();
  const targetDate = '2026-11-13';

  desk.universe.saveUniverseSnapshot(targetDate, [
    { symbol: '600519.SH', name: '贵州茅台', sector: '白酒', listedDate: '2001-08-27', availableTime: '2026-11-13T09:00:00+08:00' },
    { symbol: '00700.HK', name: '腾讯控股', sector: '科技', listedDate: '2004-06-16', availableTime: '2026-11-13T09:00:00+08:00' },
    { symbol: '600001.SH', name: '退市股', sector: '其他', listedDate: '2000-01-01', delistedDate: '2025-05-01', availableTime: '2026-11-13T09:00:00+08:00' },
    { symbol: '600002.SH', name: 'ST示例', sector: '其他', isSt: true, listedDate: '2005-01-01', availableTime: '2026-11-13T09:00:00+08:00' },
    { symbol: '000001.SZ', name: '未来可见票', sector: '银行', listedDate: '1991-04-03', availableTime: '2026-11-13T16:00:00+08:00' },
  ]);

  const res = desk.universe.getEligibleUniverse(targetDate, {
    asOfTimeIso: '2026-11-13T14:40:00+08:00',
  });

  assert.equal(res.eligible.length, 1);
  assert.equal(res.eligible[0].symbol, '600519.SH');

  const reasonsBySymbol = Object.fromEntries(res.rejected.map((r) => [r.symbol, r.reason]));
  assert.equal(reasonsBySymbol['00700.HK'], 'observation_only_excluded');
  assert.equal(reasonsBySymbol['600001.SH'], 'already_delisted');
  assert.equal(reasonsBySymbol['600002.SH'], 'st_excluded');
  assert.equal(reasonsBySymbol['000001.SZ'], 'future_available_time_rejected');
});

test('严谨回测引擎：三阶段收益分解、事后最高价偏差、按交易日分块 Bootstrap 置信区间与跌停顺延', () => {
  const barsWithLimitDown = buildSyntheticBars({
    symbol: '600825.SH',
    days: 40,
    pattern: 'choppy_loss',
    injectLimitDownAtIdx: 12,
  });

  const study = runEventStudyOnSymbolBars(
    {
      name: '短线动量实验',
      timeframe: '1d',
      hypothesis: '尾盘上涨后次日开盘卖出',
      competingExplanation: '摩擦成本与跌停风险可能吞噬收益',
      entry: { rules: [{ op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0 }] },
      exit: { holdBars: 1, rules: [] },
    },
    { '600825.SH': barsWithLimitDown }
  );

  assert.ok(study.totalEvents > 0);
  assert.ok(study.hindsightHighAvgGrossPct >= study.avgGrossReturnPct);
  assert.ok(study.hindsightBiasGapPct >= 0);
  assert.ok(study.delayedExitCount >= 1);
  assert.equal(typeof study.returnDecomposition.avgTailPct, 'number');
  assert.equal(typeof study.returnDecomposition.avgOvernightPct, 'number');
  assert.equal(typeof study.returnDecomposition.avgCostDragPct, 'number');

  const clusteredEvents = [];
  for (let i = 0; i < 20; i += 1) {
    clusteredEvents.push({
      signalTime: i < 10 ? '2026-01-02' : '2026-01-03',
      netReturnPct: i < 10 ? -2.0 : 2.5,
    });
  }
  const ci = computeDayClusteredBootstrapCI(clusteredEvents, 200, 7);
  assert.equal(ci.uniqueSignalDays, 2);
  assert.ok(ci.ci95LowPct <= ci.meanPct && ci.meanPct <= ci.ci95HighPct);
});

test('策略权限分层、70/30 样本外 >= 30 笔门禁、晋级检验与 Walk-Forward / 压力测试', () => {
  const desk = createMarketDesk();

  assert.throws(
    () =>
      desk.strategyService.createStrategy({
        origin: 'owner-chat',
        strategyDef: PRESET_STRATEGIES.TAIL_MA5_RISING,
      }),
    /strategy_access_denied/
  );
  assert.equal(assertStrategyAccess('owner-chat', 'list'), true);

  const createdFail = desk.strategyService.createStrategy({
    origin: 'market-auto',
    strategyDef: PRESET_STRATEGIES.TAIL_MA5_RISING,
  });
  const shortBars = {
    '600000.SH': buildSyntheticBars({ symbol: '600000.SH', days: 40, pattern: 'choppy_loss' }),
  };
  const btFail = desk.strategyService.runBacktest({
    origin: 'market-auto',
    strategyId: createdFail.id,
    barsBySymbol: shortBars,
  });
  assert.equal(btFail.oosPassed, false);
  assert.ok(btFail.outOfSampleTrades < OOS_MIN_TRADES);
  assert.deepEqual(btFail.residualBias, RESIDUAL_BIAS);
  assert.ok(btFail.inputHash.length === 64);

  const promoteBlocked = desk.strategyService.promoteStrategy({
    origin: 'market-auto',
    strategyId: createdFail.id,
  });
  assert.equal(promoteBlocked.promoted, false);
  assert.match(promoteBlocked.reason, /insufficient_oos_trades/);

  const richStrategy = {
    name: '多股稳健隔夜轮动',
    timeframe: '1d',
    hypothesis: '隔日均值回归',
    competingExplanation: '高成本下可能失效',
    entry: { rules: [{ op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0 }] },
    exit: { holdBars: 1, rules: [] },
    positionSizing: { maxPositions: 5, maxWeightPerPosition: 0.2 },
  };
  const createdPass = desk.strategyService.createStrategy({
    origin: 'market-auto',
    strategyDef: richStrategy,
  });

  const richBars = {
    '600000.SH': buildSyntheticBars({ symbol: '600000.SH', days: 180, pattern: 'alternating_up_edge' }),
    '600036.SH': buildSyntheticBars({ symbol: '600036.SH', days: 180, pattern: 'alternating_up_edge' }),
    '000001.SZ': buildSyntheticBars({ symbol: '000001.SZ', days: 180, pattern: 'alternating_up_edge' }),
  };
  const btPass = desk.strategyService.runBacktest({
    origin: 'market-auto',
    strategyId: createdPass.id,
    barsBySymbol: richBars,
    options: { benchmarkReturnPct: 2.0 },
  });

  assert.ok(btPass.outOfSampleTrades >= OOS_MIN_TRADES);
  assert.equal(btPass.oosPassed, true);
  assert.equal(btPass.walkForward.length, 3);
  assert.ok(btPass.costSensitivity.zero_cost.avgEventNetReturnPct > btPass.costSensitivity.double_stress_cost.avgEventNetReturnPct);

  const promoteOk = desk.strategyService.promoteStrategy({
    origin: 'market-auto',
    strategyId: createdPass.id,
  });
  assert.equal(promoteOk.promoted, true);
  assert.equal(promoteOk.status, 'live');
});

test('开盘份额只取上次已知收盘价，当天收盘变动仅进入日末净值', () => {
  const [day1, day2, day3, day4] = ['2025-01-02', '2025-01-03', '2025-01-06', '2025-01-07'];
  const dates = [day1, day2, day3, day4];
  const trades = [
    { symbol: 'SPY.US', entryTime: day1, exitTime: day4, entryQuotePrice: 10, exitQuotePrice: 10 },
    { symbol: 'IAU.US', entryTime: day3, exitTime: day4, entryQuotePrice: 10, exitQuotePrice: 10 },
  ];
  const strategy = { positionSizing: { maxPositions: 2, maxWeightPerPosition: 0.4 } };
  const marks = (sameDayClose) => new Map([
    [`${day1}:SPY.US`, 20],
    // SPY 在 day2 缺少报价，day3 开盘仍用 day1 收盘。
    [`${day3}:SPY.US`, sameDayClose],
  ]);
  const simulate = (close) => simulateConstrainedPortfolio(trades, dates, strategy, {
    costModel: 'zero-cost', initialCapital: 1000, closePriceByDateSymbol: marks(close),
  });
  const high = simulate(40);
  const low = simulate(5);
  assert.equal(high.executedTrades.find((trade) => trade.symbol === 'IAU.US').shares, 55);
  assert.deepEqual(high.executedTrades, low.executedTrades);
  assert.notEqual(high.navSeries[2], low.navSeries[2]);
});

test('分段期末按已知收盘留仓，段外卖价和滑点不进入组合净值', () => {
  const dates = ['2025-01-02', '2025-01-03'];
  const event = { symbol: 'SPY.US', entryTime: dates[0], exitTime: '2025-01-06', entryQuotePrice: 10 };
  const run = (exitQuotePrice) => simulateConstrainedPortfolio([{ ...event, exitQuotePrice }], dates,
    { positionSizing: { maxPositions: 1, maxWeightPerPosition: 0.5 } },
    { initialCapital: 1000, closePriceByDateSymbol: new Map([[dates[1] + ':SPY.US', 9]]) });
  const portfolio = run(99);
  assert.deepEqual(portfolio, run(1));
  assert.equal(portfolio.entryTradeCount, 1);
  assert.equal(portfolio.tradeCount, 0);
  assert.equal(portfolio.openPositionsAtEnd, 1);
  assert.equal(portfolio.endingPositions[0].lastClosePrice, 9);
  assert.equal(portfolio.finalEquity, 950.41);
  assert.equal(Number((portfolio.navSeries.at(-1) * 1000).toFixed(2)), portfolio.finalEquity);
  assert.equal(portfolio.maxDrawdownPct, 4.96);
});

test('完整回测的分段事件和组合只使用本段退出，并从现金独立起步', () => {
  const symbol = 'SPY.US';
  const day = (i) => `2025-01-${String(i + 2).padStart(2, '0')}`;
  const bars = Array.from({ length: 12 }, (_, i) => ({
    event_time: day(i) + 'T21:00:00Z', open: i === 7 ? 999 : 10, close: 10,
    high: i === 7 ? 999 : 10, low: 10, volume: 1,
  }));
  const strategy = {
    name: '测试独立分段',
    hypothesis: '用恒定触发隔离数据边界',
    competingExplanation: '限价不能成交',
    entry: { rules: [{ op: 'gt', left: { fn: 'close' }, right: 0 }] },
    exit: { maxHoldBars: 5, preventOverlappingEntries: true },
    positionSizing: { maxPositions: 1, maxWeightPerPosition: 0.5 },
  };
  const bounded = runEventStudyOnSymbolBars(strategy, { [symbol]: bars }, { startDate: day(0), endDate: day(3) });
  assert.equal(bounded.totalEvents, 0);
  assert.equal(bounded.openEvents.length, 1);
  assert.equal(bounded.openEvents[0].exitTime, null);
  const run = (history) => runFullStrategyBacktest(strategy, { [symbol]: history }, { costModel: 'zero-cost' });
  const report = run(bars);
  assert.deepEqual(report.walkForward[0], run(bars.map((bar, i) =>
    i === 7 ? { ...bar, open: 99, high: 99 } : bar)).walkForward[0]);
  assert.equal(report.walkForward[0].eventsCount, 0);
  assert.equal(report.walkForward[0].openPositionsAtEnd, 1);
  assert.equal(report.walkForward[0].cumulativeNetReturnPct, 0);
  assert.equal(report.portfolioSummary.outOfSample.entryTradeCount, 1);
  assert.equal(report.portfolioSummary.outOfSample.tradeCount, 0);
  assert.equal(report.eventStudy.outOfSample.totalEvents, 0);
});

test('段末跌停无法卖出时保留头寸，后续恢复可卖仅计入涵盖该日的回测', () => {
  const symbol = '510300.SH';
  const bars = [10, 10, 10, 9, 9.2].map((price, i) => ({
    event_time: `2025-01-0${i + 2}T07:00:00Z`,
    open: price, close: price, high: price, low: price, volume: 1,
  }));
  const strategy = {
    name: '测试退出顺延',
    hypothesis: '验证段末成交检查',
    competingExplanation: '跌停不可卖',
    entry: { rules: [{ op: 'gt', left: { fn: 'close' }, right: 0 }] },
    exit: { maxHoldBars: 1, preventOverlappingEntries: true },
  };
  const bounded = runEventStudyOnSymbolBars(strategy, { [symbol]: bars }, { endDate: '2025-01-05' });
  assert.equal(bounded.totalEvents, 0);
  assert.equal(bounded.openEvents.length, 1);
  const full = runEventStudyOnSymbolBars(strategy, { [symbol]: bars });
  assert.equal(full.totalEvents, 1);
  assert.equal(full.events[0].delayedExit, true);
  assert.equal(full.events[0].exitQuotePrice, 9.2);
});
