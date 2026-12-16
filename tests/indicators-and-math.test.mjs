import assert from 'node:assert/strict';
import test from 'node:test';
import {
  boll,
  deltaRsi,
  evaluateMaSlopeState,
  ma,
  relativeStrengthWindow,
  rsi,
  rvolSameWindow,
  zscore,
} from '../app/market/indicators.mjs';
import { computeDrawdownStats, computePortfolioReturnVolatility } from '../app/market/portfolio/risk.mjs';

test('可手算核对 1：MA5 斜率恒等式 MA5_t - MA5_{t-1} = (C_t - C_{t-5}) / 5 与“持续向上 vs 刚刚上拐”', () => {
  // 构造 7 根 K 线收盘价：
  // i=0..4: [10, 10, 10, 10, 10] -> MA5 = 10.0
  // i=5: 9 -> MA5 = (10+10+10+10+9)/5 = 9.8，斜率 = (9 - 10)/5 = -0.2 <= 0
  // i=6: 11 -> MA5 = (10+10+10+9+11)/5 = 10.0，斜率 = (11 - 10)/5 = +0.2 > 0
  const closesJustTurnedUp = [10, 10, 10, 10, 10, 9, 11];
  const stateTurned = evaluateMaSlopeState(closesJustTurnedUp, 5);

  const expectedDiff = (closesJustTurnedUp[6] - closesJustTurnedUp[1]) / 5;
  assert.ok(Math.abs(stateTurned.slope - expectedDiff) < 1e-12);
  assert.equal(stateTurned.isRising, true);
  assert.equal(stateTurned.isJustTurnedUp, true);

  // 若再加一根 i=7: 12 -> 上一根斜率已为 +0.2 > 0，当前斜率 (12-10)/5 = +0.4 > 0
  // 此时属于“持续向上 (isRising=true)”，但不再是“刚刚上拐 (isJustTurnedUp=false)”
  const closesKeepRising = [10, 10, 10, 10, 10, 9, 11, 12];
  const stateKeep = evaluateMaSlopeState(closesKeepRising, 5);
  assert.equal(stateKeep.isRising, true);
  assert.equal(stateKeep.isJustTurnedUp, false);
});

test('可手算核对 2：布林位置 %B 与 Z20 的精确线性恒等式 %B = 0.5 + Z20 / 4（量化规范 Phase 3）', () => {
  const prices = [
    100, 101, 99, 102, 98, 100, 103, 97, 101, 99,
    100, 102, 98, 101, 99, 100, 104, 96, 102, 105,
  ];
  const b = boll(prices, 20, 2);
  const z = zscore(prices, 20);
  assert.ok(b !== null && z !== null);

  // 验证 %B = 0.5 + Z20 / 4
  const expectedPctB = 0.5 + z / 4;
  assert.ok(Math.abs(b.pctB - expectedPctB) < 1e-12);

  // 验证带宽 BW = (U - L) / M = 4 * sigma / M
  assert.ok(Math.abs(b.bandwidth - (4 * b.sigma) / b.middle) < 1e-12);
});

test('可手算核对 3：Wilder RSI(14) 与 ΔRSI_3 区分“动量增强”与“动量减弱”', () => {
  const risingPrices = [
    100, 100.2, 100.1, 100.3, 100.2, 100.4, 100.3, 100.5, 100.4, 100.6,
    100.5, 100.7, 100.6, 100.8, 100.7, 101.2, 101.8, 102.5,
  ];
  const r = rsi(risingPrices, 14, { method: 'wilder' });
  const dRsi = deltaRsi(risingPrices, 14, 3, { method: 'wilder' });
  assert.ok(r > 50);
  assert.ok(dRsi > 0);
});

test('可手算核对 4：同时间窗口相对成交额 RVOL 与相对市场强弱 RS_30', () => {
  // 过去 5 日 14:10-14:40 成交额：[1000, 1200, 800, 1500, 1100]，排序后中位数 = 1100
  const histWindowAmounts = [1000, 1200, 800, 1500, 1100];
  const rvol = rvolSameWindow(2200, histWindowAmounts);
  assert.equal(rvol, 2.0);

  // 股票涨 +0.5%，基准跌 -0.2%，相对强弱 = +0.7%
  const rs = relativeStrengthWindow(0.005, -0.002);
  assert.ok(Math.abs(rs - 0.007) < 1e-12);
});

test('可手算核对 5：复利不对称性（先涨 20% 再跌 20% = 0.96）与组合方差 w^T Σ w', () => {
  // 净值从 1.0 -> 1.2 (+20%) -> 0.96 (-20%)，相对峰值 1.2 回撤为 (1.2 - 0.96)/1.2 = 20%
  const navSeries = [1.0, 1.2, 0.96];
  const dd = computeDrawdownStats(navSeries);
  assert.equal(dd.maxDrawdownPct, 20);
  assert.equal(dd.currentDrawdownPct, 20);

  // 两只完全正相关（相关系数 = 1）的股票，各占 50% 权重，组合波动率不会因分仓而降低
  const weights = { '600000.SH': 0.5, '600036.SH': 0.5 };
  const returnSeriesMap = {
    '600000.SH': [0.01, -0.01, 0.02, -0.02],
    '600036.SH': [0.01, -0.01, 0.02, -0.02],
  };
  const vol = computePortfolioReturnVolatility(weights, returnSeriesMap);
  assert.equal(vol.highCorrelationPairs.length, 1);
  assert.equal(vol.highCorrelationPairs[0].correlation, 1);
  assert.ok(vol.dailyVolatilityPct > 0);
});
