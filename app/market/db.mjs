import { DatabaseSync } from 'node:sqlite';

/**
 * 达莉娅投研台 SQLite 数据库底座
 * 融合 Dahlia v0.6.7 market_* 表结构与 量化研究规范 最小可行量化研究表（fills / position_states / decision_opportunities / experiments）
 * 严格区分三类时间：event_time（事件发生）、available_time（信息可见，防未来函数）、recorded_time（入库时间）
 */
export const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS market_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );

  -- 1. 行情、K线、快讯与数据源健康度（带三时间戳）
  CREATE TABLE IF NOT EXISTS market_bars (
    symbol TEXT NOT NULL,
    market TEXT NOT NULL,
    timeframe TEXT NOT NULL,
    event_time TEXT NOT NULL,
    available_time TEXT NOT NULL,
    recorded_time TEXT NOT NULL,
    open REAL NOT NULL,
    high REAL NOT NULL,
    low REAL NOT NULL,
    close REAL NOT NULL,
    volume REAL NOT NULL DEFAULT 0,
    amount REAL NOT NULL DEFAULT 0,
    adj_factor REAL NOT NULL DEFAULT 1.0,
    adj_type TEXT NOT NULL DEFAULT 'qfq',
    suspended INTEGER NOT NULL DEFAULT 0,
    source TEXT NOT NULL,
    PRIMARY KEY (symbol, timeframe, event_time)
  );

  CREATE TABLE IF NOT EXISTS market_quotes (
    symbol TEXT NOT NULL PRIMARY KEY,
    market TEXT NOT NULL,
    currency TEXT NOT NULL,
    price REAL NOT NULL,
    prev_close REAL,
    open REAL,
    high REAL,
    low REAL,
    volume REAL DEFAULT 0,
    amount REAL DEFAULT 0,
    suspended INTEGER NOT NULL DEFAULT 0,
    event_time TEXT NOT NULL,
    available_time TEXT NOT NULL,
    recorded_time TEXT NOT NULL,
    source TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS market_universe_snapshots (
    as_of_date TEXT NOT NULL,
    symbol TEXT NOT NULL,
    market TEXT NOT NULL,
    name TEXT NOT NULL,
    sector TEXT DEFAULT '',
    is_st INTEGER NOT NULL DEFAULT 0,
    listed_date TEXT NOT NULL,
    delisted_date TEXT,
    observation_only INTEGER NOT NULL DEFAULT 0,
    available_time TEXT NOT NULL,
    recorded_time TEXT NOT NULL,
    PRIMARY KEY (as_of_date, symbol)
  );

  CREATE TABLE IF NOT EXISTS market_news (
    id TEXT PRIMARY KEY,
    source TEXT NOT NULL,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    symbols_json TEXT NOT NULL DEFAULT '[]',
    event_time TEXT NOT NULL,
    available_time TEXT NOT NULL,
    recorded_time TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS market_source_health (
    source TEXT PRIMARY KEY,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    total_requests INTEGER NOT NULL DEFAULT 0,
    total_failures INTEGER NOT NULL DEFAULT 0,
    last_latency_ms REAL,
    last_success_at TEXT,
    last_failure_at TEXT,
    last_error TEXT,
    cooldown_until TEXT,
    status TEXT NOT NULL DEFAULT 'healthy'
  );

  -- 2. 模拟仓分币种现金、换汇、持仓、成交事实表（fills）与仓位状态快照（position_states）
  CREATE TABLE IF NOT EXISTS market_cash (
    currency TEXT PRIMARY KEY,
    available REAL NOT NULL DEFAULT 0,
    frozen REAL NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS market_fx_rates (
    pair TEXT PRIMARY KEY,
    rate REAL NOT NULL,
    as_of_date TEXT NOT NULL,
    available_time TEXT NOT NULL,
    source TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS market_fx_conversions (
    id TEXT PRIMARY KEY,
    from_currency TEXT NOT NULL,
    to_currency TEXT NOT NULL,
    from_amount REAL NOT NULL,
    to_amount REAL NOT NULL,
    rate REAL NOT NULL,
    fee REAL NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    note TEXT DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS market_positions (
    symbol TEXT PRIMARY KEY,
    market TEXT NOT NULL,
    currency TEXT NOT NULL,
    shares INTEGER NOT NULL DEFAULT 0,
    locked_shares INTEGER NOT NULL DEFAULT 0,
    avg_cost REAL NOT NULL DEFAULT 0,
    realized_pnl REAL NOT NULL DEFAULT 0,
    slot_type TEXT NOT NULL DEFAULT 'core',
    strategy_id TEXT,
    last_buy_at TEXT,
    last_sell_at TEXT,
    last_sell_price REAL,
    updated_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS market_trades (
    id TEXT PRIMARY KEY,
    order_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    market TEXT NOT NULL,
    currency TEXT NOT NULL,
    side TEXT NOT NULL,
    shares INTEGER NOT NULL,
    quote_price REAL NOT NULL,
    exec_price REAL NOT NULL,
    gross_amount REAL NOT NULL,
    commission REAL NOT NULL,
    stamp_duty REAL NOT NULL,
    transfer_fee REAL NOT NULL,
    slippage_cost REAL NOT NULL,
    total_fee REAL NOT NULL,
    net_amount REAL NOT NULL,
    cost_model TEXT NOT NULL,
    slot_type TEXT NOT NULL DEFAULT 'core',
    strategy_id TEXT,
    opportunity_id TEXT,
    reason TEXT DEFAULT '',
    event_time TEXT NOT NULL,
    available_time TEXT NOT NULL,
    recorded_time TEXT NOT NULL,
    source_timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai',
    verification_status TEXT NOT NULL DEFAULT 'simulated_verified'
  );

  CREATE TABLE IF NOT EXISTS market_position_states (
    id TEXT PRIMARY KEY,
    asof_timestamp TEXT NOT NULL,
    symbol TEXT NOT NULL,
    currency TEXT NOT NULL,
    quantity_before INTEGER NOT NULL,
    quantity_after INTEGER NOT NULL,
    cost_basis_method TEXT NOT NULL DEFAULT 'weighted_average',
    cost_basis REAL NOT NULL,
    market_price REAL NOT NULL,
    market_value REAL NOT NULL,
    position_weight REAL NOT NULL,
    realized_pnl REAL NOT NULL,
    unrealized_pnl REAL NOT NULL,
    cash_available REAL NOT NULL,
    account_equity_cny REAL NOT NULL,
    fx_rate_usdcny REAL NOT NULL,
    source_version TEXT NOT NULL DEFAULT 'v0.6.7-quant'
  );

  CREATE TABLE IF NOT EXISTS market_nav_history (
    as_of_date TEXT PRIMARY KEY,
    cny_cash REAL NOT NULL,
    usd_cash REAL NOT NULL,
    cny_market_value REAL NOT NULL,
    usd_market_value REAL NOT NULL,
    usdcny_rate REAL NOT NULL,
    total_equity_cny REAL NOT NULL,
    nav REAL NOT NULL,
    drawdown REAL NOT NULL DEFAULT 0,
    csi300_nav REAL,
    ndx100_nav REAL,
    do_nothing_nav REAL NOT NULL DEFAULT 1.0,
    recorded_at TEXT NOT NULL
  );

  -- 3. 决策机会与前瞻记录表（decision_opportunities，允许写“靠感觉，说不清”，事后补充不覆盖原记录）
  CREATE TABLE IF NOT EXISTS market_decision_opportunities (
    opportunity_id TEXT PRIMARY KEY,
    asof_timestamp TEXT NOT NULL,
    symbol TEXT NOT NULL,
    market TEXT NOT NULL,
    was_in_known_watchlist INTEGER NOT NULL DEFAULT 1,
    user_observation_status TEXT NOT NULL DEFAULT 'observed',
    eligible_to_buy INTEGER NOT NULL DEFAULT 1,
    eligible_to_sell INTEGER NOT NULL DEFAULT 0,
    intended_action TEXT NOT NULL,
    actual_action TEXT NOT NULL,
    action_size REAL NOT NULL DEFAULT 0,
    action_size_over_equity REAL NOT NULL DEFAULT 0,
    price_seen REAL,
    position_before INTEGER NOT NULL DEFAULT 0,
    position_weight_before REAL NOT NULL DEFAULT 0,
    available_cash REAL,
    perceived_reason TEXT NOT NULL DEFAULT '靠感觉，说不清',
    alternative_asset_considered TEXT DEFAULT '无',
    reference_price_in_mind REAL,
    planned_holding_horizon TEXT DEFAULT '未知',
    what_would_change_my_mind TEXT DEFAULT '未知',
    feature_snapshot_json TEXT NOT NULL DEFAULT '{}',
    retrospective_note TEXT,
    retrospective_recorded_at TEXT
  );

  -- 4. 策略实验室与回测实验表（experiments，保留全部失败与不显著结果）
  CREATE TABLE IF NOT EXISTS market_strategies (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    hypothesis TEXT NOT NULL,
    competing_explanation TEXT NOT NULL,
    definition_json TEXT NOT NULL,
    warnings_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    promoted_at TEXT,
    last_backtest_id TEXT
  );

  CREATE TABLE IF NOT EXISTS market_backtests (
    experiment_id TEXT PRIMARY KEY,
    strategy_id TEXT NOT NULL,
    created_at TEXT NOT NULL,
    hypothesis TEXT NOT NULL,
    competing_explanation TEXT NOT NULL,
    input_hash TEXT NOT NULL,
    universe_definition_json TEXT NOT NULL,
    cost_model TEXT NOT NULL,
    split_definition_json TEXT NOT NULL,
    in_sample_trades INTEGER NOT NULL,
    out_of_sample_trades INTEGER NOT NULL,
    oos_passed INTEGER NOT NULL DEFAULT 0,
    event_study_json TEXT NOT NULL,
    portfolio_summary_json TEXT NOT NULL,
    walk_forward_json TEXT NOT NULL,
    cost_sensitivity_json TEXT NOT NULL,
    benchmark_comparison_json TEXT NOT NULL,
    residual_bias_json TEXT NOT NULL,
    result_status TEXT NOT NULL
  );

  -- 5. 研究卡、退出决策卡（复盘归因）与学习闭环（经验教训）
  CREATE TABLE IF NOT EXISTS market_research_cards (
    id TEXT PRIMARY KEY,
    symbol TEXT NOT NULL,
    market TEXT NOT NULL,
    title TEXT NOT NULL,
    hypothesis TEXT NOT NULL,
    falsification_rule TEXT NOT NULL,
    horizon_days INTEGER NOT NULL DEFAULT 5,
    entry_reference_price REAL NOT NULL,
    target_direction TEXT NOT NULL DEFAULT 'bullish',
    threshold_pct REAL NOT NULL DEFAULT 0.02,
    status TEXT NOT NULL DEFAULT 'pending',
    outcome_return_pct REAL,
    benchmark_return_pct REAL,
    verification_note TEXT,
    created_at TEXT NOT NULL,
    evaluate_after TEXT NOT NULL,
    evaluated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS market_trade_reviews (
    id TEXT PRIMARY KEY,
    trade_id TEXT NOT NULL,
    symbol TEXT NOT NULL,
    side TEXT NOT NULL,
    realized_return_pct REAL,
    benchmark_return_pct REAL,
    excess_return_pct REAL,
    holding_days REAL,
    post_exit_5d_return_pct REAL,
    attribution_type TEXT NOT NULL,
    competing_exit_reasons_json TEXT NOT NULL DEFAULT '{}',
    summary_text TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS market_lessons (
    id TEXT PRIMARY KEY,
    rule_text TEXT NOT NULL,
    category TEXT NOT NULL,
    sample_size INTEGER NOT NULL,
    evidence_type TEXT NOT NULL,
    evidence_ids_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'active',
    created_at TEXT NOT NULL,
    retired_at TEXT
  );

  -- 6. 心跳记录（快循环、慢循环、收盘结算）
  CREATE TABLE IF NOT EXISTS market_cycles (
    id TEXT PRIMARY KEY,
    cycle_type TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT NOT NULL,
    status TEXT NOT NULL,
    decision_action TEXT,
    decision_reason TEXT,
    settlement_status TEXT,
    universe_scan_status TEXT,
    error_message TEXT,
    metrics_json TEXT NOT NULL DEFAULT '{}'
  );
`;

export function openMarketDatabase(dbPath = ':memory:', options = {}) {
  const readOnly = Boolean(options.readOnly);
  const db = new DatabaseSync(dbPath, { readOnly });
  if (!readOnly) {
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec(SCHEMA_SQL);
    initDefaultCashAndFx(db, options.nowIso || new Date().toISOString());
  }
  return db;
}

export function initDefaultCashAndFx(db, nowIso = new Date().toISOString()) {
  const existingCny = db.prepare('SELECT currency FROM market_cash WHERE currency = ?').get('CNY');
  if (!existingCny) {
    const insertCash = db.prepare(
      'INSERT INTO market_cash (currency, available, frozen, updated_at) VALUES (?, ?, ?, ?)'
    );
    // 默认初始模拟仓：300,000 CNY + 50,000 USD（分币种独立记账）
    insertCash.run('CNY', 300000, 0, nowIso);
    insertCash.run('USD', 50000, 0, nowIso);
  }
  const existingFx = db.prepare('SELECT pair FROM market_fx_rates WHERE pair = ?').get('USDCNY');
  if (!existingFx) {
    db.prepare(
      'INSERT INTO market_fx_rates (pair, rate, as_of_date, available_time, source) VALUES (?, ?, ?, ?, ?)'
    ).run('USDCNY', 7.20, nowIso.slice(0, 10), nowIso, 'default-init');
  }
}
