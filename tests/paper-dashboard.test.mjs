import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const getScripts = name => [...fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
  .matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map(match => match[1]);

function makePage({ boot = false, fetch = async () => { throw new Error('offline'); } } = {}) {
  const nodes = new Map(), docEvents = {}, drawings = [];
  const style = { getPropertyValue: () => '' };
  const ctx = Object.fromEntries(['arc', 'moveTo', 'lineTo', 'setTransform', 'clearRect', 'fillText', 'beginPath',
    'stroke', 'closePath', 'fill', 'save', 'restore', 'setLineDash'].map(method => [
    method, (...args) => {
      for (const arg of args) if (typeof arg === 'number') assert.ok(Number.isFinite(arg), method);
      drawings.push([method, ...args]);
    },
  ]));
  const document = {
    getElementById(id) {
      if (nodes.has(id)) return nodes.get(id);
      const classes = new Set(id === 'view-tb' ? ['active'] : []);
      const node = {
        disabled: false, value: '', valueAsNumber: NaN, style: {}, textContent: '', innerHTML: '',
        classList: {
          add: value => classes.add(value),
          remove: value => classes.delete(value),
          contains: value => classes.has(value),
          toggle(value, force = !classes.has(value)) { if (force) classes.add(value); else classes.delete(value); return force; },
        },
        handlers: {},
        addEventListener(name, fn) { this.handlers[name] = fn; },
        getContext: () => ctx,
        parentElement: { clientWidth: 400 },
        getBoundingClientRect: () => ({ left: 0, width: 400 }),
      };
      nodes.set(id, node);
      return node;
    },
    addEventListener(name, fn) { docEvents[name] = fn; },
  };
  document.body = document.getElementById('body');
  const window = { devicePixelRatio: 2, addEventListener() {}, scrollTo() {} };
  const context = vm.createContext({
    document, window, fetch, location: { protocol: boot ? 'file:' : 'http:', port: '5999', hostname: '127.0.0.1' },
    setTimeout: callback => { callback(); return 1; }, clearTimeout() {}, clearInterval() {},
    setInterval: () => 1, getComputedStyle: () => style,
  });
  const run = code => vm.runInContext(code, context);
  for (const script of getScripts('paper_dashboard.html')) {
    run(boot ? script : script.replace(/\/\* (BLUECHIP_PAPER|THREE_BUCKET)_SNAPSHOT_START \*\/[\s\S]*?\/\* \1_SNAPSHOT_END \*\//g, 'null')
      .replace(/\(function init\(\) \{[\s\S]*$/, ''));
  }
  return { run, node: document.getElementById, docEvents, drawings };
}

test('两张看板实际内嵌脚本可编译，极简看板能用完整静态快照离线启动', () => {
  for (const page of ['paper_dashboard.html', 'quant_command_center.html']) {
    const scripts = getScripts(page);
    assert.ok(scripts.length > 0);
    for (const script of scripts) assert.doesNotThrow(() => new Function(script));
  }
  const page = makePage({ boot: true });
  assert.match(page.node('today-kpis').innerHTML, /策略模拟净值/);
  assert.match(page.node('tb-status-tbody').innerHTML, /VOO\.US/);
  assert.match(page.node('tb-comp-tbody').innerHTML, /TB_CORE|蓝筹三桶/);
});

test('全天候页区分收盘候选与账本持仓，缺失汇率时隐藏上一策略数据', () => {
  const page = makePage();
  page.run(`S.awStrat='A'; AW_DATA = { order:['A','B'], strategies:{
    A: {id:'A',available:true,latest:{date:'2026-11-30',safeCashPct:0,allocations:[
      {symbol:'VOO.US',name:'VOO',targetWeightPct:0}]},
      oosSummary:{returnCount:0,startedAt:'2026-11-27',latestLockedDate:'2026-11-27',
        status:'awaiting_complete_session',latestWeights:{'VOO.US':0.166},cashWeight:0.25}},
    B:{spec:{shortName:'全球'},available:false,reason:'usd_cny_rate_unavailable'}
  }}; renderAllWeatherView();`);
  assert.match(page.node('aw-weights-date').textContent, /2026-11-30.*2026-11-27/);
  assert.match(page.node('aw-alloc-tbody').innerHTML, /16\.6%/);
  assert.match(page.node('aw-alloc-tbody').innerHTML, /25\.0%/);
  assert.match(page.node('aw-oos').textContent, /0 个日收益.*等待完整收盘行情/);
  assert.doesNotMatch(page.node('aw-oos').textContent, /本段策略/);
  page.run(`AW_DATA.strategies.A.mixedAdjustmentSymbols = ['512890.SH'];
    AW_DATA.strategies.A.oosSummary.segmentCount = 2;
    AW_DATA.strategies.A.oosSummary.segmentReason = 'unverified_calendar';
    AW_DATA.strategies.A.oosSummary.gapDate = '2027-01-01';
    renderAllWeatherView();`);
  assert.match(page.node('aw-proxy').textContent, /口径混用\(512890\.SH\)/);
  assert.match(page.node('aw-oos').textContent, /交易日历待补充.*2027-01-01/);
  page.run("selectAwStrat('B')");
  assert.equal(page.node('aw-chart-card').hidden, true);
  assert.equal(page.node('aw-strategy-detail').hidden, true);
  assert.match(page.node('aw-subtitle').textContent, /汇率|usd_cny/);
  page.run("selectAwStrat('A')");
  assert.equal(page.node('aw-strategy-detail').hidden, false);
});

test('初始化并行同步两份数据，迟到的旧 GET 不覆盖刷新返回的新三桶和模拟盘', async () => {
  const calls = [];
  const pending = [];
  const fetch = async (url, options) => {
    calls.push(url);
    if (options.method === 'POST') return { ok: true, json: async () => ({
      ok: true, bundle: { paper: {}, bundledAt: '2025-02-01' },
      threeBucket: { generatedAt: '2025-02-01', symbolStatus: [] },
    }) };
    return new Promise(resolve => pending.push(response => resolve({ ok: true, json: async () => response })));
  };
  const { run } = makePage({ fetch });
  run('renderAll = () => {};');
  const boot = run('syncFromServer()');
  assert.deepEqual(calls, ['/api/paper/state', '/api/three-bucket']);
  await run('doLiveRefresh(true)');
  pending[0]({ ok: true, bundle: { paper: {}, bundledAt: '2025-01-01' } });
  pending[1]({ ok: true, data: { symbolStatus: [], generatedAt: '2025-01-01' } });
  await boot;
  assert.equal(run('BUNDLE.bundledAt'), '2025-02-01');
  assert.equal(run('TB_DATA.generatedAt'), '2025-02-01');
});

test('三桶外来字段只作为文本和 data 属性，ESC/遮罩关闭弹窗且 A 股零股不提交', async () => {
  const { run, node, docEvents } = makePage({ fetch: async () => assert.fail('非法股数不调用接口') });
  run(`bindPageActions();
    TB_DATA = { symbolStatus: [{ name: '<i data-bad>危险</i>', symbol: "' & <iframe>", price: null, dipPct: null }] };
    renderThreeBucketView();`);
  const html = node('tb-status-tbody').innerHTML;
  assert.match(html, /&lt;i data-bad&gt;/);
  assert.match(html, /data-value="&#39; &amp; &lt;iframe&gt;"/);
  assert.doesNotMatch(html, /onclick=|<iframe>/);
  const modal = node('modal-trade');
  modal.classList.add('open');
  modal.handlers.click({ target: {} });
  assert.ok(modal.classList.contains('open'));
  await run("S.tradeMarket = 'CN'; submitPaperTrade()");
  assert.match(node('mt-err').textContent, /100/);
  modal.handlers.click({ target: modal });
  assert.ok(!modal.classList.contains('open'));
  node('modal-resume').classList.add('open');
  docEvents.keydown({ key: 'Escape' });
  assert.ok(!node('modal-resume').classList.contains('open'));
});

test('Canvas 清理旧几何，空白、单根、极端平价及深色重绘均不产生无效坐标', () => {
  const { run, node, drawings } = makePage();
  node('view-check').classList.add('active');
  run(`S.activeEval = { market: 'US', bars: [['2026-01-01', 40, 40, null, null]], trades: [] };
    drawSymChart();`);
  assert.ok(drawings.some(([method]) => method === 'arc'));
  assert.equal(run('S.symGeom.bars.length'), 1);
  run(`S.activeEval.bars = [['2026-01-01', 40, Number.MAX_VALUE], ['2026-01-02', null, Number.MAX_VALUE]];
    drawSymChart();
    toggleDark();`);
  assert.equal(node('btn-dark').textContent, '浅色');
  assert.equal(run('S.symGeom.bars.length'), 2);
  run('S.activeEval.bars = []; drawSymChart(); drawTbEqChart();');
  assert.equal(run('S.symGeom'), null);
  assert.equal(run('S.tbEqGeom'), null);
});

test('混用口径或回撤超20%降级为需核实，pct统一1位小数，定时同步只发GET不发POST', async () => {
  const requests = [];
  let timerFn = null;
  const fetch = async (url, options = {}) => {
    requests.push({ url, method: options.method || 'GET' });
    return { ok: true, json: async () => ({ ok: true, bundle: { paper: {} }, data: { symbolStatus: [] } }) };
  };
  const { run, node } = makePage({ fetch });
  run(`
    TB_DATA = {
      mixedAdjustmentSymbols: ['GOOGL.US'],
      symbolStatus: [
        { symbol: 'GOOGL.US', name: '谷歌', bucket: 'core_bluechip', price: 273.1, buyLine: 333.67, dipPct: -12.0, gapPct: -5, triggerDropPct: 6, ready: true },
        { symbol: 'NVDA.US', name: '英伟达', bucket: 'gamble', price: 149.3, buyLine: 215.32, dipPct: -37.59, gapPct: -20, triggerDropPct: 10, ready: true },
        { symbol: 'KO.US', name: '可口可乐', bucket: 'core_bluechip', price: 90.0, buyLine: 93.51, dipPct: -8, gapPct: -2, triggerDropPct: 6, ready: true },
      ],
    };
    renderThreeBucketView();
  `);
  const html = node('tb-status-tbody').innerHTML;
  assert.match(html, /GOOGL\.US[\s\S]*?需核实数据/);
  assert.match(html, /NVDA\.US[\s\S]*?需核实数据/);
  assert.match(html, /KO\.US[\s\S]*?可买/);
  assert.equal(run('pct(-8)'), '-8.0%');
  assert.equal(run('pct(-23.06)'), '-23.1%');

  run('setInterval = fn => { globalThis.__timerFn = fn; return 1; }; setAutoRefresh(5);');
  await run('globalThis.__timerFn()');
  assert.ok(requests.length >= 2);
  assert.ok(requests.every(r => r.method === 'GET'));
  assert.ok(!requests.some(r => r.url.includes('/api/paper/refresh')));
});

test('看板支持三档止损标签、五类打点配色与一键止损模式对比切换', () => {
  const { run, node, drawings } = makePage();
  node('view-check').classList.add('active');
  run(`
    S.activeEval = {
      symbol: '300750.SZ', name: '宁德时代', market: 'SZ', unit: '¥', source: 'test',
      latestDate: '2026-11-26', price: 210, dipLine: 340, dipPct: -40,
      bars: [
        ['2026-11-20', 300, 300, 320, 310, 330, 350],
        ['2026-11-21', 270, 265, 320, 300, 325, 345],
        ['2026-11-24', 280, 290, 320, 295, 320, 340],
        ['2026-11-25', 250, 240, 320, 285, 315, 335],
        ['2026-11-26', 215, 210, 320, 275, 310, 330],
      ],
      stopProfile: { id: 'TIER3_CN_STRICT_S15', shortLabel: '三档·严止损S15', badgeCls: 'tag-purple', reclaimLockMa: 60 },
      verdict: { level: 'CAUTION', badge: '止损锁仓 · 等站回60日线', headline: '锁仓期禁止抄底', reasons: ['ok'] },
      stats: { buys: 1, sells: 1, winSells: 0, winRatePct: 0, swingNetPct: -5, swingMaxDdPct: 6, bhNetPct: -30, stopCount: 1, trailCount: 0, escapeCount: 0, timeStopCount: 0 },
      trades: [
        { d: '2026-11-20', s: 'B', k: 'buy', p: 300, q: 100, pnl: null, r: '首买' },
        { d: '2026-11-21', s: 'S', k: 'sl', p: 270, q: 100, pnl: -3000, r: '触发-10%硬止损' },
      ],
      modeComparisons: {
        auto: {
          stopProfile: { id: 'TIER3_CN_STRICT_S15', shortLabel: '三档·严止损S15', badgeCls: 'tag-purple', reclaimLockMa: 60 },
          verdict: { level: 'CAUTION', badge: '止损锁仓 · 等站回60日线', headline: '锁仓期禁止抄底', reasons: ['S15'] },
          stats: { buys: 1, sells: 1, winSells: 0, winRatePct: 0, swingNetPct: -5, swingMaxDdPct: 6, bhNetPct: -30, stopCount: 1, trailCount: 0, escapeCount: 0, timeStopCount: 0 },
          trades: [
            { d: '2026-11-20', s: 'B', k: 'buy', p: 300, q: 100, pnl: null, r: '首买' },
            { d: '2026-11-21', s: 'S', k: 'sl', p: 270, q: 100, pnl: -3000, r: '触发-10%硬止损' },
          ],
        },
        s15: {
          stopProfile: { id: 'TIER3_CN_STRICT_S15', shortLabel: '三档·严止损S15', badgeCls: 'tag-purple', reclaimLockMa: 60 },
          verdict: { level: 'CAUTION', badge: '止损锁仓 · 等站回60日线', headline: '锁仓期禁止抄底', reasons: ['S15'] },
          stats: { buys: 1, sells: 1, winSells: 0, winRatePct: 0, swingNetPct: -5, swingMaxDdPct: 6, bhNetPct: -30, stopCount: 1, trailCount: 0, escapeCount: 0, timeStopCount: 0 },
          trades: [
            { d: '2026-11-20', s: 'B', k: 'buy', p: 300, q: 100, pnl: null, r: '首买' },
            { d: '2026-11-21', s: 'S', k: 'sl', p: 270, q: 100, pnl: -3000, r: '触发-10%硬止损' },
          ],
        },
        s10: {
          stopProfile: { id: 'TIER2_DEFENSIVE_WIDE', shortLabel: '二档·宽护栏-12%', badgeCls: 'tag-amber', reclaimLockMa: 60 },
          verdict: { level: 'CAUTION', badge: '谨慎', headline: '宽护栏对照', reasons: ['S10'] },
          stats: { buys: 1, sells: 1, winSells: 1, winRatePct: 100, swingNetPct: 2, swingMaxDdPct: 8, bhNetPct: -30, stopCount: 0, trailCount: 0, escapeCount: 1, timeStopCount: 0 },
          trades: [
            { d: '2026-11-20', s: 'B', k: 'buy', p: 300, q: 100, pnl: null, r: '首买' },
            { d: '2026-11-24', s: 'S', k: 'escape', p: 280, q: 100, pnl: -2000, r: '反抽逃命' },
          ],
        },
        orig: {
          stopProfile: { id: 'TIER1_CORE_NO_STOP', shortLabel: '一档·免硬止损', badgeCls: 'tag-green', reclaimLockMa: null },
          verdict: { level: 'CAUTION', badge: '深跌观察', headline: '原版无止损死扛', reasons: ['S0'] },
          stats: { buys: 1, sells: 0, winSells: 0, winRatePct: null, swingNetPct: -30, swingMaxDdPct: 30, bhNetPct: -30, stopCount: 0, trailCount: 0, escapeCount: 0, timeStopCount: 0 },
          trades: [
            { d: '2026-11-20', s: 'B', k: 'buy', p: 300, q: 100, pnl: null, r: '首买' },
          ],
        },
      },
    };
    renderCheckView();
  `);
  assert.ok(node('sl-mode-wrap').classList.contains('open'));
  assert.match(node('eval-verdict-pane').innerHTML, /三档·严止损S15/);
  assert.match(node('sym-trades-tbody').innerHTML, /tag-purple[\s\S]*?▼ 止损/);
  assert.ok(drawings.some(([m, txt]) => m === 'fillText' && txt === '损'));

  run("setStopMode('s10')");
  assert.match(node('eval-verdict-pane').innerHTML, /二档·宽护栏-12%/);
  assert.match(node('sym-trades-tbody').innerHTML, /tag-amber[\s\S]*?▼ 逃命/);

  run("setStopMode('orig')");
  assert.match(node('eval-verdict-pane').innerHTML, /原版无止损死扛/);
  assert.ok(node('slm-orig').classList.contains('active'));

  // 雷达表深跌超 -20% 的 CAUTION 止损锁仓标的不应被“需核实数据”覆盖
  run(`
    S.market = 'CN';
    S.radarFilter = 'ALL';
    BUNDLE = {
      meta: { pools: { CN: ['600900.SH'] } },
      scan: {
        totalTargets: 1, succeeded: 1,
        items: [{
          symbol: '300750.SZ', name: '宁德时代', group: 'CN', price: 210, dipLine: 340, dipPct: -41.4,
          stopProfile: { shortLabel: '三档·严止损S15', badgeCls: 'tag-purple' },
          stats: { swingNetPct: 11.3, winRatePct: 60 },
          verdict: { level: 'CAUTION', badge: '止损锁仓 · 等站回60日线' },
        }],
      },
    };
    renderRadar();
  `);
  assert.match(node('radar-tbody').innerHTML, /止损锁仓 · 等站回60日线/);
  assert.doesNotMatch(node('radar-tbody').innerHTML, /需核实数据/);
});

test('看板支持全球宏观脉冲条、雷达多因子微标与四维多因子评分卡及XSS转义', () => {
  const { run, node } = makePage();
  node('view-check').classList.add('active');
  run(`
    S.market = 'US';
    S.radarFilter = 'ALL';
    BUNDLE = {
      meta: { pools: { US: ['CVX.US'] } },
      scan: {
        totalTargets: 1, succeeded: 1,
        macro: {
          us10yPct: 4.18, cn10yPct: 1.72, usCnSpread10y: 2.46, vix: 17.5, vixLevel: '低波平稳',
          dxy: { price: 104.8 }, usdcnh: { price: 6.6663 }, wtiOil: { price: 84.3 }, comexGold: { price: 3797.8 },
          headlines: [{ title: '<script>alert(1)</script>美联储决议' }],
        },
        items: [{
          symbol: 'CVX.US', name: '雪佛龙', group: 'US', price: 212.31, dipLine: 215.04, dipPct: -9.17,
          stopProfile: { shortLabel: '一档·免硬止损', badgeCls: 'tag-green' },
          stats: { swingNetPct: 37.6, winRatePct: 100 },
          verdict: { level: 'BUY_READY', badge: '可观察首买 · 回调到位' },
          factors: {
            compositeScore: 78.5, grade: 'A', isEtf: false,
            scores: { tech: 84, fundamental: 76, news: 65, macro: 72 },
            fundamentals: { industry: '能源', peTtm: 15.5, pb: 2.15, dividendYieldPct: 3.35, roePct: 12.7 },
            news: { headlines: [{ date: '2026-12-04', title: '<img onerror=x>瑞穗上调雪佛龙目标价', sentiment: 'positive' }] },
            macroTag: 'WTI原油 $84.3 支撑能源盈利',
          },
        }],
      },
    };
    renderMacroStrip();
    renderRadar();
    S.activeEval = {
      ...BUNDLE.scan.items[0],
      market: 'US', unit: '$', source: 'eastmoney', latestDate: '2026-12-04',
      bars: [['2026-12-03', 210, 211, 215, 212], ['2026-12-04', 211, 212.31, 215, 211.4]],
      trades: [],
      stats: { buys: 7, sells: 7, winSells: 7, winRatePct: 100, swingNetPct: 37.6, swingMaxDdPct: 12.2, bhNetPct: 61.2 },
      verdict: { level: 'BUY_READY', badge: '可观察首买 · 回调到位', headline: '回调到位', reasons: ['ok'] },
    };
    renderCheckView();
  `);
  const macroEl = node('macro-strip');
  assert.equal(macroEl.hidden, false);
  assert.match(macroEl.innerHTML, /美债10Y.*4\.18%/);
  assert.match(macroEl.innerHTML, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.doesNotMatch(macroEl.innerHTML, /<script>alert/);

  const radarHtml = node('radar-tbody').innerHTML;
  assert.match(radarHtml, /多因子 79·A/);
  assert.match(radarHtml, /PE 15\.5/);

  const evalHtml = node('eval-verdict-pane').innerHTML;
  assert.match(evalHtml, /四维多因子评分/);
  assert.match(evalHtml, /78\.5分 · A级/);
  assert.match(evalHtml, /&lt;img onerror=x&gt;瑞穗上调雪佛龙目标价/);
  assert.doesNotMatch(evalHtml, /<img onerror=/);
});

test('宽池首屏优先同一轮扫描预览，刷新请求包含扫描，过时的单查和纸盘不会覆盖新信号', async () => {
  const calls = [];
  const item = {
    symbol: 'SPY.US', group: 'US', market: 'US', name: '测试标的',
    latestDate: '2026-12-10', price: 101, dipLine: 100.15, dipPct: -3.1, suggestedShares: 10,
    entry: { label: '美股趋势重启', direction: 'above', dropPct: 6, reason: '收盘重新站上观察线' },
    stats: { swingNetPct: 2, bhNetPct: 5, buys: 1, sells: 1 },
    verdict: { level: 'BUY_READY', badge: '首买观察', headline: '技术条件满足', reasons: [] },
  };
  const bundle = {
    bundledAt: '2026-12-11T04:00:00Z',
    paper: { US: { rows: [{ symbol: item.symbol, latestDate: '2026-12-08', status: 'wait', advice: '旧结论' }] } },
    scan: {
      scannedAt: '2026-12-11T04:00:00Z', items: [
        { ...item, symbol: 'TEST.US', suggestedShares: 0, paperBlockedReason: '首笔预算不足一手' },
        item,
      ],
      previewByGroup: { US: { symbol: item.symbol, bars: [[item.latestDate, 100, 101, 100.15, 100.15]], trades: [] } },
    },
  };
  const { run, node } = makePage({ fetch: async (url, opts) => {
    calls.push([url, JSON.parse(opts.body)]);
    return { ok: true, json: async () => ({ ok: true, bundle, threeBucket: { symbolStatus: [] } }) };
  } });
  node('view-check').classList.add('active');
  run("S.evalKind='online'; S.activeEval={symbol:'SPY.US', latestDate:'2026-12-08'}");
  await run('doLiveRefresh(true)');
  assert.deepEqual(calls, [['/api/paper/refresh', { includeScan: true }]]);
  assert.equal(run('S.evalKind'), 'scan');
  assert.equal(run('S.symGeom.bars[0][0]'), item.latestDate);
  run('S.activeEval = null; ensureDefaultEval()');
  assert.equal(run('S.activeEval.symbol'), item.symbol);
  assert.equal(run('S.symGeom.bars[0][0]'), item.latestDate);
  assert.match(node('eval-verdict-pane').innerHTML, /美股趋势重启 ↑/);
  assert.doesNotMatch(node('eval-verdict-pane').innerHTML, /−6%|旧结论|还差/);
  assert.match(node('action-strip').innerHTML, /宽池 2026-12-10.*纸盘 2026-12-08.*截面不同/);
  assert.match(node('radar-tbody').innerHTML, /纸盘与扫描日期不同/);
  run(`BUNDLE.scan.items.shift();
    BUNDLE.scan.items[0].latestDate = '2026-12-11';
    BUNDLE.scan.items[0].verdict = {level:'CAUTION', badge:'风控拦截', headline:'停牌'};
    renderAll();`);
  assert.match(node('eval-verdict-pane').innerHTML, /停牌/);
  assert.equal(node('chart-sym-card').hidden, true);
  assert.equal(run('S.symGeom'), null);
  run("setMarket('CN')");
  assert.equal(run('S.activeEval'), null);
  assert.match(node('eval-verdict-pane').textContent, /本区暂无扫描结果/);
});

test('A 股观察线使用三位报价，预算不足保留技术触发，拦截页列明原因并转义新字段', () => {
  const { run, node } = makePage();
  run(`S.market='CN';
    BUNDLE = {
      paper: {CN: { rows: [
        {name:'甲',symbol:'600001.SH',latestDate:'2026-12-11',status:'buy',suggestedSwingShares:0},
        {name:'乙',symbol:'600002.SH',latestDate:'2026-12-11',status:'sell'},
        {name:'丙',symbol:'600003.SH',latestDate:'2026-12-11',status:'buy',suggestedSwingShares:100},
      ]}},
      scan: {items:[
        {name:'甲',symbol:'600001.SH',group:'CN',latestDate:'2026-12-11',suggestedShares:0,price:4.044,dipLine:4.065,
          entry:{label:'A 股回踩企稳',direction:'below',dropPct:4.2,reason:'<img onerror=x>'},
          verdict:{level:'BUY_READY',badge:'首买观察',headline:'观察线触及'},stats:{}},
        {name:'丁',symbol:'600004.SH',group:'CN',latestDate:'2026-12-11',paperBlockedReason:'停买 <script>x</script>',
          verdict:{level:'BUY_READY',badge:'首买观察'},stats:{}},
        {name:'戊',symbol:'600005.SH',group:'CN',latestDate:'2026-12-11',
          verdict:{level:'CAUTION',badge:'重大负面消息拦截'},stats:{}},
      ]}
    };
    renderActionStrip(); ensureDefaultEval(); setRadarFilter('CAUTION');`);
  const html = node('radar-tbody').innerHTML;
  assert.match(html, /4\.065.*A 股回踩企稳 ↓ −4\.2%/);
  assert.match(html, /首笔预算不足一手/);
  assert.match(html, /停买 &lt;script&gt;/);
  assert.match(html, /重大负面消息拦截/);
  assert.doesNotMatch(html, /<script>|<img|可买|可首买/);
  assert.match(node('eval-verdict-pane').innerHTML, /首笔预算不足一手/);
  assert.match(node('eval-verdict-pane').innerHTML, /&lt;img/);
  assert.doesNotMatch(node('eval-verdict-pane').innerHTML, /<img|可买/);
  assert.match(node('action-strip').innerHTML, /触发 2.*首买观察 1（丙）.*核对卖出 乙/);
});

test('切止损策略时图表、观察线、路径和说明同步，纸盘当前仓位与原始回测图不混用', async () => {
  const calls = [];
  const { run, node } = makePage({ fetch: async url => { calls.push(url); throw new Error('unexpected_post'); } });
  node('view-check').classList.add('active');
  run(`S.activeEval = {
    symbol:'SPY.US',market:'US',name:'示例',dipLine:89,entry:{label:'原线'},
    verdict:{level:'WAIT_HIGH'},stats:{},bars:[],modeComparisons:{
      s15:{entry:{label:'趋势重启',direction:'above'},dipLine:101,gapToDipPct:1,
        bars:[['2026-12-10',100,100,101]],verdict:{level:'NEAR_BUY',headline:'等待收复'}}
    }}; setStopMode('s15');`);
  assert.equal(run('S.symGeom.bars[0][3]'), 101);
  assert.match(node('eval-verdict-pane').innerHTML, /趋势重启 ↑/);
  assert.match(node('eval-verdict-pane').innerHTML, /\$101\.00/);
  run(`BUNDLE = {paper:{US:{rows:[{symbol:'SPY.US',name:'示例',status:'hold',advice:'核对持仓',
      latestDate:'2026-12-11', price:101, swingShares:3, positionRoute:'reclaim',
      entry:{label:'经典回调',direction:'below'},dipLine:92,gapToDipPct:1}]}},
    symbols:{'SPY.US':{market:'US',name:'示例',bars:[['2026-11-23',98,99,90,95]],trades:[]}}};
    loadCoreSymbolIntoCheck('SPY.US');`);
  assert.match(node('eval-verdict-pane').innerHTML, /美股趋势仓.*不加仓/);
  assert.doesNotMatch(node('eval-verdict-pane').innerHTML, /快到买点/);
  assert.match(node('chart-sym-title').textContent, /原版 R2.*2026-11-23/);
  run("openTradeModal('SPY.US')");
  node('mt-shares').valueAsNumber = 1;
  await run('submitPaperTrade()');
  assert.match(node('mt-err').textContent, /不允许加仓/);
  assert.deepEqual(calls, []);
  run(`Object.assign(BUNDLE.paper.US.rows[0],{status:'buy',positionRoute:null,swingShares:0,
    paperFirstBudget:1666.67,suggestedSwingShares:16,entry:{label:'趋势重启',direction:'above'}});
    openTradeModal('SPY.US');`);
  assert.match(node('mt-hint').textContent, /1666\.67.*趋势重启 ↑/);
  run("BUNDLE.paper.US.rows[0].status='wait'; updateTradeHint()");
  assert.match(node('mt-hint').textContent, /暂无有效首买信号/);
  assert.doesNotMatch(node('mt-hint').textContent, /趋势重启/);
});

test('作战台蓝筹区显示观察线与纸盘限制，不会把零股判断为可首买', () => {
  const source = getScripts('quant_command_center.html').find(s => s.includes('let BLUECHIP_PAPER_BUNDLE'));
  const { run, node } = makePage();
  run(source.slice(source.indexOf('let BLUECHIP_PAPER_BUNDLE')));
  run(`BLUECHIP_PAPER_BUNDLE = {scan:{items:[{
    name:'示例', symbol:'510300.SH', group:'CN', price:4.08,dipLine:4.053,latestDate:'2026-12-11',
    entry:{label:'A 股回踩',direction:'below',dropPct:5,reason:'<img src=x>'},
    verdict:{level:'BUY_READY',badge:'已触发'},suggestedShares:0
  }]}};
  setPaperScanFilter('CAUTION');`);
  const html = node('paper-scan-tbody').innerHTML;
  assert.match(html, /4\.053.*回踩 ↓ −5%/);
  assert.match(html, /首笔预算不足一手/);
  assert.doesNotMatch(html, /<img|可首买|可买/);
});

test('入场诊断按全市场统计，区分收盘确认、风险拦截、纸盘限制和市场规则', () => {
  const { run, node } = makePage();
  run(`S.market = 'US';
    const make = (symbol, route, confirmed, level) => ({
      symbol, group: 'US', latestDate:'2026-12-11', entry: { route, reached:true, confirmed },
      verdict: { level, badge:level==='CAUTION' ? '<img src=x>' : '等待转强' }
    });
    BUNDLE = {meta:{pools:{US:['KO.US']}},paper:{US:{rows:[{symbol:'KO.US',status:'buy'}]}}, scan:{items:[
      make('KO.US','reclaim',true,'BUY_READY'), make('B.US','classic',true,'CAUTION'),
      make('C.US','classic',true,'BUY_READY'), make('D.US','classic',false,'NEAR_BUY')
    ]}};
    setRadarFilter('BUY_READY');`);
  assert.equal(node('entry-audit').hidden,false);
  assert.equal(node('entry-audit-count').textContent,'到线 4 · 触发 2 · 纸盘观察 1 ▾');
  const html = node('entry-audit-body').innerHTML;
  assert.match(html,/趋势重启.*经典回调.*纸盘池外/);
  assert.match(html,/&lt;img/);
  assert.doesNotMatch(html,/<img|回踩企稳/);
  run("renderEntryAudit([{item:{entry:{route:'pullback'}}}], 'CN')");
  assert.match(node('entry-audit-body').innerHTML,/回踩企稳/);
  run("renderEntryAudit([{item:{}}], 'CN')");
  assert.equal(node('entry-audit').hidden,true);
});

test('三桶快照落后于美股已收盘日时，首页及三桶明细均不提示首买', () => {
  const {run, node} = makePage();
  run(`S.market='US';
    BUNDLE = { paper:{US:{rows:[{symbol:'KO.US',latestDate:'2026-12-11'}]}} };
    TB_DATA = {symbolStatus:[{symbol:'KO.US',name:'可口可乐',bucket:'core_bluechip',ready:true,
      latestDate:'2026-12-08',gapPct:-2,price:90,dipPct:-8,buyLine:92,triggerDropPct:6}]};
    renderActionStrip(); renderThreeBucketView();`);
  assert.match(node('action-strip').innerHTML,/三桶 2026-12-08 · 收盘数据待更新/);
  assert.match(node('tb-status-tbody').innerHTML,/等待最新收盘/);
  assert.doesNotMatch(node('tb-status-tbody').innerHTML,/可买|定投优先/);
  run("TB_DATA.symbolStatus[0].latestDate='2026-12-11';renderActionStrip()");
  assert.match(node('action-strip').innerHTML,/独立观察 1/);
});
