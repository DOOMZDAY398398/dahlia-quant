import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dailyCloseTime, isSessionDate } from '../app/market/bar-dates.mjs';
import { parseSymbolMeta } from '../app/market/symbols.mjs';
import { writeFileAtomic } from '../scripts/workspace-snapshots.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

const DEFAULT_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Accept: 'application/json,text/plain,*/*',
  Referer: 'https://quote.eastmoney.com/',
};

const KNOWN_ETF_SYMBOLS = new Set([
  'SPY.US', 'VOO.US', 'QQQ.US', 'QQQM.US', 'VTI.US', 'IVV.US',
  'SCHD.US', 'VIG.US', 'VYM.US', 'RSP.US', 'DIA.US', 'IWM.US',
  'IAU.US', 'GLD.US', 'SLV.US', 'SMH.US', 'TLT.US', 'IEF.US', 'SHY.US',
  'XLF.US', 'XLE.US', 'XLV.US', 'XLP.US', 'XLU.US', 'XLI.US', 'XLK.US', 'XBI.US',
  'AGG.US', 'TIP.US', 'LQD.US',
]);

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

function round(v, d = 2) {
  if (!Number.isFinite(v)) return null;
  const p = 10 ** d;
  return Math.round(v * p) / p;
}

function clamp(v, lo, hi) {
  return Math.max(lo, Math.min(hi, v));
}

function finiteNum(val) {
  if (val === null || val === undefined || val === '' || val === '-') return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function posNum(val) {
  const n = finiteNum(val);
  return n !== null && n > 0 ? n : null;
}

function nonNeg(val) {
  const n = finiteNum(val);
  return n !== null && n >= 0 ? n : null;
}

function isEtfSymbol(symbol, meta) {
  const sym = meta?.symbol || String(symbol || '').toUpperCase();
  if (meta?.isEtf) return true;
  if (KNOWN_ETF_SYMBOLS.has(sym)) return true;
  if (/^(51|52|56|58|15|16)\d{4}\.(SH|SZ)$/.test(sym)) return true;
  return false;
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function writeJsonSafe(filePath, data) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    writeFileAtomic(filePath, JSON.stringify(data, null, 2));
  } catch {
    // Cache write errors are non-fatal
  }
}

async function fetchJson(url, { fetchImpl = globalThis.fetch, timeoutMs = 4500, headers = DEFAULT_HEADERS } = {}) {
  const res = await fetchImpl(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`http_${res.status}`);
  return res.json();
}

async function fetchText(url, { fetchImpl = globalThis.fetch, timeoutMs = 4500, headers = DEFAULT_HEADERS, encoding = 'utf8' } = {}) {
  const res = await fetchImpl(url, {
    headers,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) throw new Error(`http_${res.status}`);
  if (encoding.toLowerCase() === 'gbk' && typeof res.arrayBuffer === 'function') {
    const buf = await res.arrayBuffer();
    return new TextDecoder('gbk').decode(buf);
  }
  return res.text();
}

export function loadCachedMacroSnapshot(root = ROOT) {
  return readJsonSafe(path.join(root, 'data/macro_intel_cache.json'));
}

function classifyMacroHeadline(title) {
  const t = String(title || '');
  if (/美联储|降息|加息|非农|通胀|CPI|PCE|利率|国债|美债/.test(t)) return '利率/美联储';
  if (/央行|降准|LPR|MLF|财政|国债|政治局|发改委/.test(t)) return '国内政策';
  if (/黄金|金价|央行.*增持黄金|原油|WTI|布伦特|OPEC/.test(t)) return '大宗商品';
  if (/关税|贸易|制裁|汇率|人民币|美元/.test(t)) return '汇率/贸易';
  return '全球宏观';
}

/**
 * 拉取全球宏观实时脉冲：美债/中债收益率与利差、VIX、美元指数、离岸人民币、原油、黄金及最新宏观快讯
 * 严禁修改 data/macro_rates.json（只读兜底），自身缓存至 data/macro_intel_cache.json
 */
export async function fetchGlobalMacroSnapshot({
  root = ROOT,
  fetchImpl = globalThis.fetch,
  offline = false,
  ttlMs = 10 * 60 * 1000,
} = {}) {
  const cachePath = path.join(root, 'data/macro_intel_cache.json');
  const cached = loadCachedMacroSnapshot(root);
  const macroRates = readJsonSafe(path.join(root, 'data/macro_rates.json')) || {};

  if (offline || typeof fetchImpl !== 'function') {
    if (cached) return cached;
    const cn10yPct = finiteNum(macroRates?.cn10y?.cn10yPct) ?? 1.70;
    const us10yPct = finiteNum(macroRates?.usYieldLatest?.y10y);
    const spread10y2y = finiteNum(macroRates?.usYieldLatest?.spread10y2y);
    return {
      fetchedAt: new Date().toISOString(),
      source: 'offline_fallback',
      us10yPct,
      us10yChgBp: null,
      us2yPct: finiteNum(macroRates?.usYieldLatest?.y2y),
      us3mPct: finiteNum(macroRates?.usYieldLatest?.y3m),
      usSpread10y2y: spread10y2y,
      cn10yPct,
      cn2yPct: finiteNum(macroRates?.cn10y?.cn2yPct),
      usCnSpread10y: us10yPct !== null ? round(us10yPct - cn10yPct, 2) : null,
      vix: null,
      vixChgPct: null,
      vixLevel: '未知(离线)',
      dxy: null,
      usdcnh: null,
      wtiOil: null,
      comexGold: null,
      spx: null,
      ndx: null,
      fedTone: 'neutral',
      cnRateRegime: cn10yPct <= 2.1 ? 'domestic_low_rate_dividend_bull' : 'neutral',
      headlines: [],
      headlineSummary: `离线参考：中债10Y ${cn10yPct.toFixed(2)}%${us10yPct !== null ? ` · 美债10Y ${us10yPct.toFixed(2)}%` : ''}`,
    };
  }

  if (cached?.fetchedAt && Date.now() - Date.parse(cached.fetchedAt) < ttlMs && cached.vix !== null) {
    return cached;
  }

  const yahooHeaders = { 'User-Agent': DEFAULT_HEADERS['User-Agent'], Accept: 'application/json' };
  const [emBatchRes, vixRes, tnxRes, cnYieldRes, fastNewsRes, macroSearchRes] = await Promise.allSettled([
    fetchJson(
      'https://push2.eastmoney.com/api/qt/ulist.np/get?fltt=2&invt=2&fields=f2,f3,f4,f12,f13,f14,f124&secids=100.UDI,133.USDCNH,102.CL00Y,101.GC00Y,100.SPX,100.NDX',
      { fetchImpl, timeoutMs: 4500 }
    ),
    fetchJson('https://query1.finance.yahoo.com/v8/finance/chart/%5EVIX?range=5d&interval=1d', {
      fetchImpl, timeoutMs: 4500, headers: yahooHeaders,
    }),
    fetchJson('https://query1.finance.yahoo.com/v8/finance/chart/%5ETNX?range=5d&interval=1d', {
      fetchImpl, timeoutMs: 4500, headers: yahooHeaders,
    }),
    fetchJson(
      'https://datacenter-web.eastmoney.com/api/data/v1/get?reportName=RPTA_WEB_TREASURYYIELD&columns=ALL&sortColumns=SOLAR_DATE&sortTypes=-1&pageNumber=1&pageSize=1',
      { fetchImpl, timeoutMs: 4500 }
    ),
    fetchJson(
      `https://np-weblist.eastmoney.com/comm/web/getFastNewsList?client=web&biz=web_724&fastColumn=102&sortEnd=&pageSize=10&req_trace=${Date.now()}`,
      { fetchImpl, timeoutMs: 4500 }
    ),
    (async () => {
      const param = JSON.stringify({
        uid: '',
        keyword: '美联储 利率 非农 通胀 关税 央行',
        type: ['cmsArticleWebOld'],
        client: 'web',
        clientType: 'web',
        clientVersion: 'curr',
        param: { cmsArticleWebOld: { searchScope: 'default', sort: 'time', pageIndex: 1, pageSize: 6, preTag: '', postTag: '' } },
      });
      const txt = await fetchText(
        `https://search-api-web.eastmoney.com/search/jsonp?cb=cb&param=${encodeURIComponent(param)}`,
        { fetchImpl, timeoutMs: 4500 }
      );
      const clean = txt.trim().replace(/^cb\(/, '').replace(/\);?\s*$/, '');
      return JSON.parse(clean);
    })(),
  ]);

  const byCode = new Map();
  if (emBatchRes.status === 'fulfilled') {
    for (const row of emBatchRes.value?.data?.diff || []) {
      const code = String(row?.f12 || '').toUpperCase();
      if (!code) continue;
      const price = posNum(row.f2);
      const chgPct = finiteNum(row.f3);
      if (price !== null) {
        byCode.set(code, { price: round(price, code === 'USDCNH' ? 4 : 2), chgPct: round(chgPct, 2) });
      }
    }
  }

  let vix = null;
  let vixChgPct = null;
  if (vixRes.status === 'fulfilled') {
    const m = vixRes.value?.chart?.result?.[0]?.meta;
    const p = posNum(m?.regularMarketPrice);
    const prev = posNum(m?.chartPreviousClose ?? m?.previousClose);
    if (p !== null) {
      vix = round(p, 2);
      if (prev) vixChgPct = round(((p - prev) / prev) * 100, 2);
    }
  }

  let us10yPct = finiteNum(macroRates?.usYieldLatest?.y10y);
  let us10yChgBp = null;
  if (tnxRes.status === 'fulfilled') {
    const m = tnxRes.value?.chart?.result?.[0]?.meta;
    const raw = posNum(m?.regularMarketPrice);
    const prevRaw = posNum(m?.chartPreviousClose ?? m?.previousClose);
    if (raw !== null) {
      const norm = raw > 20 ? raw / 10 : raw;
      us10yPct = round(norm, 2);
      if (prevRaw !== null) {
        const prevNorm = prevRaw > 20 ? prevRaw / 10 : prevRaw;
        us10yChgBp = round((norm - prevNorm) * 100, 1);
      }
    }
  }

  let cn10yPct = finiteNum(macroRates?.cn10y?.cn10yPct) ?? 1.70;
  let cn2yPct = finiteNum(macroRates?.cn10y?.cn2yPct);
  let cnYieldDate = macroRates?.cn10y?.date ?? null;
  if (cnYieldRes.status === 'fulfilled') {
    const row = cnYieldRes.value?.result?.data?.[0];
    const v10 = posNum(row?.EMM00166466);
    const v2 = posNum(row?.EMM00588704);
    if (v10 !== null && v10 < 20) {
      cn10yPct = round(v10, 2);
      cnYieldDate = String(row?.SOLAR_DATE || '').slice(0, 10) || cnYieldDate;
    }
    if (v2 !== null && v2 < 20) cn2yPct = round(v2, 2);
  }

  const headlines = [];
  const seenTitles = new Set();
  const pushHeadline = (time, rawTitle, source) => {
    const title = String(rawTitle || '').replace(/<[^>]+>/g, '').trim();
    if (!title || seenTitles.has(title)) return;
    seenTitles.add(title);
    headlines.push({
      time: String(time || '').slice(0, 16),
      title,
      source: source || '东方财富',
      tag: classifyMacroHeadline(title),
    });
  };

  if (macroSearchRes.status === 'fulfilled') {
    for (const art of macroSearchRes.value?.result?.cmsArticleWebOld || []) {
      pushHeadline(art.date, art.title, art.mediaName || '财经资讯');
    }
  }
  if (fastNewsRes.status === 'fulfilled') {
    for (const fn of fastNewsRes.value?.data?.fastNewsList || []) {
      const t = String(fn?.title || '');
      if (/央行|美联储|非农|CPI|降息|加息|黄金|原油|关税|汇率|国债|GDP|PMI/.test(t)) {
        pushHeadline(fn.showTime, t, '7x24快讯');
      }
    }
  }

  const topHeadlines = headlines.slice(0, 5);
  const headlineBlob = topHeadlines.map((h) => h.title).join(' | ');
  const hasHawk = /加息|鹰派|通胀反弹|推迟降息|收紧/.test(headlineBlob);
  const hasDove = /降息|鸽派|宽松|非农.*爆冷|降准/.test(headlineBlob);
  const fedTone = hasHawk && hasDove ? 'mixed_policy_week' : hasHawk ? 'hawkish' : hasDove ? 'dovish' : 'neutral';

  const vixLevel =
    vix === null ? '未知' : vix >= 25 ? '高恐慌避险' : vix >= 18 ? '波动抬升' : '低波平稳';
  const cnRateRegime = cn10yPct <= 2.1 ? 'domestic_low_rate_dividend_bull' : 'neutral';
  const usCnSpread10y = us10yPct !== null ? round(us10yPct - cn10yPct, 2) : null;

  const dxy = byCode.get('UDI') || null;
  const usdcnh = byCode.get('USDCNH') || null;
  const wtiOil = byCode.get('CL00Y') || null;
  const comexGold = byCode.get('GC00Y') || null;
  const spx = byCode.get('SPX') || null;
  const ndx = byCode.get('NDX') || null;

  const parts = [];
  if (us10yPct !== null) parts.push(`美债10Y ${us10yPct.toFixed(2)}%`);
  parts.push(`中债10Y ${cn10yPct.toFixed(2)}%`);
  if (vix !== null) parts.push(`VIX ${vix.toFixed(1)}(${vixLevel})`);
  if (dxy?.price) parts.push(`美元 ${dxy.price}`);
  if (wtiOil?.price) parts.push(`WTI原油 \$${wtiOil.price}`);
  if (comexGold?.price) parts.push(`COMEX金 \$${comexGold.price}`);
  if (topHeadlines[0]) parts.push(`焦点：${topHeadlines[0].title}`);

  const snapshot = {
    fetchedAt: new Date().toISOString(),
    source: 'live_macro',
    us10yPct,
    us10yChgBp,
    us2yPct: finiteNum(macroRates?.usYieldLatest?.y2y),
    us3mPct: finiteNum(macroRates?.usYieldLatest?.y3m),
    usSpread10y2y: finiteNum(macroRates?.usYieldLatest?.spread10y2y),
    cn10yPct,
    cn2yPct,
    cnYieldDate,
    usCnSpread10y,
    vix,
    vixChgPct,
    vixLevel,
    dxy,
    usdcnh,
    wtiOil,
    comexGold,
    spx,
    ndx,
    fedTone,
    cnRateRegime,
    headlines: topHeadlines,
    headlineSummary: parts.join(' · '),
  };

  writeJsonSafe(cachePath, snapshot);
  return snapshot;
}

function toTencentQuoteKey(symbol) {
  const meta = parseSymbolMeta(symbol);
  if (meta.market === 'SH') return `sh${meta.code}`;
  if (meta.market === 'SZ') return `sz${meta.code}`;
  if (meta.market === 'US') return `us${meta.code.replace('.', '_')}`;
  return null;
}

function parseTencentQuoteTime(rawTime, market) {
  const s = String(rawTime || '').trim();
  const compact = s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (compact) {
    const quoteDate = `${compact[1]}-${compact[2]}-${compact[3]}`;
    const tz = market === 'US' ? '-05:00' : '+08:00';
    return {
      quoteDate,
      observedIso: `${quoteDate}T${compact[4]}:${compact[5]}:${compact[6]}${tz}`,
    };
  }
  const dashed = s.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})$/);
  if (dashed) {
    const tz = market === 'US' ? '-05:00' : '+08:00';
    return {
      quoteDate: dashed[1],
      observedIso: `${dashed[1]}T${dashed[2]}${tz}`,
    };
  }
  return { quoteDate: null, observedIso: null };
}

function parseTencentQuoteLine(line, symbol) {
  const match = line.match(/v_([^=]+)="([^"]*)"/);
  if (!match || !match[2]) return null;
  const parts = match[2].split('~');
  const meta = parseSymbolMeta(symbol);
  const price = posNum(parts[3]);
  if (price === null) return null;

  const prevClose = posNum(parts[4]) ?? price;
  const open = posNum(parts[5]) ?? price;
  const high = posNum(parts[33]) ?? Math.max(open, price);
  const low = posNum(parts[34]) ?? Math.min(open, price);
  const volume = nonNeg(parts[6]) ?? 0;
  const amount = nonNeg(parts[37]) ?? volume * price;
  const chgPct = finiteNum(parts[32]);
  const { quoteDate, observedIso } = parseTencentQuoteTime(parts[30], meta.market);
  const isEtf = isEtfSymbol(symbol, meta);

  let peDynamic = null;
  let peStatic = null;
  let peTtm = null;
  let pb = null;
  let dividendYieldPct = null;
  let marketCapYi = null;

  if (!isEtf) {
    if (meta.market === 'US') {
      peTtm = finiteNum(parts[39]);
      peDynamic = peTtm;
      dividendYieldPct = nonNeg(parts[52]);
      marketCapYi = posNum(parts[45]);
    } else {
      peDynamic = finiteNum(parts[39]);
      peStatic = finiteNum(parts[52]);
      peTtm = finiteNum(parts[53]) ?? peDynamic;
      pb = finiteNum(parts[46]);
      marketCapYi = posNum(parts[45]);
      dividendYieldPct = nonNeg(parts[64]);
    }
  }

  return {
    symbol: meta.symbol,
    market: meta.market,
    isEtf,
    name: String(parts[1] || '').trim() || null,
    quote: {
      price,
      prevClose,
      open,
      high: Math.max(high, open, price),
      low: low > 0 ? Math.min(low, open, price) : Math.min(open, price),
      volume,
      amount,
      chgPct: round(chgPct, 2),
      quoteDate,
      observedIso,
    },
    fundamentals: {
      peTtm: round(peTtm, 2),
      peDynamic: round(peDynamic, 2),
      peStatic: round(peStatic, 2),
      pb: round(pb, 2),
      dividendYieldPct: round(dividendYieldPct, 2),
      marketCapYi: round(marketCapYi, 2),
    },
  };
}

async function resolveEastmoneySecid(symbol, fetchImpl) {
  const meta = parseSymbolMeta(symbol);
  if (meta.market === 'SH') return `1.${meta.code}`;
  if (meta.market === 'SZ') return `0.${meta.code}`;
  if (meta.market === 'HK') return `116.${meta.code}`;
  if (US_EASTMONEY_SECID_HINTS.has(meta.symbol)) {
    return US_EASTMONEY_SECID_HINTS.get(meta.symbol);
  }
  try {
    const searchCode = meta.code.replace('.', '_');
    const url = `https://searchapi.eastmoney.com/api/suggest/get?input=${encodeURIComponent(searchCode)}&type=14&count=6`;
    const json = await fetchJson(url, { fetchImpl, timeoutMs: 3500 });
    const rows = json?.QuotationCodeTable?.Data || [];
    const matched = rows.find((r) => String(r.Code || '').toUpperCase() === meta.code.toUpperCase() && r.QuoteID);
    if (matched?.QuoteID) {
      US_EASTMONEY_SECID_HINTS.set(meta.symbol, matched.QuoteID);
      return matched.QuoteID;
    }
  } catch {
    // Fallback to NASDAQ prefix
  }
  return `105.${meta.code}`;
}

async function fetchEastmoneyFundamentalDetail(symbol, fetchImpl) {
  const meta = parseSymbolMeta(symbol);
  const isEtf = isEtfSymbol(symbol, meta);
  const secid = await resolveEastmoneySecid(symbol, fetchImpl);
  const url = `https://push2.eastmoney.com/api/qt/stock/get?fltt=2&invt=2&secid=${secid}&fields=f43,f57,f58,f116,f127,f162,f167,f170,f173,f183,f184,f185,f186,f187,f188`;
  const json = await fetchJson(url, { fetchImpl, timeoutMs: 4000 });
  const d = json?.data;
  if (!d) return null;

  const industryRaw = String(d.f127 || '').trim();
  const industry = industryRaw && industryRaw !== '-' ? industryRaw : null;
  if (isEtf) {
    return {
      industry: industry || '指数/行业ETF',
      price: posNum(d.f43),
      chgPct: round(finiteNum(d.f170), 2),
    };
  }

  const f184 = finiteNum(d.f184);
  const f185 = finiteNum(d.f185);
  const f186 = finiteNum(d.f186);
  const f187 = finiteNum(d.f187);
  // 东财美股接口在未披露季度同比数据时返回 0 占位；四项同时为 0 视为缺失而非 0% 增长
  const usPlaceholderZeros = meta.market === 'US' && f184 === 0 && f185 === 0 && f186 === 0 && f187 === 0;
  const rawDebt = finiteNum(d.f188);
  const debtRatioPct =
    rawDebt !== null && rawDebt > 0
      ? round(meta.market === 'US' && rawDebt <= 1.5 ? rawDebt * 100 : rawDebt, 1)
      : null;

  const roeRaw = finiteNum(d.f173);
  const marketCapYi = posNum(d.f116) ? round(Number(d.f116) / 1e8, 2) : null;

  return {
    industry,
    price: posNum(d.f43),
    chgPct: round(finiteNum(d.f170), 2),
    peDynamic: round(finiteNum(d.f162), 2),
    pb: round(finiteNum(d.f167), 2),
    roePct: roeRaw !== null && !(meta.market === 'US' && roeRaw === 0) ? round(roeRaw, 2) : null,
    revenueYoYPct: usPlaceholderZeros ? null : round(f184, 2),
    profitYoYPct: usPlaceholderZeros ? null : round(f185, 2),
    grossMarginPct: usPlaceholderZeros ? null : round(f186, 2),
    netMarginPct: usPlaceholderZeros ? null : round(f187, 2),
    debtRatioPct,
    marketCapYi,
  };
}

/**
 * 批量拉取实时基本面估值（腾讯批量行情+股息/PE-TTM + 东财行业/PB/ROE/营收利润同比）
 * 离线模式严格零联网并返回空 Map
 */
export async function fetchBatchFundamentals(
  symbols,
  { fetchImpl = globalThis.fetch, offline = false, concurrency = 6 } = {}
) {
  const out = new Map();
  if (offline || typeof fetchImpl !== 'function' || !Array.isArray(symbols) || symbols.length === 0) {
    return out;
  }

  const normalized = symbols.map((s) => parseSymbolMeta(s).symbol);
  const txPairs = normalized.map((sym) => ({ sym, key: toTencentQuoteKey(sym) })).filter((x) => x.key);

  for (let i = 0; i < txPairs.length; i += 28) {
    const chunk = txPairs.slice(i, i + 28);
    try {
      const text = await fetchText(`https://qt.gtimg.cn/q=${chunk.map((c) => c.key).join(',')}`, {
        fetchImpl,
        timeoutMs: 5000,
        encoding: 'gbk',
      });
      for (const line of text.split(';')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const m = trimmed.match(/^v_([^=]+)=/);
        if (!m) continue;
        const matched = chunk.find((c) => c.key === m[1]);
        if (!matched) continue;
        const parsed = parseTencentQuoteLine(trimmed, matched.sym);
        if (parsed) out.set(matched.sym, parsed);
      }
    } catch {
      // Fall back to Eastmoney details below
    }
  }

  for (let i = 0; i < normalized.length; i += concurrency) {
    const batch = normalized.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (sym) => {
        try {
          const em = await fetchEastmoneyFundamentalDetail(sym, fetchImpl);
          if (!em) return;
          const prev = out.get(sym) || {
            symbol: sym,
            market: parseSymbolMeta(sym).market,
            isEtf: isEtfSymbol(sym),
            quote: null,
            fundamentals: {},
          };
          const f = prev.fundamentals || {};
          prev.fundamentals = {
            ...f,
            industry: em.industry ?? f.industry ?? null,
            peTtm: f.peTtm ?? em.peDynamic ?? null,
            peDynamic: f.peDynamic ?? em.peDynamic ?? null,
            peStatic: f.peStatic ?? null,
            pb: f.pb ?? em.pb ?? null,
            dividendYieldPct: f.dividendYieldPct ?? null,
            roePct: em.roePct ?? f.roePct ?? null,
            revenueYoYPct: em.revenueYoYPct ?? null,
            profitYoYPct: em.profitYoYPct ?? null,
            grossMarginPct: em.grossMarginPct ?? null,
            netMarginPct: em.netMarginPct ?? null,
            debtRatioPct: em.debtRatioPct ?? null,
            marketCapYi: f.marketCapYi ?? em.marketCapYi ?? null,
          };
          out.set(sym, prev);
        } catch {
          // Non-fatal individual detail error
        }
      })
    );
  }

  return out;
}

export async function fetchSymbolFundamentals(symbol, options = {}) {
  const sym = parseSymbolMeta(symbol).symbol;
  const map = await fetchBatchFundamentals([sym], options);
  return map.get(sym) || null;
}

/**
 * 收盘后日线缺口补齐（零未来函数）：
 * 当 K 线源滞后 1 个交易日（如腾讯 fqkline 盘后未入库当日日线），若实时行情已确认当日已收盘、
 * 昨收与前一 K 线收盘连续（排除除权除息跳空 >1.5%）且非停牌，则补齐最新已收盘日线。
 */
export function stitchCompletedQuoteBar(rawBars, symbol, quote, asOfMs = Date.now()) {
  if (!Array.isArray(rawBars) || rawBars.length === 0 || !quote) return rawBars;
  const meta = parseSymbolMeta(symbol);
  const { quoteDate, price, open, high, low, prevClose, volume, amount } = quote;
  if (
    !isSessionDate(quoteDate) ||
    !(Number.isFinite(price) && price > 0) ||
    !(Number.isFinite(open) && open > 0) ||
    !(Number.isFinite(prevClose) && prevClose > 0) ||
    !(Number.isFinite(volume) && volume > 0)
  ) {
    return rawBars;
  }

  const last = rawBars.at(-1);
  const lastDate = String(last?.date ?? last?.event_time ?? last?.eventTime ?? '').slice(0, 10);
  if (!isSessionDate(lastDate) || quoteDate <= lastDate) return rawBars;

  const closeIso = dailyCloseTime(quoteDate, meta.market);
  const closeMs = Date.parse(closeIso);
  if (!Number.isFinite(closeMs) || closeMs > asOfMs) return rawBars;

  const lastClose = Number(last?.close);
  if (!(lastClose > 0) || Math.abs(prevClose - lastClose) / lastClose > 0.015) {
    return rawBars;
  }

  const safeHigh = Number.isFinite(high) && high > 0 ? Math.max(high, open, price) : Math.max(open, price);
  const safeLow = Number.isFinite(low) && low > 0 ? Math.min(low, open, price) : Math.min(open, price);
  const stitchedBar = {
    symbol: meta.symbol,
    market: meta.market,
    timeframe: '1d',
    date: quoteDate,
    event_time: closeIso,
    available_time: closeIso,
    open: Number(open.toFixed(4)),
    high: Number(safeHigh.toFixed(4)),
    low: Number(safeLow.toFixed(4)),
    close: Number(price.toFixed(4)),
    volume: Number(volume),
    amount: Number.isFinite(amount) && amount > 0 ? Number(amount) : Number((volume * price).toFixed(2)),
    adj_factor: Number(last?.adj_factor ?? 1),
    adj_type: last?.adj_type ?? last?.adjType ?? 'qfq',
    suspended: 0,
    source: 'live_quote_close',
  };
  return [...rawBars, stitchedBar];
}

const HARD_RED_FLAG_RE = /立案|调查|违法|违规|警示函|行政处罚|退市|\*ST|财务造假|债务违约|暴雷|业绩预亏|亏损扩大|破产/;
const NEGATIVE_NEWS_RE = /减持|下调目标价|下调评级|业绩下滑|净利下降|亏损|诉讼|仲裁|裁员|重挫|暴跌|质押违约|被罚/;
const POSITIVE_NEWS_RE = /回购|增持|分红|派息|中标|签约|预增|净利增长|扭亏|上调目标价|上调评级|超预期|获批|新高/;

export function classifyHeadlineSentiment(title, dateStr, asOfMs = Date.now()) {
  // A column prefix such as “调查|” is not itself a regulatory investigation.
  // Still check the complete remaining title and every announcement for risks.
  const t = String(title || '').replace(/^\s*调查\s*[|｜]\s*/, '');
  const ts = Date.parse(String(dateStr || '').slice(0, 10));
  const daysAgo = Number.isFinite(ts) ? Math.max(0, (asOfMs - ts) / 86_400_000) : 7;
  const decay = daysAgo <= 10 ? 1.0 : daysAgo <= 30 ? 0.55 : 0.25;

  if (HARD_RED_FLAG_RE.test(t)) {
    return { sentiment: 'red_flag', delta: -32 * decay, hardRisk: daysAgo <= 30 };
  }
  const hasNeg = NEGATIVE_NEWS_RE.test(t);
  const hasPos = POSITIVE_NEWS_RE.test(t);
  if (hasNeg && !hasPos) return { sentiment: 'negative', delta: -12 * decay, hardRisk: false };
  if (hasPos && !hasNeg) return { sentiment: 'positive', delta: 10 * decay, hardRisk: false };
  return { sentiment: 'neutral', delta: 0, hardRisk: false };
}

function summarizeHeadlines(items, asOfMs = Date.now()) {
  const dedup = [];
  const seen = new Set();
  for (const raw of items) {
    const title = String(raw?.title || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
    if (!title || seen.has(title)) continue;
    seen.add(title);
    const date = String(raw?.date || '').slice(0, 10);
    const cls = classifyHeadlineSentiment(title, date, asOfMs);
    dedup.push({
      date,
      title,
      source: raw?.source || '资讯',
      kind: raw?.kind || 'news',
      sentiment: cls.sentiment,
      delta: cls.delta,
      hardRisk: cls.hardRisk,
    });
  }
  dedup.sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const totalDelta = dedup.reduce((acc, item) => acc + item.delta, 0);
  const hardRisk = dedup.some((item) => item.hardRisk);
  const newsScore = Math.round(clamp(50 + totalDelta, 5, 95));
  const positiveCount = dedup.filter((x) => x.sentiment === 'positive').length;
  const negativeCount = dedup.filter((x) => x.sentiment === 'negative' || x.sentiment === 'red_flag').length;
  return {
    fetchedAt: new Date(asOfMs).toISOString(),
    newsScore,
    hardRisk,
    positiveCount,
    negativeCount,
    headlines: dedup.slice(0, 4).map(({ delta: _d, hardRisk: _h, ...rest }) => rest),
  };
}

/**
 * 拉取单只标的的最新新闻与交易所公告（CN 额外抓东财公告列表）
 */
export async function fetchSymbolNewsFactor(
  symbol,
  name,
  { root = ROOT, fetchImpl = globalThis.fetch, offline = false, ttlMs = 15 * 60 * 1000, cacheStore = null } = {}
) {
  const meta = parseSymbolMeta(symbol);
  const cachePath = path.join(root, 'data/news_intel_cache.json');
  const store = cacheStore || readJsonSafe(cachePath) || {};
  const existing = store[meta.symbol];

  if (offline || typeof fetchImpl !== 'function') {
    return existing || null;
  }
  if (existing?.fetchedAt && Date.now() - Date.parse(existing.fetchedAt) < ttlMs) {
    return existing;
  }

  const cleanName = String(name || meta.code).replace(/\(.*?\)|ETF|A股|美股/gi, '').trim();
  const isCnStock = (meta.market === 'SH' || meta.market === 'SZ') && !isEtfSymbol(meta.symbol, meta);
  const tasks = [];

  if (isCnStock) {
    tasks.push(
      fetchJson(
        `https://np-anotice-stock.eastmoney.com/api/security/ann?sr=-1&page_size=5&page_index=1&ann_type=A&stock_list=${meta.code}`,
        { fetchImpl, timeoutMs: 4000 }
      ).then((j) =>
        (j?.data?.list || []).map((row) => ({
          date: row.notice_date,
          title: row.title,
          source: row.columns?.[0]?.column_name || '公司公告',
          kind: 'announcement',
        }))
      )
    );
  }

  const kw = cleanName && cleanName !== meta.code ? `${cleanName} ${meta.code}` : meta.code;
  const param = JSON.stringify({
    uid: '',
    keyword: kw,
    type: ['cmsArticleWebOld'],
    client: 'web',
    clientType: 'web',
    clientVersion: 'curr',
    param: { cmsArticleWebOld: { searchScope: 'default', sort: 'time', pageIndex: 1, pageSize: 6, preTag: '', postTag: '' } },
  });
  tasks.push(
    fetchText(`https://search-api-web.eastmoney.com/search/jsonp?cb=cb&param=${encodeURIComponent(param)}`, {
      fetchImpl,
      timeoutMs: 4000,
    }).then((txt) => {
      const clean = txt.trim().replace(/^cb\(/, '').replace(/\);?\s*$/, '');
      const json = JSON.parse(clean);
      const articles = json?.result?.cmsArticleWebOld || [];
      return articles
        .filter((a) => {
          const text = `${a.title || ''} ${a.content || ''}`;
          return (
            (cleanName.length >= 2 && text.includes(cleanName)) ||
            text.toUpperCase().includes(meta.code.toUpperCase())
          );
        })
        .map((a) => ({
          date: a.date,
          title: a.title,
          source: a.mediaName || '财经资讯',
          kind: 'news',
        }));
    })
  );

  const settled = await Promise.allSettled(tasks);
  const collected = [];
  for (const r of settled) {
    if (r.status === 'fulfilled' && Array.isArray(r.value)) {
      collected.push(...r.value);
    }
  }

  if (!settled.some(r => r.status === 'fulfilled')) return existing || null;
  const summary = summarizeHeadlines(collected);
  if (!cacheStore) {
    store[meta.symbol] = summary;
    writeJsonSafe(cachePath, store);
  }
  return summary;
}

export async function fetchBatchNewsFactors(
  targets,
  { root = ROOT, fetchImpl = globalThis.fetch, offline = false, concurrency = 6, ttlMs = 15 * 60 * 1000 } = {}
) {
  const out = new Map();
  if (!Array.isArray(targets) || targets.length === 0) return out;
  const cachePath = path.join(root, 'data/news_intel_cache.json');
  const store = readJsonSafe(cachePath) || {};

  if (offline || typeof fetchImpl !== 'function') {
    for (const item of targets) {
      const sym = parseSymbolMeta(item.symbol).symbol;
      if (store[sym]) out.set(sym, store[sym]);
    }
    return out;
  }

  let dirty = false;
  for (let i = 0; i < targets.length; i += concurrency) {
    const batch = targets.slice(i, i + concurrency);
    await Promise.all(
      batch.map(async (item) => {
        const sym = parseSymbolMeta(item.symbol).symbol;
        const cached = store[sym];
        if (cached?.fetchedAt && Date.now() - Date.parse(cached.fetchedAt) < ttlMs) {
          out.set(sym, cached);
          return;
        }
        try {
          const res = await fetchSymbolNewsFactor(sym, item.name, {
            root, fetchImpl, offline: false, ttlMs, cacheStore: store,
          });
          if (res) {
            store[sym] = res;
            out.set(sym, res);
            dirty = true;
          }
        } catch {
          if (cached) out.set(sym, cached);
        }
      })
    );
  }

  if (dirty) writeJsonSafe(cachePath, store);
  return out;
}

/**
 * 计算技术面、基本面、消息面、全球宏观四维多因子评分与风控排雷融合结论
 */
export function computeMultiFactorAssessment({
  symbol,
  name,
  isEtf: explicitIsEtf,
  tech = {},
  verdict = {},
  sim = {},
  macro = null,
  fundamentals = null,
  news = null,
}) {
  const meta = parseSymbolMeta(symbol);
  const etf = Boolean(explicitIsEtf) || isEtfSymbol(meta.symbol, meta);
  const fundData = fundamentals?.fundamentals || fundamentals || {};

  // 1. 技术面评分 (0-100)
  const dipPct = Number.isFinite(tech.dipPct) ? tech.dipPct : 0;
  const vsMa120Pct = Number.isFinite(tech.vsMa120Pct) ? tech.vsMa120Pct : 0;
  const swingNetPct = Number.isFinite(sim.swingNetPct) ? sim.swingNetPct : 0;
  const winRatePct = Number.isFinite(sim.winRatePct) ? sim.winRatePct : 60;
  const swingMaxDdPct = Number.isFinite(sim.swingMaxDdPct) ? sim.swingMaxDdPct : 10;

  let techScore = 50;
  if (verdict.level === 'BUY_READY') techScore += 18;
  else if (verdict.level === 'NEAR_BUY') techScore += 10;
  else if (verdict.level === 'CAUTION') techScore -= 16;

  if (dipPct <= -8 && dipPct >= -18 && !sim.lockedAtEnd) techScore += 8;
  if (vsMa120Pct >= 0) techScore += 8;
  else if (vsMa120Pct <= -12) techScore -= 10;

  techScore += clamp(swingNetPct * 0.4, -15, 16);
  techScore += clamp((winRatePct - 55) * 0.25, -10, 10);
  if (swingMaxDdPct > 18) techScore -= 6;
  techScore = Math.round(clamp(techScore, 5, 98));

  // 2. 基本面评分 (个股 0-100; ETF 返回 null 并从宏观/技术重分配权重)
  let fundamentalScore = null;
  let fundHardRisk = false;
  let fundRiskReason = '';
  const peTtm = finiteNum(fundData.peTtm ?? fundData.peDynamic);
  const pb = finiteNum(fundData.pb);
  const divPct = finiteNum(fundData.dividendYieldPct);
  const roePct = finiteNum(fundData.roePct);
  const revYoY = finiteNum(fundData.revenueYoYPct);
  const profYoY = finiteNum(fundData.profitYoYPct);
  const cn10y = finiteNum(macro?.cn10yPct) ?? 1.70;
  const equityBondSpreadPct =
    meta.market !== 'US' && divPct !== null ? round(divPct - cn10y, 2) : null;

  if (!etf) {
    let fScore = 50;
    if (peTtm !== null) {
      if (peTtm < 0) {
        fScore -= 18;
        fundHardRisk = true;
        fundRiskReason = `TTM 市盈率为负（${peTtm}x，当前处于亏损区间）`;
      } else if (peTtm <= 12) fScore += 14;
      else if (peTtm <= 20) fScore += 9;
      else if (peTtm <= 32) fScore += 3;
      else if (peTtm <= 50) fScore -= 4;
      else fScore -= 9;
    }

    if (pb !== null) {
      if (pb > 0 && pb <= 1.8) fScore += 5;
      else if (pb <= 3.5) fScore += 2;
      else if (pb > 12) fScore -= 3;
    }

    if (divPct !== null) {
      if (divPct >= 4.5) fScore += 14;
      else if (divPct >= 3.0) fScore += 10;
      else if (divPct >= 1.8) fScore += 4;
    }
    if (equityBondSpreadPct !== null && equityBondSpreadPct >= 2.5) {
      fScore += 4;
    }

    if (roePct !== null) {
      if (roePct >= 18) fScore += 10;
      else if (roePct >= 10) fScore += 6;
      else if (roePct >= 6) fScore += 2;
      else if (roePct < 4) fScore -= 7;
    }

    if (profYoY !== null) {
      if (profYoY >= 15) fScore += 8;
      else if (profYoY >= 0) fScore += 3;
      else if (profYoY >= -20) fScore -= 4;
      else if (profYoY < -35) {
        fScore -= 15;
        fundHardRisk = true;
        fundRiskReason = `归母净利润同比大幅下滑 ${profYoY.toFixed(1)}%`;
      } else {
        fScore -= 9;
      }
    }

    fundamentalScore = Math.round(clamp(fScore, 5, 98));
  }

  // 3. 消息与公告评分 (0-100)
  const newsScore = Number.isFinite(news?.newsScore) ? news.newsScore : 50;
  const newsHardRisk = Boolean(news?.hardRisk);

  // 4. 全球宏观联动评分 (0-100)
  let macroScore = 50;
  const macroTags = [];
  const industry = String(fundData.industry || '');
  const symUpper = meta.symbol;
  const nameStr = String(name || '');
  const us10y = finiteNum(macro?.us10yPct);
  const vix = finiteNum(macro?.vix);
  const dxyPrice = finiteNum(macro?.dxy?.price);
  const oilPrice = finiteNum(macro?.wtiOil?.price);
  const oilChg = finiteNum(macro?.wtiOil?.chgPct);
  const goldChg = finiteNum(macro?.comexGold?.chgPct);
  const spread10y2y = finiteNum(macro?.usSpread10y2y);

  const isEnergy = /能源|石油|煤炭/.test(industry) || /^(XLE|XOM|CVX)\.US$|^(601088|601857|600028|601225)\.SH$/.test(symUpper);
  const isGold = /^(IAU|GLD)\.US$|^(518880|601899)\.SH$/.test(symUpper) || /黄金/.test(nameStr);
  const isCnDividend =
    meta.market !== 'US' &&
    (/基础建设|电力|煤炭|银行|交通运输|通信|家电|公用/.test(industry) ||
      /红利/.test(nameStr) ||
      /^(512890|515080|600900|600025|601088|600039|600941|600036|601398|601288|601988)\.SH$/.test(symUpper));
  const isTechGrowth =
    /信息技术|半导体|互联网|软件|电子|通信设备/.test(industry) ||
    /^(QQQ|QQQM|NVDA|MSFT|AAPL|GOOGL|META|AMZN|TSLA|SMH|XLK)\.US$|^(300750|588000)\.S[HZ]$/.test(symUpper);
  const isFinancial = /银行|保险|金融/.test(industry) || /^(JPM|XLF|BRK\.B)\.US$/.test(symUpper);

  if (macro) {
    if (isEnergy) {
      if (oilPrice !== null && oilPrice >= 75) {
        macroScore += 6;
        macroTags.push(`WTI原油 \$${oilPrice} 支撑能源盈利`);
      } else if (oilPrice !== null && oilPrice < 65) {
        macroScore -= 8;
        macroTags.push(`油价偏弱(\$${oilPrice})压制能源板块`);
      }
      if (oilChg !== null && oilChg > 0) macroScore += 5;
      if (macro.fedTone === 'hawkish' || (vix !== null && vix >= 20)) {
        macroScore += 3;
        macroTags.push('高利率/通胀防御属性加分');
      }
    }

    if (isCnDividend) {
      if (cn10y <= 2.1) {
        macroScore += 10;
        macroTags.push(
          equityBondSpreadPct !== null && equityBondSpreadPct >= 2
            ? `中债10Y ${cn10y}% 低利率利好高股息(股债利差+${equityBondSpreadPct}%)`
            : `中债10Y ${cn10y}% 低利率支撑红利资产`
        );
      }
    }

    if (isTechGrowth) {
      if (us10y !== null && us10y >= 4.25) {
        macroScore -= 6;
        macroTags.push(`美债10Y ${us10y}% 偏高压制高估值科技`);
      } else if (us10y !== null && us10y < 3.85 && (vix === null || vix < 18)) {
        macroScore += 8;
        macroTags.push(`美债利率回落(${us10y}%)利好成长估值`);
      }
      if (macro.fedTone === 'hawkish') {
        macroScore -= 6;
        macroTags.push('美联储偏鹰信号承压长久期资产');
      } else if (macro.fedTone === 'dovish') {
        macroScore += 5;
        macroTags.push('降息预期升温利好科技成长');
      }
      if (vix !== null && vix >= 22) {
        macroScore -= 6;
        macroTags.push(`VIX ${vix} 避险情绪升温`);
      }
    }

    if (isGold) {
      if (goldChg !== null && goldChg > 0) {
        macroScore += 8;
        macroTags.push(`COMEX金(${goldChg >= 0 ? '+' : ''}${goldChg}%)及央行购金支撑`);
      }
      if ((us10y !== null && us10y >= 4.4) || (dxyPrice !== null && dxyPrice >= 105)) {
        macroScore -= 5;
        macroTags.push('强美元/高美债利率短期扰动金价');
      }
    }

    if (isFinancial) {
      if (spread10y2y !== null && spread10y2y >= 0 && (vix === null || vix < 22)) {
        macroScore += 6;
        macroTags.push(`美债期限利差转正(+${spread10y2y}%)利好银行息差`);
      } else if (vix !== null && vix >= 25) {
        macroScore -= 8;
        macroTags.push(`VIX ${vix} 金融风险溢价走阔`);
      }
    }

    if (macroTags.length === 0) {
      if (vix !== null && vix >= 25) {
        macroScore -= 5;
        macroTags.push(`VIX ${vix} 处于高波动避险期`);
      } else if (macro.fedTone === 'dovish') {
        macroScore += 4;
        macroTags.push('全球宽松预期中性偏暖');
      } else {
        macroTags.push(`美债${us10y ?? '--'}% / 中债${cn10y}% 宏观中性`);
      }
    }
  }
  macroScore = Math.round(clamp(macroScore, 5, 98));

  const compositeScore = etf
    ? round(0.55 * techScore + 0.25 * macroScore + 0.20 * newsScore, 1)
    : round(0.45 * techScore + 0.25 * fundamentalScore + 0.15 * newsScore + 0.15 * macroScore, 1);

  const grade = compositeScore >= 75 ? 'A' : compositeScore >= 62 ? 'B' : compositeScore >= 48 ? 'C' : 'D';

  // 硬风控排雷：绝不把技术面 CAUTION/WAIT_HIGH 放水成 BUY_READY，只对 BUY_READY 做基本面/黑天鹅一票否决
  let verdictOverride = null;
  if (verdict.level === 'BUY_READY') {
    if (newsHardRisk) {
      const redHeadline = news?.headlines?.find((h) => h.sentiment === 'red_flag')?.title || '近期出现重大负面公告/事件';
      verdictOverride = {
        level: 'CAUTION',
        badge: '消息排雷 · 暂缓抄底',
        headline: `技术信号已触发，消息或公告出现红线预警（${redHeadline}），多因子风控暂缓首买。`,
      };
    } else if (fundHardRisk) {
      verdictOverride = {
        level: 'CAUTION',
        badge: '基本面预警 · 业绩承压',
        headline: `技术信号已触发，基本面存在风险（${fundRiskReason}），警惕估值陷阱，暂缓首买。`,
      };
    }
  }

  const fundParts = [];
  if (fundData.industry) fundParts.push(`行业 ${fundData.industry}`);
  if (peTtm !== null) fundParts.push(`PE-TTM ${peTtm}`);
  if (pb !== null) fundParts.push(`PB ${pb}`);
  if (divPct !== null) fundParts.push(`股息率 ${divPct}%`);
  if (equityBondSpreadPct !== null) fundParts.push(`股债利差 ${equityBondSpreadPct >= 0 ? '+' : ''}${equityBondSpreadPct}%`);
  if (roePct !== null) fundParts.push(`ROE ${roePct}%`);
  if (revYoY !== null) fundParts.push(`营收同比 ${revYoY >= 0 ? '+' : ''}${revYoY}%`);
  if (profYoY !== null) fundParts.push(`净利同比 ${profYoY >= 0 ? '+' : ''}${profYoY}%`);

  const topNewsText =
    news?.headlines?.length > 0
      ? news.headlines
          .slice(0, 2)
          .map((h) => `${h.date ? `[${h.date}]` : ''}${h.title}`)
          .join('；')
      : '未取得可核实的近期新闻或公告';

  const factorReasons = [
    `【四维多因子总评 · ${compositeScore}分 (${grade}级)】技术 ${techScore} / ${
      etf ? 'ETF结构 --' : `基本面 ${fundamentalScore}`
    } / 消息 ${newsScore} / 宏观 ${macroScore}。`,
    etf
      ? `【标的与宏观属性】${fundData.industry || '指数/商品ETF'}，主要受宏观利率、风险偏好与板块景气驱动。`
      : `【基本面因子】${fundParts.length ? fundParts.join(' · ') : '暂无实时财务估值数据'}。`,
    `【消息与公告因子】${topNewsText}。`,
    `【全球宏观联动】${macroTags.join('；') || macro?.headlineSummary || '宏观环境平稳'}。`,
  ];

  return {
    isEtf: etf,
    compositeScore,
    grade,
    scores: {
      tech: techScore,
      fundamental: fundamentalScore,
      news: newsScore,
      macro: macroScore,
    },
    fundamentals: {
      industry: fundData.industry ?? (etf ? 'ETF' : null),
      peTtm,
      peDynamic: finiteNum(fundData.peDynamic),
      pb,
      dividendYieldPct: divPct,
      equityBondSpreadPct,
      roePct,
      revenueYoYPct: revYoY,
      profitYoYPct: profYoY,
      marketCapYi: finiteNum(fundData.marketCapYi),
      hardRisk: fundHardRisk,
    },
    news: {
      newsScore,
      hardRisk: newsHardRisk,
      positiveCount: news?.positiveCount ?? 0,
      negativeCount: news?.negativeCount ?? 0,
      headlines: news?.headlines ?? [],
    },
    macroTag: macroTags[0] || null,
    macroTags,
    verdictOverride,
    factorReasons,
  };
}
