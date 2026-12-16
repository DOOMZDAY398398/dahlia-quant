import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import {
  createEastmoneyAdapter,
  createTencentAdapter,
  rescaleHfqBarsToCurrentPrice,
} from '../app/market/index.mjs';
import {
  ALL_WEATHER_STRATEGIES,
  computeTargetAllocationsAt,
  runAllWeatherStrategy,
} from '../scripts/all-weather-engine.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeBars(symbol, closes, startIso = '2020-01-02') {
  const start = Date.parse(`${startIso}T00:00:00Z`);
  return closes.map((c, i) => {
    const dt = new Date(start + i * 86400000);
    const d = dt.toISOString().slice(0, 10);
    return { date: d, open: c, high: c * 1.005, low: c * 0.995, close: c, volume: 100000 };
  });
}

test('等比缩放后复权 (rescaleHfqBarsToCurrentPrice) 保持最新现价锚定、全历史正值且收益率零失真', () => {
  const hfq = [
    { event_time: '2020-01-02T15:00:00+08:00', open: 20, high: 21, low: 19.5, close: 20.5, adj_type: 'hfq' },
    { event_time: '2020-01-03T15:00:00+08:00', open: 20.5, high: 22.55, low: 20.4, close: 22.55, adj_type: 'hfq' },
    { event_time: '2026-11-30T15:00:00+08:00', open: 80, high: 82, low: 79, close: 82, adj_type: 'hfq' },
  ];
  const rescaled = rescaleHfqBarsToCurrentPrice(hfq, 41.0, '2026-11-30');
  assert.equal(rescaled.length, 3);
  assert.equal(rescaled.at(-1).close, 41);
  assert.equal(rescaled[0].adj_type, 'qfq');
  assert.ok(rescaled.every((b) => b.open > 0 && b.high > 0 && b.low > 0 && b.close > 0));
  // 日度收益率与 hfq 精确一致（22.55 / 20.5 - 1 = 10%）
  const origRet = hfq[1].close / hfq[0].close - 1;
  const newRet = rescaled[1].close / rescaled[0].close - 1;
  assert.ok(Math.abs(origRet - newRet) < 1e-4);
});

test('东财适配器遇到减法前复权负股价自动降级为 mult_qfq 自愈', async () => {
  const seenFqt = [];
  const em = createEastmoneyAdapter({
    fetchImpl: async (url) => {
      const fqt = new URL(url).searchParams.get('fqt');
      seenFqt.push(fqt);
      if (fqt === '1') {
        return Response.json({
          data: {
            klines: [
              '2020-03-18,-0.15,-0.30,-0.10,-0.35,1000,1000',
              '2026-11-30,40.0,41.0,41.5,39.8,1000,41000',
            ],
          },
        });
      }
      if (fqt === '2') {
        return Response.json({
          data: {
            klines: [
              '2020-03-18,20.0,20.5,21.0,19.5,1000,20500',
              '2026-11-30,80.0,82.0,83.0,79.6,1000,82000',
            ],
          },
        });
      }
      return Response.json({
        data: { klines: ['2026-11-30,40.0,41.0,41.5,39.8,1000,41000'] },
      });
    },
  });
  const bars = await em.fetchBars('601088.SH', '1d', { startDate: '2020-01-01' });
  assert.deepEqual(seenFqt, ['1', '2', '0']);
  assert.ok(bars.every((b) => b.close > 0 && b.open > 0));
  assert.equal(bars.at(-1).close, 41);
  assert.equal(bars[0].close, 10.25);
});

test('腾讯美股后缀探测不被错误后缀的 1 条占位日线误导，正确切至纽交所 .N 取回全量 qfqday', async () => {
  const seenSyms = [];
  const tx = createTencentAdapter({
    fetchImpl: async (url) => {
      const param = new URL(url).searchParams.get('param');
      const sym = param.split(',')[0];
      seenSyms.push(sym);
      if (sym.endsWith('.OQ')) {
        return Response.json({ data: { [sym]: { day: [['2026-11-30', '150', '151', '152', '149', '1000']] } } });
      }
      if (sym.endsWith('.N')) {
        const qfqday = Array.from({ length: 10 }, (_, i) => [
          `2025-01-${String(i + 10).padStart(2, '0')}`, '140', String(141 + i), String(142 + i), '139', '50000',
        ]);
        return Response.json({ data: { [sym]: { qfqday } } });
      }
      return Response.json({ data: {} });
    },
  });
  const bars = await tx.fetchBars('CVX.US', '1d', { startDate: '2025-01-01', endDate: '2026-12-01' });
  assert.ok(seenSyms.includes('usCVX.OQ') && seenSyms.includes('usCVX.N'));
  assert.equal(bars.length, 10);
  assert.equal(bars[0].adj_type, 'qfq');
});

test('腾讯美股后缀探测支持 NYSE Arca (.AM) 并优先选择现役含息后缀而非历史退市后缀', async () => {
  const seenSyms = [];
  const tx = createTencentAdapter({
    fetchImpl: async (url) => {
      const param = new URL(url).searchParams.get('param');
      const sym = param.split(',')[0];
      seenSyms.push(sym);
      if (sym === 'usSPY.AM') {
        const qfqday = Array.from({ length: 10 }, (_, i) => [
          `2026-11-${String(i + 10).padStart(2, '0')}`, '700', String(705 + i), String(708 + i), '698', '50000',
        ]);
        return Response.json({ data: { [sym]: { qfqday } } });
      }
      if (sym === 'usIEF.AM') {
        const qfqday = Array.from({ length: 20 }, (_, i) => [
          `2017-07-${String(i + 1).padStart(2, '0')}`, '100', String(100 + i * 0.1), '102', '99', '10000',
        ]);
        return Response.json({ data: { [sym]: { qfqday } } });
      }
      if (sym === 'usIEF.OQ') {
        const qfqday = Array.from({ length: 10 }, (_, i) => [
          `2026-11-${String(i + 10).padStart(2, '0')}`, '91', String(91 + i * 0.1), '92', '90', '20000',
        ]);
        return Response.json({ data: { [sym]: { qfqday } } });
      }
      return Response.json({ data: { [sym]: { day: [['2026-11-30', '1', '1', '1', '1', '1']] } } });
    },
  });
  const spyBars = await tx.fetchBars('SPY.US', '1d', { startDate: '2026-01-01', endDate: '2026-12-01' });
  assert.ok(seenSyms.includes('usSPY.AM'));
  assert.equal(spyBars.length, 10);
  assert.equal(spyBars[0].adj_type, 'qfq');

  const iefBars = await tx.fetchBars('IEF.US', '1d', { startDate: '2016-01-01', endDate: '2026-12-01' });
  assert.equal(iefBars.at(-1).event_time.slice(0, 10), '2026-11-19');
  assert.equal(iefBars[0].adj_type, 'qfq');
});

test('全天候趋势保护与 12-1 慢动量引擎：零前视偏差、跌破均线切避险、跳近月防反转、动态无风险与休市顺延补调', () => {
  const n = 340;
  // SPY 持续上涨（站上 MA200），TLT 持续下跌（跌破 MA200），GLD 温和上涨，QQQ 先涨后最近 15 日回撤，IEF 阴跌后最后 10 日死猫跳
  const spy = Array.from({ length: n }, (_, i) => 100 * Math.pow(1.0008, i));
  const qqq = Array.from({ length: n }, (_, i) => (i < n - 15 ? 100 * Math.pow(1.0014, i) : 100 * Math.pow(1.0014, n - 16) * (1 - 0.002 * (i - (n - 15)))));
  const gld = Array.from({ length: n }, (_, i) => 100 * Math.pow(1.0003, i));
  const tlt = Array.from({ length: n }, (_, i) => 120 * Math.pow(0.9988, i));
  const ief = Array.from({ length: n }, (_, i) => (i < n - 10 ? 100 * Math.pow(0.9995, i) : 100 * Math.pow(0.9995, n - 11) * (1 + 0.03 * (i - (n - 10)))));

  const barsBySymbol = {
    'SPY.US': makeBars('SPY.US', spy),
    'QQQ.US': makeBars('QQQ.US', qqq),
    'GLD.US': makeBars('GLD.US', gld),
    'TLT.US': makeBars('TLT.US', tlt),
    'IEF.US': makeBars('IEF.US', ief),
  };

  // 1. 全天候 MA200 趋势保护：跌破 MA200 的 TLT 目标权重必须精确为 0，并切入美元避险现金，且输出 returnVolRatio / rfAvgPct
  const awRes = runAllWeatherStrategy({ strategyId: 'AW_US_TREND', barsBySymbol, startDate: '2020-08-01' });
  assert.equal(awRes.available, true);
  assert.ok(Number.isFinite(awRes.summary.returnVolRatio));
  assert.ok(Number.isFinite(awRes.summary.rfAvgPct));
  const tltAlloc = awRes.latest.allocations.find((a) => a.symbol === 'TLT.US');
  const spyAlloc = awRes.latest.allocations.find((a) => a.symbol === 'SPY.US');
  assert.equal(tltAlloc.trendOk, false);
  assert.equal(tltAlloc.targetWeightPct, 0);
  assert.equal(spyAlloc.trendOk, true);
  assert.ok(spyAlloc.targetWeightPct > 0);
  assert.ok(awRes.latest.safeCashPct > 0);

  // 2. 零前视偏差检验：篡改最后一天收盘价，对倒数第 2 天计算出的权重完全无影响
  const mutatedBars = structuredClone(barsBySymbol);
  mutatedBars['SPY.US'].at(-1).close = 10;
  const awCut = runAllWeatherStrategy({ strategyId: 'AW_US_TREND', barsBySymbol, startDate: '2020-08-01', endDate: barsBySymbol['SPY.US'].at(-2).date });
  const awCutMut = runAllWeatherStrategy({ strategyId: 'AW_US_TREND', barsBySymbol: mutatedBars, startDate: '2020-08-01', endDate: barsBySymbol['SPY.US'].at(-2).date });
  assert.deepEqual(awCut.latest.allocations, awCutMut.latest.allocations);
  assert.equal(awCut.summary.totalReturnPct, awCutMut.summary.totalReturnPct);

  // 3. 12-1 慢动量跳近 21 日 + 波动率倒数加权验证：IEF 最近 10 天暴涨但此前持续阴跌，不应挤进 Top 2
  const momRes = runAllWeatherStrategy({ strategyId: 'MOM_US_12_1', barsBySymbol, startDate: '2020-09-15' });
  assert.equal(momRes.available, true);
  const iefAlloc = momRes.latest.allocations.find((a) => a.symbol === 'IEF.US');
  assert.equal(iefAlloc.targetWeightPct, 0);
  const totalPct = momRes.latest.allocations.reduce((s, a) => s + a.targetWeightPct, 0) + momRes.latest.safeCashPct;
  assert.ok(Math.abs(totalPct - 100) < 0.3);

  // 4. 跨市场休市顺延补调验证：首个调仓日剔除 A 股条，次日开盘应顺延补齐买入而非跳过整月
  const cnBase = Array.from({ length: 260 }, (_, i) => 10 * Math.pow(1.0005, i));
  const globalBars = {
    'VOO.US': makeBars('VOO.US', cnBase.map((v) => v * 40)),
    'QQQ.US': makeBars('QQQ.US', cnBase.map((v) => v * 35)),
    '512890.SH': makeBars('512890.SH', cnBase).filter((_, i) => i !== 150),
    '518880.SH': makeBars('518880.SH', cnBase).filter((_, i) => i !== 150),
    '511010.SH': makeBars('511010.SH', cnBase.map((v) => v * 10)).filter((_, i) => i !== 150),
  };
  const glRes = runAllWeatherStrategy({ strategyId: 'AW_GLOBAL_TREND', barsBySymbol: globalBars, startDate: 'auto' });
  assert.equal(glRes.available, true);
  assert.ok(glRes.summary.totalReturnPct > 0);
});

test('paper_dashboard.html 已内嵌 ALL_WEATHER 快照且全天候脚本语法与视图结构完整', () => {
  const html = fs.readFileSync(path.join(ROOT, 'paper_dashboard.html'), 'utf8');
  assert.ok(html.includes('id="nav-aw"'));
  assert.ok(html.includes('id="view-aw"'));
  assert.ok(html.includes('/* ALL_WEATHER_SNAPSHOT_START */'));
  assert.ok(html.includes('/* ALL_WEATHER_SNAPSHOT_END */'));
  const start = html.indexOf('/* ALL_WEATHER_SNAPSHOT_START */') + '/* ALL_WEATHER_SNAPSHOT_START */'.length;
  const end = html.indexOf('/* ALL_WEATHER_SNAPSHOT_END */', start);
  const parsed = JSON.parse(html.slice(start, end));
  assert.equal(parsed.order.length, 4);
  for (const id of Object.keys(ALL_WEATHER_STRATEGIES)) {
    assert.equal(parsed.strategies[id].available, true);
    assert.ok(parsed.strategies[id].curve.length >= 20);
  }
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
  assert.ok(scriptMatch);
  assert.doesNotThrow(() => new vm.Script(scriptMatch[1]));
});
