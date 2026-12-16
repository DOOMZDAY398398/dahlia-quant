import fs from 'node:fs';
import path from 'node:path';

/**
 * 模拟仓分币种现金迁移脚本（对应 v0.6.7 migrate-cash.mjs 规范）
 * 严格遵守：
 * 1. 迁移前先写 JSON 快照；
 * 2. 单个 SQLite 事务内完成；
 * 3. 幂等可重复运行；
 * 4. 如果达莉娅已经发生过换汇（market_fx_conversions 非空），拒绝自动 down 回退，只能用快照恢复。
 */
export function migrateSplitCashUp(db, options = {}) {
  const nowIso = options.nowIso || new Date().toISOString();
  const snapshotDir = options.snapshotDir || null;

  const existingMeta = db
    .prepare("SELECT value FROM market_meta WHERE key = 'migration_split_cash_v1'")
    .get();
  if (existingMeta) {
    return {
      migrated: false,
      alreadyApplied: true,
      snapshotInfo: JSON.parse(existingMeta.value),
    };
  }

  const cashBefore = db.prepare('SELECT * FROM market_cash ORDER BY currency ASC').all();
  const positionsBefore = db.prepare('SELECT * FROM market_positions ORDER BY symbol ASC').all();
  const snapshotPayload = {
    version: 'split-cash-v1',
    createdAt: nowIso,
    cashBefore,
    positionsBefore,
  };

  let snapshotPath = null;
  if (snapshotDir) {
    fs.mkdirSync(snapshotDir, { recursive: true });
    const safeTs = nowIso.replace(/[:.]/g, '-');
    snapshotPath = path.join(snapshotDir, `split-cash-v1-${safeTs}.json`);
    fs.writeFileSync(snapshotPath, JSON.stringify(snapshotPayload, null, 2), 'utf8');
  }

  db.exec('BEGIN');
  try {
    const cnyRow = db.prepare('SELECT * FROM market_cash WHERE currency = ?').get('CNY');
    const usdRow = db.prepare('SELECT * FROM market_cash WHERE currency = ?').get('USD');
    if (!cnyRow) {
      db.prepare('INSERT INTO market_cash (currency, available, frozen, updated_at) VALUES (?, ?, ?, ?)').run(
        'CNY',
        options.defaultCny ?? 300000,
        0,
        nowIso
      );
    }
    if (!usdRow) {
      db.prepare('INSERT INTO market_cash (currency, available, frozen, updated_at) VALUES (?, ?, ?, ?)').run(
        'USD',
        options.defaultUsd ?? 50000,
        0,
        nowIso
      );
    }

    // 确保所有美股持仓标记为 USD，A 股持仓标记为 CNY
    db.prepare("UPDATE market_positions SET currency = 'USD' WHERE market = 'US' AND currency != 'USD'").run();
    db.prepare(
      "UPDATE market_positions SET currency = 'CNY' WHERE market IN ('SH', 'SZ') AND currency != 'CNY'"
    ).run();

    db.prepare('INSERT INTO market_meta (key, value, updated_at) VALUES (?, ?, ?)').run(
      'migration_split_cash_v1',
      JSON.stringify({ snapshotPath, appliedAt: nowIso, cashBefore }),
      nowIso
    );
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  return {
    migrated: true,
    alreadyApplied: false,
    snapshotPath,
  };
}

export function migrateSplitCashDown(db) {
  const fxCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM market_fx_conversions').get();
  if (fxCountRow && Number(fxCountRow.cnt) > 0) {
    throw new Error('cannot_auto_downgrade_after_fx_conversion:use_snapshot_restore');
  }
  const metaRow = db.prepare("SELECT value FROM market_meta WHERE key = 'migration_split_cash_v1'").get();
  if (!metaRow) {
    return { rolledBack: false, reason: 'migration_not_applied' };
  }
  const meta = JSON.parse(metaRow.value);
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM market_cash').run();
    const insert = db.prepare(
      'INSERT INTO market_cash (currency, available, frozen, updated_at) VALUES (?, ?, ?, ?)'
    );
    for (const row of meta.cashBefore || []) {
      insert.run(row.currency, row.available, row.frozen, row.updated_at);
    }
    db.prepare("DELETE FROM market_meta WHERE key = 'migration_split_cash_v1'").run();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return { rolledBack: true };
}
