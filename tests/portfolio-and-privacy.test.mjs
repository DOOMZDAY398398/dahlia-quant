import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeTradeCharges,
  createMarketDesk,
  isLimitUpOrDown,
  migrateSplitCashDown,
  migrateSplitCashUp,
  parseSymbolMeta,
} from '../app/market/index.mjs';

test('模拟仓分币种记账、换汇、A股整手 100 股与 T+1 锁仓、行情超 5 分钟拒绝成交', () => {
  const desk = createMarketDesk({ nowIso: '2026-11-13T06:30:00.000Z' });

  // 1. 初始资金检查：300,000 CNY + 50,000 USD
  const initCash = desk.ledger.getCashBalances('owner-chat');
  assert.equal(initCash.CNY.available, 300000);
  assert.equal(initCash.USD.available, 50000);

  // 2. 权限门禁：owner-chat 或 group-chat 严禁直接买卖或换汇
  assert.throws(
    () =>
      desk.ledger.executeTrade({
        origin: 'owner-chat',
        symbol: '600519.SH',
        side: 'buy',
        shares: 100,
        quote: { price: 1500, available_time: '2026-11-13T06:30:00.000Z' },
      }),
    /portfolio_access_denied/
  );

  // 3. A 股非 100 股整手拒绝成交
  const badLot = desk.ledger.executeTrade({
    origin: 'market-auto',
    symbol: '600519.SH',
    side: 'buy',
    shares: 150,
    quote: {
      price: 100,
      prev_close: 98,
      available_time: '2026-11-13T06:30:00.000Z',
    },
    nowIso: '2026-11-13T06:31:00.000Z',
  });
  assert.equal(badLot.executed, false);
  assert.match(badLot.rejectedReason, /lot_size_violation/);

  // 4. 行情超过 5 分钟（stale）拒绝成交
  const staleRes = desk.ledger.executeTrade({
    origin: 'market-auto',
    symbol: '600519.SH',
    side: 'buy',
    shares: 100,
    quote: {
      price: 100,
      prev_close: 98,
      available_time: '2026-11-13T06:20:00.000Z',
    },
    nowIso: '2026-11-13T06:30:00.000Z', // 相差 10 分钟 > 5 分钟
  });
  assert.equal(staleRes.executed, false);
  assert.equal(staleRes.rejectedReason, 'quote_stale_over_5m');

  // 5. 正常买入 A 股 200 股，验证当日 T+1 锁仓不可卖出，次日解锁可卖出
  const buyRes = desk.ledger.executeTrade({
    origin: 'market-auto',
    symbol: '600519.SH',
    side: 'buy',
    shares: 200,
    quote: {
      price: 100,
      prev_close: 98,
      event_time: '2026-11-13T06:30:00.000Z',
      available_time: '2026-11-13T06:30:00.000Z',
    },
    reason: '估值合理，先建底仓',
    nowIso: '2026-11-13T06:31:00.000Z',
  });
  assert.equal(buyRes.executed, true);
  assert.equal(buyRes.positionAfter.shares, 200);
  assert.equal(buyRes.positionAfter.lockedShares, 200);

  // 当日尝试卖出触发 T+1 锁仓拒绝
  const sameDaySell = desk.ledger.executeTrade({
    origin: 'market-auto',
    symbol: '600519.SH',
    side: 'sell',
    shares: 100,
    quote: {
      price: 102,
      prev_close: 98,
      available_time: '2026-11-13T06:50:00.000Z',
    },
    nowIso: '2026-11-13T06:51:00.000Z',
  });
  assert.equal(sameDaySell.executed, false);
  assert.match(sameDaySell.rejectedReason, /t_plus_one_locked/);

  // 次一交易日卖出 100 股成功
  const nextDaySell = desk.ledger.executeTrade({
    origin: 'market-auto',
    symbol: '600519.SH',
    side: 'sell',
    shares: 100,
    quote: {
      price: 105,
      prev_close: 100,
      available_time: '2026-11-16T02:00:00.000Z',
    },
    nowIso: '2026-11-16T02:01:00.000Z',
  });
  assert.equal(nextDaySell.executed, true);
  assert.equal(nextDaySell.positionAfter.shares, 100);
});

test('换汇记录、分币种迁移幂等性、以及群聊隐私隔离与简报免责尾巴禁令', () => {
  const desk = createMarketDesk({ nowIso: '2026-11-15T01:00:00.000Z' });

  // 幂等迁移测试
  const mig1 = migrateSplitCashUp(desk.db, { nowIso: '2026-11-15T01:00:00.000Z' });
  assert.equal(mig1.migrated, true);
  const mig2 = migrateSplitCashUp(desk.db, { nowIso: '2026-11-15T01:05:00.000Z' });
  assert.equal(mig2.alreadyApplied, true);

  // 执行一笔人民币换美元
  const fxRes = desk.ledger.convertFx({
    origin: 'market-auto',
    fromCurrency: 'CNY',
    toCurrency: 'USD',
    fromAmount: 72000,
    nowIso: '2026-11-15T01:10:00.000Z',
  });
  assert.equal(fxRes.toAmount, 10000);

  // 换过汇之后禁止自动 down 回滚
  assert.throws(() => migrateSplitCashDown(desk.db), /cannot_auto_downgrade_after_fx_conversion/);

  // 群聊默认关闭分享
  const groupDefault = desk.book.getBookSummary();
  assert.equal(groupDefault.shared, false);

  // 群聊开启分享时只暴露持仓名和权重、总盈亏%、现金%，绝不暴露绝对金额或股数
  const groupShared = desk.book.getBookSummary({ shareBook: true });
  assert.equal(groupShared.shared, true);
  assert.equal(typeof groupShared.totalPnlPct, 'number');
  assert.equal(typeof groupShared.cashPct, 'number');
  assert.equal(groupShared.totalEquityCny, undefined);
  assert.equal(groupShared.cash, undefined);

  // 检查面板 overview 简报不含“仅供参考”“不构成投资建议”等免责套话
  const overview = desk.routes['GET /api/portfolio/overview']();
  assert.equal(overview.ok, true);
  assert.ok(!overview.briefing.includes('仅供参考'));
  assert.ok(!overview.briefing.includes('不构成投资建议'));
});

test('Bug修复回归：实验仓部分平仓/加仓不丢失 slot_type 与 strategy_id、实验仓上限防绕过、以及换汇非法数值校验', () => {
  const desk = createMarketDesk({ nowIso: '2026-11-13T06:30:00.000Z' });
  const qTime = '2026-11-13T06:30:00.000Z';

  // 1. 实验仓买入后，次日不传 slotType/strategyId 执行部分卖出，不应把剩余持仓覆盖回 core / null
  const expBuy = desk.ledger.executeTrade({
    origin: 'market-auto',
    symbol: '600036.SH',
    side: 'buy',
    shares: 200,
    slotType: 'experiment',
    strategyId: 'stg_exp_alpha',
    quote: { price: 40, prev_close: 39.5, available_time: qTime },
    nowIso: qTime,
  });
  assert.equal(expBuy.executed, true);

  const nextDayTime = '2026-11-16T02:00:00.000Z';
  const partialSell = desk.ledger.executeTrade({
    origin: 'market-auto',
    symbol: '600036.SH',
    side: 'sell',
    shares: 100,
    quote: { price: 42, prev_close: 40, available_time: nextDayTime },
    nowIso: nextDayTime,
  });
  assert.equal(partialSell.executed, true);
  const posAfterPartialSell = desk.db
    .prepare('SELECT slot_type, strategy_id, shares FROM market_positions WHERE symbol = ?')
    .get('600036.SH');
  assert.equal(posAfterPartialSell.shares, 100);
  assert.equal(posAfterPartialSell.slot_type, 'experiment');
  assert.equal(posAfterPartialSell.strategy_id, 'stg_exp_alpha');

  // 2. 填满 10 个实验仓后，原本作为 core 持有的股票也不允许通过加仓传 slotType='experiment' 绕过 10 仓上限
  desk.ledger.executeTrade({
    origin: 'market-auto',
    symbol: 'AAPL.US',
    side: 'buy',
    shares: 5,
    slotType: 'core',
    quote: { price: 200, prev_close: 198, available_time: nextDayTime },
    nowIso: nextDayTime,
  });
  for (let i = 1; i <= 9; i += 1) {
    const sym = `60010${i}.SH`;
    const r = desk.ledger.executeTrade({
      origin: 'market-auto',
      symbol: sym,
      side: 'buy',
      shares: 100,
      slotType: 'experiment',
      quote: { price: 10, prev_close: 10, available_time: nextDayTime },
      nowIso: nextDayTime,
    });
    assert.equal(r.executed, true);
  }
  assert.equal(desk.ledger.getActiveExperimentalSlotCount(), 10);

  const bypassAttempt = desk.ledger.executeTrade({
    origin: 'market-auto',
    symbol: 'AAPL.US',
    side: 'buy',
    shares: 1,
    slotType: 'experiment',
    quote: { price: 200, prev_close: 198, available_time: nextDayTime },
    nowIso: nextDayTime,
  });
  assert.equal(bypassAttempt.executed, false);
  assert.equal(bypassAttempt.rejectedReason, 'max_experimental_slots_exceeded');

  // 3. 换汇防 NaN、防负数手续费、防手续费超过本金导致负数到账
  assert.throws(
    () =>
      desk.ledger.convertFx({
        origin: 'market-auto',
        fromCurrency: 'CNY',
        toCurrency: 'USD',
        fromAmount: Number.NaN,
      }),
    /fx_invalid_amount/
  );
  assert.throws(
    () =>
      desk.ledger.convertFx({
        origin: 'market-auto',
        fromCurrency: 'CNY',
        toCurrency: 'USD',
        fromAmount: 1000,
        fee: -50,
      }),
    /fx_invalid_fee/
  );
  assert.throws(
    () =>
      desk.ledger.convertFx({
        origin: 'market-auto',
        fromCurrency: 'CNY',
        toCurrency: 'USD',
        fromAmount: 100,
        fee: 150,
      }),
    /fx_fee_exceeds_amount/
  );
});

test('Bug修复回归(Round-2)：A股20%ETF涨跌幅与3位小数精度、以及场内ETF免印花税和过户费', () => {
  const kcEtf = parseSymbolMeta('588000.SH');
  assert.equal(kcEtf.isEtf, true);
  assert.equal(kcEtf.priceLimitPct, 0.20);
  assert.equal(kcEtf.tickDecimals, 3);

  const cybEtf = parseSymbolMeta('159915.SZ');
  assert.equal(cybEtf.isEtf, true);
  assert.equal(cybEtf.priceLimitPct, 0.20);
  assert.equal(cybEtf.tickDecimals, 3);

  // 2024-10-09 真实案例：创业板ETF开盘跌 -10.01% 不应被误判为跌停
  const cybLim = isLimitUpOrDown(2.249, 2.500, cybEtf.priceLimitPct, cybEtf.tickDecimals);
  assert.equal(cybLim.isLimitDown, false);
  assert.equal(cybLim.limitDownPrice, 2.0);

  // 沪深主板常规 ETF 3 位小数精度（0.950 * 0.90 = 0.855，而非两位小数四舍五入的 0.86）
  const hsEtf = parseSymbolMeta('510300.SH');
  assert.equal(hsEtf.isEtf, true);
  assert.equal(hsEtf.priceLimitPct, 0.10);
  assert.equal(hsEtf.tickDecimals, 3);
  const hsLim = isLimitUpOrDown(0.858, 0.950, hsEtf.priceLimitPct, hsEtf.tickDecimals);
  assert.equal(hsLim.limitDownPrice, 0.855);
  assert.equal(hsLim.isLimitDown, false);

  // 场内 ETF 卖出免印花税、免过户费；A 股个股仍按标准计收
  const etfSell = computeTradeCharges({ market: 'SH', symbol: '510300.SH', side: 'sell', quotePrice: 4.0, shares: 10000 });
  assert.equal(etfSell.stampDuty, 0);
  assert.equal(etfSell.transferFee, 0);
  assert.ok(etfSell.commission > 0);

  const stockSell = computeTradeCharges({ market: 'SH', symbol: '600519.SH', side: 'sell', quotePrice: 1500, shares: 100 });
  assert.ok(stockSell.stampDuty > 0);
  assert.ok(stockSell.transferFee > 0);
});
