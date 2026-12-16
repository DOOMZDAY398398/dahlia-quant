import crypto from 'node:crypto';
import { isTPlusOneLocked } from '../calendar.mjs';
import { parseSymbolMeta } from '../symbols.mjs';
import { assertPortfolioAccess, COST_MODEL, validatePaperOrder } from './rules.mjs';

/**
 * 模拟仓账本与分币种现金/换汇管理（ledger.mjs + book.mjs 核心逻辑）
 * 严格遵守：
 * 1. 人民币（CNY）与美元（USD）分开记账；换汇单独记入 market_fx_conversions；
 * 2. 买、卖、换汇仅允许 origin = 'market-auto'；
 * 3. 每笔成交同时写入成交事实表（market_trades / fills）、仓位状态表（market_position_states）与前瞻决策表（market_decision_opportunities）。
 */
export class PortfolioLedger {
  constructor(db) {
    this.db = db;
  }

  getCashBalances(origin = 'owner-chat') {
    assertPortfolioAccess(origin, 'read');
    const rows = this.db.prepare('SELECT * FROM market_cash ORDER BY currency ASC').all();
    const map = {};
    for (const r of rows) {
      map[r.currency] = {
        currency: r.currency,
        available: Number(r.available),
        frozen: Number(r.frozen),
        updatedAt: r.updated_at,
      };
    }
    return map;
  }

  getFxRate(pair = 'USDCNY') {
    const row = this.db.prepare('SELECT * FROM market_fx_rates WHERE pair = ?').get(pair);
    if (!row) {
      return { pair, rate: 7.2, asOfDate: '1970-01-01', availableTime: '1970-01-01T00:00:00Z', source: 'fallback' };
    }
    return {
      pair: row.pair,
      rate: Number(row.rate),
      asOfDate: row.as_of_date,
      availableTime: row.available_time,
      source: row.source,
    };
  }

  updateFxRate(pair, rate, asOfDate, availableTime, source = 'market-feed') {
    this.db
      .prepare(
        `INSERT INTO market_fx_rates (pair, rate, as_of_date, available_time, source)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(pair) DO UPDATE SET
           rate = excluded.rate,
           as_of_date = excluded.as_of_date,
           available_time = excluded.available_time,
           source = excluded.source`
      )
      .run(pair, Number(rate), asOfDate, availableTime, source);
  }

  /**
   * 换汇操作（仅允许 market-auto）
   */
  convertFx({ origin, fromCurrency, toCurrency, fromAmount, fee = 0, note = '', nowIso = new Date().toISOString() }) {
    assertPortfolioAccess(origin, 'convert_fx');
    if (fromCurrency === toCurrency) {
      throw new Error('fx_same_currency');
    }
    const cleanFromAmount = Number(fromAmount);
    const cleanFee = Number(fee);
    if (!Number.isFinite(cleanFromAmount) || cleanFromAmount <= 0) {
      throw new Error('fx_invalid_amount');
    }
    if (!Number.isFinite(cleanFee) || cleanFee < 0) {
      throw new Error('fx_invalid_fee');
    }
    const fx = this.getFxRate('USDCNY');
    let rate = fx.rate;
    let toAmount = 0;
    if (fromCurrency === 'CNY' && toCurrency === 'USD') {
      toAmount = Number(((cleanFromAmount - cleanFee) / rate).toFixed(4));
    } else if (fromCurrency === 'USD' && toCurrency === 'CNY') {
      rate = fx.rate;
      toAmount = Number((cleanFromAmount * rate - cleanFee).toFixed(4));
    } else {
      throw new Error(`unsupported_fx_pair:${fromCurrency}->${toCurrency}`);
    }
    if (!Number.isFinite(toAmount) || toAmount <= 0) {
      throw new Error('fx_fee_exceeds_amount');
    }

    const fromCash = this.db.prepare('SELECT available FROM market_cash WHERE currency = ?').get(fromCurrency);
    if (!fromCash || Number(fromCash.available) < cleanFromAmount) {
      throw new Error(`insufficient_${fromCurrency}_for_fx`);
    }

    const id = `fx_${crypto.randomUUID().slice(0, 12)}`;
    this.db.exec('BEGIN');
    try {
      this.db
        .prepare('UPDATE market_cash SET available = available - ?, updated_at = ? WHERE currency = ?')
        .run(cleanFromAmount, nowIso, fromCurrency);
      this.db
        .prepare('UPDATE market_cash SET available = available + ?, updated_at = ? WHERE currency = ?')
        .run(toAmount, nowIso, toCurrency);
      this.db
        .prepare(
          `INSERT INTO market_fx_conversions
           (id, from_currency, to_currency, from_amount, to_amount, rate, fee, created_at, note)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(id, fromCurrency, toCurrency, cleanFromAmount, toAmount, rate, cleanFee, nowIso, note);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return {
      id,
      fromCurrency,
      toCurrency,
      fromAmount: cleanFromAmount,
      toAmount,
      rate,
      fee: cleanFee,
      createdAt: nowIso,
    };
  }

  getActiveExperimentalSlotCount() {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM market_positions WHERE shares > 0 AND slot_type = 'experiment'")
      .get();
    return Number(row ? row.cnt : 0);
  }

  /**
   * 执行模拟仓买卖（带完整规则校验、分币种扣款、T+1 锁仓、仓位状态快照与前瞻决策记录）
   */
  executeTrade({
    origin,
    symbol,
    side,
    shares,
    quote,
    slotType = null,
    strategyId = null,
    reason = '靠感觉，说不清',
    alternativeAsset = '无',
    referencePriceInMind = null,
    plannedHorizon = '未知',
    whatWouldChangeMind = '未知',
    costModel = COST_MODEL,
    nowIso = new Date().toISOString(),
  }) {
    assertPortfolioAccess(origin, side);
    const meta = parseSymbolMeta(symbol);
    const cashRow = this.db.prepare('SELECT available FROM market_cash WHERE currency = ?').get(meta.currency);
    const availableCash = cashRow ? Number(cashRow.available) : 0;
    const position = this.db.prepare('SELECT * FROM market_positions WHERE symbol = ?').get(meta.symbol);
    const hasOpenPosition = Boolean(position && Number(position.shares) > 0);
    const effectiveSlotType = hasOpenPosition
      ? side === 'sell'
        ? position.slot_type || 'core'
        : slotType || position.slot_type || 'core'
      : slotType || 'core';
    const effectiveStrategyId = hasOpenPosition
      ? strategyId ?? position.strategy_id ?? null
      : strategyId ?? null;
    const activeExpSlots = this.getActiveExperimentalSlotCount();

    const validation = validatePaperOrder({
      symbol: meta.symbol,
      side,
      shares,
      quote,
      position,
      availableCash,
      activeExperimentalSlots: activeExpSlots,
      slotType: effectiveSlotType,
      nowIso,
      costModel,
    });

    if (!validation.ok) {
      return {
        executed: false,
        rejectedReason: validation.reason,
        symbol: meta.symbol,
        side,
        shares,
      };
    }

    const { charges } = validation;
    const tradeId = `trd_${crypto.randomUUID().slice(0, 12)}`;
    const orderId = `ord_${crypto.randomUUID().slice(0, 12)}`;
    const opportunityId = `opp_${crypto.randomUUID().slice(0, 12)}`;

    const prevShares = position ? Number(position.shares) : 0;
    const prevAvgCost = position ? Number(position.avg_cost) : 0;
    const prevRealizedPnl = position ? Number(position.realized_pnl) : 0;
    const prevLocked =
      position && meta.tPlusOne && isTPlusOneLocked(position.last_buy_at, nowIso, meta.market)
        ? Number(position.locked_shares || 0)
        : 0;

    let nextShares = prevShares;
    let nextLocked = prevLocked;
    let nextAvgCost = prevAvgCost;
    let nextRealizedPnl = prevRealizedPnl;
    let lastBuyAt = position ? position.last_buy_at : null;
    let lastSellAt = position ? position.last_sell_at : null;
    let lastSellPrice = position ? position.last_sell_price : null;

    if (side === 'buy') {
      nextShares = prevShares + shares;
      nextLocked = meta.tPlusOne ? prevLocked + shares : 0;
      const totalCostBefore = prevShares * prevAvgCost;
      nextAvgCost = Number(((totalCostBefore + charges.netAmount) / nextShares).toFixed(6));
      lastBuyAt = nowIso;
    } else {
      nextShares = prevShares - shares;
      nextLocked = prevLocked;
      const costOfSold = shares * prevAvgCost;
      const tradeRealized = Number((charges.netAmount - costOfSold).toFixed(4));
      nextRealizedPnl = Number((prevRealizedPnl + tradeRealized).toFixed(4));
      if (nextShares === 0) {
        nextAvgCost = 0;
        nextLocked = 0;
      }
      lastSellAt = nowIso;
      lastSellPrice = charges.execPrice;
    }

    const nextCashAvailable =
      side === 'buy'
        ? Number((availableCash - charges.netAmount).toFixed(4))
        : Number((availableCash + charges.netAmount).toFixed(4));

    this.db.exec('BEGIN');
    try {
      this.db
        .prepare('UPDATE market_cash SET available = ?, updated_at = ? WHERE currency = ?')
        .run(nextCashAvailable, nowIso, meta.currency);

      this.db
        .prepare(
          `INSERT INTO market_positions
           (symbol, market, currency, shares, locked_shares, avg_cost, realized_pnl, slot_type, strategy_id, last_buy_at, last_sell_at, last_sell_price, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(symbol) DO UPDATE SET
             shares = excluded.shares,
             locked_shares = excluded.locked_shares,
             avg_cost = excluded.avg_cost,
             realized_pnl = excluded.realized_pnl,
             slot_type = excluded.slot_type,
             strategy_id = excluded.strategy_id,
             last_buy_at = excluded.last_buy_at,
             last_sell_at = excluded.last_sell_at,
             last_sell_price = excluded.last_sell_price,
             updated_at = excluded.updated_at`
        )
        .run(
          meta.symbol,
          meta.market,
          meta.currency,
          nextShares,
          nextLocked,
          nextAvgCost,
          nextRealizedPnl,
          effectiveSlotType,
          effectiveStrategyId,
          lastBuyAt,
          lastSellAt,
          lastSellPrice,
          nowIso
        );

      this.db
        .prepare(
          `INSERT INTO market_trades
           (id, order_id, symbol, market, currency, side, shares, quote_price, exec_price, gross_amount, commission, stamp_duty, transfer_fee, slippage_cost, total_fee, net_amount, cost_model, slot_type, strategy_id, opportunity_id, reason, event_time, available_time, recorded_time, source_timezone)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          tradeId,
          orderId,
          meta.symbol,
          meta.market,
          meta.currency,
          side,
          shares,
          charges.quotePrice,
          charges.execPrice,
          charges.grossAmount,
          charges.commission,
          charges.stampDuty,
          charges.transferFee,
          charges.slippageCost,
          charges.totalFee,
          charges.netAmount,
          charges.costModel,
          effectiveSlotType,
          effectiveStrategyId,
          opportunityId,
          reason,
          quote.event_time || quote.eventTime || nowIso,
          quote.available_time || quote.availableTime || nowIso,
          nowIso,
          meta.timezone
        );

      const fx = this.getFxRate('USDCNY');
      const rateToCny = meta.currency === 'USD' ? fx.rate : 1.0;

      // 计算交易前总资产与仓位占比（不将入金或交易后仓位混淆进交易前特征）
      const allCashRows = this.db.prepare('SELECT currency, available FROM market_cash').all();
      let cashBeforeCny = 0;
      for (const c of allCashRows) {
        if (c.currency === meta.currency) {
          cashBeforeCny += availableCash * (c.currency === 'USD' ? fx.rate : 1.0);
        } else {
          cashBeforeCny += Number(c.available) * (c.currency === 'USD' ? fx.rate : 1.0);
        }
      }
      const allPosRows = this.db.prepare('SELECT symbol, currency, shares, avg_cost FROM market_positions WHERE shares > 0').all();
      let holdingsBeforeCny = 0;
      for (const p of allPosRows) {
        if (p.symbol === meta.symbol) {
          continue;
        }
        const qRow = this.db.prepare('SELECT price FROM market_quotes WHERE symbol = ?').get(p.symbol);
        const px = qRow && qRow.price > 0 ? Number(qRow.price) : Number(p.avg_cost);
        holdingsBeforeCny += Number(p.shares) * px * (p.currency === 'USD' ? fx.rate : 1.0);
      }
      const prevSymbolMarketValCny = prevShares * Number(quote.price) * rateToCny;
      const accountEquityCnyBefore = Number((cashBeforeCny + holdingsBeforeCny + prevSymbolMarketValCny).toFixed(4));
      const positionWeightBefore =
        accountEquityCnyBefore > 0 ? Number((prevSymbolMarketValCny / accountEquityCnyBefore).toFixed(4)) : 0;
      const actionSizeOverEquity =
        accountEquityCnyBefore > 0 ? Number(((charges.netAmount * rateToCny) / accountEquityCnyBefore).toFixed(4)) : 0;

      const marketValue = Number((nextShares * Number(quote.price)).toFixed(4));
      const marketValueCny = marketValue * rateToCny;
      const nextCashTotalCny =
        cashBeforeCny + (nextCashAvailable - availableCash) * rateToCny;
      const accountEquityCnyAfter = Number((nextCashTotalCny + holdingsBeforeCny + marketValueCny).toFixed(4));
      const positionWeightAfter =
        accountEquityCnyAfter > 0 ? Number((marketValueCny / accountEquityCnyAfter).toFixed(4)) : 0;
      const unrealizedPnl = nextShares > 0 ? Number(((Number(quote.price) - nextAvgCost) * nextShares).toFixed(4)) : 0;

      // 记录前瞻决策日志（Prospective Decision Log）
      const intendedAction =
        side === 'buy' ? (prevShares === 0 ? '首建' : '加仓') : nextShares === 0 ? '清仓' : '减仓';
      this.db
        .prepare(
          `INSERT INTO market_decision_opportunities
           (opportunity_id, asof_timestamp, symbol, market, was_in_known_watchlist, user_observation_status, eligible_to_buy, eligible_to_sell, intended_action, actual_action, action_size, action_size_over_equity, price_seen, position_before, position_weight_before, available_cash, perceived_reason, alternative_asset_considered, reference_price_in_mind, planned_holding_horizon, what_would_change_my_mind)
           VALUES (?, ?, ?, ?, 1, 'observed', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          opportunityId,
          nowIso,
          meta.symbol,
          meta.market,
          prevShares > 0 ? 1 : 0,
          intendedAction,
          intendedAction,
          charges.netAmount,
          actionSizeOverEquity,
          Number(quote.price),
          prevShares,
          positionWeightBefore,
          availableCash,
          reason || '靠感觉，说不清',
          alternativeAsset,
          referencePriceInMind,
          plannedHorizon,
          whatWouldChangeMind
        );

      this.db
        .prepare(
          `INSERT INTO market_position_states
           (id, asof_timestamp, symbol, currency, quantity_before, quantity_after, cost_basis, market_price, market_value, position_weight, realized_pnl, unrealized_pnl, cash_available, account_equity_cny, fx_rate_usdcny)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          `pst_${crypto.randomUUID().slice(0, 12)}`,
          nowIso,
          meta.symbol,
          meta.currency,
          prevShares,
          nextShares,
          nextAvgCost,
          Number(quote.price),
          marketValue,
          positionWeightAfter,
          nextRealizedPnl,
          unrealizedPnl,
          nextCashAvailable,
          accountEquityCnyAfter,
          fx.rate
        );

      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return {
      executed: true,
      tradeId,
      orderId,
      opportunityId,
      symbol: meta.symbol,
      currency: meta.currency,
      side,
      shares,
      charges,
      positionAfter: {
        shares: nextShares,
        lockedShares: nextLocked,
        avgCost: nextAvgCost,
        realizedPnl: nextRealizedPnl,
      },
      cashAfter: nextCashAvailable,
    };
  }

  /**
   * 事后补充复盘笔记（只写 retrospective_note，绝不覆盖交易前 perceived_reason）
   */
  appendRetrospectiveNote({ opportunityId, note, nowIso = new Date().toISOString() }) {
    if (!opportunityId || !note) {
      throw new Error('retrospective_note_requires_id_and_text');
    }
    this.db
      .prepare(
        `UPDATE market_decision_opportunities
         SET retrospective_note = ?, retrospective_recorded_at = ?
         WHERE opportunity_id = ?`
      )
      .run(String(note), nowIso, opportunityId);
    return { updated: true, opportunityId, retrospectiveRecordedAt: nowIso };
  }
}
