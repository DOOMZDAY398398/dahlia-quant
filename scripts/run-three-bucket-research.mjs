import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { runThreeBucket, STRATEGIES, SYMBOLS } from './three-bucket-engine.mjs';

const CACHE_PATH = fileURLToPath(new URL('../data/golden_triangle_cache.sqlite', import.meta.url));
const CACHE_START = '2020-01-02';
const CACHE_END = '2026-11-25';
const MOVEMENT_ALERT_PCT = 20;

// A single SELECT pins one SQLite snapshot, including committed records still in its WAL.
function readCacheRows() {
  const db = new DatabaseSync(CACHE_PATH, { readOnly: true });
  try {
    db.exec('PRAGMA query_only = ON');
    return db.prepare(`
      SELECT symbol, substr(event_time, 1, 10) AS date, event_time AS eventTime,
             available_time AS availableTime, recorded_time AS recordedTime,
             open, high, low, close, volume, suspended, source,
             adj_type AS adjType, adj_factor AS adjFactor
        FROM market_bars
       WHERE market = 'US' AND timeframe = '1d'
         AND symbol IN (${SYMBOLS.map(() => '?').join(',')})
         AND substr(event_time, 1, 10) BETWEEN ? AND ?
       ORDER BY symbol, event_time
    `).all(...SYMBOLS, CACHE_START, CACHE_END);
  } finally {
    db.close();
  }
}

export function loadThreeBucketData() {
  const rows = readCacheRows();
  const barsBySymbol = Object.fromEntries(SYMBOLS.map((symbol) => [symbol, []]));
  const audit = {
    table: 'data/golden_triangle_cache.sqlite#market_bars',
    start: CACHE_START, end: CACHE_END, rows: rows.length,
    inputSha256: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
    symbols: {}, switches: [], movementAlertPct: MOVEMENT_ALERT_PCT, outliers: [],
    ohlcExceptions: [], nonTradingBars: [], adjFactors: [],
    firstRecordedTime: null, lastRecordedTime: null,
  };
  const factors = new Set();
  for (const row of rows) {
    const { symbol, date, open, high, low, close, volume, suspended, source, adjType } = row;
    const label = `${symbol} ${date}`;
    assert.ok([open, high, low, close].every((price) => Number.isFinite(price) && price > 0), label);
    assert.ok(Number.isFinite(volume) && volume >= 0 && [0, 1].includes(suspended), label);
    assert.ok(['qfq', 'raw'].includes(adjType), `未知价格口径 ${label}: ${adjType}`);
    assert.equal(row.availableTime, row.eventTime, `日线可见时间与收盘时间不符 ${label}`);
    if (!audit.firstRecordedTime || row.recordedTime < audit.firstRecordedTime) audit.firstRecordedTime = row.recordedTime;
    if (!audit.lastRecordedTime || row.recordedTime > audit.lastRecordedTime) audit.lastRecordedTime = row.recordedTime;
    factors.add(row.adjFactor);

    if (open > high || close > high || low > open || low > close) {
      audit.ohlcExceptions.push({symbol, date, open, high, low, close});
    }
    if (!volume || suspended) audit.nonTradingBars.push({symbol, date, volume, suspended});
    const stats = audit.symbols[symbol] ??= {segments: [], maxAbsOpenGapPct: 0, maxAbsCloseChangePct: 0};
    const segment = stats.segments.at(-1);
    const changed = !segment || source !== segment.source || adjType !== segment.adjType;
    const history = barsBySymbol[symbol];
    const prior = history.at(-1);
    if (prior) {
      assert.ok(date > prior.date, `日期重复或倒序 ${label}`);
      const openGapPct = (open / prior.close - 1) * 100;
      const closeChangePct = (close / prior.close - 1) * 100;
      stats.maxAbsOpenGapPct = Math.max(stats.maxAbsOpenGapPct, Math.abs(openGapPct));
      stats.maxAbsCloseChangePct = Math.max(stats.maxAbsCloseChangePct, Math.abs(closeChangePct));
      const move = { symbol, date, priorDate: prior.date, priorClose: prior.close, open, close, openGapPct, closeChangePct };
      if (changed) audit.switches.push({...move, fromSource: prior.source, fromAdjType: prior.adjType, toSource: source, toAdjType: adjType});
      if (Math.max(Math.abs(openGapPct), Math.abs(closeChangePct)) >= MOVEMENT_ALERT_PCT) audit.outliers.push(move);
    }
    if (changed) stats.segments.push({source, adjType, start: date, end: date, bars: 1});
    else {
      segment.end = date;
      segment.bars++;
    }
    history.push({symbol, date, open, high, low, close, volume, suspended, source, adjType});
  }

  const sessions = barsBySymbol['VOO.US'].map((bar) => bar.date);
  assert.equal(sessions[0], CACHE_START, '缺少指定的预热起日');
  assert.equal(sessions.at(-1), CACHE_END, '缺少指定的样本终日');
  for (const [symbol, bars] of Object.entries(barsBySymbol)) {
    assert.deepEqual(bars.map((bar) => bar.date), sessions, `${symbol} 与 VOO 的交易日期不一致`);
  }
  audit.sessions = sessions.length;
  audit.adjFactors = [...factors].sort((a, b) => a - b);
  return {barsBySymbol, audit};
}

const PERIODS = {
  '2021-2024': ['2021-01-04', '2024-12-31'],
  '2025-2026': ['2025-01-02', '2026-11-25'],
};
const FUNDING = { lumpSum: '一次性', dca: '每月加投' };
const usd = (value) => value.toLocaleString('en-US', { maximumFractionDigits: 0 });
const fixed = (value, digits = 2) => value == null ? '—' : value.toFixed(digits);
const pct = (value) => fixed(value) + '%';
const pp = (value) => (value > 0 ? '+' : '') + fixed(value);
const rounded = (value, digits) => Number(value.toFixed(digits));
const settingKey = (mode, rate, costs) => [mode, rate === 0 ? '0pct' : '4pct', costs + 'x'].join('/');
const defaultSetting = settingKey('lumpSum', 0.04, 1);

function buildStudy(barsBySymbol, audit) {
  const bars = Object.values(barsBySymbol).flat();
  const curves = {};
  const summary = [];
  const mainRuns = {};
  const symbols = Object.fromEntries(Object.entries(barsBySymbol).map(([symbol, history]) => [
    symbol, {
      bars: history.filter(({ date }) => date >= PERIODS['2025-2026'][0] && date <= PERIODS['2025-2026'][1])
        .map(({ date, open, high, low, close, volume, source, adjType }) => ({ date, open, high, low, close, volume, source, adjType })),
      trades: [], otherTradesBySetting: {},
    },
  ]));

  for (const [period, [start, end]] of Object.entries(PERIODS)) {
    const calendar = barsBySymbol['VOO.US'].filter((bar) => bar.date >= start && bar.date <= end).map((bar) => bar.date);
    const panel = { dates: calendar, contributedByMode: {}, series: [] };
    curves[period] = panel;
    mainRuns[period] = {};
    for (const mode of Object.keys(FUNDING)) {
      for (const annualCashRate of [0.04, 0]) {
        for (const costMultiplier of [1, 2]) {
          const setting = settingKey(mode, annualCashRate, costMultiplier);
          const group = [];
          for (const strategy of STRATEGIES) {
            const result = runThreeBucket({ bars, start, end, strategy, mode, annualCashRate, costMultiplier });
            const { curve, trades, summary: metrics } = result;
            assert.deepEqual(curve.map((p) => p.date), calendar);
            assert.ok(Math.abs(curve.at(-1).equity - metrics.endEquity) < 0.01);
            assert.ok(Math.abs(metrics.interest + metrics.realizedPnl - metrics.lockedCashFlow) < 0.01);
            const closed = trades.filter((trade) => trade.side === 'sell');
            assert.ok(Math.abs(closed.reduce((total, trade) => total + trade.realizedPnl, 0) - metrics.realizedPnl) < 0.01);
            const gambleSales = closed.filter(t => t.bucket === 'gamble');
            const gambleExits = Object.fromEntries(['trailing_stop', 'hard_stop', 'gamble_cap_trim'].map(reason => {
              const fills = gambleSales.filter(t => t.reasonCode === reason);
              return [reason, { count: fills.length, pnl: fills.reduce((sum, t) => sum + t.realizedPnl, 0) }];
            }));
            const row = { period, ...metrics, gambleExits,
              peakGambleWeightPct: Math.max(...curve.map(p => 100 * p.marketValues.gamble / p.equity)),
              openPnl: metrics.endEquity - metrics.contributed - metrics.lockedCashFlow };
            group.push(row);
            panel.series.push({
              strategy, mode, annualCashRate, costMultiplier,
              equity: curve.map((p) => rounded(p.equity, 2)),
              unitNav: curve.map((p) => rounded(p.unitNav, 8)),
              lockedCashFlow: curve.map((p) => rounded(p.lockedCashFlow, 2)),
            });
            panel.contributedByMode[mode] ??= curve.map(p => p.contributed);
            assert.deepEqual(curve.map(p => p.contributed), panel.contributedByMode[mode]);
            if (setting === defaultSetting) mainRuns[period][strategy] = result;
            if (period === '2025-2026' && strategy === 'TB_BARBELL') {
              for (const [symbol, chart] of Object.entries(symbols)) {
                const points = trades.filter((t) => t.symbol === symbol);
                if (setting === defaultSetting) chart.trades = points;
                else chart.otherTradesBySetting[setting] = points;
              }
            }
          }
          for (const row of group) {
            row.vsBH100Pp = row.totalReturnPct - group[0].totalReturnPct;
            row.vsBH7030Pp = row.totalReturnPct - group[1].totalReturnPct;
            row.vsBH100Usd = row.endEquity - group[0].endEquity;
            row.vsBH7030Usd = row.endEquity - group[1].endEquity;
            summary.push(row);
          }
        }
      }
    }
  }
  const meta = {
    currency: 'USD', periods: PERIODS, initialCapital: 100000, monthlyContribution: 2000,
    fundingModes: Object.keys(FUNDING), annualCashRates: [0.04, 0], costModel: 'ledger-fees-v1',
    costMultipliers: [1, 2], strategies: STRATEGIES, dataAudit: audit,
    strategyNames: { BH_100: '全仓死拿', BH_70_30: '七成股票死拿',
      TB_CORE: '蓝筹三桶', TB_BARBELL: '含赌博小仓的杠铃三桶' },
    caseStrategy: 'TB_BARBELL', defaultTradeSetting: defaultSetting,
    priceBasis: '按本地日线的标记价格成交和估值。VOO、GOOGL、KO 存在 qfq/raw 切换，raw 段未单列股息。完整切换日期和价格跳幅在 dataAudit.switches。',
    assumptions: {
      interest: '收盘时所有闲置美元按 annualCashRate / 252 日复利，4% 为固定情景利率',
      signalTiming: '截至上一收盘，按近 60 个有效收盘最高值计算回调，次开盘整数股成交',
      contributions: '每月第一个交易日开盘前注资，含首月。TB 每次分配底仓 1000、弹药 600、机动 400 美元',
      gambleCap: '买入总市值上限 10%，单票 5%。收盘被动超限触发次开盘纠偏。',
    },
    fields: {
      totalReturnPct: '期末权益 / 累计投入 − 1，以百分数表示', xirrPct: '按每笔入金日期和期末权益求资金加权年化收益（%）',
      unitNav: '剔除外部入金的单位净值，建仓前为 1', maxDrawdownPct: '单位净值从历史最高点的最大跌幅，正数（%）',
      lockedCashFlow: '累计利息 + 已卖出仓位扣费后的累计已实现净盈亏（美元），可为负，可留在账户继续使用',
      openPnl: '期末未平仓股票按收盘价计算的盈亏（美元，含买入费用）',
      vsBH100Pp: '同一情景较 BH_100 的投入收益率差（百分点）', vsBH7030Pp: '同一情景较 BH_70_30 的投入收益率差（百分点）',
      curves: 'curves[period].dates 为共同的交易日横轴，series 中三个等长数组按相同下标取值，contributedByMode 为累计投入',
      symbols: 'bars 与 trades 直接渲染；trades 默认 lumpSum/4pct/1x，其他七组 TB_BARBELL 成交放在 otherTradesBySetting，以 mode/利率/成本 为键',
      trade: 'price 含方向性滑点，amount 是成交毛额，fee 是显式佣金，realizedPnl 为该笔卖出净盈亏；买卖日期均为开盘执行日',
    },
  };
  return { visual: { meta, summary, curves, symbols }, mainRuns };
}

function markdownTable(headings, rows) {
  return [
    '| ' + headings.join(' | ') + ' |',
    '| ' + headings.map(() => '---').join(' | ') + ' |',
    ...rows.map((row) => '| ' + row.join(' | ') + ' |'),
  ].join('\n');
}

function tradeExamples(run, barsBySymbol) {
  const historyFor = (t) => barsBySymbol[t.symbol];
  const nextCloses = (t) => historyFor(t).filter((bar) => bar.date > t.date).slice(0, 20).map((bar) => bar.close);
  const sales = run.trades.filter((t) => t.side === 'sell');
  const swings = sales.filter((t) => t.bucket === 'swing' && t.reasonCode === 'trailing_stop');
  const complete = swings.filter((t) => nextCloses(t).length === 20);
  const revisitedCost = complete.filter((t) => Math.min(...nextCloses(t)) <= t.averageCost);
  const higher = complete.filter((t) => nextCloses(t).at(-1) > t.price);
  const gambles = sales.filter((t) => t.bucket === 'gamble');
  const winner = gambles.filter((t) => t.reasonCode === 'trailing_stop' && t.realizedPnl > 0)
    .sort((a,b) => b.realizedPnl - a.realizedPnl)[0];
  const stopped = gambles.filter((t) => t.reasonCode === 'hard_stop' && t.realizedPnl < 0)
    .sort((a,b) => a.realizedPnl - b.realizedPnl)[0];
  const examples = [
    [revisitedCost[0] ?? complete[0] ?? swings[0], '蓝筹从高点回落'],
    [winner, '赌博仓获利最多的一笔移动止盈'],
    [stopped, '赌博仓损失最多的一笔硬止损'],
  ];
  const lines = [];
  for (const [sale, label] of examples) {
    if (!sale) { lines.push('样本中未出现「' + label + '」的已完成交易。'); continue; }
    const buys = run.trades.filter((t) => t.side === 'buy' && t.bucket === sale.bucket && t.symbol === sale.symbol &&
      t.date >= sale.entryDate && t.date <= sale.signalDate);
    const trims = sales.filter(t => t.bucket === sale.bucket && t.symbol === sale.symbol && t.reasonCode === 'gamble_cap_trim' &&
      t.date >= sale.entryDate && t.date < sale.date);
    const trimmedShares = trims.reduce((sum, t) => sum + t.shares, 0);
    const trimNote = trims.length ? '此前因仓位超限分次减持 ' + trimmedShares + ' 股，实现净盈亏 $' +
      usd(trims.reduce((sum, t) => sum + t.realizedPnl, 0)) + '。' : '';
    const history = historyFor(sale);
    const close = (date) => history.find((bar) => bar.date === date).close;
    const peakDecline = (1 - close(sale.signalDate) / sale.peakClose) * 100;
    const activation = sale.activationDate
      ? sale.activationDate + ' 收盘到 $' + fixed(close(sale.activationDate)) + '，激活移动止盈。'
      : '';
    const signal = sale.reasonCode === 'hard_stop'
      ? sale.signalDate + ' 收盘 $' + fixed(close(sale.signalDate)) + '，相对含费成本亏 ' + pct((1 - close(sale.signalDate) / sale.averageCost) * 100) + '，触发止损。'
      : '持仓最高收盘为 $' + fixed(sale.peakClose) + '，' + sale.signalDate + ' 收于 $' + fixed(close(sale.signalDate)) + '，已从高点回落 ' + pct(peakDecline) + '。';
    const futureBars = history.filter(b => b.date > sale.date).slice(0, 20);
    const future = futureBars.map(b => b.close);
    const saleBasis = history.find(b => b.date === sale.date).adjType;
    const priceSwitch = futureBars.find(b => b.adjType !== saleBasis);
    const after = sale.bucket === 'swing' && future.length
      ? '卖出后 ' + future.length + ' 个交易日，最低收盘 $' + fixed(Math.min(...future)) + '，最后一个收盘 $' + fixed(future.at(-1)) + '。'
      : '';
    lines.push('**' + label + ' · ' + sale.symbol + '。** ' +
      buys.map((b) => b.date + ' 以 $' + fixed(b.price) + ' 买入 ' + b.shares + ' 股').join('，') +
      '。' + trimNote + '这笔卖出对应的含费均价 $' + fixed(sale.averageCost) + '。' + activation + signal +
      sale.date + ' 次日开盘含滑点成交 $' + fixed(sale.price) + '，卖 ' + sale.shares + ' 股，扣除双边费用后' +
      (sale.realizedPnl >= 0 ? '赚' : '亏') + ' $' + usd(Math.abs(sale.realizedPnl)) +
      '（' + pp(sale.realizedPnl / (sale.averageCost * sale.shares) * 100) + '%）。' + after +
      (after && priceSwitch ? '这段卖后比较跨过 ' + priceSwitch.date + ' 的价格口径切换。' : ''));
  }
  lines.push('案例均取近期 TB_BARBELL、一次性投入、4% 利息和标准成本的模拟账本。蓝筹例优先取最早一笔卖出后 20 天内又收回成本附近或以下的交易。赌博仓按单笔卖出净盈亏选两端，期间按仓位上限小幅减持的利润另计。' +
    '共有 ' + complete.length + ' 笔蓝筹止盈有完整的后续 20 日可看，其中 ' + revisitedCost.length + ' 笔至少一次跌回成本，' + higher.length + ' 笔在第 20 日已经高过卖价。后续价格只用来复盘。');
  return lines;
}

function auditNotes(audit, mainRuns) {
  const table = Object.entries(audit.symbols).map(([symbol, stats]) => [
    symbol, stats.segments.map((s) => s.start + ' 至 ' + s.end + ' ' + s.source + '/' + s.adjType + '（' + s.bars + '）').join(' → '),
  ]);
  const switches = audit.switches.filter(s => s.fromAdjType !== s.toAdjType);
  const maxMove = audit.outliers.toSorted((a,b) => Math.max(Math.abs(b.openGapPct), Math.abs(b.closeChangePct)) -
    Math.max(Math.abs(a.openGapPct), Math.abs(a.closeChangePct)))[0];
  const notes = [
    '行情只取本地 market_bars 的 US / 1d，一次只读查询包含 WAL 中已提交的数据。' + audit.sessions +
      ' 个日期八只全部对齐，共 ' + usd(audit.rows) + ' 根日线。2020 年用于预热。查询行指纹 SHA-256 为 ' + audit.inputSha256 + '。',
    markdownTable(['标的','数据来源 / 价格口径（根数）'], table),
    '有三处前复权切原始价。下表“跳空”比较新开盘和上日收盘，“全天变化”比较两天收盘。库内复权因子只有 ' +
      audit.adjFactors.join('、') + '，没有同日双口径重叠或可用分红流水。原价保留，不用猜测的比例抹平跳空。',
    markdownTable(['标的','切换日','跳空','全天变化'], switches.map(s => [s.symbol,s.date,pp(s.openGapPct)+'%',pp(s.closeChangePct)+'%'])),
    '切换价差会传入 60 日回调、入场排序和净值。raw 段的现金分红未单独入账，受影响的标的和持仓天数随策略而变。相差零点几个百分点的名次尤其容易受口径影响。前复权段已经包含供应商的复权处理，整股是按该口径取整。这里得到的是本地价格序列的模拟收益，无法还原每笔历史券商成交和税后分红。缓存有事后回补，信号只看前一收盘，但没有每一天当时可见的原始数据版本。',
    'BRK.B 的 raw 贯穿样本，逐日检查未见拆股量级的断点。B 股曾在 2010 年 1 月进行 50 拆 1，早于本次回测。[伯克希尔公告](https://www.berkshirehathaway.com/news/jan2010.pdf)',
  ];
  if (maxMove) {
    const window = Object.keys(PERIODS).find(k => maxMove.date >= PERIODS[k][0] && maxMove.date <= PERIODS[k][1]);
    const held = window && mainRuns[window].TB_BARBELL.trades.filter(t => t.symbol === maxMove.symbol && t.date < maxMove.date)
      .reduce((n, t) => n + (t.side === 'buy' ? t.shares : -t.shares), 0);
    notes.push('全样本有 ' + audit.outliers.length + ' 根的隔夜或收盘变动绝对值达到 ' + audit.movementAlertPct +
      '%。最大一根是 ' + maxMove.symbol + ' ' + maxMove.date + '，跳空 ' + pp(maxMove.openGapPct) + '%、收盘变动 ' + pp(maxMove.closeChangePct) +
      '%。' + (window ? '一次性投入、4% 标准成本的杠铃账户前一日收盘持有该票 ' + held + ' 股。' : '') +
      '保留行情原值，未用其他报价源确认该跳幅。全部逐日告警见 JSON 的 meta.dataAudit.outliers。');
  }
  for (const b of audit.ohlcExceptions) {
    const count = Object.values(mainRuns).flatMap(runs => Object.values(runs)).flatMap(run => run.trades)
      .filter(t => t.date === b.date && t.symbol === b.symbol).length;
    notes.push(b.date + ' ' + b.symbol + ' 缓存开盘 $' + fixed(b.open) + '、最高 $' + fixed(b.high) +
      '、最低 $' + fixed(b.low) + '、收盘 $' + fixed(b.close) + '，开盘超出日内范围。两段一次性 4% 标准成本账本在这根开盘共成交 ' +
      count + ' 笔。信号使用收盘，原始行情保留供复核。');
  }
  if (audit.nonTradingBars.length) notes.push('零量或停牌标记共 ' + audit.nonTradingBars.length + ' 根，日期为 ' +
    audit.nonTradingBars.map(b => b.date + ' ' + b.symbol).join('、') + '，均早于首个回测窗口的 60 日预热。');
  return notes;
}


function drawdownInYear(curve, year) {
  const before = curve.filter(p => p.date < year + '-01-01').at(-1).unitNav;
  const yearPoints = curve.filter(p => p.date.startsWith(year));
  let peak = before, drawdown = 0;
  for (const { unitNav } of yearPoints) {
    peak = Math.max(peak, unitNav);
    drawdown = Math.max(drawdown, 1 - unitNav / peak);
  }
  return [pct((yearPoints.at(-1).unitNav / before - 1) * 100), pct(drawdown * 100)];
}

function buildReport(visual, mainRuns, barsBySymbol) {
  const normal = visual.summary.filter(r => r.costMultiplier === 1);
  const primary = normal.filter(r => r.mode === 'lumpSum' && r.annualCashRate === 0.04);
  const sections = ['# 三桶实证｜卖出后落袋多少，账户最后还剩多少',
    '从 $100,000 出发，先看一次性投入、闲钱按 4% 计息的结果。蓝筹三桶（TB_CORE）用 35% 买 VOO、15% 买四蓝筹做长期底仓，20% 等蓝筹波段，30% 现金吃息。杠铃（TB_BARBELL）把机动仓拆成 10% 蓝筹波段和 10% 赌博小仓。四蓝筹是 GOOGL、KO、AAPL、BRK.B。四个方案都按同一开盘成交和费用规则计算。'];
  const pick = (period, id) => primary.find(r => r.period === period && r.strategy === id);
  for (const period of Object.keys(PERIODS)) {
    const core = pick(period, 'TB_CORE'), barbell = pick(period, 'TB_BARBELL'), bh = pick(period, 'BH_70_30');
    const diff = (row, field) => (row[field] >= 0 ? '领先 ' : '落后 ') + fixed(Math.abs(row[field])) + ' 个百分点';
    sections.push('**' + period.replace('-', '–') + '。** 蓝筹三桶期末 $' + usd(core.endEquity) + '，较七成股票基准' + diff(core, 'vsBH7030Pp') +
      '。杠铃期末 $' + usd(barbell.endEquity) + '，较七成股票基准' + diff(barbell, 'vsBH7030Pp') + '。对比全仓死拿，两者分别' +
      diff(core,'vsBH100Pp') + '、' + diff(barbell,'vsBH100Pp') + '。七成股票基准最大回撤 ' + pct(bh.maxDrawdownPct) +
      '，蓝筹三桶 ' + pct(core.maxDrawdownPct) + '，杠铃 ' + pct(barbell.maxDrawdownPct) + '。');
  }
  const recent = normal.filter(r => r.period === '2025-2026');
  const wage = recent.filter(r => r.mode === 'dca' && r.annualCashRate === 0.04);
  const wageCore = wage.find(r => r.strategy === 'TB_CORE'), wageBarbell = wage.find(r => r.strategy === 'TB_BARBELL');
  sections.push('**如果每月还有 $2,000 工资可投。** 近期按 4% 计息，蓝筹三桶期末与满仓只差 $' +
    usd(Math.abs(wageCore.vsBH100Usd)) + '，最大回撤 ' + pct(wageCore.maxDrawdownPct) + '。杠铃期末比蓝筹三桶多 $' +
    usd(wageBarbell.endEquity - wageCore.endEquity) + '，期间要多承受 ' + fixed(wageBarbell.maxDrawdownPct - wageCore.maxDrawdownPct) +
    ' 个百分点的最大回撤。');
  const zeroCash = recent.filter(r => r.mode === 'lumpSum' && r.annualCashRate === 0 && r.strategy.startsWith('TB_'));
  sections.push('**利息会改变胜负。** 近期一次性投入，把现金利率降到 0%，蓝筹三桶和杠铃相对满仓的收益差分别变为 ' +
    zeroCash.map(r => pp(r.vsBH100Pp)).join('、') + ' 个百分点。对比七成股票基准，两套策略在两个区间、两种入金方式的零息对照中仍全部领先。');
  sections.push('## 收益、回撤和两条基准',
    '金额为美元。投入收益＝期末账户价值除以全部投入再减 1。倍数直接表示每投入 $1 到期变成多少。“资金年化”按每笔钱实际投入多久计算（XIRR）。最大回撤和卡玛按剔除入金影响的单位净值计算。表末两列为同一资金、利率和成本条件下的投入收益差，单位为百分点。',
    '“落袋”把已经收到的利息和已卖股票的净盈亏加在一起，止损会让累计落袋倒退。卖出收回的本金没有算进去。这笔钱仍在账户里，可再次买入。期末净值已经包含它，不能再加一遍。');
  for (const [period,[start,end]] of Object.entries(PERIODS)) {
    sections.push('### ' + (period === '2021-2024' ? '含 2022 熊市的四年' : '近期上涨行情') + ' · ' + start + ' 至 ' + end);
    for (const mode of Object.keys(FUNDING)) {
      const group = normal.filter(r => r.period === period && r.mode === mode);
      sections.push('**' + FUNDING[mode] + '｜累计投入 $' + usd(group[0].contributed) + '。**');
      sections.push(markdownTable(['利率','方案','期末 $','投入收益 / 倍数','资金年化','最大回撤','卡玛','落袋 $','距满仓','距七成'],
        group.map(r => [pct(r.annualCashRate * 100),r.strategy,usd(r.endEquity),pct(r.totalReturnPct) + ' / ' + fixed(r.investedMultiple,3) + '×',
          pct(r.xirrPct),pct(r.maxDrawdownPct),fixed(r.calmar),usd(r.lockedCashFlow),pp(r.vsBH100Pp),pp(r.vsBH7030Pp)])));
    }
  }

  sections.push('## 钱从哪里来',
    '以下回到一次性投入、4% 计息。横看每行，利息、已卖净盈亏、未卖浮盈亏三项之和，等于期末超过 $100,000 的金额（显示取整）。仓位是按每日收盘统计的平均股票市值占比。');
  sections.push(markdownTable(['样本','方案','平均股票仓位','利息 $','已卖净盈亏 $','未卖浮盈亏 $','合计落袋 $'],
    primary.map(r => [r.period,r.strategy,pct(r.averageExposurePct),usd(r.interest),usd(r.realizedPnl),usd(r.openPnl),usd(r.lockedCashFlow)])));
  for (const period of Object.keys(PERIODS)) {
    const ref = pick(period,'BH_70_30');
    const sentences = ['TB_CORE','TB_BARBELL'].map(id => {
      const r = pick(period,id);
      const cashGain = r.lockedCashFlow - ref.lockedCashFlow;
      const openGap = r.openPnl - ref.openPnl;
      return id + ' 比七成死拿' + (cashGain >= 0 ? '多落袋' : '少落袋') + ' $' + usd(Math.abs(cashGain)) +
        '，未卖股票的账面盈亏' + (openGap >= 0 ? '高' : '低') + ' $' + usd(Math.abs(openGap)) +
        '，相抵后期末' + (r.vsBH7030Usd >= 0 ? '多' : '少') + ' $' + usd(Math.abs(r.vsBH7030Usd)) + '。';
    });
    sections.push('**' + period + '。** ' + sentences.join(''));
  }
  const pairs = normal.filter(r => r.strategy === 'TB_BARBELL' && r.annualCashRate === 0.04);
  sections.push('把利率调为零，杠铃的期末价值分别变化如下（0% 减 4%）。' + pairs.map(r => {
    const zero = normal.find(z => z.period === r.period && z.mode === r.mode && z.strategy === r.strategy && z.annualCashRate === 0);
    return r.period + ' ' + FUNDING[r.mode] + ' ' + (zero.endEquity >= r.endEquity ? '+' : '−') + '$' + usd(Math.abs(zero.endEquity - r.endEquity));
  }).join('，') + '。利率也会改变以后能买的整股数量，差额可能高于或低于直接收到的利息。');
  sections.push('### 赌博仓赚了多少，又吐回多少',
    '下面只计 TB_BARBELL 里的 NVDA、TSLA、SMH，利率 4%、标准成本。三类卖单的盈亏相加，就是赌博仓已实现净额。最后一列给出涨跌后实际见过的最高收盘占比，可和买入时的 10% 限额对照。',
    markdownTable(['样本','入金','移动止盈 $','硬止损 $','超限减持 $','已实现合计 $','最高收盘占比'],
      pairs.map(r => {
        const exits = r.gambleExits;
        const describe = x => usd(x.pnl) + '（' + x.count + ' 笔）';
        return [r.period,FUNDING[r.mode],describe(exits.trailing_stop),describe(exits.hard_stop),describe(exits.gamble_cap_trim),
          usd(Object.values(exits).reduce((sum, x) => sum + x.pnl, 0)),pct(r.peakGambleWeightPct)];
      })));
  sections.push('### 单独看 2022 年',
    '这些账户都自 2021 年初持续运行。年度收益从 2021 年最后一次收盘算起，年内最大回撤也把该收盘作为起始高点。',
    markdownTable(['一次性、4% 利息','2022 年收益','2022 年内最大回撤'], STRATEGIES.map(id => [id,...drawdownInYear(mainRuns['2021-2024'][id].curve,'2022')])));
  sections.push('## 三笔真实行情上的模拟成交', ...tradeExamples(mainRuns['2025-2026'].TB_BARBELL, barsBySymbol));
  sections.push('## 双倍交易成本',
    '佣金和滑点同时翻倍，每边由 0.02% 佣金加 0.10% 滑点升至 0.04% 加 0.20%，所有信号和取整重新运行。各格为双倍成本下的投入收益（括号为相对标准成本的百分点变化）。完整风险和现金流指标也保存在 JSON 的 summary。');
  const stressRows = [];
  for (const period of Object.keys(PERIODS)) for (const mode of Object.keys(FUNDING)) for (const rate of [0.04,0]) {
    const same = row => row.period === period && row.mode === mode && row.annualCashRate === rate;
    const stress = visual.summary.filter(r => same(r) && r.costMultiplier === 2);
    stressRows.push([period,FUNDING[mode],pct(rate*100),...stress.map(r => {
      const base = normal.find(n => same(n) && n.strategy === r.strategy);
      return pct(r.totalReturnPct) + '（' + pp(r.totalReturnPct - base.totalReturnPct) + '）';
    })]);
  }
  sections.push(markdownTable(['样本','入金','利率',...STRATEGIES], stressRows));
  sections.push('双倍成本也会改变含费均价、可买股数、触发止盈的日期和后来能抓到的交易。个别行收益反而增加，表示这段具体的交易顺序对成本敏感。');
  sections.push('## 规则怎样变成订单', ...methodology(), '## 行情口径与限制', ...auditNotes(visual.meta.dataAudit, mainRuns),
    '两段样本分别以新账户开始，不跨段继承本金或持仓。标的、阈值和权重按事先指定规则运行。这组股票是今天选定的，两个区间也只代表两段行情。现金按固定情景计息，未扣税、基金管理费或换汇成本。尚未平仓的股票按最后收盘估值。',
    '在项目根目录运行 \u0060node scripts/run-three-bucket-research.mjs\u0060 可重建本报告和 [看板数据](three-bucket-visual.json)。策略实现见 [三桶引擎](../scripts/three-bucket-engine.mjs)，费用见 [ledger-fees-v1](../app/market/portfolio/rules.mjs)。');
  return sections.join('\n\n') + '\n';
}


function methodology() {
  return [
    '1. **长期持有。** BH_100 把所有投入按 VOO 70%、四蓝筹各 7.5% 买入。BH_70_30 把每笔投入的 70% 按同样股票比例买入，其余现金一直吃息。股票涨跌以后任其漂移。两种三桶方案首日各用 35% 买 VOO、3.75% 买每只蓝筹。底仓没有卖单。',
    '2. **每月入金。** 含首月，在当月首个交易日开盘前注入 $2,000。三桶把 $1,000 买进前一收盘比各自 60 日最高收盘跌得最多的核心股，$600 进入弹药池，$400 进机动池（杠铃各 $200）。各票买不起一股的底仓余钱留存，到下次给该票分配时合用。四年加投 48 次，共投入 $196,000。近期加投 23 次，共投入 $146,000。',
    '3. **蓝筹波段。** 距最近 60 次有效收盘的最高值跌满 6% 首买，之后收盘站上首笔含滑点成交价、距高点仍跌至少 3% 时二买。每笔最多用账户权益的 4%，同票波段买后市值上限 8%，合计买入上限为 20% 或 10%。同日多只达标先买回调最深的，同值按题中代码顺序。整组同票的收盘浮盈严格超过含费均价的 10% 后启动跟踪。从持仓最高收盘回落至少 5%、且仍高于含费成本 3%，次开盘卖出。每笔单独监控 12% 硬止损。同一桶同一标的卖出当天不回补。',
    '4. **危机弹药。** VOO 距 60 日最高收盘跌满 12% 时，最多动用当时弹药池现金的一半，同时不超过账户净值的 15%。每次只持有一笔。浮盈达到 10% 后跟踪，回撤 5% 且仍高于含费成本 3% 时卖出，所得回到同一现金池。依题意，这笔仓位没有另设硬止损。',
    '5. **赌博小仓。** NVDA、TSLA、SMH 距 60 日最高收盘跌满 10%，且最近五个交易日内至少有一天收盘高于当日开盘或前一日收盘。按扣摩擦后的买入时账户权益，三只合计最多 10%、每只最多 5%。收盘浮盈达到 15% 激活，从持仓最高收盘跌满 7% 时卖出。若浮亏达到 12% 就止损。价格上涨会让市值被动超限，收盘发现后次日开盘优先减超限单票，再处理组合超限，开盘跳空和日内波动仍会造成短时越线。',
    '6. **执行、现金和落袋。** 只有建仓及固定比例入金由日历决定。其他信号截至前一交易日收盘，次日以开盘价加买入滑点或减卖出滑点成交整股。开盘只用于成交、估值和控制数量。所有子账户收盘时的闲置美元每天复利一次，日息为 4% / 252 或零。4% 是情景假设。未使用 moomoo 或 SGOV 的历史收益序列。已卖净盈亏按卖出净到账减该批股票买入含费成本计算，覆盖蓝筹、赌博仓（含超限减仓）和危机仓。',
    '7. **回撤和资金加权。** 每次入金按交易前开盘时旧持仓加旧现金的价值折算份额，收盘账户权益除以总份额得到单位净值。单位净值从 1 开始，最大回撤按历次收盘距此前最高点的跌幅计算。卡玛＝单位净值按实际日数 / 365 年化的收益率 ÷ 最大回撤。XIRR 用实际入金日期和期末权益、按 365 天折年求解。',
  ];
}

export function runThreeBucketResearch() {
  const { barsBySymbol, audit } = loadThreeBucketData();
  const { visual, mainRuns } = buildStudy(barsBySymbol, audit);
  const report = buildReport(visual, mainRuns, barsBySymbol);
  const output = name => fileURLToPath(new URL('../research/three-bucket-' + name, import.meta.url));
  writeFileSync(output('results.md'), report);
  writeFileSync(output('visual.json'), JSON.stringify(visual) + '\n');
  return visual;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const result = runThreeBucketResearch();
  console.log('已生成三桶报告与看板数据，共 ' + result.summary.length + ' 个情景，' +
    Object.values(result.curves).map(panel => panel.dates.length).join(' / ') + ' 个交易日。');
}


