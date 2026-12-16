import { isQuoteStale, isTPlusOneLocked } from '../calendar.mjs';
import { isLimitUpOrDown, parseSymbolMeta } from '../symbols.mjs';

export const COST_MODEL = 'ledger-fees-v1';
export const MAX_EXPERIMENTAL_SLOTS = 10;
export const MAX_QUOTE_STALE_MS = 5 * 60 * 1000;

export const COST_PRESETS = Object.freeze({
  'ledger-fees-v1': {
    name: 'ledger-fees-v1',
    slippageRate: 0.001, // 模拟仓标准滑点 0.1%
    cnCommissionRate: 0.0003,
    cnStampDutySellRate: 0.0005,
    cnTransferFeeRate: 0.00001,
    usCommissionRate: 0.0002,
  },
  'research-ashare-21bps': {
    // 对齐 量化规范 Phase 1与第 4 轮标准情景：买卖佣金各 0.03%、过户费各 0.001%、卖方印花税 0.05%、买卖滑点各 0.05%（合计每轮约 0.212%）
    name: 'research-ashare-21bps',
    slippageRate: 0.0005,
    cnCommissionRate: 0.0003,
    cnStampDutySellRate: 0.0005,
    cnTransferFeeRate: 0.00001,
    usCommissionRate: 0.0002,
  },
  'zero-cost': {
    name: 'zero-cost',
    slippageRate: 0,
    cnCommissionRate: 0,
    cnStampDutySellRate: 0,
    cnTransferFeeRate: 0,
    usCommissionRate: 0,
  },
});

const WRITE_ACTIONS = new Set(['buy', 'sell', 'convert_fx']);
const OWNER_ALLOWED_ACTIONS = new Set(['read', 'write_journal', 'list_strategies', 'read_summary']);

/**
 * 权限分层检查（origin 来自代码调用路径，绝不来自模型参数）
 * - 买、卖、换汇只允许 market-auto（达莉娅自己的心跳）
 * - 所有者私聊（owner-chat / panel-readonly）只能看、写 journal、列策略
 * - 群（group）、好友（friend）、通用 agency/selfdev 一律拒绝
 */
export function assertPortfolioAccess(origin, action) {
  if (!origin || typeof origin !== 'string') {
    throw new Error('portfolio_access_denied:missing_origin');
  }
  if (origin === 'market-auto') {
    return true;
  }
  if (origin === 'owner-chat' || origin === 'panel-api') {
    if (OWNER_ALLOWED_ACTIONS.has(action)) {
      return true;
    }
    throw new Error(`portfolio_access_denied:${origin}_cannot_${action}`);
  }
  if (origin === 'group-chat' && action === 'read_book_summary') {
    return true;
  }
  throw new Error(`portfolio_access_denied:forbidden_origin:${origin}:${action}`);
}

export function computeTradeCharges({
  market,
  symbol = null,
  isEtf = null,
  side,
  quotePrice,
  shares,
  costModel = COST_MODEL,
  customRates = null,
}) {
  const preset = customRates || COST_PRESETS[costModel] || COST_PRESETS[COST_MODEL];
  const slippageRate = Number(preset.slippageRate ?? 0.001);
  const direction = side === 'buy' ? 1 : -1;
  const execPrice = Number((quotePrice * (1 + direction * slippageRate)).toFixed(6));
  const rawNotional = quotePrice * shares;
  const execNotional = Number((execPrice * shares).toFixed(4));
  const slippageCost = Number(Math.abs(execNotional - rawNotional).toFixed(4));
  const etfExempt = isEtf !== null ? Boolean(isEtf) : (symbol ? parseSymbolMeta(symbol).isEtf : false);

  let commission = 0;
  let stampDuty = 0;
  let transferFee = 0;

  if (market === 'SH' || market === 'SZ') {
    commission = Number((execNotional * Number(preset.cnCommissionRate ?? 0.0003)).toFixed(4));
    // A 股场内 ETF / LOF 免征印花税与过户费；股票按标准计收
    if (!etfExempt) {
      transferFee = Number((execNotional * Number(preset.cnTransferFeeRate ?? 0.00001)).toFixed(4));
      if (side === 'sell') {
        stampDuty = Number((execNotional * Number(preset.cnStampDutySellRate ?? 0.0005)).toFixed(4));
      }
    }
  } else {
    commission = Number((execNotional * Number(preset.usCommissionRate ?? 0.0002)).toFixed(4));
  }

  const explicitFee = Number((commission + stampDuty + transferFee).toFixed(4));
  const totalFriction = Number((explicitFee + slippageCost).toFixed(4));
  const netCashImpact =
    side === 'buy'
      ? Number((execNotional + explicitFee).toFixed(4))
      : Number((execNotional - explicitFee).toFixed(4));

  return {
    costModel: preset.name || costModel,
    quotePrice,
    execPrice,
    shares,
    grossAmount: execNotional,
    commission,
    stampDuty,
    transferFee,
    slippageCost,
    totalFee: explicitFee,
    totalFriction,
    netAmount: netCashImpact,
  };
}

/**
 * 校验模拟仓订单是否符合真实市场与账户规则
 */
export function validatePaperOrder({
  symbol,
  side,
  shares,
  quote,
  position,
  availableCash,
  activeExperimentalSlots = 0,
  slotType = 'core',
  nowIso,
  costModel = COST_MODEL,
}) {
  const meta = parseSymbolMeta(symbol);
  if (meta.observationOnly) {
    return { ok: false, reason: 'hk_observation_only_no_trading' };
  }
  if (!Number.isInteger(shares) || shares <= 0) {
    return { ok: false, reason: 'invalid_shares_must_be_positive_integer' };
  }
  if (!quote || quote.unavailable || quote.price === null || quote.price <= 0) {
    return { ok: false, reason: 'quote_unavailable' };
  }
  if (quote.suspended) {
    return { ok: false, reason: 'stock_suspended' };
  }
  if (isQuoteStale(quote.available_time || quote.availableTime, nowIso, MAX_QUOTE_STALE_MS)) {
    return { ok: false, reason: 'quote_stale_over_5m' };
  }

  const limitCheck = isLimitUpOrDown(quote.price, quote.prev_close ?? quote.prevClose, meta.priceLimitPct, meta.tickDecimals);
  if (side === 'buy' && limitCheck.isLimitUp) {
    return { ok: false, reason: 'limit_up_cannot_buy' };
  }
  if (side === 'sell' && limitCheck.isLimitDown) {
    return { ok: false, reason: 'limit_down_cannot_sell' };
  }

  if (side === 'buy') {
    if (meta.lotSize > 1 && shares % meta.lotSize !== 0) {
      return { ok: false, reason: `lot_size_violation_requires_multiple_of_${meta.lotSize}` };
    }
    const isNewExperiment =
      slotType === 'experiment' &&
      (!position || position.shares === 0 || position.slot_type !== 'experiment');
    if (isNewExperiment && activeExperimentalSlots >= MAX_EXPERIMENTAL_SLOTS) {
      return { ok: false, reason: 'max_experimental_slots_exceeded' };
    }
    const charges = computeTradeCharges({
      market: meta.market,
      symbol: meta.symbol,
      isEtf: meta.isEtf,
      side: 'buy',
      quotePrice: Number(quote.price),
      shares,
      costModel,
    });
    if (charges.netAmount > availableCash + 1e-6) {
      return {
        ok: false,
        reason: `insufficient_${meta.currency}_cash:need_${charges.netAmount.toFixed(2)}_have_${availableCash.toFixed(2)}`,
      };
    }
    return { ok: true, meta, charges };
  }

  if (side === 'sell') {
    if (!position || position.shares < shares) {
      return { ok: false, reason: 'insufficient_position_shares' };
    }
    const locked = meta.tPlusOne && isTPlusOneLocked(position.last_buy_at, nowIso, meta.market)
      ? Number(position.locked_shares || 0)
      : 0;
    const sellable = Number(position.shares) - locked;
    if (shares > sellable) {
      return { ok: false, reason: `t_plus_one_locked:sellable_${sellable}_requested_${shares}` };
    }
    const charges = computeTradeCharges({
      market: meta.market,
      symbol: meta.symbol,
      isEtf: meta.isEtf,
      side: 'sell',
      quotePrice: Number(quote.price),
      shares,
      costModel,
    });
    return { ok: true, meta, charges };
  }

  return { ok: false, reason: `invalid_side:${side}` };
}

// Search whole lots after all fees and slippage, without an unbounded decrement loop.
export function affordableShares({ market, symbol = null, isEtf = null, price, budget, lot, customRates = null }) {
  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(budget) || budget <= 0
      || !Number.isSafeInteger(lot) || lot <= 0) return 0;
  let lo = 0;
  let hi = Math.min(Math.floor(budget / price / lot), Math.floor(Number.MAX_SAFE_INTEGER / lot));
  while (lo < hi) {
    const mid = lo + Math.ceil((hi - lo) / 2);
    const { netAmount } = computeTradeCharges({ market, symbol, isEtf, side: 'buy', quotePrice: price, shares: mid * lot, customRates });
    if (netAmount <= budget) lo = mid;
    else hi = mid - 1;
  }
  const shares = lo * lot;
  return shares > 0 && computeTradeCharges({ market, symbol, isEtf, side: 'buy', quotePrice: price, shares, customRates }).netAmount > 0
    ? shares : 0;
}
