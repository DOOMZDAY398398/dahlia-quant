import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  fetchHistoricalBarsWithFallback,
  parseSymbolMeta,
} from '../app/market/index.mjs';
import { affordableShares, computeTradeCharges, COST_PRESETS } from '../app/market/portfolio/rules.mjs';
import { isLimitUpOrDown } from '../app/market/symbols.mjs';
import { isSessionDate, normalizeDailyBars, sliceContiguousAdjustment } from '../app/market/bar-dates.mjs';
import { writeFileAtomic } from '../scripts/workspace-snapshots.mjs';
import { signal, INITIAL, ratesFor } from '../scripts/bluechip-engine.mjs';
import { exchangeSession } from '../app/market/exchange-sessions.mjs';
import { firstEntry, atDrawdown, trueRange, DEFAULT_ENTRY_MODE, entryBudget, routeExit } from '../scripts/swing-entry.mjs';

import {
  computeMultiFactorAssessment,
  fetchBatchFundamentals,
  fetchBatchNewsFactors,
  fetchGlobalMacroSnapshot,
  fetchSymbolFundamentals,
  fetchSymbolNewsFactor,
  loadCachedMacroSnapshot,
  stitchCompletedQuoteBar,
} from './multi-factor.mjs';

export const SCAN_HISTORY = Object.freeze({ startDate: '2024-06-01', limit: 800 });
export const PAPER_TRANCHE = INITIAL * 0.4 / 12;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'application/json,text/plain,*/*',
  Referer: 'https://quote.eastmoney.com/',
};

// 50+ 只覆盖美股与 A 股的大盘蓝筹、龙头公司及核心宽基/行业 ETF 扫描宽池
export const BROAD_SCAN_UNIVERSE = {
  US: [
    { symbol: 'KO.US', name: '可口可乐' },
    { symbol: 'PEP.US', name: '百事可乐' },
    { symbol: 'GOOGL.US', name: 'Alphabet(谷歌)' },
    { symbol: 'AAPL.US', name: '苹果' },
    { symbol: 'MSFT.US', name: '微软' },
    { symbol: 'AMZN.US', name: '亚马逊' },
    { symbol: 'META.US', name: 'Meta' },
    { symbol: 'NVDA.US', name: '英伟达' },
    { symbol: 'BRK.B.US', name: '伯克希尔B' },
    { symbol: 'JNJ.US', name: '强生' },
    { symbol: 'PG.US', name: '宝洁' },
    { symbol: 'WMT.US', name: '沃尔玛' },
    { symbol: 'COST.US', name: '开市客' },
    { symbol: 'JPM.US', name: '摩根大通' },
    { symbol: 'XOM.US', name: '埃克森美孚' },
    { symbol: 'CVX.US', name: '雪佛龙' },
    { symbol: 'UNH.US', name: '联合健康' },
    { symbol: 'HD.US', name: '家得宝' },
    { symbol: 'TSLA.US', name: '特斯拉' },
    { symbol: 'SPY.US', name: '标普500 ETF' },
    { symbol: 'QQQ.US', name: '纳指100 ETF' },
    { symbol: 'SCHD.US', name: '美股红利 ETF' },
    { symbol: 'XLF.US', name: '金融行业 ETF' },
    { symbol: 'XLE.US', name: '能源行业 ETF' },
    { symbol: 'XLV.US', name: '医疗行业 ETF' },
    { symbol: 'IAU.US', name: '黄金 ETF' },
  ],
  CN: [
    { symbol: '600900.SH', name: '长江电力' },
    { symbol: '600025.SH', name: '华能水电' },
    { symbol: '601088.SH', name: '中国神华' },
    { symbol: '601225.SH', name: '陕西煤业' },
    { symbol: '600377.SH', name: '宁沪高速' },
    { symbol: '600941.SH', name: '中国移动' },
    { symbol: '600036.SH', name: '招商银行' },
    { symbol: '601398.SH', name: '工商银行' },
    { symbol: '601288.SH', name: '农业银行' },
    { symbol: '601988.SH', name: '中国银行' },
    { symbol: '601166.SH', name: '兴业银行' },
    { symbol: '601318.SH', name: '中国平安' },
    { symbol: '000333.SZ', name: '美的集团' },
    { symbol: '000651.SZ', name: '格力电器' },
    { symbol: '600887.SH', name: '伊利股份' },
    { symbol: '600519.SH', name: '贵州茅台' },
    { symbol: '000858.SZ', name: '五粮液' },
    { symbol: '300750.SZ', name: '宁德时代' },
    { symbol: '002594.SZ', name: '比亚迪' },
    { symbol: '600276.SH', name: '恒瑞医药' },
    { symbol: '601899.SH', name: '紫金矿业' },
    { symbol: '601857.SH', name: '中国石油' },
    { symbol: '600028.SH', name: '中国石化' },
    { symbol: '600039.SH', name: '四川路桥' },
    { symbol: '510300.SH', name: '沪深300 ETF' },
    { symbol: '510500.SH', name: '中证500 ETF' },
    { symbol: '512890.SH', name: '红利低波 ETF' },
    { symbol: '515080.SH', name: '中证红利 ETF' },
    { symbol: '518880.SH', name: '黄金 ETF' },
  ],
};

// 常见中英文简称别名表（无网也能秒解析）
const LOCAL_ALIASES = new Map([
  ['可口可乐', { symbol: 'KO.US', name: '可口可乐', market: 'US' }],
  ['百事', { symbol: 'PEP.US', name: '百事可乐', market: 'US' }],
  ['谷歌', { symbol: 'GOOGL.US', name: 'Alphabet(谷歌)', market: 'US' }],
  ['google', { symbol: 'GOOGL.US', name: 'Alphabet(谷歌)', market: 'US' }],
  ['alphabet', { symbol: 'GOOGL.US', name: 'Alphabet(谷歌)', market: 'US' }],
  ['伯克希尔', { symbol: 'BRK.B.US', name: '伯克希尔B', market: 'US' }],
  ['巴菲特', { symbol: 'BRK.B.US', name: '伯克希尔B', market: 'US' }],
  ['brk.b', { symbol: 'BRK.B.US', name: '伯克希尔B', market: 'US' }],
  ['brkb', { symbol: 'BRK.B.US', name: '伯克希尔B', market: 'US' }],
  ['苹果', { symbol: 'AAPL.US', name: '苹果', market: 'US' }],
  ['apple', { symbol: 'AAPL.US', name: '苹果', market: 'US' }],
  ['微软', { symbol: 'MSFT.US', name: '微软', market: 'US' }],
  ['microsoft', { symbol: 'MSFT.US', name: '微软', market: 'US' }],
  ['亚马逊', { symbol: 'AMZN.US', name: '亚马逊', market: 'US' }],
  ['amazon', { symbol: 'AMZN.US', name: '亚马逊', market: 'US' }],
  ['英伟达', { symbol: 'NVDA.US', name: '英伟达', market: 'US' }],
  ['nvidia', { symbol: 'NVDA.US', name: '英伟达', market: 'US' }],
  ['特斯拉', { symbol: 'TSLA.US', name: '特斯拉', market: 'US' }],
  ['tesla', { symbol: 'TSLA.US', name: '特斯拉', market: 'US' }],
  ['强生', { symbol: 'JNJ.US', name: '强生', market: 'US' }],
  ['宝洁', { symbol: 'PG.US', name: '宝洁', market: 'US' }],
  ['沃尔玛', { symbol: 'WMT.US', name: '沃尔玛', market: 'US' }],
  ['开市客', { symbol: 'COST.US', name: '开市客', market: 'US' }],
  ['costco', { symbol: 'COST.US', name: '开市客', market: 'US' }],
  ['摩根大通', { symbol: 'JPM.US', name: '摩根大通', market: 'US' }],
  ['标普500', { symbol: 'SPY.US', name: '标普500 ETF', market: 'US' }],
  ['voo', { symbol: 'VOO.US', name: '标普500 ETF(VOO)', market: 'US' }],
  ['纳指', { symbol: 'QQQ.US', name: '纳指100 ETF', market: 'US' }],
  ['纳指100', { symbol: 'QQQ.US', name: '纳指100 ETF', market: 'US' }],
  ['茅台', { symbol: '600519.SH', name: '贵州茅台', market: 'SH' }],
  ['贵州茅台', { symbol: '600519.SH', name: '贵州茅台', market: 'SH' }],
  ['五粮液', { symbol: '000858.SZ', name: '五粮液', market: 'SZ' }],
  ['宁德', { symbol: '300750.SZ', name: '宁德时代', market: 'SZ' }],
  ['宁德时代', { symbol: '300750.SZ', name: '宁德时代', market: 'SZ' }],
  ['比亚迪', { symbol: '002594.SZ', name: '比亚迪', market: 'SZ' }],
  ['恒瑞', { symbol: '600276.SH', name: '恒瑞医药', market: 'SH' }],
  ['恒瑞医药', { symbol: '600276.SH', name: '恒瑞医药', market: 'SH' }],
  ['美的', { symbol: '000333.SZ', name: '美的集团', market: 'SZ' }],
  ['格力', { symbol: '000651.SZ', name: '格力电器', market: 'SZ' }],
  ['伊利', { symbol: '600887.SH', name: '伊利股份', market: 'SH' }],
  ['长江电力', { symbol: '600900.SH', name: '长江电力', market: 'SH' }],
  ['中国神华', { symbol: '601088.SH', name: '中国神华', market: 'SH' }],
  ['招商银行', { symbol: '600036.SH', name: '招商银行', market: 'SH' }],
  ['招行', { symbol: '600036.SH', name: '招商银行', market: 'SH' }],
  ['中国平安', { symbol: '601318.SH', name: '中国平安', market: 'SH' }],
  ['中国移动', { symbol: '600941.SH', name: '中国移动', market: 'SH' }],
  ['工商银行', { symbol: '601398.SH', name: '工商银行', market: 'SH' }],
  ['紫金矿业', { symbol: '601899.SH', name: '紫金矿业', market: 'SH' }],
  ['沪深300', { symbol: '510300.SH', name: '沪深300 ETF', market: 'SH' }],
  ['红利低波', { symbol: '512890.SH', name: '红利低波 ETF', market: 'SH' }],
  ['黄金etf', { symbol: '518880.SH', name: '黄金 ETF', market: 'SH' }],
]);

for (const group of ['US', 'CN']) {
  for (const item of BROAD_SCAN_UNIVERSE[group]) {
    const market = item.symbol.endsWith('.US') ? 'US' : item.symbol.endsWith('.SH') ? 'SH' : 'SZ';
    LOCAL_ALIASES.set(item.symbol.toLowerCase(), { ...item, market });
    LOCAL_ALIASES.set(item.symbol.replace(/\.(US|SH|SZ)$/i, '').toLowerCase(), { ...item, market });
    LOCAL_ALIASES.set(item.name.toLowerCase(), { ...item, market });
  }
}

function round(v, d = 2) {
  if (!Number.isFinite(v)) return null;
  const p = 10 ** d;
  return Math.round(v * p) / p;
}

function eastmoneyRowToSymbol(row) {
  if (!row || typeof row !== 'object') return null;
  const code = String(row.Code || '').trim().toUpperCase();
  const mkt = String(row.MktNum || '');
  const name = String(row.Name || code).trim();
  if (!code) return null;
  if (mkt === '1' && /^\d{6}$/.test(code)) return { symbol: `${code}.SH`, name, market: 'SH', classify: row.Classify || '' };
  if (mkt === '0' && /^\d{6}$/.test(code)) return { symbol: `${code}.SZ`, name, market: 'SZ', classify: row.Classify || '' };
  if (['105', '106', '107'].includes(mkt) && /^[A-Z]{1,6}([_.][A-Z])?$/.test(code)) {
    return { symbol: `${code.replace('_', '.')}.US`, name, market: 'US', classify: row.Classify || '' };
  }
  return null;
}

/**
 * 智能解析用户输入的股票代码或中英文名称（先查本地别名库，再实时查东方财富公开联想接口）
 */
export async function resolveStockQuery(rawInput, { fetchImpl = globalThis.fetch, timeoutMs = 6000 } = {}) {
  const q = String(rawInput || '').trim();
  if (!q) throw new Error('请输入股票代码或名称，例如 茅台、600519、伯克希尔、NVDA');

  const key = q.toLowerCase();
  if (LOCAL_ALIASES.has(key)) {
    const hit = LOCAL_ALIASES.get(key);
    return { ...hit, source: 'local-alias', candidates: [hit] };
  }

  // 直接 6 位 A 股代码或明确带后缀代码
  if (/^\d{6}(\.(SH|SZ))?$/i.test(q)) {
    const code = q.slice(0, 6);
    const market = q.includes('.')
      ? q.split('.')[1].toUpperCase()
      : (code.startsWith('6') || code.startsWith('5') ? 'SH' : 'SZ');
    const symbol = `${code}.${market}`;
    let name = LOCAL_ALIASES.get(symbol.toLowerCase())?.name || symbol;
    // 尝试顺手联网补中文名称
    if (name === symbol && typeof fetchImpl === 'function') {
      try {
        const remote = await searchEastmoneySuggest(code, { fetchImpl, timeoutMs });
        const matched = remote.find((r) => r.symbol === symbol);
        if (matched) name = matched.name;
      } catch {
        // ignore name lookup failure
      }
    }
    return { symbol, name, market, source: 'code-direct', candidates: [{ symbol, name, market }] };
  }

  if (/^[A-Za-z]{1,6}(\.[A-Za-z])?\.US$/i.test(q)) {
    const { symbol, market } = parseSymbolMeta(q);
    const result = { symbol, name: symbol, market };
    return { ...result, source: 'us-ticker-direct', candidates: [result] };
  }

  // 在线联想搜索（支持任意中文名、拼音、英文名、美股代码）
  let candidates = [];
  if (typeof fetchImpl === 'function') {
    try {
      candidates = await searchEastmoneySuggest(q, { fetchImpl, timeoutMs });
    } catch {
      candidates = [];
    }
  }
  if (candidates.length > 0) {
    const exactCode = candidates.find(
      (c) => c.symbol.toLowerCase() === key || c.symbol.replace(/\.(US|SH|SZ)$/i, '').toLowerCase() === key
    );
    const exactName = candidates.find((c) => c.name.toLowerCase() === key);
    const best = exactCode || exactName || candidates[0];
    return { ...best, source: 'eastmoney-suggest', candidates: candidates.slice(0, 6) };
  }

  // 本地模糊匹配兜底
  for (const [aliasKey, item] of LOCAL_ALIASES.entries()) {
    if (aliasKey.includes(key) || item.name.toLowerCase().includes(key)) {
      return { ...item, source: 'local-fuzzy', candidates: [item] };
    }
  }

  // 纯美股英文字母代码兜底（如 BRK.B / PLTR / AMD）
  if (/^[A-Za-z]{1,6}(\.[A-Za-z])?$/.test(q)) {
    const symbol = `${q.toUpperCase()}.US`;
    return { symbol, name: q.toUpperCase(), market: 'US', source: 'us-ticker-direct', candidates: [{ symbol, name: q.toUpperCase(), market: 'US' }] };
  }

  throw new Error(`未找到与「${q}」匹配的 A 股或美股标的，请尝试输入完整代码（如 600519 或 AAPL）`);
}

export async function searchEastmoneySuggest(query, { fetchImpl = globalThis.fetch, timeoutMs = 6000 } = {}) {
  const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(query)}&type=14&count=10`;
  const res = await fetchImpl(url, {
    headers: DEFAULT_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`suggest_http_${res.status}`);
  const json = await res.json();
  const rows = json?.QuotationCodeTable?.Data;
  if (!Array.isArray(rows)) return [];
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const item = eastmoneyRowToSymbol(row);
    if (!item || seen.has(item.symbol)) continue;
    // 跳过退市或奇异品种，保留 A 股/美股主板及 ETF
    if (/退|^(?:\*?ST)(?=[^a-z]|$)/i.test(item.name)) continue;
    seen.add(item.symbol);
    out.push(item);
  }
  return out;
}

// ==================== 三档分级止损与盈利放飞配置 ====================
export const STOP_LOSS_PROFILES = {
  TIER1_CORE_NO_STOP: {
    id: 'TIER1_CORE_NO_STOP',
    tier: 1,
    tierName: '一档·长牛免硬止损',
    shortLabel: '一档·免硬止损',
    badgeCls: 'tag-green',
    ruleSummary: '美股宽基ETF/稳健蓝筹：站上20日线且盈超3%止盈，不设硬止损',
    hardStopPct: null,
    reclaimLockMa: null,
    bounceEscapeDdPct: null,
    bounceEscapeHoldDays: null,
    fixedTpPct: 0.03,
    trailActivatePct: null,
    trailingAtrMult: null,
    timeStopDays: null,
    trendFilterMa: null,
    rightTurnEntry: false,
  },
  TIER2_DEFENSIVE_WIDE: {
    id: 'TIER2_DEFENSIVE_WIDE',
    tier: 2,
    tierName: '二档·宽护栏(-12%)+反抽逃命',
    shortLabel: '二档·宽护栏-12%',
    badgeCls: 'tag-amber',
    ruleSummary: 'A股高股息/公用/银行/宽基：跌破均价-12%硬止损并锁仓至站回60日线；浮亏曾达-8%或持满20日后反抽站回20日线即保本逃命',
    hardStopPct: -0.12,
    reclaimLockMa: 60,
    bounceEscapeDdPct: -0.08,
    bounceEscapeHoldDays: 20,
    fixedTpPct: 0.03,
    trailActivatePct: null,
    trailingAtrMult: null,
    timeStopDays: null,
    trendFilterMa: null,
    rightTurnEntry: false,
  },
  TIER3_US_TECH_TRAIL: {
    id: 'TIER3_US_TECH_TRAIL',
    tier: 3,
    tierName: '三档·美股高波移盈(-15%+逃命)',
    shortLabel: '三档·高波移盈',
    badgeCls: 'tag-purple',
    ruleSummary: '美股高波科技/成长个股：跌破均价-15%硬止损并锁仓至站回60日线；浮亏曾达-10%或持满25日反抽20日线逃命；浮盈超+8%启动2.5倍ATR移动止盈（保底+3%）',
    hardStopPct: -0.15,
    reclaimLockMa: 60,
    bounceEscapeDdPct: -0.10,
    bounceEscapeHoldDays: 25,
    fixedTpPct: null,
    trailActivatePct: 0.08,
    trailingAtrMult: 2.5,
    trailFloorPct: 0.03,
    timeStopDays: null,
    trendFilterMa: null,
    rightTurnEntry: false,
  },
  TIER3_CN_STRICT_S15: {
    id: 'TIER3_CN_STRICT_S15',
    tier: 3,
    tierName: '三档·个股严止损S15(-10%+移盈)',
    shortLabel: '三档·严止损S15',
    badgeCls: 'tag-purple',
    ruleSummary: 'A股个股/成长/周期/商品：半年线偏强且收盘高于前收才首买；-10%硬止损并锁仓至站回60日线；浮盈超+6%启动2.2倍ATR移动止盈（保底+2%）；持满25日水下破20日线退守',
    hardStopPct: -0.10,
    reclaimLockMa: 60,
    bounceEscapeDdPct: null,
    bounceEscapeHoldDays: null,
    fixedTpPct: null,
    trailActivatePct: 0.06,
    trailingAtrMult: 2.2,
    trailFloorPct: 0.02,
    timeStopDays: 25,
    trendFilterMa: 120,
    rightTurnEntry: true,
  },
};

export const STOP_MODE_LABELS = {
  auto: '智能三档',
  s15: 'S15 严止损+移盈',
  s10: 'S10 宽护栏+逃命',
  orig: 'S0 原版无止损',
};

const TIER1_US_SYMBOLS = new Set([
  'SPY.US', 'VOO.US', 'QQQ.US', 'QQQM.US', 'VTI.US', 'IVV.US',
  'SCHD.US', 'VIG.US', 'VYM.US', 'RSP.US', 'DIA.US', 'IAU.US', 'GLD.US',
  'XLF.US', 'XLE.US', 'XLV.US', 'XLP.US', 'XLU.US', 'XLI.US', 'XLK.US',
  'KO.US', 'PEP.US', 'JNJ.US', 'PG.US', 'WMT.US', 'COST.US',
  'BRK.B.US', 'AAPL.US', 'MSFT.US', 'JPM.US', 'XOM.US', 'CVX.US', 'HD.US',
]);

const TIER3_US_TECH_SYMBOLS = new Set([
  'NVDA.US', 'TSLA.US', 'META.US', 'AMZN.US', 'GOOGL.US', 'UNH.US',
]);

const TIER2_CN_DEFENSIVE_SYMBOLS = new Set([
  '600900.SH', '600025.SH', '601088.SH', '601225.SH', '600377.SH', '600941.SH',
  '600036.SH', '601398.SH', '601288.SH', '601988.SH', '601166.SH',
  '000333.SZ', '000651.SZ', '600887.SH', '600519.SH',
  '601857.SH', '600028.SH', '600039.SH',
  '510300.SH', '510500.SH', '512890.SH', '515080.SH',
]);

function estimateRecentAtrPct(bars) {
  if (!Array.isArray(bars) || bars.length < 15) return 0;
  const start = Math.max(1, bars.length - 14);
  let sum = 0;
  let count = 0;
  for (let i = start; i < bars.length; i += 1) {
    const prevClose = bars[i - 1]?.close;
    if (!Number.isFinite(prevClose) || prevClose <= 0) continue;
    sum += trueRange(bars[i], prevClose) / prevClose;
    count += 1;
  }
  return count > 0 ? sum / count : 0;
}

/**
 * 按标的类别与波动特征自动判定三档止损方案
 */
export function resolveAssetStopLossProfile(symbol, bars = [], stopMode = 'auto') {
  if (stopMode === 'orig') return STOP_LOSS_PROFILES.TIER1_CORE_NO_STOP;
  if (stopMode === 's10') return STOP_LOSS_PROFILES.TIER2_DEFENSIVE_WIDE;
  if (stopMode === 's15') return STOP_LOSS_PROFILES.TIER3_CN_STRICT_S15;
  if (stopMode === 'us_tech') return STOP_LOSS_PROFILES.TIER3_US_TECH_TRAIL;

  const meta = parseSymbolMeta(symbol);
  if (meta.market === 'US') {
    if (TIER1_US_SYMBOLS.has(meta.symbol)) return STOP_LOSS_PROFILES.TIER1_CORE_NO_STOP;
    if (TIER3_US_TECH_SYMBOLS.has(meta.symbol)) return STOP_LOSS_PROFILES.TIER3_US_TECH_TRAIL;
    return estimateRecentAtrPct(bars) >= 0.022
      ? STOP_LOSS_PROFILES.TIER3_US_TECH_TRAIL
      : STOP_LOSS_PROFILES.TIER1_CORE_NO_STOP;
  }
  if (TIER2_CN_DEFENSIVE_SYMBOLS.has(meta.symbol)) return STOP_LOSS_PROFILES.TIER2_DEFENSIVE_WIDE;
  return STOP_LOSS_PROFILES.TIER3_CN_STRICT_S15;
}

// Missing and suspended bars are omitted from indicators. A buy instruction
// must still expire after its intended opening auction. Keep exits actionable.
function validEntryOpen(market, previous, date) {
  const session = exchangeSession(market, date);
  const start = Date.parse(previous.date);
  const end = Date.parse(date);
  if (session.status === 'closed' || end <= start) return false;
  if (session.openAt && previous.availableMs > Date.parse(session.openAt)) return false;
  // Earlier research dates may predate our exchange calendars. Reject any
  // multi-week gap even when we cannot identify the exact missed session.
  if (end - start > 14 * 86400000) return false;
  for (let t = start + 86400000; t < end; t += 86400000) {
    if (exchangeSession(market, new Date(t).toISOString().slice(0, 10)).status === 'open') return false;
  }
  return true;
}

function precomputeIndicators(allBars, evalStartIdx, market, entryMode) {
  const n = allBars.length;
  const sigAt = new Array(n);
  const ma60 = new Array(n);
  const ma120 = new Array(n);
  const atr14 = new Array(n);
  const tr = new Array(n);
  const canEnter = new Array(n);

  let sum60 = 0;
  let sum120 = 0;
  let sumTr14 = 0;
  for (let i = 0; i < n; i += 1) {
    const c = allBars[i].close;
    sum60 += c;
    if (i >= 60) sum60 -= allBars[i - 60].close;
    ma60[i] = sum60 / Math.min(60, i + 1);

    sum120 += c;
    if (i >= 120) sum120 -= allBars[i - 120].close;
    ma120[i] = sum120 / Math.min(120, i + 1);

    tr[i] = i === 0 ? trueRange(allBars[0], null) : trueRange(allBars[i], allBars[i - 1].close);
    sumTr14 += tr[i];
    if (i >= 14) sumTr14 -= tr[i - 14];
    atr14[i] = sumTr14 / Math.min(14, i + 1);

    if (i >= evalStartIdx - 1) {
      sigAt[i] = signal(allBars.slice(Math.max(0, i - 60), i + 1));
      canEnter[i] = validEntryOpen(market, allBars[i - 1], allBars[i].date);
    }
  }

  const entryAt = (i, profile) => {
    const s = sigAt[i];
    return firstEntry(s, {
      market, profile, mode: entryMode, atr14: atr14[i],
      ma60: ma60[i], priorMa60: i >= 64 ? ma60[i - 5] : NaN,
      priorMa20: (s.average * 20 - s.close + allBars[i - 20].close) / 20,
      ma120: ma120[i], priorMa120: ma120[i - 5],
    });
  };
  const visualBars = [];
  for (let i = evalStartIdx; i < n; i += 1) {
    const bar = allBars[i];
    const sigToday = sigAt[i];
    visualBars.push([
      bar.date,
      round(bar.open, 2),
      round(bar.close, 2),
      sigToday ? round(entryAt(i).line, 4) : null,
      sigToday ? round(sigToday.average, 2) : null,
      round(ma60[i], 2),
      round(ma120[i], 2),
    ]);
  }
  return { sigAt, ma60, ma120, atr14, visualBars, entryAt, canEnter };
}

// Calendar-aware freshness is for live calls. Historical replays intentionally
// evaluate a supplied prefix even if the wall clock has advanced.
export function latestCompletedSession(market, asOfMs = Date.now()) {
  for (let days = 0; days < 16; days++) {
    const date = new Date(asOfMs - days * 86400000).toISOString().slice(0, 10);
    const session = exchangeSession(market, date);
    if (session.status === 'unknown') return null;
    if (session.status === 'open' && Date.parse(session.closeAt) <= asOfMs) return date;
  }
  return null;
}

export function scanNeedsRefresh(scan, now = Date.now()) {
  if (!scan?.items?.length || scan.market !== 'ALL') return true;
  const expected = { US: latestCompletedSession('US', now), CN: latestCompletedSession('CN', now) };
  const retry = now - Date.parse(scan.scannedAt) >= 3600000;
  return scan.items.some(x => !x.entry || (expected[x.group] && x.latestDate !== expected[x.group] &&
    (Date.parse(scan.scannedAt) < Date.parse(exchangeSession(x.group, expected[x.group]).closeAt) || retry))) ||
    (scan.failed > 0 && retry);
}

function deepRisk(s, ma120) {
  return atDrawdown(s.close, ma120, 0.15) || atDrawdown(s.close, s.high, 0.20);
}

// Evaluate quality on a separate ungated path. Otherwise a veto following a
// losing streak would prevent any new trade from ever improving the sample.
// The second path can only consult the reference path through yesterday.
function replayWithQuality(symbol, bars, start, options) {
  const qualityByRoute = {};
  const routes = ['classic'];
  if (options.entryMode === 'adaptive') routes.push(symbol.endsWith('.US') ? 'reclaim' : 'pullback');
  for (const referenceRoute of routes) {
    // Do not let a losing trend trade veto an unrelated mean-reversion entry.
    qualityByRoute[referenceRoute] = [];
    simulateSingleStockSwing(symbol, bars, start, INITIAL, {
      ...options, trancheBudget: INITIAL / 2, includeDaily: false, referenceRoute,
      recordQuality: qualityByRoute[referenceRoute],
    });
  }
  // For a smaller paper budget the scanner's normal stop lock still applies.
  const lockedAt = [];
  if (options.trancheBudget < INITIAL / 2) {
    simulateSingleStockSwing(symbol, bars, start, INITIAL, {
      ...options, trancheBudget: INITIAL / 2, includeDaily: false, qualityByRoute, recordLocks: lockedAt,
    });
  }
  return simulateSingleStockSwing(symbol, bars, start, INITIAL, { ...options, qualityByRoute, lockedAt });
}

function simulateSingleStockSwing(symbol, allBars, evalStartDate, initialCapital = 100000, options = {}) {
  const meta = parseSymbolMeta(symbol);
  const rates = options.rates || COST_PRESETS['ledger-fees-v1'];
  const lot = meta.lotSize || 1;
  const stopMode = options.stopMode || 'auto';
  let profile = resolveAssetStopLossProfile(symbol, allBars.slice(0, 15), stopMode);
  const dynamicUs = stopMode === 'auto' && meta.market === 'US' &&
    !TIER1_US_SYMBOLS.has(symbol) && !TIER3_US_TECH_SYMBOLS.has(symbol);

  const evalStartIdx = Math.max(
    61,
    allBars.findIndex((b) => b.date >= evalStartDate)
  );
  if (evalStartIdx < 61 || evalStartIdx >= allBars.length - 5) {
    throw new Error(`历史 K 线不足（需要至少 66 个交易日，当前仅 ${allBars.length} 根）`);
  }

  const indicators = options.indicators;
  const { sigAt, ma60, atr14, visualBars, entryAt } = indicators;

  let cash = initialCapital;
  let shares = 0;
  let swingCost = 0;
  let firstPrice = 0;
  let route = null;
  let firstDate = '';
  let tranches = 0;
  let holdDays = 0;
  let peakClose = 0;
  let worstDdPct = 0;
  let locked = false;
  let totalFees = 0;
  let peak = initialCapital;
  let maxDd = 0;
  let exposedDays = 0;
  let stopCount = 0;
  let trailCount = 0;
  let escapeCount = 0;
  let timeStopCount = 0;
  let tpCount = 0;
  let closed = 0, profitable = 0;

  const trades = [];
  const dailyPath = options.includeDaily ? [] : null;

  // 同期买入持有对照
  const firstOpen = allBars[evalStartIdx].open;
  const bhShares = affordableShares({ market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf, price: firstOpen, budget: initialCapital, lot, customRates: rates });
  const bhBuyCharges = bhShares > 0
    ? computeTradeCharges({ market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf, side: 'buy', quotePrice: firstOpen, shares: bhShares, customRates: rates })
    : { netAmount: 0 };
  const bhCash = initialCapital - bhBuyCharges.netAmount;
  let bhPeak = initialCapital;
  let bhMaxDd = 0;

  for (let i = evalStartIdx; i < allBars.length; i += 1) {
    const bar = allBars[i];
    const prevIdx = i - 1;
    const s = sigAt[prevIdx];
    const prevClose = allBars[prevIdx].close;
    const prevMa60 = ma60[prevIdx];
    const prevAtr14 = atr14[prevIdx] > 0 ? atr14[prevIdx] : prevClose * 0.015;
    const limit = isLimitUpOrDown(bar.open, prevClose, meta.priceLimitPct, meta.tickDecimals);

    // 止损后锁仓状态：仅当收盘重新站回 60 日均线才解除锁仓
    if (locked && profile.reclaimLockMa && prevClose > prevMa60) {
      locked = false;
    }

    // Choose the risk tier with prior bars only, then retain it through the position and lock.
    if (dynamicUs && !shares && !locked) {
      profile = resolveAssetStopLossProfile(symbol, allBars.slice(i - 15, i), 'auto');
    }

    let soldToday = false;
    // 1. 卖出/止损检查（优先级：硬止损 -> ATR移动止盈 -> 经典+3%止盈 -> 反抽逃命 -> 超时退守）
    if (s && shares > 0 && !bar.suspended && bar.volume > 0 && !limit.isLimitDown) {
      const avgCost = swingCost / shares;
      const retPct = (s.close - avgCost) / avgCost;
      let exitKind = null;
      let exitReason = '';

      if (profile.hardStopPct !== null && retPct <= profile.hardStopPct) {
        exitKind = 'sl';
        exitReason = `前收盘(${s.close.toFixed(2)})较含费均价(${avgCost.toFixed(2)})浮亏${Math.abs(retPct * 100).toFixed(1)}%（触及${Math.round(profile.hardStopPct * 100)}%硬止损线），次日开盘止损${profile.reclaimLockMa ? `并锁仓至站回${profile.reclaimLockMa}日线` : ''}`;
      }
      const specialExit = routeExit(route, { ...s, ma60: prevMa60, avgCost });
      if (!exitKind && specialExit) {
        exitKind = specialExit.kind;
        exitReason = specialExit.reason;
      }
      if (!exitKind && profile.trailingAtrMult !== null && profile.trailActivatePct !== null) {
        const peakRetPct = (peakClose - avgCost) / avgCost;
        if (peakRetPct >= profile.trailActivatePct) {
          const profitFloor = profile.trailFloorPct ? avgCost * (1 + profile.trailFloorPct) : -Infinity;
          const trailLine = Math.max(profitFloor, peakClose - profile.trailingAtrMult * prevAtr14);
          if (s.close < trailLine) {
            exitKind = 'trail';
            exitReason = `持仓最高浮盈曾达+${(peakRetPct * 100).toFixed(1)}%，前收盘(${s.close.toFixed(2)})跌破${profile.trailingAtrMult}×ATR移动止盈线(${trailLine.toFixed(2)})，次日开盘锁利卖出`;
          }
        }
      }
      if (
        !exitKind &&
        route !== 'reclaim' && profile.fixedTpPct !== null &&
        s.close > s.average &&
        s.close > avgCost * (1 + profile.fixedTpPct)
      ) {
        exitKind = 'tp';
        exitReason = `前收盘(${s.close.toFixed(2)})站上20日均线(${s.average.toFixed(2)})且含费浮盈超${Math.round(profile.fixedTpPct * 100)}%，次日开盘止盈卖出`;
      }

      if (
        !exitKind &&
        profile.bounceEscapeDdPct !== null &&
        (worstDdPct <= profile.bounceEscapeDdPct ||
          (profile.bounceEscapeHoldDays !== null && holdDays >= profile.bounceEscapeHoldDays)) &&
        s.close > s.average
      ) {
        exitKind = 'escape';
        exitReason = `持仓曾深度回撤${Math.abs(worstDdPct * 100).toFixed(1)}%（持仓${holdDays}日），前收盘(${s.close.toFixed(2)})反抽站上20日均线(${s.average.toFixed(2)})，次日开盘逃命退出`;
      }

      if (
        !exitKind &&
        profile.timeStopDays !== null &&
        holdDays >= profile.timeStopDays &&
        s.close < s.average &&
        retPct < 0
      ) {
        exitKind = 'time';
        exitReason = `持仓已满${holdDays}个交易日仍浮亏${Math.abs(retPct * 100).toFixed(1)}%且弱于20日均线(${s.average.toFixed(2)})，次日开盘超时退守`;
      }

      if (exitKind) {
        const ch = computeTradeCharges({ market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf, side: 'sell', quotePrice: bar.open, shares, customRates: rates });
        const realizedPnl = ch.netAmount - swingCost;
        closed++;
        if (round(realizedPnl) > 0) profitable++;
        // 若移动止盈因隔夜大幅跳空穿仓导致实际亏损平仓，如实归类为止损展示（避免把亏损标为绿色移盈）
        const reportedKind = exitKind === 'trail' && realizedPnl < 0 ? 'sl' : exitKind;
        const reportedReason = exitKind === 'trail' && realizedPnl < 0
          ? `${exitReason.replace('次日开盘锁利卖出', '次日开盘跳空穿仓止损离场')}`
          : exitReason;
        cash += ch.netAmount;
        totalFees += ch.totalFriction;
        trades.push({
          d: bar.date,
          s: 'S',
          k: reportedKind,
          sl: 'swing',
          p: round(ch.execPrice, 2),
          q: shares,
          amt: round(ch.grossAmount, 2),
          fee: round(ch.totalFriction, 2),
          pnl: round(realizedPnl, 2),
          r: reportedReason,
        });
        if (reportedKind === 'sl') {
          stopCount += 1;
          if (exitKind === 'sl' && profile.reclaimLockMa) locked = true;
        } else if (reportedKind === 'trail') {
          trailCount += 1;
        } else if (reportedKind === 'escape') {
          escapeCount += 1;
        } else if (reportedKind === 'time') {
          timeStopCount += 1;
        } else {
          tpCount += 1;
        }
        shares = 0;
        swingCost = 0;
        firstPrice = 0;
        firstDate = '';
        tranches = 0;
        holdDays = 0;
        peakClose = 0;
        worstDdPct = 0;
        soldToday = true;
      }
    }

    // 2. 买入检查（分 2 笔：每笔最多用 50% 初始资金；锁仓期内禁止盲目抄底）
    if (s && indicators.canEnter[i] && !soldToday && !locked && !bar.suspended && bar.volume > 0 && !limit.isLimitUp) {
      const entry = tranches === 0 ? entryAt(prevIdx, profile) : null;
      const isFirst = entry?.confirmed && (options.referenceRoute
        ? entry.route === options.referenceRoute
        : !options.qualityByRoute[entry.route][prevIdx]?.blocked && !options.lockedAt?.[prevIdx]
          && !deepRisk(s, indicators.ma120[prevIdx]));
      const isSecond =
        route !== 'reclaim' && tranches === 1 &&
        bar.date > firstDate &&
        s.close > firstPrice &&
        bar.open > firstPrice &&
        s.close > s.prior &&
        atDrawdown(s.close, s.high, 0.05);
      if (isFirst || isSecond) {
        const budget = Math.min(cash, entryBudget(options.trancheBudget ?? initialCapital * 0.5, entry?.route));
        const fitsPriorClose = options.trancheBudget >= INITIAL / 2 || !isFirst || affordableShares({
          market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf, price: s.close, budget, lot, customRates: rates,
        }) >= lot;
        const buyQty = !fitsPriorClose ? 0 : affordableShares({ market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf, price: bar.open, budget, lot, customRates: rates });
        if (buyQty >= lot) {
          const ch = computeTradeCharges({ market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf, side: 'buy', quotePrice: bar.open, shares: buyQty, customRates: rates });
          cash -= ch.netAmount;
          totalFees += ch.totalFriction;
          if (tranches === 0) {
            firstPrice = ch.execPrice;
            route = entry.route;
            firstDate = bar.date;
            holdDays = 0;
            peakClose = ch.execPrice;
            worstDdPct = 0;
          }
          shares += buyQty;
          swingCost += ch.netAmount;
          tranches += 1;
          if (tranches > 1) {
            // 第二笔顺势加仓后按最新摊薄成本重置历史最大回撤，避免把第一笔旧浮亏误带入新仓位触发逃命
            const blendedCost = swingCost / shares;
            worstDdPct = Math.min(0, (ch.execPrice - blendedCost) / blendedCost);
            peakClose = Math.max(peakClose, ch.execPrice);
          }
          trades.push({
            d: bar.date,
            s: 'B',
            k: 'buy',
            sl: 'swing',
            p: round(ch.execPrice, 2),
            q: buyQty,
            amt: round(ch.grossAmount, 2),
            fee: round(ch.totalFriction, 2),
            pnl: null,
            route: isFirst ? entry.route : 'add',
            signalDate: allBars[prevIdx].date,
            r: isFirst
              ? `${entry.label}（${entry.reason}），前收 ${s.close.toFixed(3)}，观察线 ${entry.line.toFixed(3)}，次日开盘买入第一笔`
              : `较60日高点回调${Math.abs(s.dip * 100).toFixed(2)}%且反弹站上首笔价(${firstPrice.toFixed(2)})，买入第二笔`,
          });
        }
      }
    }

    // 3. 日末盯市与持仓极值追踪
    if (shares > 0) {
      holdDays += 1;
      peakClose = Math.max(peakClose, bar.close);
      const avgCostNow = swingCost / shares;
      worstDdPct = Math.min(worstDdPct, (bar.close - avgCostNow) / avgCostNow);
      exposedDays += 1;
    }

    const eq = cash + shares * bar.close;
    if (options.recordQuality) {
      const netPct = round((eq / initialCapital - 1) * 100);
      const winRatePct = closed ? round(profitable / closed * 100, 1) : null;
      options.recordQuality[i] = { closed, netPct, winRatePct,
        blocked: closed >= 2 && (netPct < 0 || (options.referenceRoute !== 'reclaim' && winRatePct < 50)) };
    }
    if (options.recordLocks) options.recordLocks[i] = locked && bar.close <= ma60[i];
    dailyPath?.push({ date: bar.date, equity: eq, cash, shares, open: bar.open, close: bar.close,
      openEquity: eq + shares * (bar.open - bar.close) });
    peak = Math.max(peak, eq);
    maxDd = Math.max(maxDd, (peak - eq) / peak);

    const bhEq = bhCash + bhShares * bar.close;
    bhPeak = Math.max(bhPeak, bhEq);
    bhMaxDd = Math.max(bhMaxDd, (bhPeak - bhEq) / bhPeak);
  }

  const lastBar = allBars.at(-1);
  const lastMa60 = ma60.at(-1);
  const lockedAtEnd = Boolean(locked && (!profile.reclaimLockMa || lastBar.close <= lastMa60));
  if (dynamicUs && !shares && !lockedAtEnd) profile = resolveAssetStopLossProfile(symbol, allBars, 'auto');
  const endEq = cash + shares * lastBar.close;
  const bhEndEq = bhCash + bhShares * lastBar.close;
  const sellTrades = trades.filter((t) => t.s === 'S');
  const winSells = sellTrades.filter((t) => (t.pnl || 0) > 0);
  const realizedSum = sellTrades.reduce((a, t) => a + (t.pnl || 0), 0);
  const activeStopPrice = profile.hardStopPct !== null
    ? round((shares > 0 ? swingCost / shares : lastBar.close) * (1 + profile.hardStopPct), 2)
    : null;

  return {
    startDate: allBars[evalStartIdx].date,
    endDate: lastBar.date,
    sessions: allBars.length - evalStartIdx,
    swingNetPct: round(((endEq / initialCapital) - 1) * 100, 2),
    swingMaxDdPct: round(maxDd * 100, 2),
    bhNetPct: round(((bhEndEq / initialCapital) - 1) * 100, 2),
    bhMaxDdPct: round(bhMaxDd * 100, 2),
    buys: trades.filter((t) => t.s === 'B').length,
    sells: sellTrades.length,
    winSells: winSells.length,
    winRatePct: sellTrades.length > 0 ? round((winSells.length / sellTrades.length) * 100, 1) : null,
    realizedPnl: round(realizedSum, 2),
    totalFees: round(totalFees, 2),
    openSharesAtEnd: shares,
    openTranches: tranches,
    openAvgCost: shares > 0 ? round(swingCost / shares, 2) : null,
    openUnrealizedPct: shares > 0 ? round(((lastBar.close - swingCost / shares) / (swingCost / shares)) * 100, 2) : null,
    exposurePct: round((exposedDays / Math.max(1, allBars.length - evalStartIdx)) * 100, 1),
    stopCount,
    trailCount,
    escapeCount,
    timeStopCount,
    tpCount,
    lockedAtEnd,
    activeStopPrice,
    profile,
    quality: options.qualityByRoute?.[entryAt(allBars.length - 1, profile).route].at(-1),
    dailyPath,
    bars: visualBars,
    trades,
  };
}

function buildModeVerdict(sim, profile, ctx) {
  const {
    latestSig, lastBar, unit, ma60Now, ma120Now, vsMa120Pct,
    paperFirstBudget, lot, suggestedShares, isSuspended, staleThrough, entry,
  } = ctx;
  const quality = sim.quality;
  const modelHealthy = quality.closed >= 2 && !quality.blocked;
  const sampleNote = quality.closed < 2 ? '平仓样本不足两笔，不能据此判断胜率。' : '';
  const lineText = `${entry.label}观察线 ${unit}${entry.line.toFixed(3)}`;
  let level = 'WAIT_HIGH';
  let badge = '等待回调';
  let headline = `${lineText}，${entry.reason}。`;
  if (isSuspended) {
    level = 'CAUTION';
    badge = '停牌 · 不可成交';
    headline = `最近记录为停牌或无成交，展示 ${lastBar.date} 的上次有效收盘，等待恢复交易。`;
  } else if (staleThrough) {
    level = 'CAUTION';
    badge = '行情待更新';
    headline = staleThrough === 'unknown' ? '交易日历待核实，暂缓首买。'
      : `行情日期 ${lastBar.date} 与最近已收盘交易日 ${staleThrough} 不符，暂缓首买。`;
  } else if (sim.lockedAtEnd) {
    level = 'CAUTION';
    badge = '止损锁仓 · 等站回60日线';
    headline = `单标的回放已触发止损，收盘尚未站回 60 日线（${unit}${ma60Now.toFixed(2)}）。`;
  } else if (entry.reached && !entry.trendOk) {
    level = 'CAUTION';
    badge = '弱势禁抄底 · 低于半年线';
    headline = `${entry.reason}（${unit}${ma120Now.toFixed(2)}），暂缓首买。`;
  } else if (entry.reached && deepRisk(latestSig, ma120Now)) {
    level = 'CAUTION';
    badge = '深跌观察 · 先核实';
    headline = '距高点回撤至少 20% 或低于半年线至少 15%，先核实复权、财务与风险事件。';
  } else if (entry.reached && !entry.turnOk) {
    level = 'NEAR_BUY';
    badge = '到线 · 等收盘转强';
  } else if (entry.confirmed && quality.blocked) {
    level = 'CAUTION';
    badge = '谨慎 · 近期回测偏弱';
    headline = `${lineText}已触发，但未过滤的对照回放净收益 ${quality.netPct}%，平仓胜率 ${quality.winRatePct}%，暂缓首买。`;
  } else if (entry.confirmed) {
    level = 'BUY_READY';
    badge = `${entry.label} · 首买观察`;
    headline = `${lineText}，${entry.reason}。${sampleNote}下个交易日核对开盘、预算和交易限制。`;
  } else if (entry.gapPct <= 3) {
    level = 'NEAR_BUY';
    badge = entry.direction === 'above' ? '等待收复 20 日线' : '接近观察线';
  }

  const exitParts = [];
  if (sim.tpCount > 0) exitParts.push(`止盈 ${sim.tpCount}`);
  if (sim.trailCount > 0) exitParts.push(`移盈 ${sim.trailCount}`);
  if (sim.stopCount > 0) exitParts.push(`止损 ${sim.stopCount}`);
  if (sim.escapeCount > 0) exitParts.push(`逃命 ${sim.escapeCount}`);
  if (sim.timeStopCount > 0) exitParts.push(`趋势或超时退出 ${sim.timeStopCount}`);
  const exitDetail = exitParts.length ? `（${exitParts.join(' / ')}）` : '';

  const reasons = [
    `【样本复核】${entry.label}独立对照平仓 ${quality.closed} 笔，累计净收益 ${quality.netPct}%。${quality.closed < 2 ? '样本较少。' : '平仓胜率 ' + quality.winRatePct + '%。'}`,
    `【入场规则】${lineText}，${entry.reason}。经典回调线 ${unit}${entry.classicLine.toFixed(3)}。回放逐日检查回放质量和异常跌幅，今日另查可用的财务与消息数据。`,
    `【风控档位 · ${profile.tierName}】${profile.ruleSummary}${sim.activeStopPrice !== null ? `；当前参考止损线 ${unit}${sim.activeStopPrice.toFixed(2)}，60日解锁线 ${unit}${ma60Now.toFixed(2)}` : ''}。`,
    `【当前位置】最新收盘 ${unit}${lastBar.close.toFixed(2)}（${lastBar.date}），较近 60 日高点（${unit}${latestSig.high.toFixed(2)}）回撤 ${(latestSig.dip * 100).toFixed(2)}%，位于 120 日均线（${unit}${ma120Now.toFixed(2)}）${vsMa120Pct >= 0 ? '上方' : '下方'} ${Math.abs(vsMa120Pct).toFixed(1)}%。`,
    `【近期波段战绩（${sim.startDate} 至今）】共买入 ${sim.buys} 笔 / 卖出 ${sim.sells} 笔${exitDetail}${sim.sells > 0 ? `，胜率 ${sim.winRatePct}%` : ''}，纯波段净收益 ${sim.swingNetPct >= 0 ? '+' : ''}${sim.swingNetPct}%（最大回撤 -${sim.swingMaxDdPct}%）。`,
    `【对比一直死拿】同期买入并一直持有净收益 ${sim.bhNetPct >= 0 ? '+' : ''}${sim.bhNetPct}%（最大回撤 -${sim.bhMaxDdPct}%）。${sim.bhMaxDdPct - sim.swingMaxDdPct >= 3 ? `当前风控把最大回撤压缩了 ${(sim.bhMaxDdPct - sim.swingMaxDdPct).toFixed(1)} 个百分点` : '波段回撤压缩有限'}${sim.bhNetPct - sim.swingNetPct >= 15 ? '；注意这只标的趋势很强，纯做波段容易卖飞，更适合“底仓+波段”' : ''}。`,
    ...(sim.openSharesAtEnd > 0
      ? [`【历史回测持仓提示】按模型曲线当前仍在仓 ${sim.openSharesAtEnd} 股（含费均价 ${unit}${sim.openAvgCost?.toFixed(2) ?? '--'}，浮盈亏 ${sim.openUnrealizedPct >= 0 ? '+' : ''}${sim.openUnrealizedPct}%）；若你当前空仓可按今日首买结论观察，若已持仓则按止盈/止损线管理，切勿重复追买。`]
      : []),
    `【模拟盘参考】若按 10 万模拟盘 6 股分仓（机动首笔约 ${unit}${paperFirstBudget.toFixed(0)}），当前价对应 ${suggestedShares > 0 ? `${suggestedShares} 股` : `不足 1 手（每手约 ${unit}${(lastBar.close * lot).toFixed(0)}）`}。${entry.route === 'reclaim' ? '趋势仓只用半笔，不加仓，跌破 60 日线退出，不套用固定 3% 止盈。' : entry.route === 'pullback' ? '回到 20 日线且高于含费均价至少 1% 后退出。' : '反弹站上首笔价且仍回撤至少 5% 才考虑第二笔。'}`,
  ];

  return { level, badge, headline, reasons, modelHealthy };
}

function packStats(sim) {
  return {
    startDate: sim.startDate,
    endDate: sim.endDate,
    swingNetPct: sim.swingNetPct,
    swingMaxDdPct: sim.swingMaxDdPct,
    bhNetPct: sim.bhNetPct,
    bhMaxDdPct: sim.bhMaxDdPct,
    buys: sim.buys,
    sells: sim.sells,
    winSells: sim.winSells,
    winRatePct: sim.winRatePct,
    realizedPnl: sim.realizedPnl,
    totalFees: sim.totalFees,
    openSharesAtEnd: sim.openSharesAtEnd,
    openTranches: sim.openTranches ?? 0,
    openAvgCost: sim.openAvgCost ?? null,
    openUnrealizedPct: sim.openUnrealizedPct ?? null,
    exposurePct: sim.exposurePct,
    stopCount: sim.stopCount,
    trailCount: sim.trailCount,
    escapeCount: sim.escapeCount,
    timeStopCount: sim.timeStopCount,
    tpCount: sim.tpCount,
    quality: sim.quality,
    lockedAtEnd: sim.lockedAtEnd,
    activeStopPrice: sim.activeStopPrice,
  };
}

/**
 * 把任意一只股票放进三档分级止损蓝筹波段模型试跑，输出“今天能不能买”大白话结论 + 完整打点数据 + 4模式对比
 */
export function evaluateSingleSymbolModel(
  symbol,
  name,
  rawBars,
  { evalStartDate = '2025-01-01', source = 'live', asOfMs = Date.now(), stopMode = 'auto',
    includeComparisons = true, factorContext = null, entryMode = DEFAULT_ENTRY_MODE,
    requireFresh = false, includeDaily = false, costScale = 1, trancheBudget = INITIAL / 2 } = {}
) {
  const meta = parseSymbolMeta(symbol);
  const completed = normalizeDailyBars(rawBars, meta.market, { asOfMs, includeSuspended: true });
  const rawActiveBars = completed.filter(b => !b.suspended);
  // 截取末尾连续同一复权口径 (raw/qfq) 序列，彻底消除跨复权断点制造的假暴跌/假止损
  const contiguousBars = sliceContiguousAdjustment(rawActiveBars);
  if (contiguousBars.length < 70 && contiguousBars.length < rawActiveBars.length) {
    throw new Error(`${symbol} 复权口径切换，连续同口径仅 ${contiguousBars.length} 根，暂停计算`);
  }
  const allBars = contiguousBars;
  if (allBars.length < 70) {
    throw new Error(`${symbol} 有效日线不足 70 根（仅 ${allBars.length} 根），无法计算 60 日回调模型`);
  }

  if (!isSessionDate(evalStartDate) || evalStartDate > allBars.at(-1).date) throw new Error('invalid_evaluation_date');
  // 如果股票上市较晚或连续同口径序列较短，自动安全夹逼评估起点（保证至少 6 根回测区间且前有 61 根预热）
  const rawStartIdx = allBars.findIndex((b) => b.date >= evalStartDate);
  const evalStartIdx = Math.max(
    61,
    Math.min(allBars.length - 6, rawStartIdx < 0 ? 61 : rawStartIdx)
  );
  const effectiveStart = allBars[evalStartIdx].date;
  const indicators = precomputeIndicators(allBars, evalStartIdx, meta.market, entryMode);
  if (!Number.isFinite(costScale) || costScale < 0 || !(trancheBudget > 0 && trancheBudget <= INITIAL / 2)) {
    throw new Error('invalid_replay_options');
  }
  const simOptions = { indicators, entryMode, rates: ratesFor(costScale), trancheBudget, includeDaily };
  const normalizedMode = ['auto', 's15', 's10', 'orig', 'us_tech'].includes(stopMode) ? stopMode : 'auto';
  const sim = replayWithQuality(meta.symbol, allBars, effectiveStart, {
    ...simOptions, stopMode: normalizedMode,
  });
  const primaryProfile = sim.profile;
  const entry = indicators.entryAt(allBars.length - 1, primaryProfile);

  const latestSig = indicators.sigAt.at(-1) || signal(allBars);
  const lastBar = allBars.at(-1);
  const unit = meta.market === 'US' ? '$' : '¥';

  const dipLine = entry.line;
  const gapToDipPct = entry.gapPct;
  const ma60Now = indicators.ma60.at(-1);
  const ma120Now = indicators.ma120.at(-1);
  const vsMa120Pct = ((lastBar.close - ma120Now) / ma120Now) * 100;
  const paperFirstBudget = entryBudget(PAPER_TRANCHE, entry.route);
  const lot = meta.lotSize || 1;
  const suggestedShares = affordableShares({ market: meta.market, symbol: meta.symbol, isEtf: meta.isEtf,
    price: lastBar.close, budget: paperFirstBudget, lot });

  const expected = requireFresh ? latestCompletedSession(meta.market, asOfMs) : null;
  const verdictCtx = {
    staleThrough: requireFresh && lastBar.date !== expected ? (expected ?? 'unknown') : null,
    latestSig,
    lastBar,
    unit,
    dipLine,
    gapToDipPct,
    ma60Now,
    ma120Now,
    entry,
    vsMa120Pct,
    paperFirstBudget,
    lot,
    suggestedShares,
    isSuspended: Boolean(completed.at(-1)?.suspended),
  };

  const rawVerdict = buildModeVerdict(sim, primaryProfile, verdictCtx);
  const dipPctVal = round(latestSig.dip * 100, 2);
  const vsMa120Val = round(vsMa120Pct, 2);
  const prevBar = allBars.length >= 2 ? allBars.at(-2) : null;
  const dailyChgPct =
    prevBar && Number.isFinite(prevBar.close) && prevBar.close > 0
      ? round(((lastBar.close - prevBar.close) / prevBar.close) * 100, 2)
      : null;

  const applyFactorOverlay = (targetVerdict, targetSim) => {
    if (!factorContext) return { verdict: targetVerdict, factors: null };
    const assessment = computeMultiFactorAssessment({
      symbol: meta.symbol,
      name: name || meta.symbol,
      isEtf: meta.isEtf,
      tech: { dipPct: dipPctVal, vsMa120Pct: vsMa120Val },
      verdict: targetVerdict,
      sim: targetSim,
      macro: factorContext.macro || null,
      fundamentals: factorContext.fundamentals || null,
      news: factorContext.news || null,
    });
    const mergedVerdict = {
      ...targetVerdict,
      ...(assessment.verdictOverride || {}),
      reasons: [...(targetVerdict.reasons || []), ...(assessment.factorReasons || [])],
    };
    return { verdict: mergedVerdict, factors: assessment };
  };

  const primaryOverlay = applyFactorOverlay(rawVerdict, sim);
  const verdict = primaryOverlay.verdict;
  const factors = primaryOverlay.factors;

  // 预计算 4 种模式（智能三档 / S15 / S10 / S0原版），前端点击可 0ms 瞬切对比
  let modeComparisons = null;
  if (includeComparisons) {
    const modeRuns = new Map([[normalizedMode, { sim, profile: primaryProfile, verdict, rule: entry }]]);
    const ensureMode = (modeKey) => {
      let entry = modeRuns.get(modeKey);
      if (!entry) {
        const sRun = replayWithQuality(meta.symbol, allBars, effectiveStart, {
          ...simOptions, stopMode: modeKey,
        });
        const prof = sRun.profile;
        const rule = indicators.entryAt(allBars.length - 1, prof);
        const raw = buildModeVerdict(sRun, prof, { ...verdictCtx, entry: rule });
        entry = { sim: sRun, profile: prof, verdict: applyFactorOverlay(raw, sRun).verdict, rule };
        modeRuns.set(modeKey, entry);
      }
      return {
        mode: modeKey,
        label: modeKey === 'auto' ? `智能推荐 (${entry.profile.shortLabel})` : STOP_MODE_LABELS[modeKey],
        stopProfile: {
          id: entry.profile.id,
          tier: entry.profile.tier,
          tierName: entry.profile.tierName,
          shortLabel: entry.profile.shortLabel,
          badgeCls: entry.profile.badgeCls,
          ruleSummary: entry.profile.ruleSummary,
          hardStopPct: entry.profile.hardStopPct,
          reclaimLockMa: entry.profile.reclaimLockMa,
        },
        entry: entry.rule, dipLine: round(dipLine, meta.tickDecimals), gapToDipPct: round(gapToDipPct),
        stats: packStats(entry.sim),
        verdict: entry.verdict,
        trades: entry.sim.trades,
      };
    };

    modeComparisons = {
      auto: ensureMode('auto'),
      s15: ensureMode('s15'),
      s10: ensureMode('s10'),
      orig: ensureMode('orig'),
    };
  }

  // 综合排序分（越靠前越值得用户今天优先看）
  const levelPriority = { BUY_READY: 0, NEAR_BUY: 1, CAUTION: 2, WAIT_HIGH: 3 };
  const factorAdj = factors ? -(factors.compositeScore - 50) * 0.45 : 0;
  const score =
    (levelPriority[verdict.level] ?? 3) * 100 -
    Math.min(20, Math.max(-20, sim.swingNetPct)) -
    ((sim.winRatePct ?? 50) - 50) * 0.2 +
    Math.max(0, gapToDipPct) +
    factorAdj;

  return {
    symbol: meta.symbol,
    name: name || meta.symbol,
    market: meta.market,
    group: meta.market === 'US' ? 'US' : 'CN',
    unit,
    source,
    latestDate: lastBar.date,
    reference: { close: lastBar.close, ma20: latestSig.average, ma60: ma60Now, availableMs: lastBar.availableMs, suspended: verdictCtx.isSuspended },
    price: round(lastBar.close, meta.tickDecimals),
    entry,
    paperFirstBudget: round(paperFirstBudget),
    paperBlockedReason: suggestedShares < lot ? '首笔预算不足一手' : null,
    dailyChgPct,
    dipLine: round(dipLine, meta.tickDecimals),
    ma20: round(latestSig.average, 2),
    ma60: round(ma60Now, 2),
    ma120: round(ma120Now, 2),
    high60: round(latestSig.high, 2),
    dipPct: dipPctVal,
    gapToDipPct: round(gapToDipPct, 2),
    vsMa120Pct: vsMa120Val,
    suggestedShares,
    stopMode: normalizedMode,
    stopProfile: {
      id: primaryProfile.id,
      tier: primaryProfile.tier,
      tierName: primaryProfile.tierName,
      shortLabel: primaryProfile.shortLabel,
      badgeCls: primaryProfile.badgeCls,
      ruleSummary: primaryProfile.ruleSummary,
      hardStopPct: primaryProfile.hardStopPct,
      reclaimLockMa: primaryProfile.reclaimLockMa,
    },
    verdict,
    stats: packStats(sim),
    ...(includeDaily ? { dailyPath: sim.dailyPath } : {}),
    score: round(score, 2),
    bars: sim.bars,
    trades: sim.trades,
    ...(factors ? { factors } : {}),
    ...(modeComparisons ? { modeComparisons } : {}),
  };
}

/**
 * 联网解析任意输入（代码或名字）+ 拉取近 2 年日线 + 四维多因子(基本面+新闻公告+全球宏观)诊断
 */
export async function searchAndEvaluateStock(client, rawQuery, { fetchImpl = globalThis.fetch, stopMode = 'auto', root = ROOT } = {}) {
  const resolved = await resolveStockQuery(rawQuery, { fetchImpl, timeoutMs: 3000 });
  const existingQfq = client.getBars(resolved.symbol, '1d', { limit: 1500 }).some((b) => b.adj_type === 'qfq');
  const isUs = resolved.symbol.endsWith('.US');
  const [fetched, macro, fundamentals, news] = await Promise.all([
    fetchHistoricalBarsWithFallback(client, resolved.symbol, '1d', {
      ...SCAN_HISTORY,
      timeoutMs: 3500,
      ...(existingQfq ? {
        requiredAdjustment: 'qfq',
        sourceOrder: isUs ? ['tencent', 'eastmoney', 'yahoo'] : ['eastmoney', 'tencent', 'yahoo'],
        adjustment: isUs ? undefined : 'mult_qfq',
      } : {}),
    }),
    fetchGlobalMacroSnapshot({ root, fetchImpl }).catch(() => null),
    fetchSymbolFundamentals(resolved.symbol, { fetchImpl }).catch(() => null),
    fetchSymbolNewsFactor(resolved.symbol, resolved.name, { root, fetchImpl }).catch(() => null),
  ]);
  const stitchedBars = stitchCompletedQuoteBar(fetched.bars, resolved.symbol, fundamentals?.quote, Date.now());
  const evaluation = evaluateSingleSymbolModel(resolved.symbol, resolved.name, stitchedBars, {
    evalStartDate: '2025-01-01',
    source: stitchedBars.length > fetched.bars.length ? `${fetched.source || 'live'}+quote` : (fetched.source || 'live'),
    stopMode,
    requireFresh: true,
    includeComparisons: true,
    factorContext: macro || fundamentals || news ? { macro, fundamentals, news } : null,
  });
  return {
    query: rawQuery,
    resolved,
    evaluation,
    macro,
  };
}

/**
 * 全市场宽池联网扫描（美股 26 只 + A 股 29 只 = 55 只大盘蓝筹与核心 ETF，融合四维多因子）
 */
export async function scanBroadMarketOpportunities(
  client,
  { market = 'ALL', concurrency = 5, useCacheOnly = false, saveCache = true, root = ROOT } = {}
) {
  if (!['ALL', 'US', 'CN'].includes(market)) throw new Error('invalid_scan_market');
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) throw new Error('invalid_scan_concurrency');
  const targets =
    market === 'US'
      ? BROAD_SCAN_UNIVERSE.US
      : market === 'CN'
        ? BROAD_SCAN_UNIVERSE.CN
        : [...BROAD_SCAN_UNIVERSE.US, ...BROAD_SCAN_UNIVERSE.CN];

  let macro = null;
  let fundMap = new Map();
  let newsMap = new Map();
  if (useCacheOnly) {
    macro = loadCachedMacroSnapshot(root);
    newsMap = await fetchBatchNewsFactors(targets, { root, offline: true }).catch(() => new Map());
  } else {
    const [mRes, fRes, nRes] = await Promise.allSettled([
      fetchGlobalMacroSnapshot({ root }),
      fetchBatchFundamentals(targets.map((t) => t.symbol)),
      fetchBatchNewsFactors(targets, { root, concurrency: 6 }),
    ]);
    macro = mRes.status === 'fulfilled' ? mRes.value : loadCachedMacroSnapshot(root);
    if (fRes.status === 'fulfilled') fundMap = fRes.value;
    if (nRes.status === 'fulfilled') newsMap = nRes.value;
  }

  const results = [];
  const errors = [];

  for (let i = 0; i < targets.length; i += concurrency) {
    const batch = targets.slice(i, i + concurrency);
    const settled = await Promise.all(
      batch.map(async (item) => {
        try {
          let bars = [];
          let source = 'local_cache';
          if (useCacheOnly) {
            bars = client.getBars(item.symbol, '1d', SCAN_HISTORY);
          } else {
            const existingQfq = client.getBars(item.symbol, '1d', { limit: 1500 }).some((b) => b.adj_type === 'qfq');
            const isUs = item.symbol.endsWith('.US');
            const fetched = await fetchHistoricalBarsWithFallback(client, item.symbol, '1d', {
              ...SCAN_HISTORY,
              timeoutMs: 8000,
              ...(existingQfq ? {
                requiredAdjustment: 'qfq',
                sourceOrder: isUs ? ['tencent', 'eastmoney', 'yahoo'] : ['eastmoney', 'tencent', 'yahoo'],
                adjustment: isUs ? undefined : 'mult_qfq',
              } : {}),
            });
            bars = fetched.bars;
            source = fetched.source;
          }
          const fundItem = fundMap.get(item.symbol) || null;
          if (!useCacheOnly && fundItem?.quote) {
            const stitched = stitchCompletedQuoteBar(bars, item.symbol, fundItem.quote, Date.now());
            if (stitched.length > bars.length) {
              bars = stitched;
              source = `${source}+quote`;
            }
          }
          if (!bars || bars.length < 70) {
            throw new Error(`bars_insufficient:${bars?.length || 0}`);
          }
          const newsItem = newsMap.get(item.symbol) || null;
          const factorContext = macro || fundItem || newsItem
            ? { macro, fundamentals: fundItem, news: newsItem }
            : null;
          const ev = evaluateSingleSymbolModel(item.symbol, item.name, bars, {
            evalStartDate: '2025-01-01',
            source,
            requireFresh: true,
            includeComparisons: false,
            factorContext,
          });
          // 列表返回精简版（保留完整统计与诊断，图表按需或直接内附精简数据）
          return { ok: true, ev };
        } catch (err) {
          return { ok: false, symbol: item.symbol, name: item.name, error: err.message };
        }
      })
    );
    for (const r of settled) {
      if (r.ok) results.push(r.ev);
      else errors.push({ symbol: r.symbol, name: r.name, error: r.error });
    }
  }

  results.sort((a, b) => a.score - b.score);

  const previewByGroup = {};
  for (const group of ['CN', 'US']) {
    const best = results.find(x => x.group === group && x.verdict.level === 'BUY_READY' && !x.paperBlockedReason)
      ?? results.find(x => x.group === group);
    if (best) previewByGroup[group] = { symbol: best.symbol, bars: best.bars, trades: best.trades };
  }
  const summary = {
    previewByGroup,
    scannedAt: new Date().toISOString(),
    market,
    totalTargets: targets.length,
    succeeded: results.length,
    failed: errors.length,
    liveCount: results.filter((r) => r.source !== 'local_cache').length,
    buyReadyCount: results.filter((r) => r.verdict.level === 'BUY_READY').length,
    budgetReadyCount: results.filter(r => r.verdict.level === 'BUY_READY' && r.suggestedShares > 0).length,
    nearBuyCount: results.filter((r) => r.verdict.level === 'NEAR_BUY').length,
    cautionCount: results.filter((r) => r.verdict.level === 'CAUTION').length,
    macro: macro || null,
    items: results.map(({ bars: _b, trades: _t, ...summaryItem }) => summaryItem),
    errors,
  };

  if (saveCache) {
    try {
      const cachePath = path.join(root, 'data/bluechip_scan_cache.json');
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      writeFileAtomic(cachePath, JSON.stringify(summary, null, 2));
    } catch {
      // non-fatal cache write error
    }
  }
  return summary;
}

export function loadCachedScanResult(root = ROOT) {
  const cachePath = path.join(root, 'data/bluechip_scan_cache.json');
  try {
    return JSON.parse(fs.readFileSync(cachePath, 'utf8'));
  } catch {
    return null;
  }
}
