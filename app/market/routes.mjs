import { runGoldenTriangleCommittee, runSelfEvolvingQuantPipeline } from './agents/committee.mjs';
import { renderPlainBriefing } from './briefing.mjs';
import { buildRiskFactsReport } from './portfolio/risk.mjs';
import { runRdAgentEvolutionLoop } from './rdagent/loop.mjs';
import {
  PRESET_STRATEGIES,
  resolveOptimalStrategyForSymbol,
  VERIFIED_QUANT_POOLS,
} from './strategy/schema.mjs';

/**
 * 面板投研台与独立量化引擎 API 路由处理器（/api/portfolio/* 与 /api/market/*）
 * 严格遵守：
 * 1. 面板 API 默认 origin = 'panel-api'（只读查询与展示，不直接触发模拟仓下单）；
 * 2. 支持直接调用 RD-Agent 策略自我进化 (/api/market/evolution)、TradingAgents 投委会开会 (/api/market/committee)
 *    以及“自我迭代 + Agent开会”一体化闭环 (/api/market/quant-pipeline)。
 */
export function createMarketApiRoutes({
  db,
  client,
  ledger,
  book,
  strategyService,
  researchService,
  learningService,
  reviewService,
}) {
  return {
    'GET /api/portfolio/overview': ({ nowIso } = {}) => {
      const valuation = book.getValuation({ origin: 'panel-api', nowIso });
      const riskFacts = buildRiskFactsReport(valuation);
      const briefing = renderPlainBriefing({
        valuation,
        riskFacts,
        activeLessons: learningService.getActiveLessons(),
        researchCards: researchService.listResearchCards(),
      });
      return {
        ok: true,
        valuation,
        riskFacts,
        briefing,
      };
    },

    'GET /api/portfolio/trades': ({ limit = 50 } = {}) => {
      const trades = db
        .prepare('SELECT * FROM market_trades ORDER BY recorded_time DESC LIMIT ?')
        .all(Number(limit));
      const fxConversions = db
        .prepare('SELECT * FROM market_fx_conversions ORDER BY created_at DESC LIMIT ?')
        .all(Number(limit));
      return {
        ok: true,
        trades,
        fxConversions,
      };
    },

    'GET /api/portfolio/reviews': ({ symbol = null } = {}) => {
      const reviews = reviewService.listReviews(symbol);
      const lessons = learningService.getActiveLessons();
      return {
        ok: true,
        reviews,
        lessons,
      };
    },

    'GET /api/portfolio/group-summary': ({ shareBook = false, nowIso } = {}) => {
      return {
        ok: true,
        summary: book.getBookSummary({ shareBook, nowIso }),
      };
    },

    'GET /api/market/health': () => {
      const sources = client.getAllSourceHealth();
      const recentCycles = db
        .prepare('SELECT * FROM market_cycles ORDER BY started_at DESC LIMIT 20')
        .all();
      return {
        ok: true,
        sources,
        recentCycles,
      };
    },

    'GET /api/market/strategies': () => {
      const strategies = strategyService.listStrategies('panel-api');
      const backtests = strategyService.listBacktests('panel-api');
      return {
        ok: true,
        strategies,
        backtests,
      };
    },

    'GET /api/market/research': ({ symbol = null } = {}) => {
      return {
        ok: true,
        cards: researchService.listResearchCards({ symbol }),
      };
    },

    'GET /api/market/pools': () => {
      return {
        ok: true,
        pools: VERIFIED_QUANT_POOLS,
      };
    },

    'POST /api/market/committee': async ({
      symbol,
      bars = null,
      strategyDef = null,
      useOptimalAssetRouting = true,
      enableDeepSeek = false,
      deepseekApiKey = process.env.DEEPSEEK_API_KEY || '',
      deepseekModel = 'deepseek-chat',
      persistCard = false,
      asOfTimeIso,
      nowIso = new Date().toISOString(),
    } = {}) => {
      const workingBars = Array.isArray(bars)
        ? bars
        : client.getBars(symbol, '1d', { asOfTime: asOfTimeIso || nowIso, limit: 500 });
      const debate = await runGoldenTriangleCommittee({
        symbol,
        bars: workingBars,
        strategyDef,
        useOptimalAssetRouting,
        asOfTimeIso,
        enableDeepSeek,
        deepseekApiKey,
        deepseekModel,
        researchService,
        persistCard,
        nowIso,
      });
      return {
        ok: true,
        routedTrack: resolveOptimalStrategyForSymbol(symbol).presetKey,
        debate,
      };
    },

    'POST /api/market/evolution': ({
      symbols = VERIFIED_QUANT_POOLS.crossMarketCoreEtfPool,
      barsBySymbol = null,
      baseStrategyDef = PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING,
      maxRounds = 3,
      nowIso = new Date().toISOString(),
    } = {}) => {
      const workingMap = barsBySymbol || {};
      if (!barsBySymbol) {
        for (const sym of symbols) {
          const b = client.getBars(sym, '1d', { asOfTime: nowIso, limit: 2000 });
          if (b.length > 0) workingMap[sym] = b;
        }
      }
      const evolution = runRdAgentEvolutionLoop({
        strategyService,
        learningService,
        researchService,
        barsBySymbol: workingMap,
        baseStrategyDef,
        maxRounds,
        autoPromoteWinner: true,
        recordLesson: true,
        origin: 'market-auto',
        nowIso,
      });
      return {
        ok: true,
        evolution,
      };
    },

    'POST /api/market/quant-pipeline': async ({
      symbols = VERIFIED_QUANT_POOLS.ashareSlowSwingPool,
      barsBySymbol = null,
      baseStrategyDef = PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING,
      maxRounds = 3,
      useSymbolSpecificTrack = true,
      enableDeepSeek = false,
      deepseekApiKey = process.env.DEEPSEEK_API_KEY || '',
      deepseekModel = 'deepseek-chat',
      persistCards = true,
      asOfTimeIso,
      nowIso = new Date().toISOString(),
    } = {}) => {
      const workingMap = barsBySymbol || {};
      if (!barsBySymbol) {
        for (const sym of symbols) {
          const b = client.getBars(sym, '1d', { asOfTime: asOfTimeIso || nowIso, limit: 2000 });
          if (b.length > 0) workingMap[sym] = b;
        }
      }
      const result = await runSelfEvolvingQuantPipeline({
        strategyService,
        learningService,
        researchService,
        barsBySymbol: workingMap,
        baseStrategyDef,
        maxRounds,
        useSymbolSpecificTrack,
        enableDeepSeek,
        deepseekApiKey,
        deepseekModel,
        persistCards,
        asOfTimeIso,
        nowIso,
      });
      return {
        ok: true,
        ...result,
      };
    },
  };
}
