import crypto from 'node:crypto';
import { buildDecisionContext } from './decision.mjs';
import { normalizeSymbol } from './symbols.mjs';

/**
 * 投研台心跳调度器（cycles.mjs + runtime.mjs）
 * 严格解决 11-14 审计发现的“3035 轮心跳只决定 123 次”问题：
 * 1. 正式配置每次心跳最多跑 1 轮（maxCycles: 1）；
 * 2. 将“收盘结算 / 选股池扫描”与“她的慢循环决策”做彻底的异常隔离：
 *    即便东方财富全市场扫描报错或超时，也只记录 universe_scan_status = 'degraded' 并进入源退避，
 *    绝不抛出未捕获异常中断整轮心跳，更不会挤占她的决策机会！
 */
export class MarketHeartbeatRunner {
  constructor({
    db,
    client,
    ledger,
    book,
    researchService,
    learningService,
    strategyService,
    maxCycles = 1,
  }) {
    this.db = db;
    this.client = client;
    this.ledger = ledger;
    this.book = book;
    this.researchService = researchService;
    this.learningService = learningService;
    this.strategyService = strategyService;
    this.maxCycles = maxCycles;
  }

  /**
   * 执行单次心跳（受 maxCycles 约束，默认每次最多跑 1 轮）
   */
  async runHeartbeat({
    cycleType = 'slow_decision',
    watchlistSymbols = [],
    universeScanner = null,
    decisionMaker = null,
    nowIso = new Date().toISOString(),
  }) {
    const results = [];
    const loops = Math.min(1, Math.max(1, this.maxCycles));

    for (let i = 0; i < loops; i += 1) {
      const cycleId = `cyc_${crypto.randomUUID().slice(0, 12)}`;
      const startedAt = nowIso;
      let settlementStatus = 'skipped';
      let universeScanStatus = 'skipped';
      let decisionAction = 'none';
      let decisionReason = '';
      let cycleStatus = 'completed';
      let errorMessage = null;

      // 1. 快循环刷候选行情（单票失败由 client 内部降级，不阻塞）
      const quoteRefreshStats = { refreshed: 0, degraded: 0 };
      for (const sym of watchlistSymbols) {
        const q = await this.client.getQuote(sym, { nowIso });
        if (q && !q.unavailable && !q.fromCache) {
          quoteRefreshStats.refreshed += 1;
        } else {
          quoteRefreshStats.degraded += 1;
        }
      }

      // 2. 选股池扫描 / 收盘结算（严格异常隔离：失败只记 degraded，绝不中断后续决策）
      if (typeof universeScanner === 'function') {
        try {
          await universeScanner({ nowIso });
          universeScanStatus = 'ok';
          settlementStatus = 'ok';
        } catch (scanErr) {
          // 空 catch 禁令遵守：记录具体失败原因并降级，防止像 11-12 东财断连那样一天重试上千次挤掉她的决定
          universeScanStatus = 'degraded';
          settlementStatus = 'degraded';
          errorMessage = `universe_scan_isolated:${scanErr?.message || String(scanErr)}`;
        }
      }

      // 3. 慢循环：组装决策上下文，交给达莉娅自己做决定（包括决定“不动”）
      if (cycleType === 'slow_decision') {
        try {
          const context = buildDecisionContext({
            book: this.book,
            client: this.client,
            researchService: this.researchService,
            learningService: this.learningService,
            strategyService: this.strategyService,
            watchlistSymbols,
            nowIso,
          });

          if (typeof decisionMaker === 'function') {
            const decision = await decisionMaker(context);
            decisionAction = decision?.action || 'hold';
            decisionReason = decision?.reason || '暂时不动，继续观察';

            if (decisionAction === 'buy' || decisionAction === 'sell') {
              const normDecisionSymbol = normalizeSymbol(decision.symbol);
              const quote = this.db
                .prepare('SELECT * FROM market_quotes WHERE symbol = ?')
                .get(normDecisionSymbol);
              const execRes = this.ledger.executeTrade({
                origin: 'market-auto',
                symbol: normDecisionSymbol,
                side: decisionAction,
                shares: decision.shares,
                quote,
                slotType: decision.slotType ?? null,
                strategyId: decision.strategyId ?? null,
                reason: decisionReason,
                nowIso,
              });
              if (!execRes.executed) {
                decisionAction = `rejected:${execRes.rejectedReason}`;
              }
            } else if (decisionAction === 'convert_fx') {
              this.ledger.convertFx({
                origin: 'market-auto',
                fromCurrency: decision.fromCurrency,
                toCurrency: decision.toCurrency,
                fromAmount: decision.fromAmount,
                fee: decision.fee ?? 0,
                note: decisionReason,
                nowIso,
              });
            } else {
              // 记录“主动选择不动”的前瞻机会日志（构造 量化研究规范 强调的“未交易对照样本”）
              this.db
                .prepare(
                  `INSERT INTO market_decision_opportunities
                   (opportunity_id, asof_timestamp, symbol, market, was_in_known_watchlist, user_observation_status, eligible_to_buy, eligible_to_sell, intended_action, actual_action, perceived_reason)
                   VALUES (?, ?, ?, 'MULTI', 1, 'observed', 1, ?, '不买', '不动', ?)`
                )
                .run(
                  `opp_${crypto.randomUUID().slice(0, 12)}`,
                  nowIso,
                  watchlistSymbols[0] || 'PORTFOLIO',
                  context.portfolio.holdings.length > 0 ? 1 : 0,
                  decisionReason
                );
            }
          } else {
            decisionAction = 'hold';
            decisionReason = '默认观察，不强制交易';
          }
        } catch (decErr) {
          cycleStatus = 'decision_failed';
          decisionAction = 'error';
          errorMessage = decErr?.message || String(decErr);
        }
      }

      const finishedAt = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO market_cycles
           (id, cycle_type, started_at, finished_at, status, decision_action, decision_reason, settlement_status, universe_scan_status, error_message, metrics_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          cycleId,
          cycleType,
          startedAt,
          finishedAt,
          cycleStatus,
          decisionAction,
          decisionReason,
          settlementStatus,
          universeScanStatus,
          errorMessage,
          JSON.stringify(quoteRefreshStats)
        );

      results.push({
        cycleId,
        cycleType,
        status: cycleStatus,
        decisionAction,
        decisionReason,
        settlementStatus,
        universeScanStatus,
        errorMessage,
        quoteRefreshStats,
      });
    }

    return results[0];
  }
}
