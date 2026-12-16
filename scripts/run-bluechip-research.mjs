import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { POOLS, runPortfolio } from './bluechip-engine.mjs';

const hash = (data) => createHash('sha256').update(data).digest('hex');
const fileHash = (path) => hash(readFileSync(path));
const files = ['research/bluechip-plan.md', 'scripts/bluechip-engine.mjs', 'scripts/run-bluechip-research.mjs',
  'app/market/portfolio/rules.mjs', 'app/market/symbols.mjs', 'data/bluechip-snapshot.json.gz'];
const signature = Object.fromEntries(files.map((file) => [file, fileHash(file)]));
assert.equal(signature['data/bluechip-snapshot.json.gz'], '355aaadce3101e08a0003e29b17af7b30db55d2783929d4b2a5e0ef1935018e9');
const snapshot = JSON.parse(gunzipSync(readFileSync('data/bluechip-snapshot.json.gz')));
const rows = snapshot.filter((row) => row.open > 0 && row.close > 0 && row.low > 0);
for (const row of rows) {
  assert.ok(row.source === 'eastmoney' && row.adj_type === 'qfq' && row.open > 0 && row.close > 0 && row.low > 0);
}
const windows = { dev: ['2021-01-01','2022-12-31'], val23: ['2023-01-01','2023-12-31'],
  val24: ['2024-01-01','2024-12-31'], holdout: ['2025-01-01','2026-11-24'] };
const [stage] = process.argv.slice(2);
assert.ok(['develop','holdout'].includes(stage));
if (stage === 'holdout') {
  const freeze = JSON.parse(readFileSync('research/bluechip-freeze.json'));
  assert.deepEqual(freeze.signature, signature);
  assert.equal(freeze.developmentHash, fileHash('research/bluechip-development.json'));
}
const selected = stage === 'develop' ? ['dev','val23','val24'] : ['holdout'];
const output = { signature, periods: {} };
for (const period of selected) {
  output.periods[period] = {};
  for (const [market, symbols] of Object.entries(POOLS)) {
    const values = {};
    for (const strategy of ['A','B','BH']) {
      values[strategy] = {};
      for (const scale of [1,2]) {
        const result = runPortfolio(rows, symbols, ...windows[period], strategy, scale);
        delete result.nav;
        values[strategy][scale === 1 ? 'standard' : 'double'] = result;
      }
    }
    output.periods[period][market] = values;
  }
}
if (stage === 'develop') {
  output.selection = {};
  for (const market of Object.keys(POOLS)) {
    output.selection[market] = {};
    const a = output.periods.val23[market], b = output.periods.val24[market];
    const compound = (key, cost) => ((1 + a[key][cost].netPct / 100) * (1 + b[key][cost].netPct / 100) - 1) * 100;
    for (const key of ['A','B']) {
      const checks = {
        entries: [a,b].every(x => x[key].standard.swingBuys >= 3),
        turnover: [a,b].every(x => x[key].standard.turnoverAnnualPct <= 5*x.BH.standard.turnoverAnnualPct),
        drawdown: [a,b].every(x => x[key].standard.maxDrawdownPct <= 8),
        return: compound(key,'standard') > 0 && compound(key,'standard') >= compound('BH','standard') - 2,
        stress: compound(key,'double') > 0,
      };
      output.selection[market][key] = { checks, eligible: Object.values(checks).every(Boolean) };
    }
  }
  writeFileSync('research/bluechip-development.json', JSON.stringify(output,null,2)+'\n', {flag:'wx'});
  writeFileSync('research/bluechip-freeze.json', JSON.stringify({ signature, selection: output.selection,
    developmentHash: fileHash('research/bluechip-development.json') },null,2)+'\n', {flag:'wx'});
} else {
  output.freezeHash = fileHash('research/bluechip-freeze.json');
  writeFileSync('research/bluechip-holdout.json', JSON.stringify(output,null,2)+'\n', {flag:'wx'});
}
console.log(JSON.stringify(stage === 'develop' ? output.selection : Object.fromEntries(Object.entries(output.periods.holdout).map(([k,v]) => [k,Object.fromEntries(Object.entries(v).map(([s,d]) => [s,(({netPct,maxDrawdownPct,cost,turnoverAnnualPct,buys,sells,swingBuys,pauseDate}) => ({netPct,maxDrawdownPct,cost,turnoverAnnualPct,buys,sells,swingBuys,pauseDate}))(d.standard)]))])),null,2));
