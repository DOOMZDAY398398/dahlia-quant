/**
 * 组合风险与基准对比客观诊断模块（risk.mjs）
 * 严格遵守硬边界 2：
 * 1. 算清楚集中度、回撤、波动、汇率敞口、持仓相关性（w^T Σ w）与基准对比；
 * 2. 只作为达莉娅做决定时能看到的客观事实，绝不生成“必须减仓”“空仓必须买”等强制指令。
 */

export function computeDrawdownStats(navSeries) {
  if (!Array.isArray(navSeries) || navSeries.length === 0) {
    return { currentDrawdownPct: 0, maxDrawdownPct: 0, maxDrawdownDurationDays: 0 };
  }
  let peak = Number(navSeries[0]);
  let maxDd = 0;
  let currentDuration = 0;
  let maxDuration = 0;

  for (const val of navSeries) {
    const v = Number(val);
    if (v >= peak) {
      peak = v;
      currentDuration = 0;
    } else {
      const dd = peak > 0 ? (peak - v) / peak : 0;
      if (dd > maxDd) {
        maxDd = dd;
      }
      currentDuration += 1;
      if (currentDuration > maxDuration) {
        maxDuration = currentDuration;
      }
    }
  }
  const lastVal = Number(navSeries[navSeries.length - 1]);
  const currentDd = peak > 0 && lastVal < peak ? (peak - lastVal) / peak : 0;
  return {
    currentDrawdownPct: Number((currentDd * 100).toFixed(2)),
    maxDrawdownPct: Number((maxDd * 100).toFixed(2)),
    maxDrawdownDurationDays: maxDuration,
  };
}

export function computePairwiseCorrelation(seriesA, seriesB) {
  if (!Array.isArray(seriesA) || !Array.isArray(seriesB)) {
    return null;
  }
  const n = Math.min(seriesA.length, seriesB.length);
  if (n < 3) {
    return null;
  }
  const a = seriesA.slice(seriesA.length - n).map(Number);
  const b = seriesB.slice(seriesB.length - n).map(Number);
  const meanA = a.reduce((s, x) => s + x, 0) / n;
  const meanB = b.reduce((s, x) => s + x, 0) / n;

  let cov = 0;
  let varA = 0;
  let varB = 0;
  for (let i = 0; i < n; i += 1) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    cov += da * db;
    varA += da * da;
    varB += db * db;
  }
  if (varA <= 1e-12 || varB <= 1e-12) {
    return 0;
  }
  return Number((cov / Math.sqrt(varA * varB)).toFixed(4));
}

/**
 * 计算组合协方差与波动率 σ_p = sqrt(w^T Σ w)（对齐 量化规范 Phase 5第九节）
 */
export function computePortfolioReturnVolatility(weights, returnSeriesMap) {
  const symbols = Object.keys(weights).filter((s) => weights[s] > 0 && Array.isArray(returnSeriesMap[s]));
  if (symbols.length === 0) {
    return { dailyVolatilityPct: 0, annualizedVolatilityPct: 0, highCorrelationPairs: [] };
  }
  const minLen = Math.min(...symbols.map((s) => returnSeriesMap[s].length));
  if (minLen < 3) {
    return { dailyVolatilityPct: 0, annualizedVolatilityPct: 0, highCorrelationPairs: [] };
  }

  const means = {};
  for (const s of symbols) {
    const slice = returnSeriesMap[s].slice(returnSeriesMap[s].length - minLen);
    means[s] = slice.reduce((acc, v) => acc + Number(v), 0) / minLen;
  }

  let portfolioVariance = 0;
  const highCorrelationPairs = [];

  for (let i = 0; i < symbols.length; i += 1) {
    for (let j = 0; j < symbols.length; j += 1) {
      const si = symbols[i];
      const sj = symbols[j];
      const wi = Number(weights[si]);
      const wj = Number(weights[sj]);
      const sliceI = returnSeriesMap[si].slice(returnSeriesMap[si].length - minLen);
      const sliceJ = returnSeriesMap[sj].slice(returnSeriesMap[sj].length - minLen);
      let cov = 0;
      for (let t = 0; t < minLen; t += 1) {
        cov += (Number(sliceI[t]) - means[si]) * (Number(sliceJ[t]) - means[sj]);
      }
      cov /= minLen;
      portfolioVariance += wi * wj * cov;

      if (i < j) {
        const corr = computePairwiseCorrelation(sliceI, sliceJ);
        if (corr !== null && Math.abs(corr) >= 0.7) {
          highCorrelationPairs.push({ pair: [si, sj], correlation: corr });
        }
      }
    }
  }

  const dailyVol = Math.sqrt(Math.max(0, portfolioVariance));
  const annualizedVol = dailyVol * Math.sqrt(252);
  return {
    dailyVolatilityPct: Number((dailyVol * 100).toFixed(3)),
    annualizedVolatilityPct: Number((annualizedVol * 100).toFixed(2)),
    highCorrelationPairs,
  };
}

export function buildRiskFactsReport(valuation, options = {}) {
  const holdings = valuation.holdings || [];
  const sortedByWeight = [...holdings].sort((a, b) => b.weightPct - a.weightPct);
  const topHolding = sortedByWeight[0] || null;
  const top3WeightPct = Number(
    sortedByWeight
      .slice(0, 3)
      .reduce((acc, h) => acc + h.weightPct, 0)
      .toFixed(2)
  );
  const hhi = Number(
    holdings.reduce((acc, h) => acc + Math.pow(h.weightPct / 100, 2), 0).toFixed(4)
  );

  // 计算美元敞口占比（含美元现金与美元股票市值）
  const usdTotalInCny = Number(
    (((valuation.cash.USD || 0) + (valuation.marketValue.USD || 0)) * valuation.fx.rate).toFixed(2)
  );
  const usdExposurePct =
    valuation.totalEquityCny > 0 ? Number(((usdTotalInCny / valuation.totalEquityCny) * 100).toFixed(2)) : 0;
  const fx1PctImpactCny = Number((usdTotalInCny * 0.01).toFixed(2));

  const navSeries = options.navSeries || [1.0];
  const dd = computeDrawdownStats(navSeries);

  const weightMap = {};
  for (const h of holdings) {
    weightMap[h.symbol] = h.weightPct / 100;
  }
  const volStats = computePortfolioReturnVolatility(weightMap, options.returnSeriesMap || {});

  const benchmark = options.benchmarks || {};
  const csi300ReturnPct = benchmark.csi300ReturnPct ?? null;
  const ndx100ReturnPct = benchmark.ndx100ReturnPct ?? null;

  const plainFacts = [];
  if (topHolding) {
    plainFacts.push(
      `目前第一大持仓是 ${topHolding.symbol}，占总资产 ${topHolding.weightPct}%（账面盈亏 ${topHolding.unrealizedPnlPct >= 0 ? '+' : ''}${topHolding.unrealizedPnlPct}%）`
    );
  } else {
    plainFacts.push('目前空仓，全部资金为现金');
  }
  plainFacts.push(
    `现金合计占 ${valuation.cashWeightPct}%（人民币现金 ${valuation.cash.CNY.toLocaleString('en-US')} 元，美元现金 ${valuation.cash.USD.toLocaleString('en-US')} 美元）`
  );
  plainFacts.push(
    `美元资产（现金+美股）共占总资产 ${usdExposurePct}%，汇率每波动 1% 约影响折合总资产 ${fx1PctImpactCny} 元人民币`
  );
  if (dd.maxDrawdownPct > 0) {
    plainFacts.push(`历史最大回撤 ${dd.maxDrawdownPct}%，当前回撤 ${dd.currentDrawdownPct}%`);
  }
  if (csi300ReturnPct !== null || ndx100ReturnPct !== null) {
    plainFacts.push(
      `组合累计收益率 ${valuation.totalReturnPct >= 0 ? '+' : ''}${valuation.totalReturnPct}%（同期拿着初始现金不动为 0%${csi300ReturnPct !== null ? `，沪深300 ${csi300ReturnPct >= 0 ? '+' : ''}${csi300ReturnPct}%` : ''}${ndx100ReturnPct !== null ? `，纳指100 ${ndx100ReturnPct >= 0 ? '+' : ''}${ndx100ReturnPct}%` : ''}）`
    );
  }

  return {
    concentration: {
      topHoldingSymbol: topHolding ? topHolding.symbol : null,
      topHoldingWeightPct: topHolding ? topHolding.weightPct : 0,
      top3WeightPct,
      hhi,
      holdingsCount: holdings.length,
    },
    fxExposure: {
      usdTotalInCny,
      usdExposurePct,
      fx1PctImpactCny,
      usdcnyRate: valuation.fx.rate,
    },
    drawdown: dd,
    volatility: volStats,
    benchmarkComparison: {
      portfolioReturnPct: valuation.totalReturnPct,
      doNothingReturnPct: 0,
      csi300ReturnPct,
      ndx100ReturnPct,
    },
    plainFacts,
  };
}
