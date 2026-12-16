import crypto from 'node:crypto';
import { boll, ret } from '../indicators.mjs';
import { normalizeSymbol } from '../symbols.mjs';

/**
 * 交易行为因子逆向审计与事后复盘归因模块（behavior/analyzer.mjs）
 * 完整实现 量化规范 Phase 6（KO/BLK/GOOGL 波段行为审计）与拓展解决方案（第 2-9 节）：
 * 1. 相邻换仓线索检测（detectOpportunityReplacements）：识别“卖出一只股票后短时间内买入另一只股票”的资产替换行为，
 *    同时严格标记为事后行为线索，绝不把“未来 6 秒买什么”放进交易前预测特征；
 * 2. 六类行为候选变量提取（extractBehaviorFactors）：
 *    - B1 交易熟悉度 log(1 + 交易前累计交易次数)
 *    - B2 既往个人已实现盈亏经验（与熟悉度分开）
 *    - B3 近期相对价格位置 Z20（与 %B 同源去重）
 *    - B4 个人上次卖出价锚点 A_t = P_t / P_last_sell - 1
 *    - B5/B6 短期跌幅恢复与相对市场表现
 *    - B7/B8 交易前仓位占比与账面浮盈亏
 * 3. 退出决策卡与复盘归因（createTradeReviewCard）：
 *    - 区分“看对了逻辑（skill_validated）”与“靠大盘普涨运气（market_beta_luck）”；
 *    - 并列评估四个竞争性退出解释：价格恢复、个人利润触发、仓位控制、资产替换。
 */

/**
 * 识别资金流水或交易记录中的“相邻换仓/机会替换”线索（如 6 秒卖 KO 买 QQQM、26 秒卖 TRMB 买 KO）
 */
export function detectOpportunityReplacements(tradeRecords, maxWindowSeconds = 300) {
  if (!Array.isArray(tradeRecords) || tradeRecords.length < 2) {
    return [];
  }
  const sorted = [...tradeRecords]
    .map((r) => ({
      ...r,
      normalizedSymbol: normalizeSymbol(r.symbol),
      tsMs: new Date(r.event_time || r.eventTime || r.createdAt).getTime(),
    }))
    .filter((r) => Number.isFinite(r.tsMs))
    .sort((a, b) => a.tsMs - b.tsMs);

  const pairs = [];
  for (let i = 0; i < sorted.length - 1; i += 1) {
    const first = sorted[i];
    if (first.side !== 'sell') {
      continue;
    }
    for (let j = i + 1; j < sorted.length; j += 1) {
      const second = sorted[j];
      const gapSeconds = (second.tsMs - first.tsMs) / 1000;
      if (gapSeconds > maxWindowSeconds) {
        break;
      }
      if (second.side === 'buy' && second.normalizedSymbol !== first.normalizedSymbol) {
        pairs.push({
          sellTradeId: first.id || null,
          sellSymbol: first.normalizedSymbol,
          sellAmount: Number(first.gross_amount ?? first.amount ?? 0),
          sellTime: first.event_time || first.eventTime || first.createdAt,
          buyTradeId: second.id || null,
          buySymbol: second.normalizedSymbol,
          buyAmount: Number(second.gross_amount ?? second.amount ?? 0),
          buyTime: second.event_time || second.eventTime || second.createdAt,
          intervalSeconds: Number(gapSeconds.toFixed(1)),
          labelNote: '事后观察到的疑似换仓线索（不可作为卖出前的预测输入，需用交易前候选池优先级代替）',
        });
        break;
      }
    }
  }
  return pairs;
}

/**
 * 计算某个决策时点的行为候选因子（严格仅使用决策前已可见数据）
 */
export function computePointInTimeBehaviorFeatures({
  symbol,
  currentPrice,
  priorTradesOnSymbol = [],
  completedCloses = [],
  benchmarkCloses = [],
  positionSharesBefore = 0,
  avgCostBefore = 0,
  accountEquityBefore = 0,
  availableCashBefore = 0,
}) {
  const priorCount = priorTradesOnSymbol.length;
  // B1: 熟悉度 = log(1 + 交易前累计交易次数)
  const familiarityLog = Number(Math.log(1 + priorCount).toFixed(4));

  // B2: 既往已完成交易盈亏经验（与熟悉度分开）
  const priorSells = priorTradesOnSymbol.filter((t) => t.side === 'sell');
  const priorWins = priorSells.filter((t) => Number(t.realizedPnl ?? 0) > 0).length;
  const priorWinRatio = priorSells.length > 0 ? Number((priorWins / priorSells.length).toFixed(4)) : null;

  // B3: 统计上的相对价格位置 Z20（与 %B(20,2) 呈精确线性关系 %B = 0.5 + Z20/4，只取其一作主变量）
  const bollStats = completedCloses.length >= 20 ? boll(completedCloses, 20, 2) : null;
  const z20 = bollStats ? Number(bollStats.zScore.toFixed(4)) : null;
  const pctB20 = bollStats ? Number(bollStats.pctB.toFixed(4)) : null;

  // B4: 个人上次卖出价锚点 A_t = P_t / P_last_sell - 1
  const lastSell = priorSells.length > 0 ? priorSells[priorSells.length - 1] : null;
  const lastSellPrice = lastSell ? Number(lastSell.exec_price ?? lastSell.price ?? 0) : null;
  const personalSellAnchorDiff =
    lastSellPrice && lastSellPrice > 0 && currentPrice > 0
      ? Number(((currentPrice / lastSellPrice) - 1).toFixed(4))
      : null;

  // B5 & B6: 短期 5 日涨跌幅与相对市场基准表现
  const ret5d = completedCloses.length >= 6 ? Number(ret(completedCloses, 5).toFixed(4)) : null;
  const benchRet5d = benchmarkCloses.length >= 6 ? Number(ret(benchmarkCloses, 5).toFixed(4)) : null;
  const relativeRet5d =
    ret5d !== null && benchRet5d !== null ? Number((ret5d - benchRet5d).toFixed(4)) : null;

  // B7 & B8: 交易前仓位占比与个人账面浮盈亏
  const positionMarketValBefore = positionSharesBefore * currentPrice;
  const preTradeWeight =
    accountEquityBefore > 0 ? Number((positionMarketValBefore / accountEquityBefore).toFixed(4)) : 0;
  const preTradeUnrealizedPnlPct =
    positionSharesBefore > 0 && avgCostBefore > 0
      ? Number(((currentPrice - avgCostBefore) / avgCostBefore).toFixed(4))
      : null;
  const cashRatioBefore =
    accountEquityBefore > 0 ? Number((availableCashBefore / accountEquityBefore).toFixed(4)) : null;

  return {
    symbol: normalizeSymbol(symbol),
    B1_familiarityLog: familiarityLog,
    B1_priorTradeCount: priorCount,
    B2_priorClosedSellCount: priorSells.length,
    B2_priorWinRatio: priorWinRatio,
    B3_marketZ20: z20,
    B3_equivalentPctB20: pctB20,
    B4_personalSellAnchorDiff: personalSellAnchorDiff,
    B4_lastPersonalSellPrice: lastSellPrice,
    B5_shortTermRet5d: ret5d,
    B6_relativeToBenchmark5d: relativeRet5d,
    B7_preTradeWeight: preTradeWeight,
    B8_preTradeUnrealizedPnlPct: preTradeUnrealizedPnlPct,
    B11_preTradeCashRatio: cashRatioBefore,
  };
}

/**
 * 事后复盘与退出决策卡服务（区分“看对逻辑”与“市场普涨运气”，评估四个竞争性退出解释）
 */
export class TradeReviewService {
  constructor(db) {
    this.db = db;
  }

  createTradeReview({
    tradeId,
    symbol,
    side = 'sell',
    realizedReturnPct,
    benchmarkReturnPct = 0,
    holdingDays = 1,
    postExit5dReturnPct = null,
    z20AtExit = null,
    preTradeWeight = null,
    replacedBySymbol = null,
    nowIso = new Date().toISOString(),
  }) {
    const normSymbol = normalizeSymbol(symbol);
    const rPct = Number(realizedReturnPct);
    const bPct = Number(benchmarkReturnPct);
    const excessPct = Number((rPct - bPct).toFixed(2));

    // 区分“判断对错”与“市场运气”
    let attributionType = 'neutral';
    let attributionLabel = '';
    if (rPct > 0 && excessPct >= 0) {
      attributionType = 'skill_validated';
      attributionLabel = `这笔盈利 +${rPct.toFixed(2)}% 跑赢同期基准 ${excessPct >= 0 ? '+' : ''}${excessPct}%，主要来自选股/择时逻辑兑现`;
    } else if (rPct > 0 && excessPct < 0) {
      attributionType = 'market_beta_luck';
      attributionLabel = `虽然账面赚了 +${rPct.toFixed(2)}%，但同期基准涨了 +${bPct.toFixed(2)}%（跑输基准 ${excessPct}%），盈利主要靠大盘普涨带动`;
    } else if (rPct <= 0 && excessPct > 0) {
      attributionType = 'bad_market_drag';
      attributionLabel = `账面亏损 ${rPct.toFixed(2)}%，但同期基准下跌 ${bPct.toFixed(2)}%（相对跑赢 +${excessPct}%），属于受市场整体下跌拖累`;
    } else {
      attributionType = 'thesis_falsified';
      attributionLabel = `账面亏损 ${rPct.toFixed(2)}% 且跑输同期基准 ${excessPct}%，原买入判断未成立`;
    }

    // 退出决策卡：四个相互竞争但不互斥的解释（价格恢复、个人利润触发、仓位控制、资产替换）
    const competingExitReasons = {
      priceRecovery: z20AtExit !== null && z20AtExit >= 0 ? '卖出时价格已回到20日均线中枢上方' : '未明显高于近期均线',
      personalProfitTarget: rPct >= 2.0 ? `账面已实现 +${rPct.toFixed(2)}% 浮盈落袋` : '非典型止盈触发',
      positionSizeControl:
        preTradeWeight !== null && preTradeWeight >= 0.25
          ? `卖出前单票仓位达 ${(preTradeWeight * 100).toFixed(1)}%，存在降仓位动机`
          : '仓位占比适中',
      assetReplacement: replacedBySymbol
        ? `卖出后紧接着换入 ${replacedBySymbol}，存在明显的机会替换动机`
        : '未观察到紧邻换仓',
    };

    let postExitNote = '';
    if (postExit5dReturnPct !== null) {
      postExitNote = `；卖出后 5 个交易日该股继续变动 ${postExit5dReturnPct >= 0 ? '+' : ''}${Number(postExit5dReturnPct).toFixed(2)}%`;
    }

    const summaryText = `${normSymbol} 复盘：${attributionLabel}${postExitNote}。`;
    const id = `rev_${crypto.randomUUID().slice(0, 12)}`;

    this.db
      .prepare(
        `INSERT INTO market_trade_reviews
         (id, trade_id, symbol, side, realized_return_pct, benchmark_return_pct, excess_return_pct, holding_days, post_exit_5d_return_pct, attribution_type, competing_exit_reasons_json, summary_text, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        tradeId,
        normSymbol,
        side,
        rPct,
        bPct,
        excessPct,
        Number(holdingDays),
        postExit5dReturnPct !== null ? Number(postExit5dReturnPct) : null,
        attributionType,
        JSON.stringify(competingExitReasons),
        summaryText,
        nowIso
      );

    return {
      id,
      tradeId,
      symbol: normSymbol,
      realizedReturnPct: rPct,
      benchmarkReturnPct: bPct,
      excessReturnPct: excessPct,
      attributionType,
      competingExitReasons,
      summaryText,
    };
  }

  listReviews(symbol = null) {
    if (symbol) {
      return this.db
        .prepare('SELECT * FROM market_trade_reviews WHERE symbol = ? ORDER BY created_at DESC')
        .all(normalizeSymbol(symbol));
    }
    return this.db.prepare('SELECT * FROM market_trade_reviews ORDER BY created_at DESC').all();
  }
}
