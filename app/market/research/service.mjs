import crypto from 'node:crypto';
import { parseSymbolMeta } from '../symbols.mjs';

/**
 * 研究卡与市场后续证实/证伪跟踪服务（research/service.mjs + card.mjs）
 * 严格遵守：
 * 1. 每张研究卡必须写清楚可证伪的假设（hypothesis）与证伪条件（falsificationRule）；
 * 2. 到期后根据后续真实行情与基准对比，自动标记为 confirmed（证实）/ falsified（证伪）/ inconclusive（未定）；
 * 3. 研究卡可以转化为策略实验室的候选股票池或策略假设输入。
 */
export class ResearchService {
  constructor(db) {
    this.db = db;
  }

  createResearchCard({
    symbol,
    title,
    hypothesis,
    falsificationRule,
    entryReferencePrice,
    horizonDays = 5,
    targetDirection = 'bullish',
    thresholdPct = 0.02,
    nowIso = new Date().toISOString(),
  }) {
    if (!hypothesis || !falsificationRule) {
      throw new Error('research_card_requires_hypothesis_and_falsification_rule');
    }
    if (!entryReferencePrice || entryReferencePrice <= 0) {
      throw new Error('research_card_requires_positive_reference_price');
    }
    const meta = parseSymbolMeta(symbol);
    const id = `rsc_${crypto.randomUUID().slice(0, 12)}`;
    const evaluateAfterMs = new Date(nowIso).getTime() + horizonDays * 24 * 60 * 60 * 1000;
    const evaluateAfter = new Date(evaluateAfterMs).toISOString();

    this.db
      .prepare(
        `INSERT INTO market_research_cards
         (id, symbol, market, title, hypothesis, falsification_rule, horizon_days, entry_reference_price, target_direction, threshold_pct, status, created_at, evaluate_after)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`
      )
      .run(
        id,
        meta.symbol,
        meta.market,
        title,
        hypothesis,
        falsificationRule,
        horizonDays,
        Number(entryReferencePrice),
        targetDirection,
        Number(thresholdPct),
        nowIso,
        evaluateAfter
      );

    return {
      id,
      symbol: meta.symbol,
      market: meta.market,
      title,
      hypothesis,
      falsificationRule,
      horizonDays,
      entryReferencePrice: Number(entryReferencePrice),
      targetDirection,
      thresholdPct: Number(thresholdPct),
      status: 'pending',
      createdAt: nowIso,
      evaluateAfter,
    };
  }

  /**
   * 用后续真实行情检验到期研究卡，记录证实或证伪结果
   */
  evaluateResearchCard({ cardId, currentPrice, benchmarkReturnPct = 0, nowIso = new Date().toISOString() }) {
    const card = this.db.prepare('SELECT * FROM market_research_cards WHERE id = ?').get(cardId);
    if (!card) {
      throw new Error(`research_card_not_found:${cardId}`);
    }
    const refPrice = Number(card.entry_reference_price);
    const outcomeReturn = (Number(currentPrice) - refPrice) / refPrice;
    const outcomeReturnPct = Number((outcomeReturn * 100).toFixed(2));
    const benchPct = Number((Number(benchmarkReturnPct) * 100).toFixed(2));
    const excessReturn = outcomeReturn - Number(benchmarkReturnPct);
    const threshold = Number(card.threshold_pct);

    let status = 'inconclusive';
    let note = '';

    if (card.target_direction === 'bullish') {
      if (outcomeReturn >= threshold && excessReturn >= 0) {
        status = 'confirmed';
        note = `研究看多后 ${card.horizon_days} 天上涨 +${outcomeReturnPct}%（跑赢基准 ${(excessReturn * 100).toFixed(2)}%），原假设得到行情证实`;
      } else if (outcomeReturn <= -threshold || excessReturn <= -threshold) {
        status = 'falsified';
        note = `研究看多后 ${card.horizon_days} 天实际走势 ${outcomeReturnPct}%（相对基准 ${(excessReturn * 100).toFixed(2)}%），触发证伪条件：${card.falsification_rule}`;
      } else {
        status = 'inconclusive';
        note = `研究看多后 ${card.horizon_days} 天变动 ${outcomeReturnPct}%，幅度未达阈值，暂记为未定`;
      }
    } else if (card.target_direction === 'bearish') {
      if (outcomeReturn <= -threshold) {
        status = 'confirmed';
        note = `研究看空/规避后 ${card.horizon_days} 天下跌 ${outcomeReturnPct}%，风险判断得到证实`;
      } else if (outcomeReturn >= threshold) {
        status = 'falsified';
        note = `研究看空后反而上涨 +${outcomeReturnPct}%，原判断被证伪`;
      } else {
        status = 'inconclusive';
        note = `研究看空后价格波动 ${outcomeReturnPct}%，暂记为未定`;
      }
    }

    this.db
      .prepare(
        `UPDATE market_research_cards
         SET status = ?,
             outcome_return_pct = ?,
             benchmark_return_pct = ?,
             verification_note = ?,
             evaluated_at = ?
         WHERE id = ?`
      )
      .run(status, outcomeReturnPct, benchPct, note, nowIso, cardId);

    return {
      cardId,
      symbol: card.symbol,
      status,
      outcomeReturnPct,
      benchmarkReturnPct: benchPct,
      verificationNote: note,
    };
  }

  listResearchCards(options = {}) {
    if (options.symbol) {
      const meta = parseSymbolMeta(options.symbol);
      return this.db
        .prepare('SELECT * FROM market_research_cards WHERE symbol = ? ORDER BY created_at DESC')
        .all(meta.symbol);
    }
    return this.db.prepare('SELECT * FROM market_research_cards ORDER BY created_at DESC').all();
  }
}
