import { barAvailableMs, isSessionDate } from '../bar-dates.mjs';
import { parseSymbolMeta } from '../symbols.mjs';
import { computeDataAvailableTime, inspectBarSeriesQuality } from './index.mjs';

const DEFAULT_HEADERS = Object.freeze({
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'application/json,text/plain,*/*',
});

const US_EASTMONEY_SECID_HINTS = new Map([
  ['QQQ.US', '105.QQQ'],
  ['QQQM.US', '105.QQQM'],
  ['GOOGL.US', '105.GOOGL'],
  ['NVDA.US', '105.NVDA'],
  ['AAPL.US', '105.AAPL'],
  ['MSFT.US', '105.MSFT'],
  ['AMZN.US', '105.AMZN'],
  ['META.US', '105.META'],
  ['TSLA.US', '105.TSLA'],
  ['COST.US', '105.COST'],
  ['PEP.US', '105.PEP'],
  ['IAU.US', '107.IAU'],
  ['GLD.US', '107.GLD'],
  ['SPY.US', '107.SPY'],
  ['VOO.US', '107.VOO'],
  ['DIA.US', '107.DIA'],
  ['IWM.US', '107.IWM'],
  ['RSP.US', '107.RSP'],
  ['SCHD.US', '107.SCHD'],
  ['VIG.US', '107.VIG'],
  ['VYM.US', '107.VYM'],
  ['XLF.US', '107.XLF'],
  ['XLE.US', '107.XLE'],
  ['XLI.US', '107.XLI'],
  ['XLK.US', '107.XLK'],
  ['XLP.US', '107.XLP'],
  ['XLU.US', '107.XLU'],
  ['XLV.US', '107.XLV'],
  ['XBI.US', '107.XBI'],
  ['AGG.US', '107.AGG'],
  ['TIP.US', '107.TIP'],
  ['LQD.US', '107.LQD'],
  ['TLT.US', '105.TLT'],
  ['IEF.US', '105.IEF'],
  ['SHY.US', '105.SHY'],
  ['SMH.US', '105.SMH'],
  ['KO.US', '106.KO'],
  ['BRK.B.US', '106.BRK_B'],
  ['JNJ.US', '106.JNJ'],
  ['JPM.US', '106.JPM'],
  ['PG.US', '106.PG'],
  ['WMT.US', '106.WMT'],
  ['XOM.US', '106.XOM'],
  ['CVX.US', '106.CVX'],
  ['UNH.US', '106.UNH'],
  ['HD.US', '106.HD'],
  ['TSM.US', '106.TSM'],
  ['BLK.US', '106.BLK'],
]);

const US_TENCENT_SUFFIX_CACHE = new Map();

function fromUnixSeconds(value) {
  const seconds = Number(value);
  if (!Number.isFinite(seconds) || seconds <= 0) return undefined;
  const time = new Date(seconds * 1000);
  return Number.isFinite(+time) ? time.toISOString() : undefined;
}

async function readMarketText(response, source) {
  const body = await response.text();
  // 有些源以 HTTP 200 返回验证码/限流页面，应与标的无数据分别处理。
  if (/access denied|request (?:was )?blocked|forbidden|captcha|too many requests|rate limit exceeded|访问(?:过于|太)?频繁|访问受限|验证码/i.test(body.slice(0, 2048))) {
    throw new Error(`${source}_blocked`);
  }
  return body;
}

async function readMarketJson(response, source) {
  if (typeof response.text !== 'function') return response.json();
  return JSON.parse(await readMarketText(response, source));
}

function toIsoBarDate(date) {
  return String(date ?? '').replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3');
}

async function resolveEastmoneySecid(symbol, fetchImpl, timeoutMs) {
  const meta = parseSymbolMeta(symbol);
  if (meta.market === 'SH') return `1.${meta.code}`;
  if (meta.market === 'SZ') return `0.${meta.code}`;
  if (meta.market === 'HK') return `116.${meta.code}`;
  if (meta.market === 'US') {
    if (US_EASTMONEY_SECID_HINTS.has(meta.symbol)) {
      return US_EASTMONEY_SECID_HINTS.get(meta.symbol);
    }
    try {
      const searchCode = meta.code.replace('.', '_');
      const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(searchCode)}&type=14&count=8`;
      const res = await fetchImpl(url, {
        headers: { ...DEFAULT_HEADERS, Referer: 'https://quote.eastmoney.com/' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.ok) {
        const json = await readMarketJson(res, 'eastmoney');
        const rows = json?.QuotationCodeTable?.Data || [];
        const matched = rows.find(
          (r) => String(r.Code || '').toUpperCase() === meta.code.toUpperCase() && r.QuoteID
        );
        if (matched?.QuoteID) {
          US_EASTMONEY_SECID_HINTS.set(meta.symbol, matched.QuoteID);
          return matched.QuoteID;
        }
      }
    } catch {
      // Fallback to default NASDAQ prefix below
    }
    return `105.${meta.code}`;
  }
  throw new Error(`eastmoney_unsupported_market:${meta.market}`);
}

function toTencentSymbol(symbol) {
  const meta = parseSymbolMeta(symbol);
  if (meta.market === 'SH') return `sh${meta.code}`;
  if (meta.market === 'SZ') return `sz${meta.code}`;
  if (meta.market === 'HK') return `hk${meta.code}`;
  if (meta.market === 'US') return `us${meta.code.replace('.', '_')}`;
  throw new Error(`tencent_unsupported_market:${meta.market}`);
}

function toYahooSymbol(symbol) {
  const meta = parseSymbolMeta(symbol);
  if (meta.market === 'US') return meta.code.replace('.', '-');
  if (meta.market === 'SH') return `${meta.code}.SS`;
  if (meta.market === 'SZ') return `${meta.code}.SZ`;
  if (meta.market === 'HK') return `${meta.code.replace(/^0+/, '').padStart(4, '0')}.HK`;
  throw new Error(`yahoo_unsupported_market:${meta.market}`);
}

function toStooqSymbol(symbol) {
  const meta = parseSymbolMeta(symbol);
  if (meta.market === 'US') return `${meta.code.replace('.', '-').toLowerCase()}.us`;
  throw new Error(`stooq_unsupported_market:${meta.market}`);
}

function buildNormalizedDailyBar({
  symbol,
  market,
  dateStr,
  open,
  high,
  low,
  close,
  volume,
  amount,
  adjFactor = 1.0,
  adjType = 'qfq',
  source,
}) {
  const availableTime = computeDataAvailableTime(dateStr, '1d', market);
  const eventTime = availableTime;
  const o = Number(open);
  const c = Number(close);
  const h = Number(high);
  const l = Number(low);
  // 统一钳制偶发数据源 OHLC 倒挂（如 high < open 或 low > close），仅在正价格有效时修正
  const safeHigh = [o, c, h].every((v) => Number.isFinite(v) && v > 0) ? Math.max(h, o, c) : h;
  const safeLow = [o, c, l].every((v) => Number.isFinite(v) && v > 0) ? Math.min(l, o, c) : l;
  return {
    symbol,
    market,
    timeframe: '1d',
    event_time: eventTime,
    available_time: availableTime,
    open: Number(o.toFixed(4)),
    high: Number(safeHigh.toFixed(4)),
    low: Number(safeLow.toFixed(4)),
    close: Number(c.toFixed(4)),
    volume: Number(volume || 0),
    amount: Number(amount || 0),
    adj_factor: adjFactor,
    adj_type: adjType,
    suspended: Number(volume || 0) === 0 ? 1 : 0,
    source,
  };
}

/**
 * 等比缩放后复权（Multiplicative Forward-Adjustment）：
 * P_mult_qfq(t) = P_hfq(t) * (P_raw(T) / P_hfq(T))
 * 既让最新一根 K 线严格锚定实时市场现价，又保证长历史高股息标的价格严格为正、
 * 完全消除东财/腾讯减法前复权（fqt=1）造成的负股价与假千倍涨幅扭曲。
 */
export function rescaleHfqBarsToCurrentPrice(hfqBars, rawAnchorClose, anchorDate = null) {
  if (!Array.isArray(hfqBars) || hfqBars.length === 0) return [];
  const rawPrice = Number(rawAnchorClose);
  if (!Number.isFinite(rawPrice) || rawPrice <= 0) {
    throw new Error('invalid_raw_anchor_close');
  }
  let anchorBar = null;
  if (anchorDate) {
    anchorBar = hfqBars.find((b) => String(b.event_time || b.eventTime || b.date || '').slice(0, 10) === anchorDate);
  }
  if (!anchorBar) {
    for (let i = hfqBars.length - 1; i >= 0; i -= 1) {
      if (Number(hfqBars[i]?.close) > 0) {
        anchorBar = hfqBars[i];
        break;
      }
    }
  }
  const hfqAnchor = Number(anchorBar?.close);
  if (!Number.isFinite(hfqAnchor) || hfqAnchor <= 0) {
    throw new Error('invalid_hfq_anchor_close');
  }
  const scale = rawPrice / hfqAnchor;
  return hfqBars.map((b) => {
    const o = Number(b.open) * scale;
    const c = Number(b.close) * scale;
    const h = Number(b.high) * scale;
    const l = Number(b.low) * scale;
    const safeH = [o, c, h].every((v) => Number.isFinite(v) && v > 0) ? Math.max(h, o, c) : h;
    const safeL = [o, c, l].every((v) => Number.isFinite(v) && v > 0) ? Math.min(l, o, c) : l;
    return {
      ...b,
      open: Number(o.toFixed(4)),
      high: Number(safeH.toFixed(4)),
      low: Number(safeL.toFixed(4)),
      close: Number(c.toFixed(4)),
      adj_factor: Number(scale.toFixed(6)),
      adj_type: 'qfq',
    };
  });
}

/**
 * 东方财富免费行情/K线适配器（主抓 A 股、场内 ETF、港股复权日线）
 * 支持 options.adjustment: 'qfq' (默认 fqt=1，遇负价自动降级为 mult_qfq) | 'mult_qfq' (fqt=2 锚定现价) | 'hfq' (fqt=2) | 'raw' (fqt=0)
 */
export function createEastmoneyAdapter({ fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  async function fetchEastmoneyKlineRows(secid, meta, fqt, beg, end, limit) {
    const adjType = fqt === 2 ? 'hfq' : fqt === 0 ? 'raw' : 'qfq';
    const url = `https://push2his.eastmoney.com/api/qt/stock/kline/get?secid=${secid}&fields1=f1,f2,f3,f4,f5,f6&fields2=f51,f52,f53,f54,f55,f56,f57,f58&klt=101&fqt=${fqt}&beg=${beg}&end=${end}&lmt=${limit}`;
    const res = await fetchImpl(url, {
      headers: { ...DEFAULT_HEADERS, Referer: 'https://quote.eastmoney.com/' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`eastmoney_kline_http_${res.status}`);
    const json = await readMarketJson(res, 'eastmoney');
    const klines = json?.data?.klines;
    if (!Array.isArray(klines) || klines.length === 0) {
      throw new Error(`eastmoney_kline_empty:${meta.symbol}`);
    }
    return klines.map((line) => {
      const [dateStr, open, close, high, low, volume, amount] = line.split(',');
      return buildNormalizedDailyBar({
        symbol: meta.symbol,
        market: meta.market,
        dateStr,
        open,
        high,
        low,
        close,
        volume,
        amount,
        adjType,
        source: 'eastmoney',
      });
    });
  }

  return Object.freeze({
    name: 'eastmoney',
    async fetchQuote(rawSymbol) {
      const meta = parseSymbolMeta(rawSymbol);
      const secid = await resolveEastmoneySecid(meta.symbol, fetchImpl, timeoutMs);
      const url = `https://push2.eastmoney.com/api/qt/stock/get?secid=${secid}&fields=f43,f44,f45,f46,f47,f48,f57,f58,f60,f124,f152`;
      const res = await fetchImpl(url, {
        headers: { ...DEFAULT_HEADERS, Referer: 'https://quote.eastmoney.com/' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`eastmoney_quote_http_${res.status}`);
      const json = await readMarketJson(res, 'eastmoney');
      const d = json?.data;
      if (!d || d.f43 === '-' || d.f43 === undefined) {
        throw new Error(`eastmoney_quote_empty:${meta.symbol}`);
      }
      const scale = Math.pow(10, Number(d.f152 ?? 2));
      return {
        symbol: meta.symbol,
        price: Number(d.f43) / scale,
        high: Number(d.f44) / scale,
        low: Number(d.f45) / scale,
        open: Number(d.f46) / scale,
        prevClose: Number(d.f60) / scale,
        volume: Number(d.f47 || 0),
        amount: Number(d.f48 || 0),
        eventTime: fromUnixSeconds(d.f124),
      };
    },
    async fetchBars(rawSymbol, timeframe = '1d', options = {}) {
      if (timeframe !== '1d') {
        throw new Error(`eastmoney_timeframe_unsupported:${timeframe}`);
      }
      const meta = parseSymbolMeta(rawSymbol);
      const secid = await resolveEastmoneySecid(meta.symbol, fetchImpl, timeoutMs);
      const limit = options.limit || 1200;
      const beg = (options.startDate || '20200101').replace(/-/g, '');
      const end = (options.endDate || '20500101').replace(/-/g, '');
      const mode = options.adjustment || 'qfq';

      const fetchMultQfq = async () => {
        const hfqBars = await fetchEastmoneyKlineRows(secid, meta, 2, beg, end, limit);
        const rawTail = await fetchEastmoneyKlineRows(secid, meta, 0, beg, end, 10);
        const rawByDate = new Map(rawTail.map((b) => [b.event_time.slice(0, 10), b]));
        let anchorDate = null;
        let anchorRawClose = null;
        for (let i = hfqBars.length - 1; i >= 0; i -= 1) {
          const d = hfqBars[i].event_time.slice(0, 10);
          const rawMatch = rawByDate.get(d);
          if (rawMatch && rawMatch.close > 0 && hfqBars[i].close > 0) {
            anchorDate = d;
            anchorRawClose = rawMatch.close;
            break;
          }
        }
        if (anchorRawClose == null) {
          const lastRaw = rawTail.at(-1);
          anchorRawClose = lastRaw?.close;
        }
        return rescaleHfqBarsToCurrentPrice(hfqBars, anchorRawClose, anchorDate);
      };

      if (mode === 'mult_qfq') return fetchMultQfq();
      if (mode === 'hfq') return fetchEastmoneyKlineRows(secid, meta, 2, beg, end, limit);
      if (mode === 'raw') return fetchEastmoneyKlineRows(secid, meta, 0, beg, end, limit);

      const qfqBars = await fetchEastmoneyKlineRows(secid, meta, 1, beg, end, limit);
      const hasNonPositive = qfqBars.some((b) => !(b.open > 0 && b.high > 0 && b.low > 0 && b.close > 0));
      if (hasNonPositive && options.allowAutoMultQfq !== false) {
        try {
          return await fetchMultQfq();
        } catch {
          return qfqBars;
        }
      }
      return qfqBars;
    },
  });
}

/**
 * 新浪沪深 240 分钟日线和美股日线均按接口原价入库（raw）。这里没有使用复权因子；
 * A 股的前复权历史由腾讯 qfqday 或东财 fqt=1 提供。
 */
export function createSinaAdapter({ fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  return Object.freeze({
    name: 'sina',
    async fetchBars(rawSymbol, timeframe = '1d', options = {}) {
      if (timeframe !== '1d') throw new Error(`sina_timeframe_unsupported:${timeframe}`);
      const meta = parseSymbolMeta(rawSymbol);
      const isUS = meta.market === 'US';
      const limit = Number(options.limit) || 1200;
      const startDate = toIsoBarDate(options.startDate);
      const endDate = toIsoBarDate(options.endDate);
      let url;
      if (isUS) {
        url = `https://stock.finance.sina.com.cn/usstock/api/jsonp_v2.php/var=/US_MinKService.getDailyK?symbol=${meta.code.toLowerCase()}`;
      } else if (meta.market === 'SH' || meta.market === 'SZ') {
        const symbol = `${meta.market.toLowerCase()}${meta.code}`;
        // 该接口从今天倒数 datalen 根。查询历史截止日时须连同期后区间一起取回。
        const daysSinceEnd = endDate
          ? Math.max(0, Math.ceil((Date.now() - Date.parse(endDate)) / 86_400_000))
          : 0;
        url = `https://money.finance.sina.com.cn/quotes_service/api/json_v2.php/CN_MarketData.getKLineData?symbol=${symbol}&scale=240&ma=no&datalen=${limit + daysSinceEnd}`;
      } else {
        throw new Error(`sina_unsupported_market:${meta.market}`);
      }

      const res = await fetchImpl(url, {
        headers: { ...DEFAULT_HEADERS, Referer: 'https://finance.sina.com.cn/' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`sina_kline_http_${res.status}`);
      const text = (await readMarketText(res, 'sina')).trim().replace(/^(?:\/\*[\s\S]*?\*\/\s*)+/, '');
      // Accept JSON arrays and Sina's JSONP/assignment envelopes, never text containing an incidental array.
      const wrapped = text.match(/^(?:(?:var\s+)?[\w$]+\s*=\s*|[\w$.]+\s*(?=\())(.*?);?$/s);
      let payload = (wrapped?.[1] ?? text).trim();
      if (wrapped && payload.startsWith('(') && payload.endsWith(')')) payload = payload.slice(1, -1);
      let rows;
      try { rows = JSON.parse(payload); }
      catch { throw new Error(`sina_kline_invalid_payload:${meta.symbol}`); }
      if (!Array.isArray(rows)) throw new Error(`sina_kline_invalid_payload:${meta.symbol}`);
      const byDate = new Map();
      for (const row of rows) {
        const dateStr = String(row?.d ?? row?.day ?? '').slice(0, 10);
        if (!isSessionDate(dateStr) || (startDate && dateStr < startDate)
            || (endDate && dateStr > endDate)) continue;
        const open = Number(row.o ?? row.open);
        const high = Number(row.h ?? row.high);
        const low = Number(row.l ?? row.low);
        const close = Number(row.c ?? row.close);
        const rawVolume = row.v ?? row.volume;
        const volume = rawVolume == null || rawVolume === '' ? NaN : Number(rawVolume);
        const amount = Number(row.amount ?? NaN);
        if (![open, high, low, close].every((p) => Number.isFinite(p) && p > 0)
            || high < Math.max(open, close) || low > Math.min(open, close)
            || !Number.isFinite(volume) || volume < 0 || !Number.isFinite(close * volume)) continue;
        byDate.set(dateStr, buildNormalizedDailyBar({
          symbol: meta.symbol,
          market: meta.market,
          dateStr,
          open, high, low, close, volume,
          // 缺少明确的成交额字段时，与 Yahoo 日线相同，按收盘价 × 成交量估算。
          amount: Number.isFinite(amount) && amount >= 0 ? amount : close * volume,
          adjType: 'raw',
          source: 'sina',
        }));
      }
      if (!byDate.size) throw new Error(`sina_kline_empty:${meta.symbol}`);
      return [...byDate.values()].sort((a, b) => a.event_time.localeCompare(b.event_time)).slice(-limit);
    },
  });
}

/**
 * 腾讯财经免费行情/K线备用源（A股/ETF/港股）
 */
export function createTencentAdapter({ fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  return Object.freeze({
    name: 'tencent',
    async fetchQuote(rawSymbol) {
      const meta = parseSymbolMeta(rawSymbol);
      const txSym = toTencentSymbol(meta.symbol);
      const url = `https://qt.gtimg.cn/q=${txSym}`;
      const res = await fetchImpl(url, {
        headers: DEFAULT_HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`tencent_quote_http_${res.status}`);
      const text = await readMarketText(res, 'tencent');
      const match = text.match(/="([^"]+)"/);
      if (!match) throw new Error(`tencent_quote_empty:${meta.symbol}`);
      const parts = match[1].split('~');
      const price = Number(parts[3]);
      if (!Number.isFinite(price) || price <= 0) {
        throw new Error(`tencent_quote_invalid_price:${meta.symbol}`);
      }
      const time = parts[30]?.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
      const eventTime = time && meta.market !== 'US'
        ? `${time[1]}-${time[2]}-${time[3]}T${time[4]}:${time[5]}:${time[6]}+08:00` : undefined;
      return {
        symbol: meta.symbol,
        price,
        prevClose: Number(parts[4] || price),
        open: Number(parts[5] || price),
        high: Number(parts[33] || price),
        low: Number(parts[34] || price),
        volume: Number(parts[6] || 0),
        amount: Number(parts[37] || 0),
        eventTime,
      };
    },
    async fetchBars(rawSymbol, timeframe = '1d', options = {}) {
      if (timeframe !== '1d') {
        throw new Error(`tencent_timeframe_unsupported:${timeframe}`);
      }
      const meta = parseSymbolMeta(rawSymbol);
      const limit = options.limit || 1200;

      // 美股专用 Tencent usfqkline 接口，自动探测并缓存 .OQ (纳斯达克) / .N (纽交所) / .AM (NYSE Arca ETF) / .A (美交所) 后缀
      if (meta.market === 'US') {
        const cachedSuffix = US_TENCENT_SUFFIX_CACHE.get(meta.symbol);
        const allSuffixes = ['.OQ', '.N', '.AM', '.A'];
        const suffixCandidates = cachedSuffix
          ? [cachedSuffix, ...allSuffixes.filter((s) => s !== cachedSuffix)]
          : allSuffixes;
        const startDateStr = toIsoBarDate(options.startDate) || '2024-01-01';
        const endDateStr = toIsoBarDate(options.endDate) || new Date().toISOString().slice(0, 10);
        const startYear = Number(startDateStr.slice(0, 4)) || 2024;
        const endYear = Math.max(startYear, Number(endDateStr.slice(0, 4)) || startYear);
        const usSegments = [];
        if (options.startDate && endYear - startYear >= 2) {
          for (let y = startYear; y <= endYear; y += 2) {
            const segStart = y === startYear ? startDateStr : `${y}-01-01`;
            const segEnd = y + 1 >= endYear ? endDateStr : `${y + 1}-12-31`;
            usSegments.push([segStart, segEnd]);
          }
        } else {
          usSegments.push([startDateStr, endDateStr]);
        }
        let bestCandidate = null;
        const fastAcceptCount = Math.min(limit, 5);
        const isBetterCandidate = (cand, best) => {
          if (!cand || cand.map.size === 0) return false;
          if (!best || best.map.size === 0) return true;
          const candMulti = cand.map.size > 1 ? 1 : 0;
          const bestMulti = best.map.size > 1 ? 1 : 0;
          if (candMulti !== bestMulti) return candMulti > bestMulti;
          // 防止退市/转板遗留旧后缀（如 usIEF.AM 停在 2017 年）盖过现役后缀（usIEF.OQ 到最新日）
          const candLatestMs = Date.parse(`${cand.latestDate}T00:00:00Z`) || 0;
          const bestLatestMs = Date.parse(`${best.latestDate}T00:00:00Z`) || 0;
          if (Math.abs(candLatestMs - bestLatestMs) > 90 * 86400000) {
            return candLatestMs > bestLatestMs;
          }
          if (cand.hasQfq !== best.hasQfq) return cand.hasQfq;
          return cand.map.size > best.map.size;
        };
        for (const suffix of suffixCandidates) {
          const txSym = `us${meta.code}${suffix}`;
          const candidateMap = new Map();
          let suffixMatched = false;
          let hasQfq = false;
          let latestDate = '';
          for (const [segStart, segEnd] of usSegments) {
            const segLimit = Math.min(limit, 640);
            const url = `https://web.ifzq.gtimg.cn/appstock/app/usfqkline/get?param=${encodeURIComponent(txSym)},day,${segStart},${segEnd},${segLimit},qfq`;
            const res = await fetchImpl(url, {
              headers: DEFAULT_HEADERS,
              signal: AbortSignal.timeout(timeoutMs),
            });
            if (res.status === 404) {
              if (!suffixMatched) break;
              continue;
            }
            if (!res.ok) throw new Error(`tencent_kline_http_${res.status}`);
            const json = await readMarketJson(res, 'tencent');
            const bucket = json?.data?.[txSym];
            const rows = bucket?.qfqday?.length ? bucket.qfqday : bucket?.day;
            if (!Array.isArray(rows) || rows.length === 0) {
              if (!suffixMatched && usSegments.length === 1) break;
              continue;
            }
            // 腾讯对错误交易所后缀（如纽交所股票查 .OQ）仍可能返回 1 条占位日线，不将其误判为有效后缀
            if (rows === bucket.qfqday || rows.length > 1) {
              suffixMatched = true;
            }
            if (rows === bucket.qfqday) hasQfq = true;
            for (const r of rows) {
              if (!Array.isArray(r) || !r[0] || r[0] < startDateStr || r[0] > endDateStr) continue;
              if (r[0] > latestDate) latestDate = r[0];
              candidateMap.set(
                r[0],
                buildNormalizedDailyBar({
                  symbol: meta.symbol,
                  market: meta.market,
                  dateStr: r[0],
                  open: r[1],
                  close: r[2],
                  high: r[3],
                  low: r[4],
                  volume: r[5],
                  amount: Number(r[8] || Number(r[5] || 0) * Number(r[2] || 0)),
                  adjType: rows === bucket.qfqday ? 'qfq' : 'raw',
                  source: 'tencent',
                })
              );
            }
          }
          const cand = { suffix, map: candidateMap, hasQfq, latestDate };
          if (isBetterCandidate(cand, bestCandidate)) {
            bestCandidate = cand;
          }
          const endMs = Date.parse(`${endDateStr}T00:00:00Z`) || Date.now();
          const latestMs = Date.parse(`${cand.latestDate}T00:00:00Z`) || 0;
          const isRecent = cand.latestDate && (endMs - latestMs <= 120 * 86400000);
          if (bestCandidate && bestCandidate.map.size >= fastAcceptCount && (isRecent || usSegments.length === 1) && bestCandidate.hasQfq) {
            break;
          }
        }
        if (bestCandidate && bestCandidate.map.size > 0) {
          US_TENCENT_SUFFIX_CACHE.set(meta.symbol, bestCandidate.suffix);
        }
        const sortedUs = [...(bestCandidate?.map.values() || [])].sort((a, b) => a.event_time.localeCompare(b.event_time));
        if (sortedUs.length === 0) {
          throw new Error(`tencent_us_kline_empty:${meta.symbol}`);
        }
        return sortedUs.slice(-limit);
      }

      const txSym = toTencentSymbol(meta.symbol);

      // 腾讯 fqkline 单次请求上限约 640 根日线；当指定较早的 startDate 时，按 2 年分段拉取并去重拼接，避免 2020-2023 历史被截断
      const segments = [];
      if (options.startDate) {
        const startYear = Number(String(options.startDate).slice(0, 4)) || 2020;
        const endDateStr = options.endDate || new Date().toISOString().slice(0, 10);
        const endYear = Math.max(startYear, Number(String(endDateStr).slice(0, 4)) || 2026);
        for (let y = startYear; y <= endYear; y += 2) {
          const segStart = y === startYear ? options.startDate : `${y}-01-01`;
          const segEnd = y + 1 >= endYear ? endDateStr : `${y + 1}-12-31`;
          segments.push(
            `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${txSym},day,${segStart},${segEnd},640,qfq`
          );
        }
      } else {
        segments.push(
          `https://web.ifzq.gtimg.cn/appstock/app/fqkline/get?param=${txSym},day,,,${limit},qfq`
        );
      }

      const byDate = new Map();
      for (const url of segments) {
        const res = await fetchImpl(url, {
          headers: DEFAULT_HEADERS,
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) throw new Error(`tencent_kline_http_${res.status}`);
        const json = await readMarketJson(res, 'tencent');
        const bucket = json?.data?.[txSym];
        const rows = bucket?.qfqday?.length ? bucket.qfqday : bucket?.day;
        if (!Array.isArray(rows)) continue;
        for (const r of rows) {
          if (!Array.isArray(r) || !r[0]) continue;
          byDate.set(
            r[0],
            buildNormalizedDailyBar({
              symbol: meta.symbol,
              market: meta.market,
              dateStr: r[0],
              open: r[1],
              close: r[2],
              high: r[3],
              low: r[4],
              volume: r[5],
              amount: Number(r[8] || Number(r[5] || 0) * Number(r[2] || 0)),
              adjType: rows === bucket.qfqday ? 'qfq' : 'raw',
              source: 'tencent',
            })
          );
        }
      }

      const merged = [...byDate.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map((entry) => entry[1]);
      if (merged.length === 0) {
        throw new Error(`tencent_kline_empty:${meta.symbol}`);
      }
      return merged.slice(-limit);
    },
  });
}

/**
 * Yahoo Finance 免费历史复权日线与行情（美股主源，亦支持跨市场）
 */
export function createYahooAdapter({ fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  return Object.freeze({
    name: 'yahoo',
    async fetchQuote(rawSymbol) {
      const meta = parseSymbolMeta(rawSymbol);
      const ySym = toYahooSymbol(meta.symbol);
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ySym)}?range=5d&interval=1d`;
      const res = await fetchImpl(url, {
        headers: DEFAULT_HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`yahoo_quote_http_${res.status}`);
      const json = await readMarketJson(res, 'yahoo');
      const result = json?.chart?.result?.[0];
      const m = result?.meta;
      if (!m || !Number.isFinite(Number(m.regularMarketPrice)) || Number(m.regularMarketPrice) <= 0) {
        throw new Error(`yahoo_quote_empty:${meta.symbol}`);
      }
      const eventTime = fromUnixSeconds(m.regularMarketTime);
      const sessionDay = eventTime && m.exchangeTimezoneName
        ? new Intl.DateTimeFormat('en-CA', { timeZone: m.exchangeTimezoneName }).format(new Date(eventTime))
        : eventTime?.slice(0, 10);
      const dayOf = t => sessionDay && m.exchangeTimezoneName
        ? new Intl.DateTimeFormat('en-CA', { timeZone: m.exchangeTimezoneName }).format(new Date(t))
        : t.slice(0, 10);
      const closes = result.indicators?.quote?.[0]?.close || [];
      let lastClose;
      for (let i = (result.timestamp?.length ?? 0) - 1; i >= 0; i--) {
        const time = fromUnixSeconds(result.timestamp[i]);
        if (time && sessionDay && dayOf(time) < sessionDay && Number(closes[i]) > 0) {
          lastClose = closes[i]; break;
        }
      }
      return {
        symbol: meta.symbol,
        price: Number(m.regularMarketPrice),
        prevClose: Number(m.previousClose ?? lastClose ?? m.chartPreviousClose ?? m.regularMarketPrice),
        open: Number(m.regularMarketDayOpen ?? m.regularMarketPrice),
        high: Number(m.regularMarketDayHigh ?? m.regularMarketPrice),
        low: Number(m.regularMarketDayLow ?? m.regularMarketPrice),
        volume: Number(m.regularMarketVolume || 0),
        amount: Number(m.regularMarketVolume || 0) * Number(m.regularMarketPrice),
        eventTime: eventTime,
      };
    },
    async fetchBars(rawSymbol, timeframe = '1d', options = {}) {
      if (timeframe !== '1d') {
        throw new Error(`yahoo_timeframe_unsupported:${timeframe}`);
      }
      const meta = parseSymbolMeta(rawSymbol);
      const ySym = toYahooSymbol(meta.symbol);
      const startDate = toIsoBarDate(options.startDate);
      const endDate = toIsoBarDate(options.endDate);
      let queryParams;
      if (startDate && isSessionDate(startDate)) {
        const period1 = Math.floor(Date.parse(`${startDate}T00:00:00Z`) / 1000) - 86400;
        const period2 =
          endDate && isSessionDate(endDate)
            ? Math.floor(Date.parse(`${endDate}T23:59:59Z`) / 1000) + 86400
            : Math.floor(Date.now() / 1000) + 86400;
        queryParams = `period1=${period1}&period2=${period2}&interval=1d&events=div,split`;
      } else {
        const range = options.range || '5y';
        queryParams = `range=${range}&interval=1d&events=div,split`;
      }
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(ySym)}?${queryParams}`;
      const res = await fetchImpl(url, {
        headers: DEFAULT_HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`yahoo_kline_http_${res.status}`);
      const json = await readMarketJson(res, 'yahoo');
      const result = json?.chart?.result?.[0];
      const timestamps = result?.timestamp;
      const quote = result?.indicators?.quote?.[0];
      const adjclose = result?.indicators?.adjclose?.[0]?.adjclose;
      if (!Array.isArray(timestamps) || !quote || timestamps.length === 0) {
        throw new Error(`yahoo_kline_empty:${meta.symbol}`);
      }

      const tz = result?.meta?.exchangeTimezoneName;
      let dateFmt = null;
      if (tz) {
        try {
          dateFmt = new Intl.DateTimeFormat('en-CA', { timeZone: tz });
        } catch {
          dateFmt = null;
        }
      }

      const byDate = new Map();
      for (let i = 0; i < timestamps.length; i += 1) {
        const rawClose = Number(quote.close?.[i]);
        const rawOpen = Number(quote.open?.[i]);
        const rawHigh = Number(quote.high?.[i]);
        const rawLow = Number(quote.low?.[i]);
        if (![rawOpen, rawHigh, rawLow, rawClose].every(v => Number.isFinite(v) && v > 0)
            || timestamps[i] == null || !Number.isFinite(+new Date(timestamps[i] * 1000))) {
          continue;
        }
        const dt = new Date(timestamps[i] * 1000);
        const dateStr = dateFmt ? dateFmt.format(dt) : dt.toISOString().slice(0, 10);
        if (!isSessionDate(dateStr) || (startDate && dateStr < startDate) || (endDate && dateStr > endDate)) {
          continue;
        }
        const adj = Number(adjclose?.[i]);
        const factor = Number.isFinite(adj) && adj > 0 ? adj / rawClose : 1;
        const vol = Number(quote.volume?.[i] || 0);
        byDate.set(
          dateStr,
          buildNormalizedDailyBar({
            symbol: meta.symbol,
            market: meta.market,
            dateStr,
            open: rawOpen * factor,
            high: rawHigh * factor,
            low: rawLow * factor,
            close: rawClose * factor,
            volume: vol,
            amount: vol * rawClose,
            adjFactor: Number(factor.toFixed(6)),
            source: 'yahoo',
          })
        );
      }
      const bars = [...byDate.entries()]
        .sort((a, b) => a[0].localeCompare(b[0]))
        .map((entry) => entry[1]);
      if (bars.length === 0) {
        throw new Error(`yahoo_kline_parsed_empty:${meta.symbol}`);
      }
      const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : null;
      return limit ? bars.slice(-limit) : bars;
    },
  });
}

/**
 * Stooq 免费美股历史日线备用源（无 crumb/token，适合做 Yahoo 断联回退）
 */
export function createStooqAdapter({ fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  return Object.freeze({
    name: 'stooq',
    async fetchBars(rawSymbol, timeframe = '1d', options = {}) {
      if (timeframe !== '1d') {
        throw new Error(`stooq_timeframe_unsupported:${timeframe}`);
      }
      const meta = parseSymbolMeta(rawSymbol);
      const sSym = toStooqSymbol(meta.symbol);
      const url = `https://stooq.com/q/d/l/?s=${encodeURIComponent(sSym)}&i=d`;
      const res = await fetchImpl(url, {
        headers: DEFAULT_HEADERS,
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) throw new Error(`stooq_kline_http_${res.status}`);
      const text = await readMarketText(res, 'stooq');
      const lines = text.trim().split(/\r?\n/);
      if (lines.length < 2 || !lines[0].startsWith('Date,')) {
        throw new Error(`stooq_kline_empty:${meta.symbol}`);
      }
      const startDate = toIsoBarDate(options.startDate);
      const endDate = toIsoBarDate(options.endDate);
      const limit = options.limit || 1500;
      const bars = [];
      for (let i = 1; i < lines.length; i += 1) {
        const [dateStr, open, high, low, close, volume] = lines[i].split(',');
        if (!dateStr || !isSessionDate(dateStr) || (startDate && dateStr < startDate) || (endDate && dateStr > endDate)) {
          continue;
        }
        if (!Number.isFinite(Number(close)) || Number(close) <= 0) {
          continue;
        }
        const vol = Number(volume || 0);
        bars.push(
          buildNormalizedDailyBar({
            symbol: meta.symbol,
            market: meta.market,
            dateStr,
            open,
            high,
            low,
            close,
            volume: vol,
            amount: vol * Number(close),
            source: 'stooq',
          })
        );
      }
      if (bars.length === 0) {
        throw new Error(`stooq_kline_empty:${meta.symbol}`);
      }
      return bars.slice(-limit);
    },
  });
}

export function registerLiveMarketAdapters(client, options = {}) {
  client.registerSource('sina', createSinaAdapter(options));
  client.registerSource('eastmoney', createEastmoneyAdapter(options));
  client.registerSource('tencent', createTencentAdapter(options));
  client.registerSource('yahoo', createYahooAdapter(options));
  client.registerSource('stooq', createStooqAdapter(options));
  return client;
}

const CN_BAR_SOURCES = ['tencent', 'sina', 'eastmoney', 'yahoo'];
const DAILY_BAR_SOURCES = {
  US: ['sina', 'tencent', 'eastmoney', 'yahoo', 'stooq'],
  SH: CN_BAR_SOURCES,
  SZ: CN_BAR_SOURCES,
  HK: ['eastmoney', 'tencent', 'yahoo'],
};

function stabilizeQfqOverlap(bars, existingBars) {
  if (!Array.isArray(bars) || !bars.length || !Array.isArray(existingBars) || !existingBars.length) return bars;
  if (!bars.every((b) => (b.adj_type ?? b.adjType ?? 'qfq') === 'qfq')) return bars;
  const existingQfq = existingBars.filter((b) => (b.adj_type ?? b.adjType ?? 'qfq') === 'qfq');
  if (existingQfq.length < 5) return bars;
  const dateOf = (b) => String(b.event_time || b.eventTime || '').slice(0, 10);
  const oldByDate = new Map(existingQfq.map((b) => [dateOf(b), b]));
  const overlaps = [];
  for (const b of bars) {
    const oldB = oldByDate.get(dateOf(b));
    if (oldB && !oldB.suspended && !b.suspended && Number(oldB.close) > 0 && Number(b.close) > 0) {
      overlaps.push([oldB, b]);
    }
  }
  const tail = overlaps.slice(-20);
  if (tail.length < 5) return bars;
  const ratios = tail.map(([oldB, newB]) => Number(oldB.close) / Number(newB.close));
  const minR = Math.min(...ratios);
  const maxR = Math.max(...ratios);
  const anchorRatio = ratios.at(-1);
  if (maxR / minR - 1 > 0.0005 || Math.abs(anchorRatio - 1) > 0.001) return bars;
  const latestOldDate = dateOf(existingQfq.at(-1));
  return bars.map((b) => {
    const d = dateOf(b);
    if (d <= latestOldDate && oldByDate.has(d)) {
      const oldB = oldByDate.get(d);
      if (!oldB.suspended && Number(oldB.volume) > 0) return oldB;
    }
    if (d > latestOldDate && Math.abs(anchorRatio - 1) > 1e-9) {
      const o = Number((Number(b.open) * anchorRatio).toFixed(4));
      const c = Number((Number(b.close) * anchorRatio).toFixed(4));
      const hRaw = Number((Number(b.high) * anchorRatio).toFixed(4));
      const lRaw = Number((Number(b.low) * anchorRatio).toFixed(4));
      return {
        ...b,
        open: o,
        close: c,
        high: [o, c, hRaw].every((v) => Number.isFinite(v) && v > 0) ? Math.max(hRaw, o, c) : hRaw,
        low: [o, c, lRaw].every((v) => Number.isFinite(v) && v > 0) ? Math.min(lRaw, o, c) : lRaw,
      };
    }
    return b;
  });
}

/**
 * 日线按市场顺序回退。preferCacheWithinMs 默认关闭，开启时按写入时间和 limit 检查缓存。
 */
export async function fetchHistoricalBarsWithFallback(client, rawSymbol, timeframe = '1d', options = {}) {
  const nowIso = options.nowIso || new Date().toISOString();
  const meta = parseSymbolMeta(rawSymbol);
  const order = options.sourceOrder || DAILY_BAR_SOURCES[meta.market] || [];
  const asOfMs = Math.min(Date.parse(nowIso), Date.parse(options.asOfTime ?? nowIso));
  if (!Number.isFinite(asOfMs)) throw new Error('invalid_bar_as_of_time');
  const asOfTime = new Date(asOfMs).toISOString();
  const startDate = toIsoBarDate(options.startDate);
  const endDate = toIsoBarDate(options.endDate);
  function inWindow(rows, requiredAdjustment) {
    if (!Array.isArray(rows)) return [];
    const byDate = new Map();
    for (const bar of rows) {
      const time = bar?.event_time || bar?.eventTime;
      if (!time || bar.symbol !== meta.symbol || (bar.timeframe && bar.timeframe !== timeframe)) continue;
      const date = String(time).slice(0, 10);
      if (!isSessionDate(date) || (startDate && date < startDate) || (endDate && date > endDate)) continue;
      const available = timeframe === '1d' ? barAvailableMs(bar, date, meta.market)
        : Date.parse(bar.available_time || bar.availableTime || time);
      if (!Number.isFinite(available) || available > asOfMs) continue;
      if (!inspectBarSeriesQuality([bar]).valid) continue;
      if (requiredAdjustment && (bar.adj_type ?? bar.adjType ?? 'qfq') !== requiredAdjustment) continue;
      byDate.set(timeframe === '1d' ? date : time, bar);
    }
    return [...byDate.values()].sort((a, b) => Date.parse(a.event_time || a.eventTime) - Date.parse(b.event_time || b.eventTime));
  }
  const errors = [];

  function readCache(limit) {
    const rows = inWindow(client.getBars(meta.symbol, timeframe, {
      limit,
      startDate: options.startDate,
      endDate: options.endDate,
      asOfTime,
    }));
    if (!rows.length) return null;
    // 切源后旧日期可能仍保留另一种复权口径，只复用最新一段口径一致的日线。
    const adjustment = rows.at(-1).adj_type;
    const lastDifferent = rows.findLastIndex((bar) => bar.adj_type !== adjustment);
    if (options.requiredAdjustment && adjustment !== options.requiredAdjustment) return null;
    const bars = lastDifferent < 0 ? rows : rows.slice(lastDifferent + 1);
    return {
      symbol: meta.symbol,
      source: 'local_cache',
      count: bars.length,
      quality: inspectBarSeriesQuality(bars),
      bars,
      attemptedErrors: errors,
    };
  }

  const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : undefined;
  let cached = readCache(limit ?? 1500);
  const preserveQfq = !options.requiredAdjustment && !options.sourceOrder && options.preserveAdjustment !== false
    && cached?.bars.at(-1)?.adj_type === 'qfq';
  const effectiveRequiredAdj = options.requiredAdjustment || (preserveQfq ? 'qfq' : undefined);
  if (options.preferCacheWithinMs > 0) {
    if (cached && cached.count >= (limit ?? 1200) && cached.quality.valid) {
      const lastWrite = Date.parse(cached.bars.at(-1).recorded_time);
      const ageMs = Date.parse(nowIso) - lastWrite;
      if (ageMs >= 0 && ageMs <= options.preferCacheWithinMs) return cached;
    }
  }

  for (const sourceName of order) {
    const adapter = client.sources.get(sourceName);
    if (!adapter || typeof adapter.fetchBars !== 'function') continue;
    const attemptAt = options.nowIso || new Date().toISOString();
    if (client.isSourceInCooldown(sourceName, attemptAt, meta.market)) {
      errors.push(`${sourceName}:cooldown_skip`);
      continue;
    }
    const startMs = Date.now();
    try {
      const rawFetched = await adapter.fetchBars(meta.symbol, timeframe, { ...options, startDate, endDate, limit });
      const bars = inWindow(rawFetched, effectiveRequiredAdj);
      const quality = inspectBarSeriesQuality(bars);
      if (!quality.valid || bars.length === 0) {
        if (effectiveRequiredAdj && Array.isArray(rawFetched) && rawFetched.length > 0) {
          errors.push(`${sourceName}:adj_mismatch`);
          continue;
        }
        throw new Error(`bar_quality_invalid:${quality.issues.join(',')}`);
      }
      const recordedAt = options.nowIso || new Date().toISOString();
      cached = readCache(limit ?? 1500);
      const latestCached = cached?.bars.at(-1);
      if (latestCached && String(latestCached.event_time).slice(0, 10)
          > String(bars.at(-1).event_time || bars.at(-1).eventTime).slice(0, 10)) {
        client.recordSourceSuccess(sourceName, Date.now() - startMs, recordedAt, meta.market, attemptAt);
        errors.push(`${sourceName}:older_than_cache`);
        continue;
      }
      const stabilized = stabilizeQfqOverlap(bars, cached?.bars);
      const oldBarSet = new Set(cached?.bars || []);
      const changedBars = stabilized.filter((b) => !oldBarSet.has(b));
      if (!latestCached || Date.parse(latestCached.recorded_time) <= Date.parse(attemptAt)
          || latestCached.event_time.slice(0, 10) < (stabilized.at(-1).event_time || stabilized.at(-1).eventTime).slice(0, 10)) {
        if (changedBars.length > 0) client.saveBars(changedBars, recordedAt);
      } else {
        client.recordSourceSuccess(sourceName, Date.now() - startMs, recordedAt, meta.market, attemptAt);
        errors.push(`${sourceName}:newer_concurrent_cache`);
        return cached;
      }
      client.recordSourceSuccess(sourceName, Date.now() - startMs, recordedAt, meta.market, attemptAt);
      const returned = limit ? stabilized.slice(-limit) : stabilized;
      return {
        symbol: meta.symbol,
        source: sourceName,
        count: returned.length,
        quality: returned === stabilized ? quality : inspectBarSeriesQuality(returned),
        bars: returned,
        attemptedErrors: errors,
      };
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      client.recordSourceFailure(sourceName, err, options.nowIso || new Date().toISOString(), meta.market);
      errors.push(`${sourceName}:${msg}`);
    }
  }

  cached = readCache(limit ?? 1500);
  if (cached) return cached;

  throw new Error(`all_bar_sources_failed:${meta.symbol}:${errors.join('|')}`);
}
