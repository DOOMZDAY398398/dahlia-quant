import fs from 'node:fs';
import path from 'node:path';
import {exchangeSession} from '../app/market/exchange-sessions.mjs';
import {createGlobalBook, loadUsdCnyRates, ratesForSession, sessionTimes} from './all-weather-execution.mjs';
import { CSOP_USD_MMF_RATES } from './three-bucket-engine.mjs';

export const ALL_WEATHER_NAMES = Object.freeze({
  'SPY.US': '标普500 ETF',
  'VOO.US': '标普500 (VOO)',
  'QQQ.US': '纳指100 ETF',
  'GLD.US': '黄金 ETF (美)',
  'IAU.US': '黄金 ETF (IAU)',
  'IEF.US': '7-10年美债 ETF',
  'TLT.US': '20年美债 ETF',
  'SHY.US': '1-3年短债 ETF',
  'IWM.US': '罗素2000 小盘',
  '510300.SH': '沪深300 ETF',
  '510880.SH': '上证红利 ETF',
  '512890.SH': '红利低波 ETF',
  '518880.SH': '黄金 ETF (沪)',
  '511010.SH': '5年国债 ETF',
  'CASH_USD': '美元货基 / 短债',
  'CASH_CNY': '国债 / 货基避险',
});

// 美国财政部官方 3 个月短债历年年化收益率（2001–2019）叠加南方美元货基历年利率（2020–2026），保证闲置现金计息与动态夏普无风险基准同源一致
export const US_CASH_RATE_SCHEDULE = Object.freeze({
  2001: 0.0348, 2002: 0.0164, 2003: 0.0103, 2004: 0.0139, 2005: 0.0323,
  2006: 0.0493, 2007: 0.0457, 2008: 0.0144, 2009: 0.0015, 2010: 0.0015,
  2011: 0.0005, 2012: 0.0009, 2013: 0.0006, 2014: 0.0003, 2015: 0.0005,
  2016: 0.0032, 2017: 0.0094, 2018: 0.0196, 2019: 0.0211,
  ...CSOP_USD_MMF_RATES,
});

export const ALL_WEATHER_STRATEGIES = Object.freeze({
  AW_US_TREND: {
    id: 'AW_US_TREND',
    name: '美股全天候 + MA200趋势保护',
    shortName: '美股全天候',
    market: 'US',
    currency: 'USD',
    badge: '多资产趋势保护',
    desc: 'SPY / QQQ / GLD / TLT（全含息前复权）按60日倒数波动率配权；月度调仓时对跌破200日均线的资产转入美元短债/货基。',
    symbols: ['SPY.US', 'QQQ.US', 'GLD.US', 'TLT.US'],
    benchmarkSymbol: 'SPY.US',
    benchmarkLabel: 'SPY 含息持有',
    mode: 'risk_parity_trend',
    volLookback: 60,
    maPeriod: 200,
    rebalanceEvery: 21,
    maxSingleWeight: 0.45,
    safeAsset: 'CASH_USD',
    rfAnnual: 0.03,
    useDynamicRf: true,
  },
  MOM_US_12_1: {
    id: 'MOM_US_12_1',
    name: '跨资产 12-1 慢动量 Top2',
    shortName: '12-1慢动量',
    market: 'US',
    currency: 'USD',
    badge: '进取高卡玛',
    desc: '经典 Jegadeesh-Titman 12-1 动量（剔除近21日防短期反转），在标普/纳指/黄金/中债(IEF)/长债(TLT)中月度精选前2名并按波动率倒数加权；弱于同期短债利率则切回货基避险。',
    symbols: ['SPY.US', 'QQQ.US', 'GLD.US', 'IEF.US', 'TLT.US'],
    benchmarkSymbol: 'SPY.US',
    benchmarkLabel: 'SPY 含息持有',
    mode: 'momentum_12_1',
    volLookback: 60,
    maPeriod: 200,
    rebalanceEvery: 21,
    topK: 2,
    invVolWeight: true,
    safeAsset: 'CASH_USD',
    rfAnnual: 0.03,
    useDynamicRf: true,
  },
  AW_CN_TREND: {
    id: 'AW_CN_TREND',
    name: 'A股全天候 + MA120趋势保护',
    shortName: 'A股全天候',
    market: 'CN',
    currency: 'CNY',
    badge: 'A股多资产趋势保护',
    desc: '沪深300 / 红利低波 / 黄金 / 国债 按60日倒数波动率配权（常态国债上限50%）；月度调仓时将跌破120日均线的权益或黄金转入国债避险。',
    symbols: ['510300.SH', '512890.SH', '518880.SH', '511010.SH'],
    proxyBefore: { '512890.SH': '510880.SH' },
    benchmarkSymbol: '510300.SH',
    benchmarkLabel: '沪深300 含息持有',
    mode: 'risk_parity_trend',
    volLookback: 60,
    maPeriod: 120,
    rebalanceEvery: 20,
    baseBondCap: 0.50,
    safeAsset: '511010.SH',
    rfAnnual: 0.02,
    useDynamicRf: false,
  },
  AW_GLOBAL_TREND: {
    id: 'AW_GLOBAL_TREND',
    name: '跨市场全球全天候 + MA150保护',
    shortName: '全球全天候',
    market: 'GLOBAL',
    currency: 'CNY',
    badge: '中美股+红利+金+债',
    desc: '横跨美股长牛（VOO/QQQ，含息前复权）、A股红利低波（512890）、黄金（518880）与国债（511010），常态国债上限40%保持进攻性，定期调仓时对跌破150日线的资产转债防守。以人民币估值，信号基于本地价格；分币种现金按市场时序成交，美股卖款依时期按本地 T+3/T+2/T+1 交收，A 股卖款保守按本地 T+1 使用。美元兑换采用预先提交的下一可用 ECB 定盘价估算、单向换汇摩擦 5bp。',
    symbols: ['VOO.US', 'QQQ.US', '512890.SH', '518880.SH', '511010.SH'],
    proxyBefore: { '512890.SH': '510880.SH' },
    benchmarkSymbol: 'VOO.US',
    benchmarkLabel: 'VOO 含息持有（折算人民币）',
    mode: 'risk_parity_trend',
    volLookback: 60,
    maPeriod: 150,
    rebalanceEvery: 20,
    baseBondCap: 0.40,
    safeAsset: '511010.SH',
    rfAnnual: 0.025,
    useDynamicRf: false,
  },
});

export const ALL_WEATHER_REQUIRED_SYMBOLS = Object.freeze([
  ...new Set(Object.values(ALL_WEATHER_STRATEGIES).flatMap((s) => [...s.symbols, ...Object.values(s.proxyBefore || {})])),
]);

// 文件可能缺失或损坏；只接受有限、合理的小数年化利率（含 YYYY 年度或 YYYY-MM 月度已完成观测）。
export function loadUsCashRateSchedule(root = process.cwd()) {
  try {
    const macro = JSON.parse(fs.readFileSync(path.join(root, 'data/macro_rates.json'), 'utf8'));
    const annual = Object.entries(macro.usTbillAnnual || {}).filter(([y, r]) => /^20\d{2}$/.test(y) && Number.isFinite(r) && r > -1 && r < 1);
    const monthly = Object.entries(macro.usTbillMonthly || {}).filter(([ym, r]) => /^20\d{2}-(0[1-9]|1[0-2])$/.test(ym) && Number.isFinite(r) && r > -1 && r < 1);
    if (annual.length || monthly.length) {
      return { ...US_CASH_RATE_SCHEDULE, ...Object.fromEntries(annual), ...Object.fromEntries(monthly), ...CSOP_USD_MMF_RATES };
    }
  } catch { /* 离线回退 */ }
  return { ...US_CASH_RATE_SCHEDULE };
}

// 同日代理收盘作为比例锚点，接缝收益保持代理收益；没有同日数据时平接前一收盘。
// 缩放常数不影响前段收益或趋势信号；早期交易只使用当时可获得的价格。
export function spliceProxySeries(primaryBars = [], proxyBars = []) {
  const valid = b => String(b.date || b.event_time || '').slice(0, 10) && Number(b.open) > 0 && Number(b.close) > 0 && !b.suspended;
  const date = b => String(b.date || b.event_time || '').slice(0, 10);
  const primary = primaryBars.filter(valid).slice().sort((a, b) => date(a).localeCompare(date(b)));
  const proxy = proxyBars.filter(valid).slice().sort((a, b) => date(a).localeCompare(date(b)));
  if (!primary.length) return primary;
  const first = date(primary[0]);
  const before = proxy.filter(b => date(b) < first);
  if (!before.length) return primary;
  const anchor = proxy.find(b => date(b) === first) || before.at(-1);
  const factor = Number(primary[0].close) / Number(anchor.close);
  const prefix = before.map(b => {
    const copy = { ...b, proxy: true };
    for (const k of ['open', 'high', 'low', 'close']) if (Number(b[k]) > 0) copy[k] = Number(b[k]) * factor;
    return copy;
  });
  return [...prefix, ...primary];
}

// 经 2006–2026（美国财政部官方每日国债收益率曲线 + 真实美股/黄金）与 2014–2026（东财 fqt=2 后复权 A 股 ETF）实证的跨周期压力测试基准
export const LONG_HORIZON_STRESS_BENCHMARKS = Object.freeze({
  us21y: {
    span: '2006-01 ~ 2026-11（20.9年 · 含5轮危机 · 真实美国3M国债利率）',
    caveat: '归档研究使用 SPY、QQQ、黄金、合成 10 年与 20 年美债。股票分红按固定年率模拟，债券收益按美国财政部曲线估算。U4 使用五种资产，U5 给每个入选标的分配 50% 仓位。',
    rows: [
      { id: 'SPY_BH', label: 'SPY 买入持有', cagr: '10.54%', mdd: '-55.5%', sharpe: '0.52', ci95: '[0.07, 0.98]', calmar: '0.19', gfc08: '-47.2%', goldBear11_15: '+80.9%', crash20_23: '+56.2%', recent24_26: '+62.4%' },
      { id: 'BAL_60_40', label: '经典 60/40（SPY+10Y债）', cagr: '7.74%', mdd: '-32.7%', sharpe: '0.58', ci95: '[0.12, 1.04]', calmar: '0.24', gfc08: '-24.8%', goldBear11_15: '+49.1%', crash20_23: '+28.8%', recent24_26: '+36.7%' },
      { id: 'DIP_ONLY', label: '纯空仓等-8%回调（无底仓）', cagr: '5.98%', mdd: '-37.6%', sharpe: '0.41', ci95: '[-0.03, 0.86]', calmar: '0.16', gfc08: '-27.2%', goldBear11_15: '+24.6%', crash20_23: '+40.4%', recent24_26: '+26.3%' },
      { id: 'AW_BASE', label: '经典全天候风险平价', cagr: '7.36%', mdd: '-22.3%', sharpe: '0.76', ci95: '[0.27, 1.24]', calmar: '0.33', gfc08: '+4.8%', goldBear11_15: '+21.3%', crash20_23: '+14.8%', recent24_26: '+29.3%' },
      { id: 'HIST_U4', label: 'U4 五资产全天候 MA200', cagr: '6.30%', mdd: '-9.4%', sharpe: '0.74', ci95: '[0.25, 1.22]', calmar: '0.67', gfc08: '+14.0%', goldBear11_15: '+12.8%', crash20_23: '+17.6%', recent24_26: '+27.6%' },
      { id: 'HIST_U5', label: 'U5 五资产 12-1 动量 Top 2（等额）', cagr: '10.50%', mdd: '-21.5%', sharpe: '0.62', ci95: '[0.15, 1.09]', calmar: '0.49', gfc08: '-6.8%', goldBear11_15: '+54.4%', crash20_23: '+22.2%', recent24_26: '+86.1%' },
    ],
  },
  cn13y: {
    span: '2014-05 ~ 2026-11（12.6年 · 含2015股灾 / 2018熊市 / 2021-24四年熊市）',
    caveat: '12.6年历史包含中国10年期国债利率由4.5%下行至1.7%的长债牛市；当前低利率起点下，未来国债底仓年化预期需下调1.5%-2%，必须保留MA120趋势保护以防未来债市回调。',
    rows: [
      { id: 'HS300_BH', label: '沪深300 ETF (510300)', cagr: '6.74%', mdd: '-44.4%', sharpe: '0.33', ci95: '[-0.23, 0.90]', calmar: '0.15', crash15: '-41.6%', bear18: '-23.7%', bear21_24: '-36.7%', recent24_26: '+28.4%' },
      { id: 'DIV_BH', label: '上证红利 ETF (510880)', cagr: '8.17%', mdd: '-43.3%', sharpe: '0.45', ci95: '[-0.13, 1.03]', calmar: '0.19', crash15: '-37.9%', bear18: '-12.7%', bear21_24: '+17.5%', recent24_26: '+18.8%' },
      { id: 'CYB_BH', label: '创业板 ETF (159915)', cagr: '5.71%', mdd: '-69.6%', sharpe: '0.28', ci95: '[-0.28, 0.84]', calmar: '0.08', crash15: '-50.4%', bear18: '-28.3%', bear21_24: '-52.9%', recent24_26: '+69.6%' },
      { id: 'AW_CN_BASE', label: 'A股全天候风险平价', cagr: '5.43%', mdd: '-6.0%', sharpe: '0.89', ci95: '[0.24, 1.54]', calmar: '0.90', crash15: '-2.3%', bear18: '+1.7%', bear21_24: '+13.1%', recent24_26: '+10.6%' },
      { id: 'AW_CN_TREND', label: 'A股全天候 + MA120趋势保护 ★', cagr: '5.14%', mdd: '-4.9%', sharpe: '0.97', ci95: '[0.30, 1.64]', calmar: '1.05', crash15: '+1.7%', bear18: '+4.9%', bear21_24: '+13.7%', recent24_26: '+9.6%', highlight: true },
    ],
  },
});

function round(v, d = 2) {
  if (!Number.isFinite(v)) return null;
  const p = 10 ** d;
  return Math.round(v * p) / p;
}

function buildMatrix(barsBySymbol, symbols) {
  const dateSet = new Set();
  const byDate = {};
  for (const s of symbols) {
    const map = new Map();
    for (const b of barsBySymbol[s] || []) {
      const d = String(b.date || b.event_time || '').slice(0, 10);
      if (!d) continue;
      const market = s.endsWith('.US') ? 'US' : 'CN';
      // A provider's holiday placeholder is not a session or settlement event.
      if ((b.suspended || Number(b.volume) === 0) && exchangeSession(market,d).status !== 'closed') dateSet.add(d);
      if (b.suspended || Number(b.volume) === 0 || !(Number(b.close) > 0) || !(Number(b.open) > 0)) continue;
      if (b.availableMs != null && exchangeSession(market,d).status === 'closed') continue;
      map.set(d, { d, o: Number(b.open), c: Number(b.close) });
      dateSet.add(d);
    }
    byDate[s] = map;
  }
  const dates = [...dateSet].sort();
  const close = {}, open = {}, tradable = {};
  for (const s of symbols) {
    close[s] = new Float64Array(dates.length);
    open[s] = new Float64Array(dates.length);
    tradable[s] = new Uint8Array(dates.length);
    let lastC = NaN;
    for (let i = 0; i < dates.length; i += 1) {
      const row = byDate[s].get(dates[i]);
      if (row) {
        lastC = row.c;
        close[s][i] = row.c;
        open[s][i] = row.o;
        tradable[s][i] = 1;
      } else {
        close[s][i] = lastC;
        open[s][i] = lastC;
        tradable[s][i] = 0;
      }
    }
  }
  return { dates, close, open, tradable };
}

function annualizedVol(arr, idx, lookback = 60) {
  if (idx < lookback) return NaN;
  const rets = [];
  for (let k = idx - lookback + 1; k <= idx; k += 1) {
    const p0 = arr[k - 1], p1 = arr[k];
    if (p0 > 0 && p1 > 0 && p0 !== p1) rets.push(p1 / p0 - 1);
  }
  if (rets.length < 15) return NaN;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / (rets.length - 1);
  return Math.sqrt(variance * 252);
}

function simpleMa(arr, idx, win) {
  if (idx < win - 1) return NaN;
  let sum = 0, cnt = 0;
  for (let k = idx - win + 1; k <= idx; k += 1) {
    if (arr[k] > 0) { sum += arr[k]; cnt += 1; }
  }
  return cnt === win ? sum / cnt : NaN;
}

const compiledScheduleCache = new WeakMap();

function compileCashSchedule(schedule) {
  let compiled = compiledScheduleCache.get(schedule);
  if (compiled) return compiled;
  compiled = [];
  for (const [key, rate] of Object.entries(schedule)) {
    if (!Number.isFinite(rate)) continue;
    if (/^\d{4}$/.test(key)) {
      compiled.push({ usableFromYM: `${Number(key) + 1}-01`, granularity: 0, rate });
    } else if (/^\d{4}-(0[1-9]|1[0-2])$/.test(key)) {
      const y = Number(key.slice(0, 4)), m = Number(key.slice(5, 7));
      const usableFromYM = m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, '0')}`;
      compiled.push({ usableFromYM, granularity: 1, rate });
    }
  }
  compiled.sort((a, b) => a.usableFromYM.localeCompare(b.usableFromYM) || a.granularity - b.granularity);
  compiledScheduleCache.set(schedule, compiled);
  return compiled;
}

function cashAnnualRateForDate(dateStr, schedule) {
  if (!schedule || typeof schedule !== 'object') return 0;
  // 已完成周期（上月 YYYY-MM 或上年 YYYY）严格先于当前日期，既零前视又避免整年滞后。
  const compiled = compileCashSchedule(schedule);
  if (!compiled.length) return 0;
  const currentYM = dateStr.slice(0, 7);
  let lo = 0, hi = compiled.length - 1, hit = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (compiled[mid].usableFromYM <= currentYM) {
      hit = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return hit >= 0 ? compiled[hit].rate : 0;
}

/**
 * 严格零前视偏差：仅使用索引 <= idx（即 t-1 收盘及以前）计算目标配置权重与每只资产诊断
 */
export function computeTargetAllocationsAt(spec, matrix, idx, cashRateSchedule = US_CASH_RATE_SCHEDULE) {
  const dateStr = matrix.dates[idx];
  const details = [];
  const weights = {};
  for (const s of spec.symbols) weights[s] = 0;

  if (spec.mode === 'risk_parity_trend') {
    const invVol = {};
    let invSum = 0;
    for (const s of spec.symbols) {
      const v = annualizedVol(matrix.close[s], idx, spec.volLookback || 60);
      if (Number.isFinite(v) && v >= 0) {
        invVol[s] = 1 / Math.max(0.01, v);
        invSum += invVol[s];
      }
    }
    if (invSum <= 0) return null;

    // 原始倒数波动率配权，并对国债/单一标的施加常态上限（避免极低波国债吃掉75%权重）
    const baseW = {};
    for (const s of spec.symbols) baseW[s] = (invVol[s] || 0) / invSum;

    const bondSym = spec.safeAsset && spec.symbols.includes(spec.safeAsset) ? spec.safeAsset : null;
    if (bondSym && Number.isFinite(spec.baseBondCap) && baseW[bondSym] > spec.baseBondCap) {
      const excess = baseW[bondSym] - spec.baseBondCap;
      baseW[bondSym] = spec.baseBondCap;
      const riskSyms = spec.symbols.filter((s) => s !== bondSym && baseW[s] > 0);
      const riskSum = riskSyms.reduce((a, s) => a + baseW[s], 0);
      if (riskSum > 0) {
        for (const s of riskSyms) baseW[s] += excess * (baseW[s] / riskSum);
      }
    }
    if (Number.isFinite(spec.maxSingleWeight)) {
      let overflow = 0;
      const under = [];
      for (const s of spec.symbols) {
        if (baseW[s] > spec.maxSingleWeight) {
          overflow += baseW[s] - spec.maxSingleWeight;
          baseW[s] = spec.maxSingleWeight;
        } else if (baseW[s] > 0) {
          under.push(s);
        }
      }
      const uSum = under.reduce((a, s) => a + baseW[s], 0);
      if (overflow > 0 && uSum > 0) {
        for (const s of under) baseW[s] += overflow * (baseW[s] / uSum);
      }
    }

    let safeShift = 0;
    for (const s of spec.symbols) {
      const price = matrix.close[s][idx];
      const vol = annualizedVol(matrix.close[s], idx, spec.volLookback || 60);
      const ma = simpleMa(matrix.close[s], idx, spec.maPeriod || 200);
      const isSafeAsset = s === bondSym;
      const aboveMa = isSafeAsset ? true : (Number.isFinite(ma) ? price > ma : true);
      const finalW = aboveMa ? baseW[s] : 0;
      if (!aboveMa) safeShift += baseW[s];
      weights[s] = finalW;
      details.push({
        symbol: s,
        name: ALL_WEATHER_NAMES[s] || s,
        price: round(price, 3),
        vol60Pct: round(vol * 100, 1),
        maPeriod: spec.maPeriod,
        maLine: round(ma, 3),
        distMaPct: Number.isFinite(ma) && ma > 0 ? round((price / ma - 1) * 100, 2) : null,
        trendOk: aboveMa,
        baseWeightPct: round(baseW[s] * 100, 1),
        targetWeightPct: round(finalW * 100, 1),
        status: isSafeAsset ? '避险底仓' : aboveMa ? '趋势正常 · 持有' : `跌破MA${spec.maPeriod} · 切避险`,
      });
    }

    if (bondSym) {
      weights[bondSym] += safeShift;
      const bondDetail = details.find((d) => d.symbol === bondSym);
      if (bondDetail) {
        bondDetail.targetWeightPct = round(weights[bondSym] * 100, 1);
        bondDetail.status = safeShift > 0.001
          ? `承接避险 +${round(safeShift * 100, 1)}%`
          : '避险底仓';
      }
    }
    const cashWeight = bondSym ? Math.max(0, 1 - Object.values(weights).reduce((a, b) => a + b, 0)) : safeShift;
    return { date: dateStr, weights, cashWeight, details };
  }

  // 12-1 慢动量模式（跳过最近 21 个交易日，防止短期反转陷阱；11 个月动量与同期 11 个月无风险利率对齐）
  const skip = 21;
  const lookback = 252;
  const rfAnnual = spec.market === 'US' ? cashAnnualRateForDate(dateStr, cashRateSchedule) : (spec.rfAnnual ?? 0.02);
  const rfHorizon = rfAnnual * ((lookback - skip) / 252);
  const scored = [];
  for (const s of spec.symbols) {
    const price = matrix.close[s][idx];
    const vol = annualizedVol(matrix.close[s], idx, spec.volLookback || 60);
    const ma = simpleMa(matrix.close[s], idx, spec.maPeriod || 200);
    const pSkip = idx >= skip ? matrix.close[s][idx - skip] : NaN;
    const pBase = idx >= lookback ? matrix.close[s][idx - lookback] : NaN;
    const mom12_1 = pBase > 0 && pSkip > 0 ? (pSkip / pBase - 1) : NaN;
    scored.push({ s, price, vol, ma, mom12_1 });
  }
  const ranked = scored
    .filter((x) => Number.isFinite(x.mom12_1))
    .sort((a, b) => b.mom12_1 - a.mom12_1);
  const topK = spec.topK || 2;
  const winnerItems = ranked.slice(0, topK).filter((x) => x.mom12_1 > rfHorizon);
  const winners = new Set(winnerItems.map((x) => x.s));
  const perSlot = 1 / topK;

  // 当启用倒数波动率加权时，入选 TopK 按 1/max(5%, Vol60) 分配仓位（总仓位上限 = 入选数 / TopK，空缺自动进短债避险）
  const pickedWeights = {};
  if (winnerItems.length > 0) {
    const totalRiskBudget = winnerItems.length / topK;
    if (spec.invVolWeight) {
      let invSum = 0;
      const invMap = {};
      for (const item of winnerItems) {
        const iv = 1 / Math.max(0.05, Number.isFinite(item.vol) ? item.vol : 0.15);
        invMap[item.s] = iv;
        invSum += iv;
      }
      for (const item of winnerItems) {
        pickedWeights[item.s] = totalRiskBudget * (invMap[item.s] / invSum);
      }
    } else {
      for (const item of winnerItems) pickedWeights[item.s] = perSlot;
    }
  }

  for (const item of scored) {
    const picked = winners.has(item.s);
    const w = picked ? (pickedWeights[item.s] ?? perSlot) : 0;
    weights[item.s] = w;
    const rankPos = ranked.findIndex((r) => r.s === item.s) + 1;
    details.push({
      symbol: item.s,
      name: ALL_WEATHER_NAMES[item.s] || item.s,
      price: round(item.price, 3),
      vol60Pct: round(item.vol * 100, 1),
      maPeriod: spec.maPeriod,
      maLine: round(item.ma, 3),
      distMaPct: Number.isFinite(item.ma) && item.ma > 0 ? round((item.price / item.ma - 1) * 100, 2) : null,
      mom12_1Pct: Number.isFinite(item.mom12_1) ? round(item.mom12_1 * 100, 1) : null,
      rank: rankPos || null,
      trendOk: picked,
      baseWeightPct: round(perSlot * 100, 1),
      targetWeightPct: round(w * 100, 1),
      status: picked
        ? `动量第${rankPos} · 入选持有`
        : Number.isFinite(item.mom12_1) && item.mom12_1 <= rfHorizon
          ? '弱于短债利率 · 避险'
          : `排名第${rankPos || '-'} · 观望`,
    });
  }
  const cashWeight = Math.max(0, 1 - Object.values(weights).reduce((a, b) => a + b, 0));
  return { date: dateStr, weights, cashWeight, details };
}

function summarizeNav(dates, nav, rfAnnual = 0.02, annualTurnoverPct = 0, rfSchedule = null) {
  if (dates.length < 10) return null;
  const years = Math.max(0.05, (Date.parse(dates.at(-1)) - Date.parse(dates[0])) / (365.25 * 86400000));
  const totalReturn = nav.at(-1) / nav[0] - 1;
  const cagr = Math.pow(nav.at(-1) / nav[0], 1 / years) - 1;
  let peak = nav[0], maxDd = 0;
  for (const v of nav) {
    if (v > peak) peak = v;
    const dd = v / peak - 1;
    if (dd < maxDd) maxDd = dd;
  }
  const dailyRets = [];
  const excessRets = [];
  // 使用实际年均交易样本数（解决跨市场并集 260 天/年或 A 股 242.5 天/年与硬编码 252 天的年化尺度偏差）
  const periodsPerYear = years >= 0.25 ? (nav.length - 1) / years : 252;
  const fixedDailyRf = Math.pow(1 + rfAnnual, 1 / periodsPerYear) - 1;
  let rfAnnualSum = 0;
  for (let i = 1; i < nav.length; i += 1) {
    const r = nav[i] / nav[i - 1] - 1;
    const annRf = rfSchedule ? cashAnnualRateForDate(dates[i], rfSchedule) : rfAnnual;
    const dailyRf = rfSchedule ? Math.pow(1 + annRf, 1 / periodsPerYear) - 1 : fixedDailyRf;
    rfAnnualSum += annRf;
    dailyRets.push(r);
    excessRets.push(r - dailyRf);
  }
  const meanR = dailyRets.reduce((a, b) => a + b, 0) / dailyRets.length;
  const vol = Math.sqrt(dailyRets.reduce((a, r) => a + (r - meanR) ** 2, 0) / Math.max(1, dailyRets.length - 1)) * Math.sqrt(periodsPerYear);
  const meanEx = excessRets.reduce((a, b) => a + b, 0) / excessRets.length;
  const volEx = Math.sqrt(excessRets.reduce((a, r) => a + (r - meanEx) ** 2, 0) / Math.max(1, excessRets.length - 1)) * Math.sqrt(periodsPerYear);
  const sharpe = volEx > 0 ? (meanEx * periodsPerYear) / volEx : 0;
  const returnVolRatio = vol > 0 ? (meanR * periodsPerYear) / vol : 0;
  const rfAvgPct = (rfAnnualSum / dailyRets.length) * 100;
  const se = Math.sqrt((1 + 0.5 * sharpe * sharpe) / years);
  const calmar = maxDd < 0 ? cagr / Math.abs(maxDd) : 0;

  const yearEnd = new Map();
  for (let i = 0; i < dates.length; i += 1) yearEnd.set(dates[i].slice(0, 4), nav[i]);
  const yearsSorted = [...yearEnd.keys()].sort();
  let prev = nav[0], worstY = '', worstR = Infinity, posYears = 0;
  for (const y of yearsSorted) {
    const r = yearEnd.get(y) / prev - 1;
    if (r > 0) posYears += 1;
    if (r < worstR) { worstR = r; worstY = y; }
    prev = yearEnd.get(y);
  }
  return {
    start: dates[0],
    end: dates.at(-1),
    years: round(years, 1),
    totalReturnPct: round(totalReturn * 100, 2),
    cagrPct: round(cagr * 100, 2),
    maxDrawdownPct: round(Math.abs(maxDd) * 100, 2),
    volPct: round(vol * 100, 1),
    sharpe: round(sharpe, 2),
    returnVolRatio: round(returnVolRatio, 2),
    rfAvgPct: round(rfAvgPct, 2),
    sharpeCI95: `[${(sharpe - 1.96 * se).toFixed(2)}, ${(sharpe + 1.96 * se).toFixed(2)}]`,
    calmar: round(calmar, 2),
    annualTurnoverPct: round(annualTurnoverPct, 0),
    worstYear: `${worstY} (${round(worstR * 100, 1)}%)`,
    winYears: `${posYears}/${yearsSorted.length}`,
  };
}

/**
 * 运行单套机构策略的零前视回测 + 计算今日实盘目标配仓
 * startDate 为 'auto' 或 null 时自动从所有成分标的共同有效历史 + 预热期后起跑
 */
export function runAllWeatherStrategy({
  strategyId,
  barsBySymbol,
  startDate = 'auto',
  endDate = null,
  cashRateSchedule = US_CASH_RATE_SCHEDULE,
  useProxy = true,
  feeMultiplier = 1,
  includeDaily = false,
  fxRates,
  asOfMs = Date.now(),
}) {
  const spec = ALL_WEATHER_STRATEGIES[strategyId];
  if (!spec) throw new Error(`unknown_all_weather_strategy:${strategyId}`);

  const series = { ...barsBySymbol };
  const proxyInfo = [];
  if (useProxy) for (const [primary, proxy] of Object.entries(spec.proxyBefore || {})) {
    const spliced = spliceProxySeries(series[primary], series[proxy]);
    const prefix = spliced.filter(b => b.proxy);
    if (prefix.length) {
      const suspensions = (series[primary] || []).filter(b => b.suspended || Number(b.volume) === 0);
      series[primary] = [...spliced, ...suspensions];
      proxyInfo.push({ primary, proxy, start: prefix[0].date, end: prefix.at(-1).date,
        description: `${prefix[0].date.slice(0, 7)} ~ ${prefix.at(-1).date.slice(0, 7)} 使用 ${proxy} 等比代理 ${primary}；代理并非原标的真实历史` });
    }
  }
  const matrix = buildMatrix(series, spec.symbols);
  const warmupNeeded = spec.mode === 'momentum_12_1' ? 253 : (spec.maPeriod || 200);
  // 找到所有成分标的都已上市且有有效收盘价的首日，避免未上市标的造成 NaN 预热污染
  let commonStartIdx = 0;
  for (let i = 0; i < matrix.dates.length; i += 1) {
    if (spec.symbols.every((s) => matrix.close[s][i] > 0)) {
      commonStartIdx = i;
      break;
    }
  }
  const minValidIdx = commonStartIdx + warmupNeeded;
  let startIdx = !startDate || startDate === 'auto'
    ? minValidIdx
    : matrix.dates.findIndex((d) => d >= startDate);
  if (startDate && startDate !== 'auto' && startIdx < 0) return { spec, available: false, reason: 'insufficient_history' };
  if (startIdx < minValidIdx) startIdx = minValidIdx;
  let endIdx = endDate ? matrix.dates.findLastIndex((d) => d <= endDate) : matrix.dates.length - 1;
  const globalBook = spec.market === 'GLOBAL' ? createGlobalBook(spec.symbols) : null;
  const fxData = globalBook ? (fxRates === undefined ? loadUsdCnyRates() : fxRates) : null;
  const suspensionDates = Object.fromEntries(spec.symbols.map(s => [s, new Set((barsBySymbol[s] || [])
    .filter(b => b.suspended || Number(b.volume) === 0).map(b => (b.date || b.event_time).slice(0,10)))]));
  function observedSession(i) {
    const date = matrix.dates[i], markets = new Set(), opens = [];
    let complete = true;
    for (const s of spec.symbols) {
      const us = s.endsWith('.US');
      const status = exchangeSession(us ? 'US' : 'CN',date).status;
      if (matrix.tradable[s][i] || (suspensionDates[s].has(date) && status !== 'closed')) {
        markets.add(us ? 'USD' : 'CNY');
        opens.push(s);
      } else if (status !== 'closed') complete = false;
    }
    const times = sessionTimes(date,opens,Boolean(globalBook));
    return {markets, complete:complete && Date.parse(times.sessionCloseAt) <= asOfMs, times};
  }
  // Wait for each open component to report; a documented closure can be marked
  // with its last price. Incomplete intraday snapshots never enter the forward book.
  while (endIdx >= startIdx && !observedSession(endIdx).complete) endIdx--;
  if (endIdx < 0 || startIdx >= endIdx) {
    return { spec, available: false, reason: 'insufficient_history' };
  }

  const shares = Object.fromEntries(spec.symbols.map((s) => [s, 0]));
  let cash = 1.0;
  const feeOf = (s) => feeMultiplier * (s.endsWith('.US') ? 0.0007 : 0.0008); // 含佣金+滑点，A股ETF免印花税
  const simDates = [];
  const nav = [];
  const bhNav = [];
  const bhSym = spec.benchmarkSymbol;
  let bhStartPrice = matrix.open[bhSym]?.[startIdx] || matrix.close[bhSym]?.[startIdx] || 1;
  let totalTurnover = 0;
  let rebalCount = 0;
  // 跨市场休市顺延补调：若再平衡日某市场休市，保留该次已生成的目标权重，待其下一开市日按开盘价补齐执行（零前视偏差）
  let activeTargetWeights = null;
  const pendingSyms = new Set();
  let execution = null, previousExecution = null;
  const executionDaily = includeDaily ? [] : null;
  const snapshotsStart = endIdx - 1;
  let benchmarkBase = null;

  for (let i = startIdx; i <= endIdx; i += 1) {
    const d = matrix.dates[i];
    const session = observedSession(i);
    const fx = globalBook ? ratesForSession(fxData,d,asOfMs) : null;
    if (globalBook && !fx) return {spec,available:false,reason:'usd_cny_rate_unavailable',date:d};
    const capture = i >= snapshotsStart || includeDaily;
    const trades = [];
    // 1. 闲置现金按历年真实短债/货基利率逐日计息（美股按 US_CASH_RATE_SCHEDULE，A股现金部分已自动配入511010国债ETF）
    if (cash > 0 && spec.market === 'US') {
      const rAnn = cashAnnualRateForDate(d, cashRateSchedule);
      cash *= 1 + rAnn / 252;
    }

    // 2. 定期再平衡（严格使用 i-1 收盘数据算目标权重，第 i 日开盘成交；遇跨市场休市自动顺延该标的补调）
    const isScheduledRebal = (i - startIdx) % spec.rebalanceEvery === 0;
    if (isScheduledRebal) {
      const alloc = computeTargetAllocationsAt(spec, matrix, i - 1, cashRateSchedule);
      if (alloc) {
        activeTargetWeights = alloc.weights;
        pendingSyms.clear();
        for (const s of spec.symbols) pendingSyms.add(s);
        rebalCount += 1;
      }
    }

    let globalState = null;
    if (globalBook) {
      globalState = globalBook.step({date:d,i,matrix,fx,target:activeTargetWeights,pending:pendingSyms,feeOf,feeMultiplier,sessionMarkets:session.markets});
      totalTurnover += globalState.turnover;
    } else if (activeTargetWeights && pendingSyms.size > 0) {
      const execSyms = [...pendingSyms].filter((s) => matrix.tradable[s][i] && matrix.open[s][i] > 0);
      if (execSyms.length > 0) {
        let eqEst = cash;
        for (const s of spec.symbols) {
          const prevC = matrix.close[s][i - 1];
          if (shares[s] > 0 && prevC > 0) eqEst += shares[s] * prevC;
        }
        // 先卖后买（0.5% 防抖带避免无谓微调换手）
        for (const s of execSyms) {
          const pOpen = matrix.open[s][i];
          const curVal = shares[s] * pOpen;
          const tgtVal = eqEst * (activeTargetWeights[s] || 0);
          const diff = tgtVal - curVal;
          if (diff < -eqEst * 0.005) {
            const sellVal = Math.min(curVal, -diff);
            const f = feeOf(s);
            shares[s] = Math.max(0, shares[s] - sellVal / pOpen);
            cash += sellVal * (1 - f);
            totalTurnover += sellVal / eqEst;
            if (capture) trades.push({symbol:s,side:'sell',shares:sellVal/pOpen,price:pOpen,fee:sellVal*f,fxRate:1,currency:spec.currency});
          }
        }
        const buys = [];
        let needCash = 0;
        for (const s of execSyms) {
          const pOpen = matrix.open[s][i];
          const curVal = shares[s] * pOpen;
          const tgtVal = eqEst * (activeTargetWeights[s] || 0);
          const diff = tgtVal - curVal;
          if (diff > eqEst * 0.005) {
            const f = feeOf(s);
            buys.push({ s, pOpen, want: diff, f });
            needCash += diff * (1 + f);
          }
        }
        const scale = needCash > cash && needCash > 0 ? cash / needCash : 1;
        for (const ord of buys) {
          const buyVal = ord.want * scale;
          const gross = buyVal * (1 + ord.f);
          if (gross > 0 && gross <= cash + 1e-12) {
            cash = Math.max(0, cash - gross);
            shares[ord.s] += buyVal / ord.pOpen;
            totalTurnover += buyVal / eqEst;
            if (capture) trades.push({symbol:ord.s,side:'buy',shares:buyVal/ord.pOpen,price:ord.pOpen,fee:buyVal*ord.f,fxRate:1,currency:spec.currency});
          }
        }
        for (const s of execSyms) pendingSyms.delete(s);
      }
    }

    let eod = cash;
    for (const s of spec.symbols) {
      const c = matrix.close[s][i];
      if (shares[s] > 0 && c > 0) eod += shares[s] * c;
    }
    simDates.push(d);
    nav.push(globalState?.nav ?? eod);
    const bhC = matrix.close[bhSym]?.[i] || bhStartPrice;
    if (globalBook) {
      if (benchmarkBase === null && matrix.tradable[bhSym][i]) benchmarkBase = matrix.open[bhSym][i] * fx.openRate;
      bhNav.push(benchmarkBase === null ? 1 : bhC * fx.closeRate / benchmarkBase);
    } else bhNav.push(bhC / bhStartPrice);
    if (capture) {
      previousExecution = execution;
      const isNextRebalance = (i + 1 - startIdx) % spec.rebalanceEvery === 0;
      const nextTarget = isNextRebalance ? computeTargetAllocationsAt(spec, matrix, i, cashRateSchedule)?.weights ?? null : null;
      execution = {
        version:'scheduled-open-local-cash-v2', date:d, currency:spec.currency,
        nav:nav.at(-1), benchmarkNav:bhNav.at(-1), shares:globalState?.shares ?? {...shares},
        cash:globalState?.cash ?? cash, cashByCurrency:globalState?.cashByCurrency ?? {[spec.currency]:cash},
        settledCash:globalState?.settledCash ?? {[spec.currency]:cash}, receivables:globalState?.receivables ?? [],
        closes:Object.fromEntries(spec.symbols.map(s=>[s,matrix.close[s][i]])), fx,
        trades:globalState?.trades ?? trades, conversions:globalState?.conversions ?? [], sessionComplete:session.complete,
        ...session.times, plan:{currentTarget:activeTargetWeights ? {...activeTargetWeights}:null,pending:[...pendingSyms],nextScheduled:isNextRebalance,nextTarget},
      };
      if (executionDaily) executionDaily.push(execution);
    }
  }

  const years = Math.max(0.05, (Date.parse(simDates.at(-1)) - Date.parse(simDates[0])) / (365.25 * 86400000));
  const rfScheduleForSharpe = spec.useDynamicRf ? cashRateSchedule : null;
  const summary = summarizeNav(simDates, nav, spec.rfAnnual, (totalTurnover / years) * 100, rfScheduleForSharpe);
  const benchmarkSummary = summarizeNav(simDates, bhNav, spec.rfAnnual, 0, rfScheduleForSharpe);

  // 最新一日实盘目标配仓（严格用最新已完成收盘日）
  const latestAlloc = computeTargetAllocationsAt(spec, matrix, endIdx, cashRateSchedule);
  const safeCashPct = round((latestAlloc?.cashWeight || 0) * 100, 1);

  // 降采样净值曲线至 ~260 点供看板轻量化绘图（首尾必保）
  const step = Math.max(1, Math.floor(simDates.length / 260));
  const curve = [];
  for (let k = 0; k < simDates.length; k += step) {
    curve.push({ d: simDates[k], strat: round(nav[k] * 100, 2), bh: round(bhNav[k] * 100, 2) });
  }
  if (curve.at(-1)?.d !== simDates.at(-1)) {
    curve.push({ d: simDates.at(-1), strat: round(nav.at(-1) * 100, 2), bh: round(bhNav.at(-1) * 100, 2) });
  }

  const activeRiskCount = (latestAlloc?.details || []).filter((x) => x.symbol !== spec.safeAsset && x.trendOk && x.targetWeightPct > 0).length;
  const totalRiskCount = (latestAlloc?.details || []).filter((x) => x.symbol !== spec.safeAsset).length;

  const regimeLabel = spec.mode === 'momentum_12_1'
    ? activeRiskCount === 0
      ? '全线弱于短债利率 · 100% 货基防守'
      : `动量优选持有 Top ${activeRiskCount} · 其余观望`
    : activeRiskCount === totalRiskCount
      ? '全资产趋势正常 · 标准配权'
      : activeRiskCount === 0
        ? '全线跌破护栏 · 100% 避险防守'
        : `部分触发护栏 · ${totalRiskCount - activeRiskCount} 只已切入避险`;

  return {
    available: true,
    id: spec.id,
    name: spec.name,
    shortName: spec.shortName,
    market: spec.market,
    currency: spec.currency,
    badge: spec.badge,
    desc: spec.desc,
    benchmarkLabel: spec.benchmarkLabel,
    safeAssetLabel: ALL_WEATHER_NAMES[spec.safeAsset] || spec.safeAsset,
    asOfDate: latestAlloc?.date || simDates.at(-1),
    rebalCount,
    summary,
    benchmarkSummary,
    latest: {
      date: latestAlloc?.date || simDates.at(-1),
      safeCashPct,
      riskOnRatio: `${activeRiskCount}/${totalRiskCount}`,
      regimeLabel,
      allocations: latestAlloc?.details || [],
    },
    curve,
    proxyInfo,
    ...(includeDaily ? { daily: simDates.map((date, i) => ({ date, nav: nav[i], bhNav: bhNav[i], execution: executionDaily[i] })) } : {}),
    oosInput: { execution, previousExecution, sessionDates: matrix.dates.slice(startIdx, endIdx + 1), weights: latestAlloc?.weights || {}, prices: Object.fromEntries(spec.symbols.map(s => [s, matrix.close[s][endIdx]])), benchmarkSymbol: bhSym, cashRateAnnual: spec.market === 'US' ? cashAnnualRateForDate(matrix.dates[endIdx], cashRateSchedule) : 0 },
  };
}

// Stress paths are hypothetical price paths; the strategy is re-run with identical rules.
export function runRegimeStressScenarios({ strategyId, barsBySymbol, startDate = 'auto', endDate = null, cashRateSchedule = US_CASH_RATE_SCHEDULE, useProxy = true, baseline = null, fxRates, asOfMs=Date.now() }) {
  const args = { strategyId, barsBySymbol, startDate, endDate, cashRateSchedule, useProxy, fxRates, asOfMs };
  const base = baseline?.daily ? baseline : runAllWeatherStrategy({ ...args, includeDaily: true });
  if (!base.available) return null;
  const spec = ALL_WEATHER_STRATEGIES[strategyId];
  const rfSchedule = spec.useDynamicRf ? cashRateSchedule : null;
  const windows = [];
  for (let i = 0; i + 756 < base.daily.length; i += 63) {
    const part = base.daily.slice(i, i + 757);
    const summary = summarizeNav(part.map(x => x.date), part.map(x => x.nav), spec.rfAnnual, 0, rfSchedule);
    if (summary) windows.push(summary);
  }
  const sorted = windows.map(w => w.cagrPct).sort((a, b) => a - b);
  const worst = windows.reduce((a, b) => !a || b.cagrPct < a.cagrPct ? b : a, null);
  const walkForward3y = { windowCount: windows.length, winRatePct: windows.length ? round(windows.filter(w => w.totalReturnPct > 0).length / windows.length * 100) : null,
    medianCagrPct: sorted.length ? round((sorted[Math.floor((sorted.length-1)/2)] + sorted[Math.floor(sorted.length/2)]) / 2) : null,
    worstCagrPct: worst?.cagrPct ?? null, worstInterval: worst ? { start: worst.start, end: worst.end } : null,
    worstSharpe: windows.length ? Math.min(...windows.map(w => w.sharpe)) : null, bestCagrPct: sorted.at(-1) ?? null };
  const shiftBars = (symbols, annual, shock = false) => {
    const copy = { ...barsBySymbol };
    for (const sym of symbols) {
      const rows = barsBySymbol[sym] || [];
      const last = rows.at(-1)?.date || rows.at(-1)?.event_time?.slice(0,10);
      const cutoff = last ? new Date(Date.parse(last) - 3 * 365.25 * 86400000).toISOString().slice(0,10) : '';
      let n = 0;
      const count = rows.filter(b => (b.date || b.event_time?.slice(0,10)) >= cutoff).length;
      copy[sym] = rows.map(b => {
        const date = b.date || b.event_time?.slice(0,10);
        if (!shock || date >= cutoff) n++;
        const factor = shock ? Math.pow(0.92, count > 1 ? Math.max(0, n - 1) / (count - 1) : 0) : Math.pow(1 + annual, n / 252);
        const out = { ...b }; for (const k of ['open','high','low','close']) if (Number(b[k]) > 0) out[k] = Number(b[k]) * factor;
        return out;
      });
    }
    return copy;
  };
  const doubleFee = runAllWeatherStrategy({ ...args, feeMultiplier: 2 });
  const isUS = spec.market === 'US';
  const lowBars = shiftBars(isUS ? spec.symbols.filter(s => ['IEF.US','TLT.US','SHY.US'].includes(s)) : ['511010.SH'], isUS ? -0.015 : -0.0175);
  const lowRates = isUS ? Object.fromEntries(Object.entries(cashRateSchedule).map(([y,r]) => [y, Math.max(0, r - 0.015)])) : cashRateSchedule;
  const low = runAllWeatherStrategy({ ...args, barsBySymbol: lowBars, cashRateSchedule: lowRates });
  const shock = isUS ? runAllWeatherStrategy({ ...args, startDate: '2022-01-01', endDate: '2022-12-31' }) : runAllWeatherStrategy({ ...args, barsBySymbol: shiftBars(['511010.SH'], 0, true) });
  return { walkForward3y, baseline: base.summary, scenarios: [
    { id: 'double_cost', label: '2× 双倍费用与滑点', summary: doubleFee.summary },
    { id: 'low_rate', label: isUS ? '美元现金及债券年化下调 1.50%' : '国债年化下调 1.75%', summary: low.summary },
    { id: 'bond_shock', label: isUS ? '2022 实际股债双杀' : '最近三年国债渐进下跌 8%', summary: shock.summary || null },
  ] };
}
