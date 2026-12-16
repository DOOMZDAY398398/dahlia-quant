import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { POOLS, runPortfolio } from './bluechip-engine.mjs';
import { runPortfolio as runPermanent } from './bluechip-permanent-v1.mjs';

const sha256 = (path) => createHash('sha256').update(readFileSync(path)).digest('hex');
const snapshotPath = 'data/bluechip-snapshot.json.gz';
const snapshotHash = '355aaadce3101e08a0003e29b17af7b30db55d2783929d4b2a5e0ef1935018e9';
assert.equal(sha256(snapshotPath), snapshotHash);
const oldFreeze = JSON.parse(readFileSync('research/bluechip-freeze.json'));
assert.equal(sha256('scripts/bluechip-permanent-v1.mjs'), oldFreeze.signature['scripts/bluechip-engine.mjs']);
const snapshot = JSON.parse(gunzipSync(readFileSync(snapshotPath)));
const rows = snapshot.filter((row) => row.open > 0 && row.close > 0 && row.low > 0);
assert.ok(rows.every((row) => row.source === 'eastmoney' && row.adj_type === 'qfq'));
const definitions = {
  'KO.US': { name: '可口可乐' }, 'GOOGL.US': { name: 'Alphabet' }, 'JNJ.US': { name: '强生' },
  'SPY.US': { name: '标普500 ETF' }, 'XLF.US': { name: '金融行业 ETF' }, 'IAU.US': { name: '黄金 ETF' },
  '600900.SH': { name: '长江电力', description: ['主要靠水电发电和售电赚钱。', '来水、电价和市场利率变化可能带来价格波动。', '来水或盈利长期恶化，或估值脱离经营表现时停止观察。'] },
  '601088.SH': { name: '中国神华', description: ['主要靠煤炭销售、电力和运输赚钱。', '煤价及分红预期会使价格随周期波动。', '煤价与利润长期下行或资本分配明显恶化时停止观察。'] },
  '600036.SH': { name: '招商银行', description: ['主要靠贷款、存款利差和金融服务赚钱。', '经济、利率和银行估值的变化可能形成波段。', '不良资产或资本充足状况持续恶化时停止观察。'] },
  '000333.SZ': { name: '美的集团', description: ['主要靠家电及相关业务销售赚钱。', '需求、原材料成本和市场估值变化会带来波动。', '竞争力、现金流或盈利持续恶化时停止观察。'] },
  '510300.SH': { name: '沪深300 ETF', description: ['收益来自一篮子大盘股票价格变化和分红。', '整体市场风险偏好变化会带来周期性涨跌。', '基金流动性或跟踪质量持续明显恶化时停止观察。'] },
  '518880.SH': { name: '黄金 ETF', description: ['价值主要随黄金价格变化。', '金价受实际利率、汇率与风险情绪影响而波动。', '基金跟踪质量或流动性持续明显恶化时停止观察。'] },
};
const windows = {
  development: ['2021-01-01','2022-12-31'],
  validation2023: ['2023-01-01','2023-12-31'],
  validation2024: ['2024-01-01','2024-12-31'],
  early2021to2024: ['2021-01-01','2024-12-31'],
  historicalReview: ['2025-01-01','2026-11-24'],
};
const variants = ['A_permanent','B_permanent','A_R1','B_R1','A_R2','B_R2','BH'];
const raw = {};
for (const [period, [start, end]] of Object.entries(windows)) {
  raw[period] = {};
  for (const [market, symbols] of Object.entries(POOLS)) {
    raw[period][market] = {};
    for (const variant of variants) {
      const [strategy, mode] = variant.split('_');
      const values = {};
      for (const [scenario, scale] of [['standard',1],['double',2]]) {
        const result = mode === 'permanent'
          ? runPermanent(rows, symbols, start, end, strategy, scale)
          : runPortfolio(rows, symbols, start, end, strategy, scale, mode ?? 'permanent');
        if (mode === 'permanent') {
          result.pauseCount = result.pauseDate ? 1 : 0;
          result.resumeCount = 0;
        }
        values[scenario] = result;
      }
      raw[period][market][variant] = values;
    }
  }
}

const previousDev = JSON.parse(readFileSync('research/bluechip-development.json'));
const previousHoldout = JSON.parse(readFileSync('research/bluechip-holdout.json'));
for (const [period, original] of [['development','dev'],['validation2023','val23'],['validation2024','val24'],['historicalReview','holdout']]) {
  for (const market of Object.keys(POOLS)) for (const strategy of ['A','B','BH']) {
    const variant = strategy === 'BH' ? 'BH' : strategy + '_permanent';
    const old = period === 'historicalReview' ? previousHoldout.periods.holdout : previousDev.periods[original];
    for (const scenario of ['standard','double']) for (const field of ['netPct','maxDrawdownPct','exposurePct','cost','buys','sells','turnoverAnnualPct']) {
      assert.ok(Math.abs(raw[period][market][variant][scenario][field] - old[market][strategy][scenario][field]) < 1e-8, [period,market,variant,scenario,field].join(':'));
    }
  }
}

const candidates = ['A_R1','B_R1','A_R2','B_R2'].map((id) => {
  const series = Object.keys(POOLS).map((market) => raw.early2021to2024[market][id].standard);
  return { id, eligible: series.every((item) => item.netPct > 0 && item.maxDrawdownPct <= 8),
    meanAnnualPct: series.reduce((sum, item) => sum + item.annualReturnPct, 0) / series.length,
    worstDrawdownPct: Math.max(...series.map((item) => item.maxDrawdownPct)) };
});
const qualified = candidates.filter((candidate) => candidate.eligible)
  .sort((a,b) => b.meanAnnualPct - a.meanAnnualPct || a.id.localeCompare(b.id));
const chosen = qualified[0] ?? candidates.slice().sort((a,b) => a.worstDrawdownPct - b.worstDrawdownPct || a.id.localeCompare(b.id))[0];
const summary = (result) => {
  const { ledger, nav, pauseEvents, ...metrics } = result;
  return metrics;
};
const comparison = {};
const equityCurves = {};
for (const market of Object.keys(POOLS)) {
  comparison[market] = {};
  for (const period of Object.keys(windows)) {
    comparison[market][period] = Object.fromEntries(variants.map((id) => [id,
      Object.fromEntries(Object.entries(raw[period][market][id]).map(([cost, result]) => [cost, summary(result)]))]));
  }
  const review = raw.historicalReview[market];
  const days = review.BH.standard.nav.map((point) => point.day);
  equityCurves[market] = {
    values: days.map((day, index) => {
      const point = { date: day };
      for (const id of variants) {
        const current = review[id].standard.nav[index];
        assert.equal(current.day, day);
        point[id] = current.equity;
      }
      return point;
    }),
    pauseEvents: variants.filter((id) => id !== 'BH').flatMap((id) => {
      const result = review[id].standard;
      if (result.pauseEvents) return result.pauseEvents.map((event) => ({ strategy: id, ...event }));
      return result.pauseDate ? [{ strategy: id, date: result.pauseDate, type: 'pause', phase: 'unknown' }] : [];
    }).sort((a,b) => a.date.localeCompare(b.date) || a.strategy.localeCompare(b.strategy)),
  };
}
const symbols = {};
for (const [market, pool] of Object.entries(POOLS)) {
  for (const symbol of pool) {
    const history = rows.filter((row) => row.symbol === symbol);
    const bars = [];
    for (let i = 0; i < history.length; i += 1) {
      const date = history[i].event_time.slice(0,10);
      if (date < '2025-01-01' || date > '2026-11-24') continue;
      const closes = history.slice(Math.max(0, i-59), i+1).map((bar) => bar.close);
      bars.push({ date, open: history[i].open, close: history[i].close,
        dipLine: closes.length >= 60 ? Math.max(...closes)*0.92 : null,
        ma20: closes.length >= 20 ? closes.slice(-20).reduce((sum, value) => sum+value,0)/20 : null });
    }
    const trades = raw.historicalReview[market][chosen.id].standard.ledger
      .filter((entry) => entry.symbol === symbol)
      .map(({date,side,sleeve,price,shares,amount,friction,reason,realizedPnl}) =>
        ({date,side,sleeve,price,shares,amount,friction,reason,realizedPnl}));
    symbols[symbol] = { market, ...definitions[symbol], bars, trades };
  }
}
const output = {
  meta: {
    generatedAt: new Date().toISOString(), currency: { US: 'USD', CN: 'CNY' },
    snapshotSha256: snapshotHash,
    engineSha256: sha256('scripts/bluechip-engine.mjs'),
    planSha256: sha256('research/bluechip-recovery-plan.md'),
    pools: POOLS, symbolInfo: definitions, candidates,
    displayedStrategy: chosen.id, recommendedRiskMode: chosen.id.split('_')[1],
    recommendationStatus: chosen.eligible ? '满足历史展示筛选' : '仅为图表展示，全部候选未通过回撤筛选，不建议升级为实盘',
    passedEarlyDisplayCriteria: chosen.eligible,
    riskModeExplanation: 'R1 本金线暂停并在冷静5日及收盘恢复至96500后恢复。R2 峰值回撤5%暂停，冷静10日后按3日无新低或回撤收窄至3%恢复。恢复均在收盘确认，次日开盘才可买。R2 叠加本金95000硬护栏，低于或等于该线不得买入。',
    caveat: '展示策略根据2021–24历史挑选，不构成投资建议。历史复核已被反复查看，前复权价格、成本和停牌涨跌停均为近似。',
  },
  comparison, equityCurves, symbols,
};
assert.equal(Object.keys(symbols).length, 12);
assert.ok(Object.values(symbols).every((item) => item.bars.length > 0));
assert.ok(Object.values(symbols).some((item) => item.trades.length > 0));
writeFileSync('research/bluechip-visual-data.json', JSON.stringify(output,null,2) + '\n');
console.log(JSON.stringify({ selected: chosen, candidates, rows: Object.fromEntries(Object.entries(equityCurves).map(([key,value]) => [key,value.values.length])),
  trades: Object.values(symbols).reduce((sum,item) => sum+item.trades.length,0) },null,2));
