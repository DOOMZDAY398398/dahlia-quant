import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createMarketDesk,
  createReadOnlyMoomooAdapter,
  fetchHistoricalBarsWithFallback,
} from '../app/market/index.mjs';

test('新浪美股日线按小写代码取回 JSONP 并正确处理 BRK.B 股类后缀', async () => {
  const urls = [];
  const { client } = createMarketDesk({
    enableLiveSources: true,
    liveAdapterOptions: {
      async fetchImpl(url) {
        urls.push(new URL(url));
        const rows = [
          { d: '2026-11-23', o: '448', h: '451', l: '447', c: '450', v: '1000', a: '450000' },
          { d: '2026-11-24', o: '450', h: '455.5', l: '449', c: '451.25', v: '2000', a: '902500' },
        ];
        return new Response(`/* [Sina Finance] */\nvar=(${JSON.stringify(rows)});`);
      },
    },
  });
  for (const [symbol, providerCode] of [['SPY.US', 'spy'], ['BRK.B.US', 'brk.b']]) {
    const result = await fetchHistoricalBarsWithFallback(client, symbol);
    assert.equal(result.source, 'sina');
    assert.deepEqual(result.attemptedErrors, []);
    assert.equal(urls.at(-1).hostname, 'stock.finance.sina.com.cn');
    assert.match(urls.at(-1).pathname, /US_MinKService\.getDailyK$/);
    assert.equal(urls.at(-1).searchParams.get('symbol'), providerCode);
    const bars = client.getBars(symbol);
    assert.equal(bars.length, 2);
    const bar = bars.at(-1);
    assert.equal(bar.event_time.slice(0, 10), '2026-11-24');
    assert.deepEqual(
      [bar.open, bar.high, bar.low, bar.close, bar.volume, bar.amount],
      [450, 455.5, 449, 451.25, 2000, 902500]
    );
  }
  assert.equal(urls.length, 2);
});

test('新浪沪深日线使用交易所前缀并标明不复权口径', async () => {
  const urls = [];
  const { client } = createMarketDesk({
    enableLiveSources: true,
    liveAdapterOptions: {
      async fetchImpl(url) {
        urls.push(new URL(url));
        return Response.json([
          { day: '2026-11-24', open: '4.11', high: '4.22', low: '4.05', close: '4.21', volume: '20000' },
        ]);
      },
    },
  });
  for (const [symbol, providerCode] of [['510300.SH', 'sh510300'], ['000333.SZ', 'sz000333']]) {
    const result = await fetchHistoricalBarsWithFallback(client, symbol, '1d', { sourceOrder: ['sina'] });
    assert.equal(urls.at(-1).searchParams.get('symbol'), providerCode);
    assert.equal(urls.at(-1).searchParams.get('scale'), '240');
    const [bar] = result.bars;
    assert.equal(bar.symbol, symbol);
    assert.equal(bar.event_time, '2026-11-24T15:00:00+08:00');
    assert.deepEqual([bar.open, bar.high, bar.low, bar.close, bar.volume], [4.11, 4.22, 4.05, 4.21, 20000]);
    assert.equal(bar.adj_type, 'raw');
  }
});

test('腾讯美股 429、503 熔断后沪市仍可取日线，沪市成功后美股仍在冷却', async () => {
  const { client } = createMarketDesk({
    enableLiveSources: true,
    liveAdapterOptions: {
      async fetchImpl(url) {
        const code = new URL(url).searchParams.get('param').split(',')[0];
        if (code.startsWith('us')) {
          return new Response('', { status: code.startsWith('usSPY') ? 429 : 503 });
        }
        const qfqday = [['2026-11-24', '27', '27.3', '27.5', '26.9', '1000']];
        return Response.json({ data: { [code]: { qfqday } } });
      },
    },
  });
  const pull = (symbol) => fetchHistoricalBarsWithFallback(client, symbol, '1d', {
    nowIso: '2026-11-25T00:00:00Z',
    sourceOrder: ['tencent'],
  });
  await assert.rejects(pull('SPY.US'), /429/);
  await assert.rejects(pull('IAU.US'), /503/);
  await assert.rejects(pull('KO.US'), /tencent:cooldown_skip/);
  const cn = await pull('600900.SH');
  assert.equal(cn.source, 'tencent');
  assert.equal(cn.bars[0].close, 27.3);
  assert.deepEqual(cn.attemptedErrors, []);
  await assert.rejects(pull('KO.US'), /tencent:cooldown_skip/);
});

test('同市场单标的日线为空或不支持时，后续标的继续访问同源', async () => {
  const { client } = createMarketDesk({ clientOptions: { failureThreshold: 1 } });
  const seen = [];
  client.registerSource('tencent', {
    async fetchBars(symbol) {
      seen.push(symbol);
      if (symbol === 'SPY.US') throw new Error('tencent_us_kline_empty:SPY.US');
      if (symbol === 'IAU.US') throw new Error('unsupported:IAU.US');
      if (symbol === 'KO.US') return [];
      return [{
        symbol, event_time: '2026-11-24T16:00:00-05:00', open: 99, high: 103, low: 98, close: 101, volume: 300,
      }];
    },
  });
  const pull = (symbol) => fetchHistoricalBarsWithFallback(client, symbol, '1d', { sourceOrder: ['tencent'] });
  await assert.rejects(pull('SPY.US'), /tencent_us_kline_empty/);
  await assert.rejects(pull('IAU.US'), /unsupported/);
  await assert.rejects(pull('KO.US'), /empty/);
  assert.equal((await pull('JNJ.US')).source, 'tencent');
  assert.deepEqual(seen, ['SPY.US', 'IAU.US', 'KO.US', 'JNJ.US']);
});

test('新浪返回 HTTP 200 的反爬拦截页也会触发市场熔断', async () => {
  let calls = 0;
  const { client } = createMarketDesk({
    enableLiveSources: true,
    clientOptions: { failureThreshold: 1 },
    liveAdapterOptions: {
      async fetchImpl() {
        calls++;
        return new Response('<!doctype html><html><body>Access denied</body></html>');
      },
    },
  });
  const pull = (symbol) => fetchHistoricalBarsWithFallback(client, symbol, '1d', { sourceOrder: ['sina'] });
  await assert.rejects(pull('SPY.US'), /all_bar_sources_failed:SPY.US/);
  await assert.rejects(pull('IAU.US'), /sina:cooldown_skip/);
  assert.equal(calls, 1);
});

test('日线优先缓存按写入时间、请求区间和条数判断，默认仍拉线上', async () => {
  const { client } = createMarketDesk();
  const symbol = 'SPY.US';
  const bars = ['01', '02', '03'].map((day) => ({
    symbol, event_time: `2025-12-${day}T16:00:00-05:00`, open: 99, high: 103, low: 98, close: 101, volume: 300,
  }));
  client.saveBars(bars.slice(0, 2), '2026-11-25T12:00:00Z');
  let calls = 0;
  client.registerSource('sina', {
    async fetchBars() {
      calls++;
      return bars;
    },
  });
  const pull = (options) => fetchHistoricalBarsWithFallback(client, symbol, '1d', {
    sourceOrder: ['sina'], nowIso: '2026-11-25T12:00:05Z', limit: 2, ...options,
  });
  const recent = await pull({ preferCacheWithinMs: 10_000 });
  assert.equal(recent.source, 'local_cache');
  assert.equal(recent.count, 2);
  assert.deepEqual(recent.attemptedErrors, []);
  assert.equal(calls, 0);
  const restricted = await pull({ preferCacheWithinMs: 10_000, startDate: '2025-12-02', endDate: '2025-12-03' });
  assert.equal(restricted.source, 'sina');
  assert.equal((await pull({ preferCacheWithinMs: 10_000, limit: 4 })).source, 'sina');
  assert.equal((await pull({ preferCacheWithinMs: 10_000, nowIso: '2026-11-25T12:01:00Z' })).source, 'sina');
  assert.equal((await pull({ nowIso: '2026-11-25T12:01:01Z' })).source, 'sina');
  assert.equal(calls, 4);
});

test('切换复权口径后，日线回退只取连续的同口径历史', async () => {
  const { client } = createMarketDesk();
  const symbol = '600900.SH';
  const nowIso = '2026-11-26T10:00:00Z';
  const daily = { symbol, open: 31, high: 32, low: 31, close: 32, volume: 100 };
  client.saveBars([
    { ...daily, event_time: '2026-11-24T15:00:00+08:00', adj_type: 'qfq' },
    { ...daily, event_time: '2026-11-25T15:00:00+08:00', adj_type: 'raw' },
    { ...daily, event_time: '2026-11-26T15:00:00+08:00', adj_type: 'raw' },
  ], nowIso);
  client.registerSource('tencent', { fetchBars: async () => { throw new Error('tencent_kline_http_501'); } });
  const result = await fetchHistoricalBarsWithFallback(client, symbol, '1d', {
    limit: 3, nowIso, preferCacheWithinMs: 60_000,
  });
  assert.deepEqual(result.attemptedErrors, ['tencent:tencent_kline_http_501']);
  assert.equal(result.source, 'local_cache');
  assert.deepEqual(result.bars.map((bar) => bar.adj_type), ['raw', 'raw']);
});

test('多源自动回退与断路器退避：eastmoney 连续断连时自动熔断并无缝切换至 tencent 备用源', async () => {
  let eastmoneyCalls = 0;
  let tencentCalls = 0;

  const desk = createMarketDesk({
    clientOptions: {
      failureThreshold: 2,
      baseCooldownMs: 60_000,
      adapters: {
        eastmoney: {
          async fetchQuote() {
            eastmoneyCalls += 1;
            throw new Error('eastmoney_snapshot_timeout');
          },
        },
        tencent: {
          async fetchQuote(symbol, { nowIso }) {
            tencentCalls += 1;
            return {
              symbol,
              price: 15.6,
              prevClose: 15.0,
              open: 15.1,
              high: 15.8,
              low: 15.0,
              volume: 120000,
              amount: 1872000,
              eventTime: nowIso,
              availableTime: nowIso,
            };
          },
        },
      },
    },
  });

  const t1 = '2026-11-15T06:35:00.000Z';
  const q1 = await desk.client.getQuote('600519.SH', { nowIso: t1 });
  assert.equal(q1.source, 'tencent');
  assert.equal(q1.price, 15.6);
  assert.equal(eastmoneyCalls, 1);

  const q2 = await desk.client.getQuote('600519.SH', { nowIso: t1 });
  assert.equal(q2.source, 'tencent');
  assert.equal(eastmoneyCalls, 2);

  // 第 2 次失败后 eastmoney 进入 circuit_open 冷却期，第 3 次请求直接跳过 eastmoney，耗时 0 阻塞
  const health = desk.client.getSourceHealth('eastmoney');
  assert.equal(health.status, 'circuit_open');
  assert.ok(health.cooldown_until);
  assert.equal(desk.client.isSourceInCooldown('eastmoney', t1), true);

  const q3 = await desk.client.getQuote('600519.SH', { nowIso: t1 });
  assert.equal(q3.source, 'tencent');
  assert.equal(eastmoneyCalls, 2); // 冷却期内未再调用 eastmoney
  assert.equal(tencentCalls, 3);
});

test('心跳故障隔离：收盘结算/选股池扫描抛错时，绝不阻塞达莉娅的慢循环决策（修复 11-12 挤占问题）', async () => {
  const desk = createMarketDesk({
    clientOptions: {
      adapters: {
        yahoo: {
          async fetchQuote(symbol, { nowIso }) {
            return {
              symbol,
              price: 225.0,
              prevClose: 220.0,
              eventTime: nowIso,
              availableTime: nowIso,
            };
          },
        },
      },
    },
  });

  const nowIso = '2026-11-15T02:00:00.000Z';
  const cycleRes = await desk.heartbeat.runHeartbeat({
    cycleType: 'slow_decision',
    watchlistSymbols: ['AAPL.US'],
    universeScanner: async () => {
      throw new Error('eastmoney_full_market_scan_failed');
    },
    decisionMaker: async (ctx) => {
      assert.equal(ctx.candidates[0].symbol, 'AAPL.US');
      return {
        action: 'hold',
        reason: '美股科技股仓位已经够了，今天先不动',
      };
    },
    nowIso,
  });

  assert.equal(cycleRes.status, 'completed');
  assert.equal(cycleRes.universeScanStatus, 'degraded');
  assert.equal(cycleRes.decisionAction, 'hold');
  assert.equal(cycleRes.decisionReason, '美股科技股仓位已经够了，今天先不动');

  // 验证未带后缀代码（如 'AAPL'）在 watchlist 与买单决策中能正常匹配行情，且支持 convert_fx 换汇决策
  const buyCycle = await desk.heartbeat.runHeartbeat({
    cycleType: 'slow_decision',
    watchlistSymbols: ['AAPL'],
    decisionMaker: async (ctx) => {
      assert.equal(ctx.candidates[0].symbol, 'AAPL.US');
      assert.equal(ctx.candidates[0].price, 225.0);
      return {
        action: 'buy',
        symbol: 'AAPL',
        shares: 10,
        reason: '测试未规范化代码自动对齐成交',
      };
    },
    nowIso,
  });
  assert.equal(buyCycle.decisionAction, 'buy');
  const aaplPos = desk.db.prepare('SELECT shares FROM market_positions WHERE symbol = ?').get('AAPL.US');
  assert.equal(aaplPos.shares, 10);

  const fxCycle = await desk.heartbeat.runHeartbeat({
    cycleType: 'slow_decision',
    watchlistSymbols: ['AAPL'],
    decisionMaker: async () => ({
      action: 'convert_fx',
      fromCurrency: 'CNY',
      toCurrency: 'USD',
      fromAmount: 7200,
      reason: '补充一点美元流动性',
    }),
    nowIso,
  });
  assert.equal(fxCycle.decisionAction, 'convert_fx');
  const fxCount = desk.db.prepare('SELECT COUNT(*) AS cnt FROM market_fx_conversions').get();
  assert.equal(Number(fxCount.cnt), 1);
});

test('硬边界 1：moomoo 只读连接严禁调用任何真实下单、转账、换汇或读取凭据接口', () => {
  const moomoo = createReadOnlyMoomooAdapter();
  assert.equal(moomoo.readOnly, true);
  assert.throws(() => moomoo.assertReadOnly('placeOrder'), /hard_boundary_violation:broker_action_forbidden:placeOrder/);
  assert.throws(() => moomoo.assertReadOnly('transferFunds'), /hard_boundary_violation:broker_action_forbidden:transferFunds/);
  assert.throws(() => moomoo.assertReadOnly('readCredentials'), /hard_boundary_violation:broker_action_forbidden:readCredentials/);
});

test('新浪拒绝夹带数组的非 JSON 响应与无效字段；JSONP 日线保留最后一条有效重复记录', async () => {
  const { client } = createMarketDesk({
    enableLiveSources: true,
    liveAdapterOptions: { fetchImpl: async () => new Response(body) },
  });
  const row = { d: '2026-11-24', o: 100, h: 102, l: 98, c: 101, v: 100 };
  let body;
  const pull = () => fetchHistoricalBarsWithFallback(client, 'QQQ.US', '1d', {
    nowIso: '2026-11-25T00:00:00Z', sourceOrder: ['sina'],
  });
  for (body of [`<html>${JSON.stringify([row])}</html>`, '[]', '{bad', JSON.stringify({ rows: [row] }),
    JSON.stringify([{ ...row, c: 'NaN' }, { ...row, v: null }, { ...row, o: undefined }])]) {
    await assert.rejects(pull(), /sina_kline_(?:empty|invalid_payload)/);
  }
  body = `/* copyright */\ncb(${JSON.stringify([{ ...row, d: '2026-02-30' }, row, { ...row, c: 102 }, { ...row, c: 'NaN' }])});`;
  const result = await pull();
  assert.equal(result.count, 1);
  assert.equal(result.bars[0].close, 102);
  assert.equal(client.getSourceHealth('sina', 'US').consecutive_failures, 0);
});

test('在线回退按请求窗口、收盘时间、交易日去重，旧行情不能覆盖较新缓存', async () => {
  const { client } = createMarketDesk();
  const symbol = 'SPY.US';
  const bar = (day, close, offset = '04:00') => ({
    symbol, event_time: `2026-07-${day}T16:00:00-${offset}`, open: close, high: close, low: close, close, volume: 100,
  });
  client.saveBars([bar('07', 100, '05:00'), bar('08', 105)], '2026-07-08T20:20:00Z');
  client.registerSource('older', { fetchBars: async () => [bar('07', 2), bar('09', 999), bar('08', 0)] });
  const opts = { nowIso: '2026-07-09T19:59:59Z', startDate: '20260707', endDate: '2026-07-09', limit: 10 };
  const cached = await fetchHistoricalBarsWithFallback(client, symbol, '1d', { ...opts, sourceOrder: ['older'] });
  assert.equal(cached.source, 'local_cache');
  assert.deepEqual(cached.bars.map(b => b.close), [100, 105]);

  client.registerSource('current', { fetchBars: async () => [bar('04', 99), bar('08', 107), bar('07', 103), bar('07', 104), bar('09', 999)] });
  const current = await fetchHistoricalBarsWithFallback(client, symbol, '1d', { ...opts, sourceOrder: ['current'], limit: 2 });
  assert.deepEqual(current.bars.map(b => b.close), [104, 107]);
  assert.deepEqual(client.getBars(symbol).map(b => b.close), [104, 107]);
});

test('无效报价自动切源，乱序返回不把新报价替换为旧值，时点请求不会看到未来缓存', async () => {
  const { client } = createMarketDesk();
  const symbol = 'SPY.US';
  const nowIso = '2026-11-25T15:05:00Z';
  client.registerSource('bad', { fetchQuote: async () => ({ price: 'NaN' }) });
  client.registerSource('newer', { fetchQuote: async () => ({ price: 103, eventTime: '2026-11-25T15:04:00Z' }) });
  client.registerSource('older', { fetchQuote: async () => ({ price: 90, eventTime: '2026-11-25T15:03:00Z' }) });
  const fresh = await client.getQuote(symbol, { nowIso, sourceOrder: ['bad', 'newer'] });
  assert.equal(fresh.price, 103);
  assert.deepEqual(fresh.attemptedErrors, ['bad:invalid_quote_price']);
  const old = await client.getQuote(symbol, { nowIso, sourceOrder: ['older'] });
  assert.equal(old.price, 103);
  assert.equal(old.fromCache, true);
  assert.equal((await client.getQuote(symbol, { nowIso: '2026-11-25T15:01:00Z', sourceOrder: [] })).unavailable, true);
});

test('故障后迟到的早期成功不清除新打开的市场熔断', () => {
  const { client } = createMarketDesk({ clientOptions: { failureThreshold: 1 } });
  client.recordSourceFailure('sina', new Error('sina_kline_http_429'), '2026-11-25T12:00:02Z', 'US');
  client.recordSourceSuccess('sina', 4000, '2026-11-25T12:00:04Z', 'US', '2026-11-25T12:00:00Z');
  assert.equal(client.getSourceHealth('sina', 'US').status, 'circuit_open');
  client.recordSourceSuccess('sina', 500, '2026-11-25T12:10:00Z', 'US', '2026-11-25T12:09:59Z');
  assert.equal(client.getSourceHealth('sina', 'US').status, 'healthy');
});

test('Bug修复回归(Round-2)：saveBars 按交易日去重防时区双行残留，Yahoo 支持 startDate/period1 拉取长历史并钳制 OHLC 倒挂', async () => {
  const urls = [];
  const { client, db } = createMarketDesk({
    enableLiveSources: true,
    liveAdapterOptions: {
      async fetchImpl(url) {
        urls.push(new URL(url));
        return Response.json({
          chart: {
            result: [{
              meta: { exchangeTimezoneName: 'America/New_York' },
              timestamp: [
                Math.floor(Date.parse('2008-10-15T13:30:00Z') / 1000),
                Math.floor(Date.parse('2008-10-16T13:30:00Z') / 1000),
              ],
              indicators: {
                quote: [{
                  // 故意制造 open > high 的脏数据源倒挂，验证自动钳制
                  open: [95.0, 91.0],
                  high: [94.0, 96.0],
                  low: [89.0, 92.0],
                  close: [90.0, 94.0],
                  volume: [1000000, 1200000],
                }],
                adjclose: [{ adjclose: [72.0, 75.2] }],
              },
            }],
          },
        });
      },
    },
  });

  // 1. 同日不同时区偏移写入：新写入自动清理旧偏移行；旧写入绝不覆盖也不重复插入
  client.saveBars([
    { symbol: 'SPY.US', event_time: '2024-06-03T16:00:00-05:00', open: 510, high: 515, low: 508, close: 512, volume: 100, adj_type: 'qfq' },
  ], '2026-11-24T08:00:00Z');
  client.saveBars([
    { symbol: 'SPY.US', event_time: '2024-06-03T16:00:00-04:00', open: 525, high: 529, low: 524, close: 528, volume: 100, adj_type: 'raw' },
  ], '2026-11-28T05:00:00Z');
  client.saveBars([
    { symbol: 'SPY.US', event_time: '2024-06-03T16:00:00-05:00', open: 500, high: 501, low: 499, close: 500, volume: 100, adj_type: 'qfq' },
  ], '2026-11-20T00:00:00Z');
  const rawCount = db.prepare("SELECT COUNT(*) AS cnt FROM market_bars WHERE symbol = 'SPY.US' AND substr(event_time, 1, 10) = '2024-06-03'").get().cnt;
  assert.equal(rawCount, 1);
  assert.equal(client.getBars('SPY.US', '1d')[0].close, 528);

  // 2. Yahoo 按 startDate/endDate 组装 period1/period2（不再硬编码 range=5y），且自动修复 OHLC 倒挂
  const res = await fetchHistoricalBarsWithFallback(client, 'SPY.US', '1d', {
    sourceOrder: ['yahoo'],
    startDate: '2008-01-01',
    endDate: '2008-12-31',
    nowIso: '2026-12-01T00:00:00Z',
  });
  assert.equal(res.source, 'yahoo');
  assert.ok(urls[0].searchParams.get('period1'));
  assert.ok(urls[0].searchParams.get('period2'));
  assert.equal(urls[0].searchParams.get('range'), null);
  assert.equal(res.bars.length, 2);
  assert.ok(res.bars[0].high >= res.bars[0].open && res.bars[0].high >= res.bars[0].close);
  assert.ok(res.bars[1].low <= res.bars[1].open && res.bars[1].low <= res.bars[1].close);
});

test('Bug修复回归(Round-3)：保留既有 qfq 缓存不被 raw 回退覆盖，且滤除 mult_qfq 微小重算抖动', async () => {
  const { client } = createMarketDesk();
  const symbol = '511010.SH';
  const baseDates = ['2026-11-23', '2026-11-24', '2026-11-25', '2026-11-26', '2026-11-27', '2026-11-30'];
  client.saveBars(baseDates.map((d, i) => ({
    symbol, event_time: `${d}T15:00:00+08:00`,
    open: 141 + i * 0.1, high: 141.5 + i * 0.1, low: 140.8 + i * 0.1, close: 141 + i * 0.1,
    volume: 10000, adj_type: 'qfq', source: 'eastmoney',
  })), '2026-12-01T00:00:00Z');

  // 1. 当 tencent/sina 仅返回 raw 时，不覆盖现有 qfq 历史，自动跳过 sina 继续尝试后续 qfq 源
  client.registerSource('tencent', { fetchBars: async () => { throw new Error('tencent_kline_http_501'); } });
  client.registerSource('sina', {
    fetchBars: async () => [{
      symbol, event_time: '2026-12-01T15:00:00+08:00', open: 140, high: 140, low: 140, close: 140,
      volume: 10000, adj_type: 'raw', source: 'sina',
    }],
  });
  // 2. eastmoney mult_qfq 带来 +0.005% 全段小数重算抖动时，历史闭市价格保持按位不变，仅按无缝比例追加新日
  const jitter = 1.00005;
  client.registerSource('eastmoney', {
    fetchBars: async () => [...baseDates, '2026-12-01'].map((d, i) => {
      const c = Number(((141 + i * 0.1) * jitter).toFixed(4));
      return {
        symbol, event_time: `${d}T15:00:00+08:00`,
        open: c, high: c, low: c, close: c, volume: 10000, adj_type: 'qfq', source: 'eastmoney',
      };
    }),
  });
  const res = await fetchHistoricalBarsWithFallback(client, symbol, '1d', {
    nowIso: '2026-12-02T00:00:00Z',
  });
  assert.equal(res.source, 'eastmoney');
  const stored = client.getBars(symbol, '1d');
  assert.equal(stored.length, 7);
  assert.ok(stored.every((b) => b.adj_type === 'qfq'));
  assert.equal(stored.find((b) => b.event_time.startsWith('2026-11-27')).close, 141.4);
  assert.equal(stored.find((b) => b.event_time.startsWith('2026-11-30')).close, 141.5);
  assert.equal(stored.at(-1).event_time.slice(0, 10), '2026-12-01');
  assert.equal(stored.at(-1).close, 141.6);
});
