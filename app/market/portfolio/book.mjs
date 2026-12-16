import { isTPlusOneLocked } from '../calendar.mjs';
import { assertPortfolioAccess } from './rules.mjs';

/**
 * 模拟仓全账本估值与隐私隔离摘要（book.mjs）
 * 严格遵守：
 * 1. 人民币、美元分账估值，总资产折算人民币并写明汇率和日期；
 * 2. 硬边界 4（隐私）：群聊只能用 getBookSummary()（仅含持仓名和权重、总盈亏%、现金%），
 *    绝不返回账号、流水、绝对金额、所有者的任何数据；groupChat.shareBook 默认关闭。
 */
export class PortfolioBook {
  constructor(db, ledger) {
    this.db = db;
    this.ledger = ledger;
  }

  getValuation(options = {}) {
    const origin = options.origin || 'owner-chat';
    assertPortfolioAccess(origin, 'read');
    const nowIso = options.nowIso || new Date().toISOString();

    const cashBalances = this.ledger.getCashBalances(origin);
    const fx = this.ledger.getFxRate('USDCNY');
    const cnyCash = cashBalances.CNY ? cashBalances.CNY.available : 0;
    const usdCash = cashBalances.USD ? cashBalances.USD.available : 0;

    const rawPositions = this.db
      .prepare('SELECT * FROM market_positions WHERE shares > 0 ORDER BY symbol ASC')
      .all();

    let cnyMarketValue = 0;
    let usdMarketValue = 0;
    let totalCostCny = 0;
    let totalUnrealizedPnlCny = 0;

    const holdings = rawPositions.map((pos) => {
      const quote = this.db.prepare('SELECT * FROM market_quotes WHERE symbol = ?').get(pos.symbol);
      const latestPrice = quote && quote.price > 0 ? Number(quote.price) : Number(pos.avg_cost);
      const shares = Number(pos.shares);
      const avgCost = Number(pos.avg_cost);
      const marketValue = Number((shares * latestPrice).toFixed(2));
      const costValue = Number((shares * avgCost).toFixed(2));
      const unrealizedPnl = Number((marketValue - costValue).toFixed(2));
      const unrealizedPnlPct = costValue > 0 ? Number(((unrealizedPnl / costValue) * 100).toFixed(2)) : 0;
      const lockedShares = isTPlusOneLocked(pos.last_buy_at, nowIso, pos.market)
        ? Number(pos.locked_shares || 0)
        : 0;

      const rateToCny = pos.currency === 'USD' ? fx.rate : 1.0;
      const marketValueCny = Number((marketValue * rateToCny).toFixed(2));
      const costValueCny = Number((costValue * rateToCny).toFixed(2));
      const unrealizedPnlCny = Number((unrealizedPnl * rateToCny).toFixed(2));

      if (pos.currency === 'USD') {
        usdMarketValue += marketValue;
      } else {
        cnyMarketValue += marketValue;
      }
      totalCostCny += costValueCny;
      totalUnrealizedPnlCny += unrealizedPnlCny;

      return {
        symbol: pos.symbol,
        market: pos.market,
        currency: pos.currency,
        shares,
        lockedShares,
        sellableShares: shares - lockedShares,
        avgCost,
        latestPrice,
        marketValue,
        marketValueCny,
        unrealizedPnl,
        unrealizedPnlPct,
        realizedPnl: Number(pos.realized_pnl || 0),
        slotType: pos.slot_type,
        strategyId: pos.strategy_id,
      };
    });

    const totalCashCny = Number((cnyCash + usdCash * fx.rate).toFixed(2));
    const totalMarketValueCny = Number((cnyMarketValue + usdMarketValue * fx.rate).toFixed(2));
    const totalEquityCny = Number((totalCashCny + totalMarketValueCny).toFixed(2));

    for (const h of holdings) {
      h.weightPct = totalEquityCny > 0 ? Number(((h.marketValueCny / totalEquityCny) * 100).toFixed(2)) : 0;
    }

    // 初始基准资本：300,000 CNY + 50,000 USD * 7.20 = 660,000 CNY
    const initialCapitalCny = options.initialCapitalCny || 660000;
    const totalReturnPct = Number((((totalEquityCny - initialCapitalCny) / initialCapitalCny) * 100).toFixed(2));
    const cashWeightPct = totalEquityCny > 0 ? Number(((totalCashCny / totalEquityCny) * 100).toFixed(2)) : 100;

    return {
      asOf: nowIso,
      cash: {
        CNY: Number(cnyCash.toFixed(2)),
        USD: Number(usdCash.toFixed(2)),
      },
      marketValue: {
        CNY: Number(cnyMarketValue.toFixed(2)),
        USD: Number(usdMarketValue.toFixed(2)),
      },
      fx: {
        pair: 'USDCNY',
        rate: fx.rate,
        asOfDate: fx.asOfDate,
        note: `总资产按 ${fx.asOfDate} 美元兑人民币汇率 ${fx.rate.toFixed(4)} 折算`,
      },
      totalEquityCny,
      totalCashCny,
      totalMarketValueCny,
      totalUnrealizedPnlCny: Number(totalUnrealizedPnlCny.toFixed(2)),
      totalReturnPct,
      cashWeightPct,
      holdings,
    };
  }

  /**
   * 群聊安全摘要（bookSummary）
   * 硬边界 4：只含持仓名和权重、总盈亏%、现金%，绝不含账号、流水、绝对金额、股数、单价或所有者的任何数据。
   */
  getBookSummary(options = {}) {
    const shareBook = Boolean(options.shareBook ?? false);
    if (!shareBook) {
      return { shared: false, reason: 'group_share_book_disabled_by_default' };
    }
    const val = this.getValuation({ origin: 'market-auto', nowIso: options.nowIso });
    return {
      shared: true,
      totalPnlPct: val.totalReturnPct,
      cashPct: val.cashWeightPct,
      holdings: val.holdings.map((h) => ({
        symbol: h.symbol,
        weightPct: h.weightPct,
      })),
    };
  }
}
