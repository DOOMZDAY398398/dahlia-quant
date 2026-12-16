import assert from 'node:assert/strict';
import test from 'node:test';
import { auditMoomooAccount, normalizeSymbol, parseSymbolMeta } from '../app/market/index.mjs';

test('美股双类别股代码规范化（BRK.B -> BRK.B.US）', () => {
  assert.equal(normalizeSymbol('BRK.B'), 'BRK.B.US');
  assert.equal(normalizeSymbol('BRK.B.US'), 'BRK.B.US');
  const meta = parseSymbolMeta('BRK.B');
  assert.equal(meta.code, 'BRK.B');
  assert.equal(meta.market, 'US');
  assert.equal(meta.currency, 'USD');
});

test('Moomoo 账单逆向审计：识别货币基金为带息现金池、计算已清仓净现金流、检测换仓线索、支持 close_only 模式', () => {
  const cashFlowCsvText = [
    '"交易类型","代码","名称","金额","余额","币种","创建时间"',
    '"基金申购","18000597","南方东英美元货币市场基金","-1,000.00","0.00","USD","2026/11/10 09:10:00"',
    '"股票卖出费用","KO","可口可乐","-1.20","998.80","USD","2026/10/15 01:02:13"',
    '"ETFs买入成交","QQQM","NASDAQ100指数ETF-Invesco","-1,500.00","-500.00","USD","2026/10/15 01:02:14"',
    '"股票卖出成交","KO","可口可乐","+1,100.00","1,000.00","USD","2026/10/15 01:02:08"',
    '"股票买入成交","KO","可口可乐","-1,000.00","0.00","USD","2026/10/01 22:00:00"',
    '"股票买入费用","KO","可口可乐","-1.00","-1.00","USD","2026/10/01 22:00:05"',
    '"现金分红","KO","可口可乐","+5.00","5.00","USD","2026/10/05 16:00:00"',
    '"非美国居民预扣税","KO","可口可乐","-1.50","3.50","USD","2026/10/05 16:00:01"',
  ].join('\n');

  const positionsCsvText = [
    '"代码","名称","持有数量","可用数量","现价","平均成本价","市值","未实现盈亏比例","总盈亏金额","未实现盈亏","已实现盈亏","今日盈亏","持仓占比","币种"',
    '"QQQM","NASDAQ100指数ETF-Invesco","5","5","290.00","300.00","1,450.00","-3.33%","-50.00","-50.00","0.00","0.00","40.00%","USD"',
  ].join('\n');

  const fundsCsvText = [
    '"名称","ISIN代码","持仓金额","持仓份额","昨日收益","持仓收益","持仓占比","币种"',
    '"南方东英美元货币市场基金","SGXZ96797238","1,025.50","1,000.00","0.05","+25.50","25.00%","USD"',
  ].join('\n');

  const report = auditMoomooAccount({
    cashFlowCsvText,
    positionsCsvText,
    fundsCsvText,
    accountMode: 'close_only',
  });

  assert.equal(report.accountMode, 'close_only');
  assert.equal(report.canOpenNewPositions, false);
  assert.equal(report.effectiveCash.usdMoneyMarketFundValue, 1025.5);
  assert.equal(report.effectiveCash.usdMoneyMarketYield, 25.5);

  const ko = report.symbolAudits.find((s) => s.symbol === 'KO.US');
  assert.ok(ko);
  assert.equal(ko.status, 'closed_in_cashflow_window');
  // KO 卖出 1100 - 买入 1000 - 费用 2.20 = +97.80（含净股息 +3.50 = +101.30）
  assert.equal(ko.impliedTotalPnlExDiv, 97.8);
  assert.equal(ko.impliedTotalPnlInclDiv, 101.3);

  // 检测到 KO -> QQQM 6 秒相邻换仓线索
  assert.equal(report.replacementClues.length, 1);
  assert.equal(report.replacementClues[0].sellSymbol, 'KO.US');
  assert.equal(report.replacementClues[0].buySymbol, 'QQQM.US');
  assert.equal(report.replacementClues[0].intervalSeconds, 6);
});
