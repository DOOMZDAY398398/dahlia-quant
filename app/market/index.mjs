import {
  callDeepSeekCommitteeCompletion,
  computeGoldenTriangleSnapshot,
  normalizePctConfig,
  runDeterministicCommitteeDebate,
  runGoldenTriangleCommittee,
  runSelfEvolvingQuantPipeline,
} from './agents/committee.mjs';
import { computePointInTimeBehaviorFeatures, detectOpportunityReplacements, TradeReviewService } from './behavior/analyzer.mjs';
import { auditMoomooAccount, parseCsvRows, parseMoomooNumber } from './behavior/moomoo-audit.mjs';
import { renderPlainBriefing } from './briefing.mjs';
import { getMarketSessionPhase, getZonedParts, isQuoteStale, isTPlusOneLocked } from './calendar.mjs';
import { MarketDataClient } from './client.mjs';
import { MarketHeartbeatRunner } from './cycles.mjs';
import { openMarketDatabase } from './db.mjs';
import { buildDecisionContext } from './decision.mjs';
import * as indicators from './indicators.mjs';
import { LearningService } from './learning/service.mjs';
import { PortfolioBook } from './portfolio/book.mjs';
import { PortfolioLedger } from './portfolio/ledger.mjs';
import { migrateSplitCashDown, migrateSplitCashUp } from './portfolio/migrate-cash.mjs';
import { buildRiskFactsReport, computeDrawdownStats, computePortfolioReturnVolatility } from './portfolio/risk.mjs';
import { assertPortfolioAccess, computeTradeCharges, COST_MODEL, validatePaperOrder } from './portfolio/rules.mjs';
import { ResearchService } from './research/service.mjs';
import {
  diagnoseBacktestWeakness,
  proposeNextStrategyHypothesis,
  runRdAgentEvolutionLoop,
  scoreEvolutionCandidate,
} from './rdagent/loop.mjs';
import { createMarketApiRoutes } from './routes.mjs';
import {
  computeDataAvailableTime,
  createEastmoneyAdapter,
  createReadOnlyMoomooAdapter,
  createStooqAdapter,
  createTencentAdapter,
  createYahooAdapter,
  fetchHistoricalBarsWithFallback,
  inspectBarSeriesQuality,
  registerLiveMarketAdapters,
  rescaleHfqBarsToCurrentPrice,
} from './sources/index.mjs';
import {
  computeDayClusteredBootstrapCI,
  computeDynamicPositionWeight,
  OOS_MIN_TRADES,
  RESIDUAL_BIAS,
  runEventStudyOnSymbolBars,
  runFullStrategyBacktest,
  simulateConstrainedPortfolio,
} from './strategy/backtest.mjs';
import { evaluateStrategyOnBars } from './strategy/engine.mjs';
import {
  PRESET_STRATEGIES,
  resolveOptimalStrategyForSymbol,
   validateStrategySchema,
  VERIFIED_QUANT_POOLS,
} from './strategy/schema.mjs';
import { assertStrategyAccess, StrategyService } from './strategy/service.mjs';
import { PointInTimeUniverse } from './strategy/universe.mjs';
import { isLimitUpOrDown, normalizeSymbol, parseSymbolMeta } from './symbols.mjs';

/**
 * 创建完整投研台实例（一键装配数据库、行情源、模拟仓账本、风险引擎、策略实验室、研究卡、行为审计、学习闭环、心跳与 API 路由）
 */
export function createMarketDesk(options = {}) {
  const db = options.db || openMarketDatabase(options.dbPath || ':memory:', options);
  const client = new MarketDataClient(db, options.clientOptions);
  if (options.enableLiveSources) {
    registerLiveMarketAdapters(client, options.liveAdapterOptions);
  }
  const ledger = new PortfolioLedger(db);
  const book = new PortfolioBook(db, ledger);
  const universe = new PointInTimeUniverse(db);
  const strategyService = new StrategyService(db);
  const researchService = new ResearchService(db);
  const learningService = new LearningService(db);
  const reviewService = new TradeReviewService(db);
  const heartbeat = new MarketHeartbeatRunner({
    db,
    client,
    ledger,
    book,
    researchService,
    learningService,
    strategyService,
    maxCycles: options.maxCycles ?? 1,
  });
  const routes = createMarketApiRoutes({
    db,
    client,
    ledger,
    book,
    strategyService,
    researchService,
    learningService,
    reviewService,
  });

  return {
    db,
    client,
    ledger,
    book,
    universe,
    strategyService,
    researchService,
    learningService,
    reviewService,
    heartbeat,
    routes,
  };
}

export {
  assertPortfolioAccess,
  assertStrategyAccess,
  auditMoomooAccount,
  buildDecisionContext,
  buildRiskFactsReport,
  callDeepSeekCommitteeCompletion,
  computeDataAvailableTime,
  computeDayClusteredBootstrapCI,
  computeDrawdownStats,
  computeDynamicPositionWeight,
  computeGoldenTriangleSnapshot,
  computePointInTimeBehaviorFeatures,
  computePortfolioReturnVolatility,
  computeTradeCharges,
  COST_MODEL,
  createEastmoneyAdapter,
  createMarketApiRoutes,
  createReadOnlyMoomooAdapter,
  createStooqAdapter,
  createTencentAdapter,
  createYahooAdapter,
  detectOpportunityReplacements,
  diagnoseBacktestWeakness,
  evaluateStrategyOnBars,
  fetchHistoricalBarsWithFallback,
  getMarketSessionPhase,
  getZonedParts,
  indicators,
  inspectBarSeriesQuality,
  isLimitUpOrDown,
  isQuoteStale,
  isTPlusOneLocked,
  LearningService,
  MarketDataClient,
  MarketHeartbeatRunner,
  migrateSplitCashDown,
  migrateSplitCashUp,
  normalizePctConfig,
  normalizeSymbol,
  OOS_MIN_TRADES,
  openMarketDatabase,
  parseCsvRows,
  parseMoomooNumber,
  parseSymbolMeta,
  PointInTimeUniverse,
  PortfolioBook,
  PortfolioLedger,
  PRESET_STRATEGIES,
  proposeNextStrategyHypothesis,
  registerLiveMarketAdapters,
  renderPlainBriefing,
  rescaleHfqBarsToCurrentPrice,
  ResearchService,
  RESIDUAL_BIAS,
  resolveOptimalStrategyForSymbol,
  runDeterministicCommitteeDebate,
  runEventStudyOnSymbolBars,
  runFullStrategyBacktest,
  runGoldenTriangleCommittee,
  runRdAgentEvolutionLoop,
  runSelfEvolvingQuantPipeline,
  scoreEvolutionCandidate,
  simulateConstrainedPortfolio,
  StrategyService,
  TradeReviewService,
  validatePaperOrder,
  validateStrategySchema,
  VERIFIED_QUANT_POOLS,
};
