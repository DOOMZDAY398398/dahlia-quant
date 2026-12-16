import { isQuoteStale } from './calendar.mjs';
import { normalizeQuotePayload } from './sources/index.mjs';
import { parseSymbolMeta } from './symbols.mjs';

function healthKey(source, market) {
  if (!market) return source;
  return `${source}:${market === 'SH' || market === 'SZ' ? 'CN' : market}`;
}

function countsTowardCircuit(error) {
  const message = String(error?.message ?? error);
  // 冒号后的标的代码或周期可能恰好包含 timeout 等关键字。
  if (/(?:^|_)(?:empty|unsupported|invalid)(?:_|$)/i.test(message.split(':')[0])) return false;

  if (/(?:^|_)blocked\b|request blocked|too many requests|rate[ _-]?limit|captcha|anti[ _-]?(?:bot|crawl)|access denied|反爬|限流|验证码/i.test(message)) {
    return true;
  }
  const httpStatus = message.match(/(?:^|(?:\b|_)(?:http|status(?: code)?)[\s:_=-]+)(\d{3})\b/i);
  const status = Number(error?.status ?? error?.statusCode ?? httpStatus?.[1]);
  if (status >= 400) {
    return status === 403 || status === 408 || status === 429 || (status >= 500 && status < 600);
  }
  const transport = [error?.name, error?.code, error?.cause?.code, message].join(' ');
  return /timeout|timed[ _-]?out|fetch failed|failed to fetch|network[ _-]?(?:error|unavailable)|socket hang up/i.test(transport) ||
    /ECONN(?:RESET|REFUSED)|EAI_AGAIN|ENOTFOUND|EHOSTUNREACH|ENETUNREACH|UND_ERR_SOCKET/i.test(transport);
}

// 旧监控按源查询，展示冷却最久的市场，同时保留历史请求统计。
function summarizeHealth(source, rows) {
  const latest = (field) => rows.reduce((a, b) => (b[field] || '') > (a[field] || '') ? b : a);
  const scoped = rows.filter((row) => row.source !== source);
  const circuits = scoped.length ? scoped : rows;
  const circuit = circuits.reduce((a, b) => {
    if (a.cooldown_until !== b.cooldown_until) return (a.cooldown_until || '') > (b.cooldown_until || '') ? a : b;
    return a.consecutive_failures >= b.consecutive_failures ? a : b;
  });
  const success = latest('last_success_at');
  const failure = latest('last_failure_at');
  return {
    ...circuit,
    source,
    total_requests: rows.reduce((sum, row) => sum + row.total_requests, 0),
    total_failures: rows.reduce((sum, row) => sum + row.total_failures, 0),
    last_success_at: success.last_success_at,
    last_latency_ms: success.last_latency_ms,
    last_failure_at: failure.last_failure_at,
    last_error: failure.last_error,
  };
}

/**
 * 多源行情与信息客户端（带故障熔断退避、多源自动切换与源健康度记录）
 * 直接解决 11-12 东方财富接口断连导致一天重试上千次、挤占达莉娅决策的机制问题：
 * 1. 主源（如 eastmoney）连续失败达到阈值（默认 2 次）立即进入指数退避冷却（cooldown_until）；
 * 2. 冷却期内直接走备用源（如 tencent / sina / local_cache），耗时 0 阻塞；
 * 3. 所有请求结果记入 market_source_health，供面板和审计随时查看各数据源失败率和延迟。
 */
export class MarketDataClient {
  constructor(db, options = {}) {
    this.db = db;
    this.sources = new Map();
    this.failureThreshold = options.failureThreshold ?? 2;
    this.baseCooldownMs = options.baseCooldownMs ?? 60 * 1000;
    this.maxCooldownMs = options.maxCooldownMs ?? 30 * 60 * 1000;
    this.maxStaleMs = options.maxStaleMs ?? 5 * 60 * 1000;

    if (options.adapters) {
      for (const [name, adapter] of Object.entries(options.adapters)) {
        this.registerSource(name, adapter);
      }
    }
  }

  registerSource(name, adapter) {
    this.sources.set(name, adapter);
    this.ensureHealthRow(name);
  }

  ensureHealthRow(key) {
    this.db.prepare('INSERT INTO market_source_health (source) VALUES (?) ON CONFLICT(source) DO NOTHING').run(key);
  }

  getSourceHealth(sourceName, market) {
    if (market || /:(CN|US|HK)$/.test(sourceName)) {
      return this.db.prepare('SELECT * FROM market_source_health WHERE source = ?').get(healthKey(sourceName, market));
    }
    return this.getAllSourceHealth().find((row) => row.source === sourceName);
  }

  getAllSourceHealth() {
    const rows = this.db.prepare('SELECT * FROM market_source_health ORDER BY source ASC').all();
    const groups = Map.groupBy(rows, (row) => row.source.replace(/:(CN|US|HK)$/, ''));
    return Array.from(groups, ([source, group]) => summarizeHealth(source, group));
  }

  isSourceInCooldown(sourceName, nowIso, market) {
    const row = this.getSourceHealth(sourceName, market);
    if (!row || !row.cooldown_until) {
      return false;
    }
    return new Date(row.cooldown_until).getTime() > new Date(nowIso).getTime();
  }

  recordSourceSuccess(sourceName, latencyMs, nowIso, market, startedAt = nowIso) {
    const key = healthKey(sourceName, market);
    this.ensureHealthRow(key);
    this.db.prepare(
      `UPDATE market_source_health
       SET consecutive_failures = CASE WHEN julianday(last_failure_at) > julianday($startedAt)
                                   THEN consecutive_failures ELSE 0 END,
           total_requests = total_requests + 1,
           last_latency_ms = $latency,
           last_success_at = $now,
           cooldown_until = CASE WHEN julianday(last_failure_at) > julianday($startedAt)
                                 THEN cooldown_until ELSE NULL END,
           status = CASE WHEN julianday(last_failure_at) > julianday($startedAt) THEN status ELSE 'healthy' END
       WHERE source = $key`
    ).run({ $startedAt: startedAt, $latency: latencyMs, $now: nowIso, $key: key });
  }

  recordSourceFailure(sourceName, error, nowIso, market) {
    const key = healthKey(sourceName, market);
    this.ensureHealthRow(key);
    if (!countsTowardCircuit(error)) {
      this.db.prepare('UPDATE market_source_health SET total_requests = total_requests + 1 WHERE source = ?').run(key);
      return;
    }
    // 在同一个 UPDATE 中递增计数并计算冷却期，并发刷新也不会丢失失败次数。
    this.db
      .prepare(
        `UPDATE market_source_health
         SET consecutive_failures = consecutive_failures + 1,
             total_requests = total_requests + 1,
             total_failures = total_failures + 1,
             last_failure_at = $nowIso,
             last_error = $message,
             cooldown_until = CASE WHEN consecutive_failures + 1 >= $threshold THEN
               strftime('%Y-%m-%dT%H:%M:%fZ', ($nowMs + min($maxMs,
                 $baseMs * (1 << min(consecutive_failures + 1 - $threshold, 6)))) / 1000.0, 'unixepoch') END,
             status = CASE WHEN consecutive_failures + 1 >= $threshold THEN 'circuit_open' ELSE 'degraded' END
         WHERE source = $key`
      )
      .run({
        $key: key,
        $nowIso: nowIso,
        $nowMs: Date.parse(nowIso),
        $message: String(error?.message ?? error).slice(0, 240),
        $threshold: this.failureThreshold,
        $baseMs: this.baseCooldownMs,
        $maxMs: this.maxCooldownMs,
      });
  }

  getPreferredSourceOrder(market) {
    if (market === 'US') {
      return ['yahoo', 'moomoo', 'backup_us'];
    }
    return ['eastmoney', 'tencent', 'sina', 'moomoo'];
  }

  /**
   * 获取单只证券最新行情（自动按优先级切换数据源，失败退回本地缓存并明确标记 stale 状态）
   */
  async getQuote(rawSymbol, options = {}) {
    const nowIso = options.nowIso || new Date().toISOString();
    const meta = parseSymbolMeta(rawSymbol);
    const sourceOrder = options.sourceOrder || this.getPreferredSourceOrder(meta.market);
    const errors = [];
    let newest = options.requireProviderTimestamp ? null : this.db.prepare(
      'SELECT * FROM market_quotes WHERE symbol = ? AND julianday(available_time) <= julianday(?)'
    ).get(meta.symbol, nowIso);
    if (newest && (!Number.isFinite(newest.price) || newest.price <= 0)) newest = null;
    let fromCache = true;

    for (const sourceName of sourceOrder) {
      const adapter = this.sources.get(sourceName);
      if (!adapter || typeof adapter.fetchQuote !== 'function') {
        continue;
      }
      const attemptAt = options.nowIso || new Date().toISOString();
      if (this.isSourceInCooldown(sourceName, attemptAt, meta.market)) {
        errors.push(`${sourceName}:cooldown_skip`);
        continue;
      }
      const startMs = Date.now();
      try {
        const rawQuote = await adapter.fetchQuote(meta.symbol, { nowIso });
        if (options.requireProviderTimestamp && !(rawQuote?.eventTime || rawQuote?.event_time)) {
          throw new Error('invalid_quote_provider_time');
        }
        const latencyMs = Date.now() - startMs;
        const receivedAt = options.nowIso || new Date().toISOString();
        const normalized = normalizeQuotePayload({ ...rawQuote, symbol: meta.symbol }, sourceName, receivedAt);
        this.saveQuote(normalized);
        this.recordSourceSuccess(sourceName, latencyMs, receivedAt, meta.market, attemptAt);
        const stored = options.requireProviderTimestamp ? normalized
          : this.db.prepare('SELECT * FROM market_quotes WHERE symbol = ? AND julianday(available_time) <= julianday(?)')
            .get(meta.symbol, receivedAt);
        const candidate = stored && stored.price > 0 && Date.parse(stored.event_time) >= Date.parse(normalized.event_time)
          ? stored : normalized;
        if (!newest || Date.parse(candidate.event_time) >= Date.parse(newest.event_time)) {
          newest = candidate;
          fromCache = candidate.source !== sourceName || candidate.recorded_time !== receivedAt
            || candidate.event_time !== normalized.event_time;
        }
        if (newest && !isQuoteStale(newest.event_time, receivedAt, this.maxStaleMs)) {
          return { ...newest, stale: false, fromCache, attemptedErrors: errors };
        }
      } catch (err) {
        const msg = err && err.message ? err.message : String(err);
        this.recordSourceFailure(sourceName, err, options.nowIso || new Date().toISOString(), meta.market);
        errors.push(`${sourceName}:${msg}`);
      }
    }

    if (newest) {
      return {
        ...newest,
        stale: isQuoteStale(newest.event_time, options.nowIso || new Date().toISOString(), this.maxStaleMs),
        fromCache,
        attemptedErrors: errors,
      };
    }

    return {
      symbol: meta.symbol,
      market: meta.market,
      currency: meta.currency,
      price: null,
      stale: true,
      unavailable: true,
      fromCache: false,
      attemptedErrors: errors,
    };
  }

  saveQuote(quote) {
    this.db
      .prepare(
        `INSERT INTO market_quotes
         (symbol, market, currency, price, prev_close, open, high, low, volume, amount, suspended, event_time, available_time, recorded_time, source)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(symbol) DO UPDATE SET
           price = excluded.price,
           prev_close = excluded.prev_close,
           open = excluded.open,
           high = excluded.high,
           low = excluded.low,
           volume = excluded.volume,
           amount = excluded.amount,
           suspended = excluded.suspended,
           event_time = excluded.event_time,
           available_time = excluded.available_time,
           recorded_time = excluded.recorded_time,
           source = excluded.source
         WHERE julianday(excluded.event_time) > julianday(market_quotes.event_time)
            OR (julianday(excluded.event_time) = julianday(market_quotes.event_time)
                AND julianday(excluded.recorded_time) >= julianday(market_quotes.recorded_time))`
      )
      .run(
        quote.symbol,
        quote.market,
        quote.currency,
        quote.price,
        quote.prev_close,
        quote.open,
        quote.high,
        quote.low,
        quote.volume,
        quote.amount,
        quote.suspended ? 1 : 0,
        quote.event_time,
        quote.available_time,
        quote.recorded_time,
        quote.source
      );
  }

  saveBars(bars, nowIso = new Date().toISOString()) {
    const newerSameDayStmt = this.db.prepare(
      `SELECT 1 FROM market_bars
       WHERE symbol = ? AND timeframe = '1d' AND substr(event_time, 1, 10) = ?
         AND julianday(recorded_time) > julianday(?)
       LIMIT 1`
    );
    const deleteSameDayOtherOffsetStmt = this.db.prepare(
      `DELETE FROM market_bars
       WHERE symbol = ? AND timeframe = '1d' AND substr(event_time, 1, 10) = ?
         AND event_time != ? AND julianday(recorded_time) <= julianday(?)`
    );
    const stmt = this.db.prepare(
      `INSERT INTO market_bars
       (symbol, market, timeframe, event_time, available_time, recorded_time, open, high, low, close, volume, amount, adj_factor, adj_type, suspended, source)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(symbol, timeframe, event_time) DO UPDATE SET
         available_time = excluded.available_time,
         recorded_time = excluded.recorded_time,
         open = excluded.open,
         high = excluded.high,
         low = excluded.low,
         close = excluded.close,
         volume = excluded.volume,
         amount = excluded.amount,
         adj_factor = excluded.adj_factor,
         adj_type = excluded.adj_type,
         suspended = excluded.suspended,
         source = excluded.source
       WHERE julianday(excluded.recorded_time) >= julianday(market_bars.recorded_time)`
    );

    this.db.exec('BEGIN');
    try {
      for (const b of bars) {
        const meta = parseSymbolMeta(b.symbol);
        const timeframe = b.timeframe || '1d';
        const eventTime = b.event_time || b.eventTime;
        const availableTime = b.available_time || b.availableTime || eventTime;
        const suspended = Boolean(b.suspended) || (b.volume != null && Number(b.volume) === 0);
        const price = value => suspended && !Number.isFinite(Number(value)) ? 0 : Number(value);
        // 日线按交易日（YYYY-MM-DD）唯一落库，避免夏令时/多源时区偏移差异造成同日双行残留
        if (timeframe === '1d' && typeof eventTime === 'string' && eventTime.length >= 10) {
          const dayStr = eventTime.slice(0, 10);
          if (newerSameDayStmt.get(meta.symbol, dayStr, nowIso)) {
            continue;
          }
          deleteSameDayOtherOffsetStmt.run(meta.symbol, dayStr, eventTime, nowIso);
        }
        stmt.run(
          meta.symbol,
          meta.market,
          timeframe,
          eventTime,
          availableTime,
          nowIso,
          price(b.open),
          price(b.high),
          price(b.low),
          price(b.close),
          Number(b.volume || 0),
          Number(b.amount || 0),
          Number(b.adj_factor ?? b.adjFactor ?? 1.0),
          b.adj_type || b.adjType || 'qfq',
          suspended ? 1 : 0,
          b.source || 'manual'
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * 时点安全地读取 K 线序列（仅返回 available_time <= asOfTime 的已完成 K 线）
   */
  getBars(rawSymbol, timeframe = '1d', options = {}) {
    const meta = parseSymbolMeta(rawSymbol);
    const asOfTime = options.asOfTime || '9999-12-31T23:59:59Z';
    const limit = Number.isSafeInteger(options.limit) && options.limit > 0 ? options.limit : 1000;
    const normalizeDate = (date) => date ? String(date).replace(/^(\d{4})(\d{2})(\d{2})$/, '$1-$2-$3') : null;
    const rows = this.db
      .prepare(
        `WITH ranked AS (
         SELECT market_bars.*, row_number() OVER (
           PARTITION BY CASE WHEN $timeframe = '1d' THEN substr(event_time, 1, 10) ELSE event_time END
           ORDER BY julianday(recorded_time) DESC, event_time DESC
         ) AS day_rank
         FROM market_bars
         WHERE symbol = $symbol AND timeframe = $timeframe AND julianday(available_time) <= julianday($asOfTime)
           AND ($startDate IS NULL OR event_time >= $startDate)
           AND ($endDate IS NULL OR substr(event_time, 1, 10) <= $endDate)
         ) SELECT * FROM ranked WHERE day_rank = 1
         ORDER BY event_time DESC
         LIMIT $limit`
      )
      .all({
        $symbol: meta.symbol,
        $timeframe: timeframe,
        $asOfTime: asOfTime,
        $startDate: normalizeDate(options.startDate),
        $endDate: normalizeDate(options.endDate),
        $limit: limit,
      });
    return rows.reverse().map(({ day_rank, ...bar }) => bar);
  }
}
