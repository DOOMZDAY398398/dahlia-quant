import {
  computeGoldenTriangleSnapshot,
  runDeterministicCommitteeDebate,
} from './agents/committee.mjs';
import { getMarketSessionPhase, isQuoteStale } from './calendar.mjs';
import { buildRiskFactsReport } from './portfolio/risk.mjs';
import { resolveOptimalStrategyForSymbol } from './strategy/schema.mjs';
import { normalizeSymbol } from './symbols.mjs';

/**
 * 看盘决策上下文组装器（decision.mjs）
 * 严格遵守硬边界 2：
 * 1. 不设“空仓超过 N 天必须买”等任何强制规则；可以买、可以卖、可以换汇、也可以不动；
 * 2. 把做决定所需的全部事实摆清楚：分币种现金与持仓、客观风险事实、候选行情新鲜度、
 *    TradingAgents 投委会分轨信号（quantCommitteeSignals）、研究卡证实/证伪情况、以及已生效的经验教训。
 */
export function buildDecisionContext({
  book,
  client,
  researchService,
  learningService,
  strategyService,
  watchlistSymbols = [],
  benchmarks = {},
  nowIso = new Date().toISOString(),
}) {
  const valuation = book.getValuation({ origin: 'market-auto', nowIso });
  const riskFacts = buildRiskFactsReport(valuation, { benchmarks });
  const activeLessons = learningService.getActiveLessons();
  const researchCards = researchService.listResearchCards();
  const liveStrategies = strategyService
    .listStrategies('market-auto')
    .filter((s) => s.status === 'live');

  const sessions = {
    CN: getMarketSessionPhase('SH', nowIso),
    US: getMarketSessionPhase('US', nowIso),
  };

  const candidates = [];
  const quantCommitteeSignals = [];

  for (const rawSym of watchlistSymbols) {
    const sym = normalizeSymbol(rawSym);
    const row = client.db.prepare('SELECT * FROM market_quotes WHERE symbol = ?').get(sym);
    if (!row) {
      candidates.push({ symbol: sym, available: false, stale: true, reason: 'no_quote_in_db' });
    } else {
      const stale = isQuoteStale(row.available_time, nowIso);
      const chgPct =
        row.prev_close && row.prev_close > 0
          ? Number((((row.price - row.prev_close) / row.prev_close) * 100).toFixed(2))
          : 0;
      candidates.push({
        symbol: row.symbol,
        market: row.market,
        currency: row.currency,
        price: Number(row.price),
        changePct: chgPct,
        suspended: Boolean(row.suspended),
        stale,
        availableTime: row.available_time,
        source: row.source,
      });
    }

    // 若本地库中存在该标的的历史日线，自动附上 TradingAgents 分轨投委会快照
    const bars = client.getBars(sym, '1d', { asOfTime: nowIso, limit: 250 });
    if (bars.length >= 25) {
      const routed = resolveOptimalStrategyForSymbol(sym);
      const snapshot = computeGoldenTriangleSnapshot(sym, bars, routed.strategyDef, nowIso);
      const debate = runDeterministicCommitteeDebate(snapshot, routed.strategyDef);
      quantCommitteeSignals.push({
        symbol: snapshot.symbol,
        routedTrack: routed.presetKey,
        action: debate.action,
        z20: snapshot.z20,
        rsi14: snapshot.rsi14,
        deltaRsi3: snapshot.deltaRsi3,
        regime: snapshot.regime,
        hasVeto: debate.agents.riskAgent.hasVeto,
        vetoes: debate.agents.riskAgent.vetoes,
        takeProfitPrice: debate.pmDecision.takeProfitPrice,
        stopPrice: debate.pmDecision.stopPrice,
        maxHoldBars: debate.pmDecision.maxHoldBars,
      });
    }
  }

  return {
    asOf: nowIso,
    autonomyNotice: '模拟仓自主决定：可以买入、卖出、换汇，也可以完全不动；没有任何必须交易的要求。',
    sessions,
    portfolio: valuation,
    riskFacts,
    candidates,
    quantCommitteeSignals,
    researchCards: researchCards.slice(0, 10),
    activeLessons,
    liveStrategies: liveStrategies.map((s) => ({
      id: s.id,
      name: s.name,
      hypothesis: s.hypothesis,
    })),
  };
}
