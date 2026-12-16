import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createEastmoneyAdapter,
  createMarketDesk,
  createStooqAdapter,
  createTencentAdapter,
  createYahooAdapter,
  fetchHistoricalBarsWithFallback,
  indicators,
  normalizeSymbol,
  PRESET_STRATEGIES,
  runEventStudyOnSymbolBars,
  validateStrategySchema,
} from '../app/market/index.mjs';
import { evaluateOperandOnBars } from '../app/market/strategy/engine.mjs';

function buildMeanReversionWaveBars(symbol = 'QQQ.US') {
  // 构造明确的两轮“稳定均线 -> 快速超跌 -> 左转右止跌反弹至均线上方 -> 大跌触发止损”测试序列
  const closes = [
    100, 100.2, 99.8, 100.1, 100.0, 99.9, 100.1, 100.0, 100.2, 99.9,
    100.0, 100.1, 99.9, 100.0, 100.1, 100.0, 99.9, 100.0, 100.1, 100.0,
    // 第1次超跌探底 (index 20..22), index 23 左转右企稳收红，index 24 开盘买入，index 25..26 回到均值上方
    97.5, 95.8, 95.0, 96.2, 96.5, 99.8, 101.5, 101.6, 101.2, 101.0,
    // 盘整后第2次暴跌触发止损 (index 30..34)
    100.5, 99.5, 98.0, 96.2, 96.8, 97.0, 91.5, 91.2, 91.0, 91.1,
  ];
  const start = new Date('2025-01-02T00:00:00Z');
  return closes.map((close, idx) => {
    const dt = new Date(start.getTime() + idx * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const prev = idx > 0 ? closes[idx - 1] : close;
    return {
      symbol,
      timeframe: '1d',
      event_time: `${dt}T16:00:00-05:00`,
      available_time: `${dt}T16:00:00-05:00`,
      open: Number(((prev + close) / 2).toFixed(4)),
      high: Number((Math.max(prev, close) * 1.005).toFixed(4)),
      low: Number((Math.min(prev, close) * 0.995).toFixed(4)),
      close,
      volume: 1000000,
      amount: 1000000 * close,
      adj_type: 'qfq',
      suspended: 0,
    };
  });
}

test('黄金三角策略预设：通过 schema 校验且支持 { any: [...] } 规则组与四维动态退出', () => {
  const checked = validateStrategySchema(PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING);
  assert.equal(checked.valid, true);
  assert.equal(checked.warnings.length, 0);
  assert.equal(checked.normalized.exit.mode, 'any');
  assert.equal(checked.normalized.exit.maxHoldBars, 8);
  assert.equal(checked.normalized.exit.preventOverlappingEntries, true);

  // 嵌套 any 规则仍严格防代码注入
  assert.throws(
    () =>
      validateStrategySchema({
        ...PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING,
        entry: {
          mode: 'all',
          rules: [{ any: [{ op: 'gt', left: { fn: 'ret', period: 1 }, right: 'process.exit()' }] }],
        },
      }),
    /strategy_security_rejected:forbidden_token_process/
  );

  const bars = buildMeanReversionWaveBars('QQQ.US');
  const res = runEventStudyOnSymbolBars(PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING, {
    'QQQ.US': bars,
  });

  assert.ok(res.totalEvents >= 1, '应至少触发 1 笔低估左转右波段交易');
  for (const ev of res.events) {
    assert.ok(['rule_matched', 'take_profit', 'stop_loss', 'time_stop'].includes(ev.exitReason));
    assert.ok(ev.holdBarsActual >= 1 && ev.holdBarsActual <= 8);
  }
  const reasonSum = Object.values(res.exitReasons).reduce((s, n) => s + n, 0);
  assert.equal(reasonSum, res.totalEvents);
});

test('在线免费行情适配器：Yahoo / Eastmoney / Tencent / Stooq 解析与熔断自动回退落库', async () => {
  const em = createEastmoneyAdapter({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        data: {
          klines: [
            '2025-11-10,1.000,1.010,1.015,0.995,50000,50500',
            '2025-11-11,1.010,1.025,1.030,1.008,60000,61200',
          ],
        },
      }),
    }),
  });
  const emBars = await em.fetchBars('560530.SH', '1d');
  assert.equal(emBars.length, 2);
  assert.equal(emBars[0].symbol, '560530.SH');
  assert.equal(emBars[0].available_time, '2025-11-10T15:00:00+08:00');

  const tx = createTencentAdapter({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        data: {
          sh560530: {
            qfqday: [
              ['2025-11-10', '1.000', '1.010', '1.015', '0.995', '50000'],
              ['2025-11-11', '1.010', '1.025', '1.030', '1.008', '60000'],
            ],
          },
        },
      }),
    }),
  });
  const txBars = await tx.fetchBars('560530.SH', '1d');
  assert.equal(txBars.length, 2);
  assert.equal(txBars[1].close, 1.025);

  const yahoo = createYahooAdapter({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        chart: {
          result: [
            {
              timestamp: [1731283200, 1731369600],
              indicators: {
                quote: [
                  {
                    open: [500, 505],
                    high: [508, 512],
                    low: [498, 503],
                    close: [506, 510],
                    volume: [1000000, 1200000],
                  },
                ],
                adjclose: [{ adjclose: [506, 510] }],
              },
            },
          ],
        },
      }),
    }),
  });
  const yBars = await yahoo.fetchBars('QQQ.US', '1d');
  assert.equal(yBars.length, 2);
  assert.equal(yBars[0].symbol, 'QQQ.US');

  const stooq = createStooqAdapter({
    fetchImpl: async () => ({
      ok: true,
      text: async () => 'Date,Open,High,Low,Close,Volume\n2025-11-10,500,508,498,506,1000000\n',
    }),
  });
  const sBars = await stooq.fetchBars('QQQ.US', '1d');
  assert.equal(sBars.length, 1);
  assert.equal(sBars[0].close, 506);

  // 测试 eastmoney 失败时通过 MarketDataClient 自动切回 tencent 并落库
  const desk = createMarketDesk();
  desk.client.registerSource('eastmoney', {
    fetchBars: async () => {
      throw new Error('upstream_timeout');
    },
  });
  desk.client.registerSource('tencent', tx);

  const res = await fetchHistoricalBarsWithFallback(desk.client, '560530.SH', '1d');
  assert.equal(res.source, 'tencent');
  assert.equal(res.count, 2);
  assert.equal(desk.client.getBars('560530.SH', '1d').length, 2);
});

test('Bug修复回归：沪市5开头ETF代码规范化、腾讯640根日线跨年分段拼接、以及BOLL/ZScore默认周期一致性', async () => {
  // 1. 裸 6 位沪市 ETF 代码（510/512/518/560/588 开头）应规范化为 .SH 而非 .SZ
  assert.equal(normalizeSymbol('510300'), '510300.SH');
  assert.equal(normalizeSymbol('560530'), '560530.SH');
  assert.equal(normalizeSymbol('518880'), '518880.SH');
  assert.equal(normalizeSymbol('159915'), '159915.SZ');

  // 2. engine.mjs 中省略 period 时，boll_pct_b 与 zscore 默认周期应为 20（与 indicators.mjs / schema.mjs 对齐）
  const bars = buildMeanReversionWaveBars('QQQ.US');
  const closes = bars.map((b) => b.close);
  assert.equal(
    evaluateOperandOnBars({ fn: 'zscore' }, bars),
    indicators.zscore(closes, 20)
  );
  assert.equal(
    evaluateOperandOnBars({ fn: 'boll_pct_b' }, bars),
    indicators.boll(closes, 20, 2).pctB
  );

  // 3. schema.mjs 右操作数出现同周期 zscore / boll_pct_b 时也应检测出共线警告
  const collinearCheck = validateStrategySchema({
    ...PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING,
    entry: {
      mode: 'all',
      rules: [
        {
          op: 'lt',
          left: { fn: 'boll_pct_b', period: 20 },
          right: { fn: 'zscore', period: 20 },
        },
      ],
    },
  });
  assert.equal(collinearCheck.warnings.length, 1);

  // 4. 腾讯适配器传入 startDate: '2020-01-01' 时应自动按 2 年分段请求并去重合并，突破单次 640 根限制
  const requestedUrls = [];
  const txSegmented = createTencentAdapter({
    fetchImpl: async (url) => {
      requestedUrls.push(url);
      const isEarly = url.includes('2020-01-01');
      return {
        ok: true,
        json: async () => ({
          data: {
            sh600036: {
              qfqday: isEarly
                ? [['2020-01-02', '30.00', '30.50', '30.80', '29.90', '100000']]
                : [['2025-11-10', '40.00', '40.50', '40.80', '39.90', '120000']],
            },
          },
        }),
      };
    },
  });
  const mergedTxBars = await txSegmented.fetchBars('600036.SH', '1d', {
    startDate: '2020-01-01',
    endDate: '2026-11-16',
    limit: 2000,
  });
  assert.ok(requestedUrls.length >= 3, '2020-2026 应拆分为至少 3 个两年分段请求');
  assert.equal(mergedTxBars.length, 2);
  assert.equal(mergedTxBars[0].event_time.slice(0, 10), '2020-01-02');
  assert.equal(mergedTxBars[1].event_time.slice(0, 10), '2025-11-10');
});
