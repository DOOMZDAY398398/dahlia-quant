import { parseSymbolMeta } from '../symbols.mjs';

/**
 * 时点正确（Point-in-Time）股票池管理（universe.mjs）
 * 严格遵守：
 * 1. 查询某天（asOfDate）的股票池只用那天及之前已经可见（available_time <= asOfCutoff）的快照记录；
 * 2. 带有其他日期戳或未来 available_time 的记录一律拒绝；
 * 3. 港股（HK）只进达莉娅的个人观察池（observation_only = 1），绝不进入自动选股列表与回测股票池；
 * 4. 剔除当日尚未上市或已退市的股票，并显式过滤 ST 股（除非策略特别声明包含）。
 */
export class PointInTimeUniverse {
  constructor(db) {
    this.db = db;
  }

  saveUniverseSnapshot(asOfDate, entries, nowIso = new Date().toISOString()) {
    const stmt = this.db.prepare(
      `INSERT INTO market_universe_snapshots
       (as_of_date, symbol, market, name, sector, is_st, listed_date, delisted_date, observation_only, available_time, recorded_time)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(as_of_date, symbol) DO UPDATE SET
         name = excluded.name,
         sector = excluded.sector,
         is_st = excluded.is_st,
         delisted_date = excluded.delisted_date,
         observation_only = excluded.observation_only,
         available_time = excluded.available_time,
         recorded_time = excluded.recorded_time`
    );

    this.db.exec('BEGIN');
    try {
      for (const item of entries) {
        const meta = parseSymbolMeta(item.symbol, { isSt: item.isSt });
        const observationOnly = meta.observationOnly || Boolean(item.observationOnly) ? 1 : 0;
        const availableTime = item.availableTime || item.available_time || `${asOfDate}T09:00:00+08:00`;
        stmt.run(
          asOfDate,
          meta.symbol,
          meta.market,
          item.name || meta.symbol,
          item.sector || '未分类',
          item.isSt ? 1 : 0,
          item.listedDate || '2000-01-01',
          item.delistedDate || null,
          observationOnly,
          availableTime,
          nowIso
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * 获取指定交易日（asOfDate）和观察时刻（asOfTimeIso）的合格可回测/可选股池
   */
  getEligibleUniverse(asOfDate, options = {}) {
    const asOfTimeIso = options.asOfTimeIso || `${asOfDate}T15:00:00+08:00`;
    const includeSt = Boolean(options.includeSt ?? false);
    const marketFilter = options.market || null;

    const rows = this.db
      .prepare('SELECT * FROM market_universe_snapshots WHERE as_of_date = ? ORDER BY symbol ASC')
      .all(asOfDate);

    const eligible = [];
    const rejected = [];

    for (const r of rows) {
      // 1. 严格校验快照日期戳与可见时间（防未来信息泄漏）
      if (r.as_of_date !== asOfDate) {
        rejected.push({ symbol: r.symbol, reason: 'date_stamp_mismatch' });
        continue;
      }
      if (new Date(r.available_time).getTime() > new Date(asOfTimeIso).getTime()) {
        rejected.push({ symbol: r.symbol, reason: 'future_available_time_rejected' });
        continue;
      }
      // 2. 港股只做观察池，不进回测与选股列表
      if (r.market === 'HK' || r.observation_only) {
        rejected.push({ symbol: r.symbol, reason: 'observation_only_excluded' });
        continue;
      }
      // 3. 上市与退市时点校验
      if (r.listed_date > asOfDate) {
        rejected.push({ symbol: r.symbol, reason: 'not_yet_listed' });
        continue;
      }
      if (r.delisted_date && r.delisted_date <= asOfDate) {
        rejected.push({ symbol: r.symbol, reason: 'already_delisted' });
        continue;
      }
      if (!includeSt && r.is_st) {
        rejected.push({ symbol: r.symbol, reason: 'st_excluded' });
        continue;
      }
      if (marketFilter && r.market !== marketFilter) {
        continue;
      }
      eligible.push({
        symbol: r.symbol,
        market: r.market,
        name: r.name,
        sector: r.sector,
        isSt: Boolean(r.is_st),
        listedDate: r.listed_date,
      });
    }

    return {
      asOfDate,
      asOfTimeIso,
      eligible,
      rejected,
    };
  }
}
