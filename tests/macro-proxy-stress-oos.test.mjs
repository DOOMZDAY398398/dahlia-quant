import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { spliceProxySeries, runAllWeatherStrategy, runRegimeStressScenarios, loadUsCashRateSchedule } from '../scripts/all-weather-engine.mjs';
import { readAllWeatherDashboardData } from '../scripts/export-all-weather-bundle.mjs';

const root = process.cwd();
const close = (x,y) => assert.ok(Math.abs(x-y) < 1e-10, `${x} != ${y}`);
test('代理以同日锚点拼接，代理历史收益保真且未来价格不改变此前相对收益', () => {
  const row = (date, c) => ({ date, open:c, high:c, low:c, close:c });
  const proxy = [row('2020-01-01',10),row('2020-01-02',11),row('2020-01-03',12)];
  const primary = [row('2020-01-03',24),row('2020-01-04',25)];
  const out = spliceProxySeries(primary, proxy);
  close(out[1].close / out[0].close, 11 / 10);
  close(out[2].close / out[1].close, 12 / 11);
  assert.ok(out.every(x => x.open > 0 && x.close > 0));
  const altered = spliceProxySeries([primary[0],row('2020-01-04',100)], proxy);
  assert.deepEqual(out.slice(0,3), altered.slice(0,3));
  assert.deepEqual(primary[0], row('2020-01-03',24));
});

test('真实缓存代理回测扩展历史，滚动与压力情景基于逐日净值重跑', (t) => {
  if (!fs.existsSync(path.join(root, 'data/golden_triangle_cache.sqlite'))) {
    t.skip('Optional local market cache SQLite not present in CI checkout');
    return;
  }
  const data = readAllWeatherDashboardData({ root, asOfMs: Date.parse('2026-12-01T12:00:00Z') });
  for (const id of ['AW_CN_TREND','AW_GLOBAL_TREND']) {
    const s = data.strategies[id];
    assert.ok(s.proxyInfo[0].description.includes('510880.SH'));
    assert.ok(s.summary.years > s.nativeSummary.years + 4);
    assert.ok(s.summary.start < '2015-01-01');
    assert.ok(s.stressTests.walkForward3y.windowCount > 0);
    assert.ok(s.stressTests.scenarios.find(x => x.id === 'double_cost').summary.cagrPct < s.summary.cagrPct);
    assert.ok(s.stressTests.scenarios.find(x => x.id === 'low_rate').summary.cagrPct < s.summary.cagrPct);
  }
  for (const s of Object.values(data.strategies)) {
    assert.equal(s.stressTests.scenarios.length, 3);
    assert.ok(s.stressTests.scenarios.find(x => x.id === 'double_cost').summary.cagrPct < s.summary.cagrPct);
    const lowRate = s.stressTests.scenarios.find(x => x.id === 'low_rate').summary;
    if (s.id !== 'MOM_US_12_1') assert.ok(lowRate.cagrPct < s.summary.cagrPct);
    if (s.market === 'US') assert.ok(lowRate.rfAvgPct < s.summary.rfAvgPct);
  }
});

test('离线宏观 CLI 审计只读数据库、生成完整文件并合并货基利率', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'aw-macro-'));
  try {
    fs.mkdirSync(path.join(dir,'data')); const db = new DatabaseSync(path.join(dir,'data/golden_triangle_cache.sqlite'));
    db.exec('CREATE TABLE market_bars(symbol TEXT,timeframe TEXT,event_time TEXT,open REAL,high REAL,low REAL,close REAL,source TEXT,adj_type TEXT)');
    db.exec("INSERT INTO market_bars VALUES ('SPY.US','1d','2020-01-01',10,11,9,10,'fixture','qfq')"); db.close();
    const run = spawnSync(process.execPath,[path.join(root,'scripts/fetch-macro-rates.mjs'),'--offline','--root',dir],{encoding:'utf8'});
    assert.equal(run.status,0,run.stderr); const m = JSON.parse(fs.readFileSync(path.join(dir,'data/macro_rates.json')));
    assert.equal(m.source,'fallback_cache'); assert.equal(m.cn10y.fallback,true); assert.equal(Object.keys(m.etfHealth).length,12); assert.equal(m.etfHealth['SPY.US'].count,1); assert.equal(Object.keys(m.usTbillAnnual).length,26);
    m.usTbillAnnual['2010'] = .02; m.usTbillAnnual['2020'] = .9; fs.writeFileSync(path.join(dir,'data/macro_rates.json'),JSON.stringify(m));
    const rates = loadUsCashRateSchedule(dir); assert.equal(rates[2010],.02); assert.equal(rates[2020],.0045);
  } finally { fs.rmSync(dir,{recursive:true,force:true}); }
});

test('当年尚未结束的年度利率不会改变当年的现金计息或动量信号；已完成月度利率于次月零前视生效', () => {
  const n = 700, symbols = ['SPY.US','QQQ.US','GLD.US','IEF.US','TLT.US'];
  const barsBySymbol = Object.fromEntries(symbols.map((s, j) => [s, Array.from({length:n},(_,i) => {
    const date = new Date(Date.parse('2023-01-01') + i * 86400000).toISOString().slice(0,10);
    const c = 100 * Math.exp((.0001 + j * .00003) * i) * (1 + .01 * Math.sin(i / 19 + j));
    return {date,open:c,close:c,high:c,low:c};
  })]));
  const args = { strategyId:'MOM_US_12_1', barsBySymbol, startDate:'2024-01-01', endDate:'2024-11-30' };
  const a = runAllWeatherStrategy({...args,cashRateSchedule:{2023:.02,2024:.01}});
  const b = runAllWeatherStrategy({...args,cashRateSchedule:{2023:.02,2024:.20}});
  assert.deepEqual(a.summary,b.summary); assert.deepEqual(a.latest,b.latest);

  // 2024-03 完成的月度利率只在 2024-04 及之后生效；未完成的 2024-11 不会泄露到 2024-11-30 之前
  const m1 = runAllWeatherStrategy({...args,cashRateSchedule:{2023:.02,'2024-03':.05,'2024-11':.01}});
  const m2 = runAllWeatherStrategy({...args,cashRateSchedule:{2023:.02,'2024-03':.05,'2024-11':.25}});
  assert.deepEqual(m1.summary,m2.summary); assert.deepEqual(m1.latest,m2.latest);
  assert.ok(m1.summary.rfAvgPct > 3.5);
});
