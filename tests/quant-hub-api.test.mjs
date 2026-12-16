import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { createMarketDesk } from '../app/market/index.mjs';
import { newState } from '../paper/desk.mjs';
import { POOLS } from '../scripts/bluechip-engine.mjs';
import { createQuantHubRequestHandler, syncHtmlSnapshot } from '../scripts/sync-quant-hub.mjs';
import { SYMBOLS } from '../scripts/three-bucket-engine.mjs';

const marks = (name, value = {}) => `/* ${name}_SNAPSHOT_START */${JSON.stringify(value)}/* ${name}_SNAPSHOT_END */`;
const date = '2025-01-02';
const us = (symbol, close = 100, at = date) => ({
  symbol, event_time: `${at}T16:00:00-05:00`, open: close, high: close, low: close, close, volume: 100,
});

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'quant-hub-api-'));
  for (const sub of ['data', 'paper', 'research']) fs.mkdirSync(path.join(root, sub));
  const file = (name) => path.join(root, name);
  const account = (group) => file(`paper/${group.toLowerCase()}-account.json`);
  const read = (name) => JSON.parse(fs.readFileSync(file(name), 'utf8'));
  const writeAccount = (group, state) => fs.writeFileSync(account(group), JSON.stringify(state));
  fs.writeFileSync(file('research/bluechip-visual-data.json'), JSON.stringify({
    meta: { pools: POOLS }, equityCurves: { US: {}, CN: {} }, symbols: {},
  }));
  fs.writeFileSync(file('paper_dashboard.html'), `<script>let paper = ${marks('BLUECHIP_PAPER')}; let tb = ${marks('THREE_BUCKET')};</script>`);
  fs.writeFileSync(file('quant_command_center.html'), `<script>let pro = ${marks('QUANTHUB')}; let paper = ${marks('BLUECHIP_PAPER')};</script>`);
  fs.writeFileSync(file('data/bluechip-snapshot.json.gz'), gzipSync(JSON.stringify(
    Object.values(POOLS).flat().map(symbol => ({ ...us(symbol), date }))
  )));
  for (const group of ['US', 'CN']) writeAccount(group, newState(group));
  const dbPath = file('data/golden_triangle_cache.sqlite');
  const desk = createMarketDesk({ dbPath });
  desk.client.saveBars(SYMBOLS.map(symbol => us(symbol)));
  t.after(() => { desk.db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const { handler, triggerBackgroundPaperRefresh } = createQuantHubRequestHandler({ desk, root, dbPath });
  async function request(method, url, body, headers = {}) {
    const req = Object.assign(Readable.from(Array.isArray(body) ? body
      : body == null ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]),
    { method, url, headers });
    const responseHeaders = {};
    let status, data;
    const res = {
      setHeader(key, value) { responseHeaders[key] = value; },
      writeHead(code, values) { status = code; Object.assign(responseHeaders, values); },
      end(chunk) { this.writableEnded = true; data = chunk ? JSON.parse(chunk) : null; },
    };
    await handler(req, res);
    return { status, data, headers: responseHeaders };
  }
  return { request, file, read, desk, writeAccount, root, triggerBackgroundPaperRefresh };
}

test('三桶看板弹性仓在回调达标后等反弹，核心仓无需等待', async t => {
  const { request, desk } = fixture(t);
  const symbols = ['KO.US', 'NVDA.US'];
  const bars = [];
  for (let i = 0; i < 61; i++) {
    const day = new Date(Date.UTC(2025, 1, i + 1)).toISOString().slice(0,10);
    for (const symbol of symbols) bars.push(us(symbol, i < 55 ? 100 : 90, day));
  }
  desk.client.saveBars(bars);
  const readStatus = async () => {
    const res = await request('POST', '/api/paper/refresh', { offline: true });
    assert.equal(res.status, 200);
    return Object.fromEntries(res.data.threeBucket.symbolStatus.map(x => [x.symbol, x]));
  };
  const before = await readStatus();
  assert.equal(before['NVDA.US'].waitingForRebound, true);
  assert.equal(before['NVDA.US'].ready, false);
  assert.equal(before['KO.US'].ready, true);
  desk.client.saveBars([{ ...us('NVDA.US', 89, '2025-04-04'), open: 88 }]);
  const after = await readStatus();
  assert.equal(after['NVDA.US'].ready, true);
  assert.equal(after['NVDA.US'].rebound5, true);
  assert.equal(after['KO.US'].ready, false);
});

test('真实路由处理器接受 query、严格限制 JSON 字节数，且不把服务故障误报为 400', async t => {
  const { request, file, read } = fixture(t);
  assert.equal((await request('GET', '/api/quant-hub/schema?v=1')).status, 200);
  assert.equal((await request('GET', '/api/quant-hub/state?v=1')).status, 200);
  assert.equal((await request('POST', '/api/quant-hub/refresh?v=1', {})).status, 200);
  assert.deepEqual((await request('POST', '/api/quant-hub/watchlist?q=a', { action: 'set', watchlist: [] })).data.watchlist, []);
  assert.deepEqual((await request('GET', '/api/quant-hub/state?v=2')).data.state.defaultWatchlist, []);
  const body = Buffer.from(JSON.stringify({ action: 'add', symbol: 'KO.US', note: '沪' }));
  const offset = body.indexOf(Buffer.from('沪'));
  assert.equal((await request('POST', '/api/quant-hub/watchlist?q=b', [body.subarray(0, offset + 1), body.subarray(offset + 1)])).status, 200);
  for (const route of ['trade', 'review-resume', 'init-benchmark', 'refresh']) {
    const url = '/api/paper/' + route + '?version=2';
    assert.equal((await request('POST', url, '{')).data.error, 'invalid_json_body');
    assert.equal((await request('POST', url, 'null')).data.error, 'json_body_must_be_object');
    assert.equal((await request('POST', url, '[]')).status, 400);
    assert.equal((await request('POST', url, '{}', { 'content-length': '65537' })).status, 413);
  }
  const payload = Buffer.from(JSON.stringify({ note: '沪'.repeat(22000) }));
  assert.equal((await request('POST', '/api/paper/refresh?x', [payload.subarray(0, 50000), payload.subarray(50000)])).status, 413);
  assert.equal((await request('POST', '/api/paper/trade', { group: 'constructor' })).status, 400);
  assert.equal((await request('POST', '/api/paper/refresh', { offline: 'false' })).status, 400);
  assert.equal((await request('GET', '/missing?x=1')).status, 404);
  assert.equal(read('paper/us-account.json').strategy.cash, 100000);
  // Exercise the server-error mapping without changing the workspace ledgers.
  fs.mkdirSync(file('data/three_bucket_dashboard.json'));
  const fail = await request('GET', '/api/three-bucket?q=1');
  assert.equal(fail.status, 500);
  assert.equal(fail.data.error, 'internal_server_error');
});

test('刷新返回同轮三桶结果，GET、JSON、HTML 双快照同步，并跳过今日未收盘日线', async t => {
  const { request, file, read, desk } = fixture(t);
  desk.client.saveBars([us('VOO.US', 125, '2026-11-25'), us('VOO.US', 900, '2099-01-01')]);
  desk.client.registerSource('sina', { fetchBars: async () => { assert.fail('离线刷新不应访问行情源'); } });
  const res = await request('POST', '/api/paper/refresh?now=1', { offline: true, includeScan: true });
  assert.equal(res.status, 200);
  assert.equal(res.data.synced, true);
  const tb = res.data.threeBucket;
  assert.deepEqual((await request('GET', '/api/three-bucket?now=1')).data.data, tb);
  assert.deepEqual(read('data/three_bucket_dashboard.json'), tb);
  assert.equal(tb.symbolStatus.find(row => row.symbol === 'VOO.US').price, 125);
  assert.equal(tb.periods.find(row => row.id === 'recent').end, '2026-11-25');
  assert.equal(tb.curves.recent.dca.at(-1).d, '2026-11-25');
  assert.notDeepEqual(tb.curves.recent.dca, tb.curvesZero.recent.dca);
  assert.equal(res.data.scan.liveCount, 0);
  const html = fs.readFileSync(file('paper_dashboard.html'), 'utf8');
  const [embeddedPaper, embeddedThree] = new Function(html.match(/<script>([\s\S]*)<\/script>/)[1] + '\nreturn [paper, tb]')();
  assert.deepEqual(embeddedPaper, res.data.bundle);
  assert.deepEqual(embeddedThree, tb);
  assert.deepEqual((await request('GET', '/api/paper/state?now=1')).data.bundle, res.data.bundle);
});

test('并发刷新、成交及基准建仓不会丢交易，手填成交价不会被回写覆盖', async t => {
  const { request, read, triggerBackgroundPaperRefresh, desk } = fixture(t);
  desk.client.registerSource('eastmoney', { fetchQuote: async () => ({ price: 100, eventTime: new Date().toISOString() }) });
  const trade = (symbol, price) => request('POST', '/api/paper/trade?nonce=x', {
    group: 'US', symbol, price, observedAt: new Date().toISOString(), shares: 1, side: 'buy',
  });
  const [one, two, firstBench, secondBench, refreshed] = await Promise.all([
    trade('KO', 105), trade('GOOGL', 107),
    request('POST', '/api/paper/init-benchmark?nonce=y', { group: 'CN' }),
    request('POST', '/api/paper/init-benchmark?nonce=z', { group: 'CN' }),
    request('POST', '/api/paper/refresh?offline=true', { offline: true }),
    triggerBackgroundPaperRefresh(),
  ]);
  for (const r of [one, two, firstBench, secondBench, refreshed]) assert.equal(r.status, 200, JSON.stringify(r.data?.error));
  const usAccount = read('paper/us-account.json'), cnAccount = read('paper/cn-account.json');
  assert.deepEqual(usAccount.strategy.trades.map(row => row.quotePrice).sort(), [105, 107]);
  assert.ok(usAccount.strategy.trades.every(t => t.priceSource === 'manual' && Date.parse(t.quoteObservedAt) <= Date.parse(t.timestamp)));
  assert.equal(usAccount.quotes.prices['KO.US'], 105);
  assert.equal(usAccount.quotes.prices['GOOGL.US'], 107);
  assert.equal(firstBench.data.bought.length + secondBench.data.bought.length, POOLS.CN.length);
  assert.equal(cnAccount.benchmark.trades.length, POOLS.CN.length);
  assert.ok(cnAccount.benchmark.trades.every(row => row.shares % 100 === 0));
  const invalid = await request('POST', '/api/paper/trade', { group: 'CN', symbol: '600900', shares: 5, side: 'buy' });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error, 'invalid_lot');
  const price = await request('POST', '/api/paper/trade', { group: 'US', symbol: 'KO', shares: 1, side: 'buy', price: -1 });
  assert.equal(price.status, 400);
});

test('交易和基准建仓拒绝旧收盘或缺失行情时间，真实报价与手填价格各自留痕', async t => {
  const { request, read, desk } = fixture(t);
  const order = { group: 'US', symbol: 'KO.US', side: 'buy', shares: 1 };
  const trade = extra => request('POST', '/api/paper/trade', { ...order, ...extra });
  const state = () => read('paper/us-account.json');
  const before = state();
  const old = new Date(Date.now() - 20 * 60000).toISOString();
  for (const payload of [{}, { price: 111 }, { price: 111, observedAt: old }]) {
    const result = await trade(payload);
    assert.equal(result.status, 409);
    assert.equal(result.data.error, 'fresh_quotes_required');
  }
  desk.client.registerSource('yahoo', { fetchQuote: async () => ({ price: 111, eventTime: old }) });
  assert.equal((await trade({})).status, 409);
  assert.equal((await request('POST', '/api/paper/init-benchmark', { group: 'US' })).status, 409);
  assert.deepEqual(state(), before);
  const observedAt = new Date(Date.now() - 1000).toISOString();
  desk.client.registerSource('yahoo', { fetchQuote: async () => ({ price: 111, eventTime: observedAt }) });
  const fresh = await trade({});
  assert.equal(fresh.status, 200);
  assert.equal(fresh.data.trade.quotePrice, 111);
  assert.equal(fresh.data.trade.quoteObservedAt, observedAt);
  assert.equal(fresh.data.trade.priceSource, 'yahoo');
});

test('复查不会给旧收盘价重写时间，齐全的真实报价才能恢复，成功写入同轮状态', async t => {
  const { request, read, desk, writeAccount } = fixture(t);
  const account = newState('US');
  account.strategy.paused = true;
  writeAccount('US', account);
  const payload = { group: 'US', reason: '已经核验报价与风险' };
  assert.equal((await request('POST', '/api/paper/review-resume?x=1', payload)).status, 409);
  assert.equal(read('paper/us-account.json').strategy.reviews.length, 0);
  desk.client.registerSource('yahoo', { fetchQuote: async () => ({ price: 100 }) });
  assert.equal((await request('POST', '/api/paper/review-resume?x=1', payload)).status, 409);
  desk.client.registerSource('yahoo', { fetchQuote: async () => ({ price: 100, eventTime: new Date().toISOString() }) });
  const resumed = await request('POST', '/api/paper/review-resume?x=1', payload);
  assert.equal(resumed.status, 200);
  assert.equal(resumed.data.bundle.paper.US.strategy.paused, false);
  assert.equal(read('paper/us-account.json').strategy.reviews[0].reason, payload.reason);
});

test('成交已落账时快照写入故障不会把成功交易报成可重试的失败', async t => {
  const { request, file, read, desk } = fixture(t);
  desk.client.registerSource('yahoo', { fetchQuote: async () => ({ price: 90, eventTime: new Date().toISOString() }) });
  fs.unlinkSync(file('paper_dashboard.html'));
  fs.mkdirSync(file('paper_dashboard.html'));
  const result = await request('POST', '/api/paper/trade', { group: 'US', symbol: 'KO', shares: 1, side: 'buy' });
  assert.equal(result.status, 200);
  assert.equal(result.data.publicationFailed, true);
  assert.equal(read('paper/us-account.json').strategy.trades.length, 1);
});

test('写进内嵌脚本的数据不能结束 script 或冒充快照边界', t => {
  const { file, root } = fixture(t);
  const name = '</script> /* QUANTHUB_SNAPSHOT_END */\u2028';
  const target = file('quant_command_center.html');
  for (let i = 0; i < 2; i++) assert.equal(syncHtmlSnapshot({ universeItems: [{ name }] }, [target], root), 1);
  const html = fs.readFileSync(target, 'utf8');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert.equal(scripts.length, 1);
  assert.equal(new Function(scripts[0][1] + '\nreturn pro[0].n')(), name);
});

test('另一进程占用静态快照锁时，三桶导出保留它刚发布的模拟盘标记', async t => {
  const { file, root, request } = fixture(t);
  const { spawn } = await import('node:child_process');
  const { once } = await import('node:events');
  const moduleUrl = new URL('../scripts/workspace-snapshots.mjs', import.meta.url).href;
  const worker = spawn(process.execPath, ['--input-type=module', '-e', `
    import fs from 'node:fs';
    import { withWorkspaceWrite, writeFileAtomic } from ${JSON.stringify(moduleUrl)};
    const [root, target] = process.argv.slice(1);
    withWorkspaceWrite(() => {
      const snapshot = fs.readFileSync(target, 'utf8');
      process.stdout.write('locked\\n');
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
      writeFileAtomic(target, snapshot.replace('let paper = /* BLUECHIP_PAPER_SNAPSHOT_START */{}',
        'let paper = /* BLUECHIP_PAPER_SNAPSHOT_START */{"preserved":true}'));
    }, root);
  `, root, file('paper_dashboard.html')], { stdio: ['ignore', 'pipe', 'pipe'] });
  const closed = once(worker, 'close');
  const [ready] = await Promise.race([once(worker.stdout, 'data'), closed]);
  assert.match(String(ready), /locked/);
  const exported = await request('GET', '/api/three-bucket');
  assert.equal((await closed)[0], 0);
  assert.equal(exported.status, 200);
  const html = fs.readFileSync(file('paper_dashboard.html'), 'utf8');
  assert.match(html, /"preserved":true/);
  assert.match(html, /"symbolStatus"/);
});
