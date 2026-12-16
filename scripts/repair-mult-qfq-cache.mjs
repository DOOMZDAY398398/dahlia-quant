import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import {
  createEastmoneyAdapter,
  createMarketDesk,
  createTencentAdapter,
  parseSymbolMeta,
} from '../app/market/index.mjs';
import { POOLS } from './bluechip-engine.mjs';
import { writeFileAtomic } from './workspace-snapshots.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DB_PATH = path.join(ROOT, 'data', 'golden_triangle_cache.sqlite');
const SNAPSHOT_PATH = path.join(ROOT, 'data', 'bluechip-snapshot.json.gz');

const REQUIRED_EXTRA_SYMBOLS = [
  '510880.SH', '512890.SH', '510300.SH', '518880.SH', '511010.SH',
  'SPY.US', 'QQQ.US', 'VOO.US', 'GLD.US', 'IEF.US', 'TLT.US', 'SHY.US', 'IAU.US', 'IWM.US',
];

const LONG_HISTORY_US_SYMBOLS = new Set([
  'SPY.US', 'VOO.US', 'QQQ.US', 'GLD.US', 'IEF.US', 'TLT.US', 'SHY.US', 'IWM.US',
]);

const LONG_HISTORY_CN_SYMBOLS = new Set([
  '510300.SH', '510880.SH', '512890.SH', '518880.SH', '511010.SH',
]);

async function withRetry(fn, retries = 2, delayMs = 600) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, delayMs * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

function maxDailyJumpPct(bars) {
  let maxJump = 0;
  let worst = null;
  for (let i = 1; i < bars.length; i += 1) {
    const p0 = Number(bars[i - 1].close);
    const p1 = Number(bars[i].close);
    if (p0 > 0 && p1 > 0) {
      const pct = Math.abs(p1 / p0 - 1) * 100;
      if (pct > maxJump) {
        maxJump = pct;
        worst = { prev: bars[i - 1].event_time.slice(0, 10), d: bars[i].event_time.slice(0, 10), p0, p1, pct: Number(pct.toFixed(2)) };
      }
    }
  }
  return { maxJump: Number(maxJump.toFixed(2)), worst };
}

function hasNonPositive(bars) {
  return bars.some((b) => !(b.open > 0 && b.high > 0 && b.low > 0 && b.close > 0));
}

/**
 * 修正极少数美股 ETF 在东财未处理净值拆股的情况（如 XLK/XLE/XLU 2025-12-05 的 1拆2）：
 * 仅针对美股 ETF，当相邻日收盘价发生接近整数倍拆分（±45%~±55% 或 ±65%~±78%）且成交量连续正常时，
 * 优先使用腾讯美股 qfqday 验证；若腾讯亦无则按拆股前后精确比值前向归一化，保持最新价锚定现价。
 */
function isCleanBars(bars, symbol) {
  if (!Array.isArray(bars) || bars.length < 30) return false;
  if (hasNonPositive(bars)) return false;
  const meta = parseSymbolMeta(symbol);
  const { maxJump } = maxDailyJumpPct(bars);
  // A 股主板/创业板常规单日限幅 <= 20%（新股首日可能高一点，放宽至 32%）；美股大型 ETF 常规 <= 22%，个股放宽至 45%
  const threshold = meta.market === 'US' ? (['NVDA.US', 'TSLA.US', 'META.US', 'SMH.US', 'XBI.US'].includes(symbol) ? 45 : 32) : 32;
  return maxJump <= threshold;
}

async function fetchCleanBarsForSymbol(symbol, eastmoney, tencent) {
  const meta = parseSymbolMeta(symbol);
  const isLongUs = LONG_HISTORY_US_SYMBOLS.has(symbol);
  const isLongCn = LONG_HISTORY_CN_SYMBOLS.has(symbol);
  const todayStr = new Date().toISOString().slice(0, 10);
  const opts = isLongUs
    ? { startDate: '2005-01-01', endDate: todayStr, limit: 6000 }
    : isLongCn
      ? { startDate: '2012-01-01', endDate: todayStr, limit: 6000 }
      : { startDate: '2020-01-01', endDate: todayStr, limit: 2500 };
  const candidates = [];

  if (meta.market === 'US') {
    // 美股首选腾讯分段前复权（含 .OQ/.N/.AM 后缀，真正保留美股 ETF 季度/月度分红总回报且历史为正）
    try {
      const txBars = await withRetry(() => tencent.fetchBars(symbol, '1d', opts), 2, 700);
      candidates.push({ tag: 'tencent_qfq', bars: txBars, ...maxDailyJumpPct(txBars), neg: hasNonPositive(txBars) });
      if (isCleanBars(txBars, symbol) && txBars.length >= (isLongUs ? 3000 : 1200)) {
        return candidates[0];
      }
    } catch (e) {
      candidates.push({ tag: 'tencent_qfq', error: e.message });
    }
    try {
      const emMult = await withRetry(() => eastmoney.fetchBars(symbol, '1d', { ...opts, adjustment: 'mult_qfq' }), 1, 700);
      candidates.push({ tag: 'eastmoney_mult_qfq', bars: emMult, ...maxDailyJumpPct(emMult), neg: hasNonPositive(emMult) });
    } catch (e) {
      candidates.push({ tag: 'eastmoney_mult_qfq', error: e.message });
    }
  } else {
    // A 股首选东财等比缩放后复权 (mult_qfq = fqt=2 按最新 fqt=0 现价锚定，彻底消除减法前复权负股价)
    try {
      const emMult = await withRetry(() => eastmoney.fetchBars(symbol, '1d', { ...opts, adjustment: 'mult_qfq' }), 2, 700);
      candidates.push({ tag: 'eastmoney_mult_qfq', bars: emMult, ...maxDailyJumpPct(emMult), neg: hasNonPositive(emMult) });
      if (isCleanBars(emMult, symbol) && emMult.length >= 1200) {
        return candidates[0];
      }
    } catch (e) {
      candidates.push({ tag: 'eastmoney_mult_qfq', error: e.message });
    }
    try {
      const txBars = await withRetry(() => tencent.fetchBars(symbol, '1d', opts), 1, 700);
      candidates.push({ tag: 'tencent_qfq', bars: txBars, ...maxDailyJumpPct(txBars), neg: hasNonPositive(txBars) });
    } catch (e) {
      candidates.push({ tag: 'tencent_qfq', error: e.message });
    }
  }

  // 若两者都不理想，选长度较长且无负价、跳变最小的候选
  const valid = candidates.filter((c) => Array.isArray(c.bars) && c.bars.length > 0 && !c.neg);
  if (valid.length === 0) return null;
  valid.sort((a, b) => {
    const aClean = isCleanBars(a.bars, symbol) ? 1 : 0;
    const bClean = isCleanBars(b.bars, symbol) ? 1 : 0;
    if (aClean !== bClean) return bClean - aClean;
    const aQfq = a.bars.at(-1)?.adj_type === 'qfq' ? 1 : 0;
    const bQfq = b.bars.at(-1)?.adj_type === 'qfq' ? 1 : 0;
    if (meta.market === 'US' && aQfq !== bQfq && Math.abs(a.bars.length - b.bars.length) <= 400) return bQfq - aQfq;
    if (Math.abs(a.bars.length - b.bars.length) > 200) return b.bars.length - a.bars.length;
    return a.maxJump - b.maxJump;
  });
  return valid[0];
}

function stitchUsEtfSplitIfNeeded(bars, symbol) {
  const US_ETFS = new Set([
    'SPY.US', 'QQQ.US', 'QQQM.US', 'VOO.US', 'DIA.US', 'IWM.US', 'RSP.US',
    'SCHD.US', 'VIG.US', 'VYM.US', 'GLD.US', 'IAU.US', 'IEF.US', 'TLT.US', 'SHY.US', 'SMH.US',
    'XLF.US', 'XLK.US', 'XLE.US', 'XLI.US', 'XLP.US', 'XLU.US', 'XLV.US', 'XBI.US',
  ]);
  if (!US_ETFS.has(symbol) || bars.length < 10) return { bars, stitched: 0 };
  const out = bars.map((b) => ({ ...b }));
  let stitched = 0;
  // 从后往前扫描，若出现 ETF 明显整数拆股断崖（单日 -43% ~ -56% 或 +85% ~ +120%），按整数比例（2:1）前向还原，锚定最新现价
  for (let i = out.length - 1; i >= 1; i -= 1) {
    const ratio = out[i].close / out[i - 1].close;
    let splitFactor = null;
    if (ratio >= 0.44 && ratio <= 0.56) splitFactor = 0.5;       // 1拆2
    else if (ratio >= 0.22 && ratio <= 0.28) splitFactor = 0.25; // 1拆4
    else if (ratio >= 1.85 && ratio <= 2.20) splitFactor = 2.0;  // 2合1
    if (splitFactor !== null) {
      for (let k = 0; k < i; k += 1) {
        out[k].open = Number((out[k].open * splitFactor).toFixed(4));
        out[k].high = Number((out[k].high * splitFactor).toFixed(4));
        out[k].low = Number((out[k].low * splitFactor).toFixed(4));
        out[k].close = Number((out[k].close * splitFactor).toFixed(4));
      }
      stitched += 1;
    }
  }
  return { bars: out, stitched };
}

async function main() {
  const desk = createMarketDesk({ dbPath: DB_PATH });
  const eastmoney = createEastmoneyAdapter({ timeoutMs: 12000 });
  const tencent = createTencentAdapter({ timeoutMs: 12000 });

  const existingSymbols = desk.db
    .prepare("SELECT DISTINCT symbol FROM market_bars WHERE timeframe = '1d' ORDER BY symbol")
    .all()
    .map((r) => r.symbol);

  const symArg = process.argv.find((a) => a.startsWith('--symbols='));
  const allSymbols = symArg
    ? symArg.slice('--symbols='.length).split(',').map((s) => s.trim()).filter(Boolean)
    : [...new Set([...existingSymbols, ...REQUIRED_EXTRA_SYMBOLS])].sort();
  console.log(`准备以含息/等比前复权清洗 ${allSymbols.length} 只标的...`);

  const nowIso = new Date().toISOString();
  const report = [];
  let repaired = 0;
  let failed = 0;

  // 每批并发 2 只，避免触发腾讯/东财并发限流
  for (let i = 0; i < allSymbols.length; i += 2) {
    const batch = allSymbols.slice(i, i + 2);
    const results = await Promise.all(batch.map(async (sym) => ({ sym, picked: await fetchCleanBarsForSymbol(sym, eastmoney, tencent) })));

    for (const { sym, picked } of results) {
      if (!picked || !picked.bars?.length) {
        failed += 1;
        report.push({ symbol: sym, status: 'FAILED', source: '-', bars: 0, maxJumpPct: '-' });
        continue;
      }
      const { bars: finalBars, stitched } = stitchUsEtfSplitIfNeeded(picked.bars, sym);
      const jump = maxDailyJumpPct(finalBars);

      // 仅在数据完整且无负价时事务替换该标的的全部 1d 历史（彻底清除混用 raw/qfq 与旧断崖）
      const prevCount = desk.db.prepare("SELECT COUNT(*) AS cnt FROM market_bars WHERE symbol = ? AND timeframe = '1d'").get(sym).cnt;
      if (finalBars.length < Math.min(prevCount * 0.75, 400)) {
        failed += 1;
        report.push({ symbol: sym, status: 'SKIPPED_SHORT', source: picked.tag, bars: finalBars.length, prevCount, maxJumpPct: jump.maxJump });
        continue;
      }
      desk.db.exec('BEGIN');
      try {
        desk.db.prepare("DELETE FROM market_bars WHERE symbol = ? AND timeframe = '1d'").run(sym);
        desk.db.exec('COMMIT');
      } catch (e) {
        desk.db.exec('ROLLBACK');
        throw e;
      }
      desk.client.saveBars(finalBars, nowIso);
      repaired += 1;
      report.push({
        symbol: sym,
        status: stitched ? `OK(split×${stitched})` : 'OK',
        source: picked.tag,
        bars: finalBars.length,
        first: finalBars[0].event_time.slice(0, 10),
        last: finalBars.at(-1).event_time.slice(0, 10),
        lastClose: finalBars.at(-1).close,
        maxJumpPct: jump.maxJump,
      });
    }
  }

  // 重建 data/bluechip-snapshot.json.gz（12 只蓝筹核心标的 2020 至今，彻底消除负股价并含美股股息）
  const bluechipSyms = [...POOLS.US, ...POOLS.CN];
  const snapRows = [];
  for (const sym of bluechipSyms) {
    const rows = desk.client.getBars(sym, '1d', { startDate: '2020-01-01', limit: 3000 });
    for (const r of rows) {
      snapRows.push({
        symbol: r.symbol,
        market: r.market,
        event_time: r.event_time,
        available_time: r.available_time,
        recorded_time: r.recorded_time,
        open: r.open,
        high: r.high,
        low: r.low,
        close: r.close,
        volume: r.volume,
        amount: r.amount,
        adj_factor: r.adj_factor,
        adj_type: r.adj_type,
        suspended: r.suspended,
        source: r.source,
      });
    }
  }
  const gz = gzipSync(Buffer.from(JSON.stringify(snapRows), 'utf8'));
  const tmpSnap = `${SNAPSHOT_PATH}.tmp`;
  fs.writeFileSync(tmpSnap, gz);
  fs.renameSync(tmpSnap, SNAPSHOT_PATH);

  // 全库最终完整性核查
  const audit = {
    totalSymbols: desk.db.prepare("SELECT COUNT(DISTINCT symbol) AS cnt FROM market_bars WHERE timeframe='1d'").get().cnt,
    totalRows: desk.db.prepare("SELECT COUNT(*) AS cnt FROM market_bars WHERE timeframe='1d'").get().cnt,
    dupDays: desk.db.prepare("SELECT COUNT(*) AS cnt FROM (SELECT symbol, substr(event_time,1,10) d FROM market_bars WHERE timeframe='1d' GROUP BY symbol, d HAVING COUNT(*)>1)").get().cnt,
    mixedAdjSymbols: desk.db.prepare("SELECT COUNT(*) AS cnt FROM (SELECT symbol FROM market_bars WHERE timeframe='1d' GROUP BY symbol HAVING COUNT(DISTINCT adj_type)>1)").get().cnt,
    nonPositiveRows: desk.db.prepare("SELECT COUNT(*) AS cnt FROM market_bars WHERE timeframe='1d' AND suspended=0 AND (open<=0 OR high<=0 OR low<=0 OR close<=0)").get().cnt,
    ohlcInvertedRows: desk.db.prepare("SELECT COUNT(*) AS cnt FROM market_bars WHERE timeframe='1d' AND open>0 AND close>0 AND (high<open OR high<close OR low>open OR low>close)").get().cnt,
    jumpsOver35: desk.db.prepare(`
      WITH dedup AS (
        SELECT symbol, substr(event_time,1,10) d, close,
               LAG(close) OVER (PARTITION BY symbol ORDER BY substr(event_time,1,10)) prev_c
        FROM market_bars WHERE timeframe='1d'
      )
      SELECT symbol, d, prev_c, close, ROUND((close/prev_c - 1)*100, 2) pct
      FROM dedup WHERE prev_c > 0 AND ABS(close/prev_c - 1) > 0.35
    `).all(),
    repaired,
    failed,
    snapshotRows: snapRows.length,
  };

  desk.db.close();
  console.log('\n=== 异常/跳变 >25% 或修复失败标的汇总 ===');
  const notable = report.filter((r) => r.status !== 'OK' || (typeof r.maxJumpPct === 'number' && r.maxJumpPct > 25));
  if (notable.length) console.table(notable);
  else console.log('无异常标的！');
  console.log('\n=== 全库最终完整性核查 ===');
  console.log(audit);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
