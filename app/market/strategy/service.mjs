import crypto from 'node:crypto';
import { runFullStrategyBacktest } from './backtest.mjs';
import { validateStrategySchema } from './schema.mjs';

/**
 * 策略实验室服务与权限门禁（strategy/service.mjs + store.mjs）
 * 严格遵守：
 * 1. assertStrategyAccess：origin 来自代码路径，不来自模型参数；
 *    建策略、回测、晋级只允许 'market-auto'；所有者私聊（'owner-chat'）只能看、列策略；
 * 2. 样本外交易不足 30 笔（outOfSampleTrades < 30）或样本外未跑赢“拿着不动”，严禁晋级为 live（进模拟仓）；
 * 3. 所有回测记录（含失败与不显著结果）完整保存在 market_backtests（experiments）表中，绝不挑最好看的一次展示。
 */

const STRATEGY_WRITE_ACTIONS = new Set(['create', 'backtest', 'promote', 'retire']);
const STRATEGY_READ_ACTIONS = new Set(['list', 'get', 'list_backtests']);

export function assertStrategyAccess(origin, action) {
  if (!origin || typeof origin !== 'string') {
    throw new Error('strategy_access_denied:missing_origin');
  }
  if (origin === 'market-auto') {
    return true;
  }
  if ((origin === 'owner-chat' || origin === 'panel-api') && STRATEGY_READ_ACTIONS.has(action)) {
    return true;
  }
  throw new Error(`strategy_access_denied:forbidden_origin:${origin}:${action}`);
}

export class StrategyService {
  constructor(db) {
    this.db = db;
  }

  createStrategy({ origin, strategyDef, nowIso = new Date().toISOString() }) {
    assertStrategyAccess(origin, 'create');
    const { normalized, warnings } = validateStrategySchema(strategyDef);
    const id = strategyDef.id || `stg_${crypto.randomUUID().slice(0, 12)}`;

    this.db
      .prepare(
        `INSERT INTO market_strategies
         (id, name, status, hypothesis, competing_explanation, definition_json, warnings_json, created_at, updated_at)
         VALUES (?, ?, 'draft', ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        normalized.name,
        normalized.hypothesis,
        normalized.competingExplanation,
        JSON.stringify(normalized),
        JSON.stringify(warnings),
        nowIso,
        nowIso
      );

    return {
      id,
      name: normalized.name,
      status: 'draft',
      warnings,
      normalized,
    };
  }

  runBacktest({ origin, strategyId, barsBySymbol, options = {}, nowIso = new Date().toISOString() }) {
    assertStrategyAccess(origin, 'backtest');
    const row = this.db.prepare('SELECT * FROM market_strategies WHERE id = ?').get(strategyId);
    if (!row) {
      throw new Error(`strategy_not_found:${strategyId}`);
    }
    const strategyDef = JSON.parse(row.definition_json);
    const report = runFullStrategyBacktest(strategyDef, barsBySymbol, options);
    const experimentId = `exp_${crypto.randomUUID().slice(0, 12)}`;
    const resultStatus = report.oosPassed ? 'oos_passed' : 'insufficient_evidence';

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare(
          `INSERT INTO market_backtests
           (experiment_id, strategy_id, created_at, hypothesis, competing_explanation, input_hash, universe_definition_json, cost_model, split_definition_json, in_sample_trades, out_of_sample_trades, oos_passed, event_study_json, portfolio_summary_json, walk_forward_json, cost_sensitivity_json, benchmark_comparison_json, residual_bias_json, result_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          experimentId,
          strategyId,
          nowIso,
          strategyDef.hypothesis,
          strategyDef.competingExplanation,
          report.inputHash,
          JSON.stringify({ symbols: Object.keys(barsBySymbol).sort() }),
          report.costModel,
          JSON.stringify(report.splitDefinition),
          report.inSampleTrades,
          report.outOfSampleTrades,
          report.oosPassed ? 1 : 0,
          JSON.stringify(report.eventStudy),
          JSON.stringify(report.portfolioSummary),
          JSON.stringify(report.walkForward),
          JSON.stringify(report.costSensitivity),
          JSON.stringify(report.benchmarkComparison),
          JSON.stringify(report.residualBias),
          resultStatus
        );

      this.db
        .prepare('UPDATE market_strategies SET last_backtest_id = ?, updated_at = ? WHERE id = ?')
        .run(experimentId, nowIso, strategyId);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return {
      experimentId,
      strategyId,
      resultStatus,
      ...report,
    };
  }

  /**
   * 晋级策略进入达莉娅模拟仓（status = 'live'，指进模拟仓而非真钱账户）
   * 强制校验：必须有回测记录、样本外笔数 >= 30、且样本外验证通过
   */
  promoteStrategy({ origin, strategyId, nowIso = new Date().toISOString() }) {
    assertStrategyAccess(origin, 'promote');
    const row = this.db.prepare('SELECT * FROM market_strategies WHERE id = ?').get(strategyId);
    if (!row) {
      throw new Error(`strategy_not_found:${strategyId}`);
    }
    if (!row.last_backtest_id) {
      return { promoted: false, reason: 'missing_backtest_evidence' };
    }
    const bt = this.db
      .prepare('SELECT * FROM market_backtests WHERE experiment_id = ?')
      .get(row.last_backtest_id);
    if (!bt) {
      return { promoted: false, reason: 'backtest_record_not_found' };
    }
    if (Number(bt.out_of_sample_trades) < 30) {
      return {
        promoted: false,
        reason: `insufficient_oos_trades:got_${bt.out_of_sample_trades}_need_30`,
      };
    }
    if (!bt.oos_passed) {
      return {
        promoted: false,
        reason: 'oos_net_return_not_positive_after_fees',
      };
    }

    this.db
      .prepare("UPDATE market_strategies SET status = 'live', promoted_at = ?, updated_at = ? WHERE id = ?")
      .run(nowIso, nowIso, strategyId);

    return {
      promoted: true,
      strategyId,
      status: 'live',
      experimentId: bt.experiment_id,
      outOfSampleTrades: Number(bt.out_of_sample_trades),
    };
  }

  listStrategies(origin = 'owner-chat') {
    assertStrategyAccess(origin, 'list');
    return this.db.prepare('SELECT * FROM market_strategies ORDER BY created_at DESC').all();
  }

  listBacktests(origin = 'owner-chat', strategyId = null) {
    assertStrategyAccess(origin, 'list_backtests');
    if (strategyId) {
      return this.db
        .prepare('SELECT * FROM market_backtests WHERE strategy_id = ? ORDER BY created_at DESC')
        .all(strategyId);
    }
    return this.db.prepare('SELECT * FROM market_backtests ORDER BY created_at DESC').all();
  }
}
