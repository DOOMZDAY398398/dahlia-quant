import { normalizeSymbol } from '../symbols.mjs';
import { detectOpportunityReplacements } from './analyzer.mjs';

/**
 * Moomoo 导出账单（资金明细 / 持仓 / 基金持仓）解析与只读逆向审计模块
 * 严格遵守 量化规范 Phase 6与拓展方案的数据边界原则：
 * 1. 绝不反推或猜测资金明细中缺失的成交股数与成交单价；
 * 2. 识别“现金宝/货币市场基金自动申赎”（如南方东英美元货币市场基金 18000597），将其归类为带息现金池而非股票波段；
 * 3. 对于当前快照已清仓的标的，直接按现金流净额核算精确已实现盈亏；对于仍有持仓的标的，保留并公开与券商快照盈亏的核销差异；
 * 4. 支持账户状态标记（如 close_only 只能平仓不能开仓），避免在不可开仓账户给出开新仓或同账户换仓建议。
 */

const DEFAULT_CASH_SWEEP_CODES = new Set(['18000597', '18000222', '18002838']);

export function parseCsvRows(csvText) {
  const lines = String(csvText || '')
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    return [];
  }

  const parseLine = (line) => {
    const cells = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (ch === '"') {
        if (inQuotes && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        cells.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    cells.push(cur);
    return cells;
  };

  const headers = parseLine(lines[0]).map((h) => h.trim());
  const rows = [];
  for (let i = 1; i < lines.length; i += 1) {
    const values = parseLine(lines[i]);
    const obj = {};
    headers.forEach((h, idx) => {
      obj[h] = (values[idx] ?? '').trim();
    });
    rows.push(obj);
  }
  return rows;
}

export function parseMoomooNumber(raw) {
  if (raw === undefined || raw === null) return 0;
  const cleaned = String(raw).replace(/[,%+\s]/g, '');
  if (!cleaned || cleaned === '--') return 0;
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : 0;
}

function toIsoTimestampGuess(rawTime) {
  // 资金明细里的创建时间无显式时区字段，保留原始字符串同时提供按本地顺序排序用的标准键
  return String(rawTime || '').replace(/\//g, '-').replace(' ', 'T');
}

export function auditMoomooAccount({
  cashFlowCsvText,
  positionsCsvText = '',
  fundsCsvText = '',
  cashSweepCodes = DEFAULT_CASH_SWEEP_CODES,
  accountMode = 'close_only',
  replacementWindowSeconds = 300,
}) {
  const cashRows = parseCsvRows(cashFlowCsvText);
  const posRows = parseCsvRows(positionsCsvText);
  const fundRows = parseCsvRows(fundsCsvText);

  const holdingsMap = new Map();
  for (const r of posRows) {
    const rawCode = r['代码'];
    if (!rawCode) continue;
    const symbol = normalizeSymbol(rawCode);
    holdingsMap.set(symbol, {
      symbol,
      rawCode,
      name: r['名称'] || rawCode,
      shares: parseMoomooNumber(r['持有数量']),
      availableShares: parseMoomooNumber(r['可用数量']),
      price: parseMoomooNumber(r['现价']),
      avgCost: parseMoomooNumber(r['平均成本价']),
      marketValue: parseMoomooNumber(r['市值']),
      unrealizedPnlPct: parseMoomooNumber(r['未实现盈亏比例']),
      brokerTotalPnl: parseMoomooNumber(r['总盈亏金额']),
      brokerUnrealizedPnl: parseMoomooNumber(r['未实现盈亏']),
      brokerRealizedPnl: parseMoomooNumber(r['已实现盈亏']),
      weightPct: parseMoomooNumber(r['持仓占比']),
      currency: r['币种'] || 'USD',
    });
  }

  const cashSweepPositions = [];
  const activeFundHoldings = [];
  for (const r of fundRows) {
    const item = {
      name: r['名称'],
      isin: r['ISIN代码'],
      amount: parseMoomooNumber(r['持仓金额']),
      units: parseMoomooNumber(r['持仓份额']),
      holdingPnl: parseMoomooNumber(r['持仓收益']),
      weightPct: parseMoomooNumber(r['持仓占比']),
      currency: r['币种'] || 'USD',
    };
    if (String(item.name).includes('货币')) {
      cashSweepPositions.push(item);
    } else {
      activeFundHoldings.push(item);
    }
  }

  const bySymbol = new Map();
  const tradeEventsForReplacement = [];
  const cashSweepStats = { usdNetSwept: 0, sgdNetSwept: 0, usdSweepTxCount: 0 };
  const fxSummary = { totalConvertedUsd: 0, totalConvertedSgd: 0, conversionsCount: 0 };
  const bankTransfers = { USD: 0, SGD: 0 };
  let stockYieldIncomeUsd = 0;

  const ensureSymbolBucket = (symbol, name, currency) => {
    if (!bySymbol.has(symbol)) {
      bySymbol.set(symbol, {
        symbol,
        name: name || symbol,
        currency: currency || 'USD',
        buyCount: 0,
        sellCount: 0,
        buyGross: 0,
        sellGross: 0,
        totalFees: 0,
        grossDividends: 0,
        dividendTax: 0,
        firstTime: null,
        lastTime: null,
      });
    }
    return bySymbol.get(symbol);
  };

  // 资金明细通常按时间倒序排列，先按升序整理
  const orderedCashRows = [...cashRows].sort((a, b) =>
    String(a['创建时间'] || '').localeCompare(String(b['创建时间'] || ''))
  );

  for (const r of orderedCashRows) {
    const type = r['交易类型'] || '';
    const code = r['代码'] || '';
    const name = r['名称'] || '';
    const amount = parseMoomooNumber(r['金额']);
    const currency = r['币种'] || 'USD';
    const createdAt = r['创建时间'] || '';

    if (type === '基金申购' || type === '基金赎回') {
      if (cashSweepCodes.has(code) || String(name).includes('货币')) {
        if (currency === 'USD') {
          cashSweepStats.usdNetSwept += -amount; // 申购为负现金流（资金转入货币基金）
          cashSweepStats.usdSweepTxCount += 1;
        } else if (currency === 'SGD') {
          cashSweepStats.sgdNetSwept += -amount;
        }
      }
      continue;
    }

    if (type === '货币兑换') {
      if (currency === 'USD') fxSummary.totalConvertedUsd += amount;
      if (currency === 'SGD') fxSummary.totalConvertedSgd += amount;
      fxSummary.conversionsCount += 1;
      continue;
    }

    if (type === '银行转存' || type === '银行转取') {
      if (currency === 'USD') bankTransfers.USD += amount;
      if (currency === 'SGD') bankTransfers.SGD += amount;
      continue;
    }

    if (type === '股票收益计划收入') {
      if (currency === 'USD') stockYieldIncomeUsd += amount;
      continue;
    }

    if (!code || code === '--') continue;

    // 区分非美股代码（如新加坡 D05）与美股代码
    const normSymbol = /^\d|^[A-Z]\d+/.test(code) ? `${code}.${currency}` : normalizeSymbol(code);
    const bucket = ensureSymbolBucket(normSymbol, name, currency);
    if (!bucket.firstTime) bucket.firstTime = createdAt;
    bucket.lastTime = createdAt;

    if (type === '股票买入成交' || type === 'ETFs买入成交') {
      bucket.buyCount += 1;
      bucket.buyGross += Math.abs(amount);
      tradeEventsForReplacement.push({
        symbol: normSymbol,
        side: 'buy',
        amount: Math.abs(amount),
        createdAt: toIsoTimestampGuess(createdAt),
        rawCreatedAt: createdAt,
      });
    } else if (type === '股票卖出成交' || type === 'ETFs卖出成交') {
      bucket.sellCount += 1;
      bucket.sellGross += Math.abs(amount);
      tradeEventsForReplacement.push({
        symbol: normSymbol,
        side: 'sell',
        amount: Math.abs(amount),
        createdAt: toIsoTimestampGuess(createdAt),
        rawCreatedAt: createdAt,
      });
    } else if (type.includes('费用')) {
      bucket.totalFees += amount; // 费用通常为负数
    } else if (type === '现金分红' || type === '现金股息') {
      bucket.grossDividends += amount;
    } else if (type.includes('预扣税') || type === '股息税') {
      bucket.dividendTax += amount;
    }
  }

  const symbolAudits = [];
  for (const [symbol, b] of bySymbol.entries()) {
    const holding = holdingsMap.get(symbol) || null;
    const netDividends = Number((b.grossDividends + b.dividendTax).toFixed(2));
    const netCashFlowExDiv = Number((b.sellGross - b.buyGross + b.totalFees).toFixed(2));
    const netCashFlowInclDiv = Number((netCashFlowExDiv + netDividends).toFixed(2));
    const currentMarketVal = holding ? holding.marketValue : 0;
    const impliedTotalPnlExDiv = Number((netCashFlowExDiv + currentMarketVal).toFixed(2));
    const impliedTotalPnlInclDiv = Number((netCashFlowInclDiv + currentMarketVal).toFixed(2));
    const brokerTotalPnl = holding ? holding.brokerTotalPnl : null;
    const unreconciledGap =
      brokerTotalPnl !== null ? Number((brokerTotalPnl - impliedTotalPnlExDiv).toFixed(2)) : null;

    symbolAudits.push({
      symbol,
      name: b.name,
      currency: b.currency,
      status: holding ? 'open_position' : 'closed_in_cashflow_window',
      buyCount: b.buyCount,
      sellCount: b.sellCount,
      buyGross: Number(b.buyGross.toFixed(2)),
      sellGross: Number(b.sellGross.toFixed(2)),
      totalFees: Number(b.totalFees.toFixed(2)),
      netDividends,
      currentShares: holding ? holding.shares : 0,
      currentMarketValue: currentMarketVal,
      impliedTotalPnlExDiv,
      impliedTotalPnlInclDiv,
      brokerTotalPnl,
      unreconciledGap,
      firstTime: b.firstTime,
      lastTime: b.lastTime,
    });
  }

  symbolAudits.sort((a, b) => b.buyCount + b.sellCount - (a.buyCount + a.sellCount));

  // 检测相邻换仓线索（注：仅作历史行为描述；若账户已转为 close_only，提示后续不再存在同账户即时换仓）
  const replacementClues = detectOpportunityReplacements(
    tradeEventsForReplacement.filter((e) => !e.symbol.endsWith('.SGD')),
    replacementWindowSeconds
  );

  // 计算美元有效现金（经纪账户现金余额 + 南方东英美元货币市场基金）
  const usdSweepCash = cashSweepPositions
    .filter((f) => f.currency === 'USD')
    .reduce((s, f) => s + f.amount, 0);
  const usdSweepYield = cashSweepPositions
    .filter((f) => f.currency === 'USD')
    .reduce((s, f) => s + f.holdingPnl, 0);

  const totalStockMarketValueUsd = [...holdingsMap.values()].reduce((s, h) => s + h.marketValue, 0);
  const totalBrokerOpenPnlUsd = [...holdingsMap.values()].reduce((s, h) => s + h.brokerTotalPnl, 0);

  return {
    accountMode,
    canOpenNewPositions: accountMode !== 'close_only',
    dataBoundaries: [
      '资金明细仅包含创建时间、成交金额与费用，不包含逐笔成交股数与成交均价，未作股数反推。',
      '创建时间未显式标注时区，换算纽约交易日需确认导出口径。',
      '货币市场基金（如南方东英美元货币市场基金）已识别为带息现金管理池，不计入策略波段标的。',
    ],
    effectiveCash: {
      usdMoneyMarketFundValue: Number(usdSweepCash.toFixed(2)),
      usdMoneyMarketYield: Number(usdSweepYield.toFixed(2)),
      usdNetSweptInWindow: Number(cashSweepStats.usdNetSwept.toFixed(2)),
      stockYieldIncomeUsd: Number(stockYieldIncomeUsd.toFixed(2)),
    },
    portfolioSnapshot: {
      openPositionsCount: holdingsMap.size,
      totalStockMarketValueUsd: Number(totalStockMarketValueUsd.toFixed(2)),
      totalBrokerOpenPnlUsd: Number(totalBrokerOpenPnlUsd.toFixed(2)),
      holdings: [...holdingsMap.values()],
      activeFunds: activeFundHoldings,
    },
    symbolAudits,
    replacementClues,
    fxAndTransfers: {
      fxSummary,
      bankTransfers,
    },
  };
}
