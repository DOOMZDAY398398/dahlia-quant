/**
 * 证券代码规范化与各市场交易制度元数据
 * 遵循硬边界：港股（HK）仅做达莉娅自己的观察池，不进入自动选股列表与回测股票池。
 */

export const MARKET_RULES = Object.freeze({
  SH: {
    market: 'SH',
    currency: 'CNY',
    lotSize: 100,
    tPlusOne: true,
    observationOnly: false,
    timezone: 'Asia/Shanghai',
  },
  SZ: {
    market: 'SZ',
    currency: 'CNY',
    lotSize: 100,
    tPlusOne: true,
    observationOnly: false,
    timezone: 'Asia/Shanghai',
  },
  HK: {
    market: 'HK',
    currency: 'HKD',
    lotSize: 100,
    tPlusOne: false,
    observationOnly: true, // 港股只做观察池，不进回测与AG列表
    timezone: 'Asia/Hong_Kong',
  },
  US: {
    market: 'US',
    currency: 'USD',
    lotSize: 1,
    tPlusOne: false,
    observationOnly: false,
    timezone: 'America/New_York',
  },
});

export function normalizeSymbol(rawSymbol) {
  if (!rawSymbol || typeof rawSymbol !== 'string') {
    throw new Error('invalid_symbol');
  }
  const cleaned = rawSymbol.trim().toUpperCase();
  // 处理 GOOGLE -> GOOGL 的常见混淆（量化规范 Phase 6特别指出）
  if (cleaned === 'GOOGLE' || cleaned === 'GOOGLE.US') {
    return 'GOOGL.US';
  }
  if (/^\d{6}\.(SH|SZ)$/.test(cleaned)) {
    return cleaned;
  }
  if (/^(SH|SZ)\d{6}$/.test(cleaned)) {
    return `${cleaned.slice(2)}.${cleaned.slice(0, 2)}`;
  }
  if (/^\d{6}$/.test(cleaned)) {
    const prefix =
      cleaned.startsWith('6') || cleaned.startsWith('5') || cleaned.startsWith('9') ? 'SH' : 'SZ';
    return `${cleaned}.${prefix}`;
  }
  if (/^\d{1,5}\.HK$/.test(cleaned)) {
    const code = cleaned.replace('.HK', '').padStart(5, '0');
    return `${code}.HK`;
  }
  if (/^[A-Z]{1,6}(\.[A-Z])?\.US$/.test(cleaned)) {
    return cleaned;
  }
  if (/^[A-Z]{1,5}(\.[A-Z])?$/.test(cleaned)) {
    return `${cleaned}.US`;
  }
  throw new Error(`unsupported_symbol_format:${rawSymbol}`);
}

const CN_20PCT_ETF_CODES = new Set([
  '159915', // 创业板ETF
  '159949', // 创业板50ETF
  '159952', // 创业板ETF广发
  '159977', // 创业板ETF天弘
  '159967', // 创业板成长ETF
  '159957', // 创业板ETF华夏
  '159971', // 创业板ETF富国
  '159780', // 双创ETF南方
  '159781', // 科创创业ETF易方达
  '159782', // 双创50ETF银华
  '159783', // 双创50ETF华夏
  '159787', // 双创50ETF嘉实
  '159682', // 创业200ETF
  '159387', // 创业板人工智能ETF
  '159363', // 创业板人工智能ETF华宝
]);

function isCnEtfCode(market, code) {
  if (market === 'SH') {
    return code.startsWith('51') || code.startsWith('52') || code.startsWith('56') || code.startsWith('58');
  }
  if (market === 'SZ') {
    return code.startsWith('15') || code.startsWith('16');
  }
  return false;
}

export function parseSymbolMeta(rawSymbol, options = {}) {
  const symbol = normalizeSymbol(rawSymbol);
  const lastDot = symbol.lastIndexOf('.');
  const code = symbol.slice(0, lastDot);
  const market = symbol.slice(lastDot + 1);
  const baseRule = MARKET_RULES[market];
  if (!baseRule) {
    throw new Error(`unknown_market:${market}`);
  }
  const isSt = Boolean(options.isSt);
  const isEtf = isCnEtfCode(market, code);
  const tickDecimals = (market === 'SH' || market === 'SZ') && isEtf ? 3 : 2;
  let priceLimitPct = null;
  if (market === 'SH' || market === 'SZ') {
    if (isSt) {
      priceLimitPct = 0.05; // 主板风险警示股 5%
    } else if (
      code.startsWith('688') ||
      code.startsWith('300') ||
      code.startsWith('301') ||
      (market === 'SH' && (code.startsWith('588') || code.startsWith('589'))) ||
      (market === 'SZ' && CN_20PCT_ETF_CODES.has(code))
    ) {
      priceLimitPct = 0.20; // 科创板 / 创业板及对应 20% 涨跌幅 ETF
    } else {
      priceLimitPct = 0.10; // 沪深主板及常规 ETF 10%
    }
  }
  return {
    symbol,
    code,
    market: baseRule.market,
    currency: baseRule.currency,
    lotSize: baseRule.lotSize,
    tPlusOne: baseRule.tPlusOne,
    observationOnly: baseRule.observationOnly,
    timezone: baseRule.timezone,
    isEtf,
    tickDecimals,
    priceLimitPct,
  };
}

export function isLimitUpOrDown(price, prevClose, priceLimitPct, decimals = 2) {
  if (!priceLimitPct || !prevClose || prevClose <= 0) {
    return { isLimitUp: false, isLimitDown: false, limitUpPrice: null, limitDownPrice: null };
  }
  const precision = Number.isInteger(decimals) && decimals >= 0 ? decimals : 2;
  const limitUpPrice = Number((prevClose * (1 + priceLimitPct)).toFixed(precision));
  const limitDownPrice = Number((prevClose * (1 - priceLimitPct)).toFixed(precision));
  return {
    isLimitUp: price >= limitUpPrice - 1e-6,
    isLimitDown: price <= limitDownPrice + 1e-6,
    limitUpPrice,
    limitDownPrice,
  };
}
