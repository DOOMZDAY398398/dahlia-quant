/**
 * 投研台日常简报与持仓复盘生成（briefing.mjs + disclosures.mjs + group.mjs）
 * 严格遵守硬边界 3：
 * 1. 用平常话写，不写成“三段式投资判断”（如“一、基本面；二、技术面；三、操作建议”）；
 * 2. 不加“仅供参考”“不构成投资建议”“别当买卖依据”这类免责尾巴；
 * 3. 只提供客观材料与复盘事实，不替达莉娅写她要对所有者说的话。
 */

const FORBIDDEN_DISCLAIMER_PATTERNS = [
  '仅供参考',
  '不构成投资建议',
  '别当买卖依据',
  '股市有风险',
  '入市需谨慎',
];

export function renderPlainBriefing({ valuation, riskFacts, activeLessons = [], researchCards = [] }) {
  const lines = [];

  lines.push(
    `账面总资产折合人民币 ${valuation.totalEquityCny.toLocaleString('en-US')} 元（累计盈亏 ${valuation.totalReturnPct >= 0 ? '+' : ''}${valuation.totalReturnPct}%，${valuation.fx.note}）。`
  );
  lines.push(
    `现金分成两笔：人民币 ${valuation.cash.CNY.toLocaleString('en-US')} 元，美元 ${valuation.cash.USD.toLocaleString('en-US')} 美元，现金一共占总资产的 ${valuation.cashWeightPct}%。`
  );

  if (valuation.holdings.length === 0) {
    lines.push('目前手里没有持仓，全是现金。');
  } else {
    const holdingParts = valuation.holdings.map(
      (h) =>
        `${h.symbol} ${h.shares} 股（成本 ${h.avgCost} ${h.currency}，现价 ${h.latestPrice} ${h.currency}，占总资产 ${h.weightPct}%，浮盈亏 ${h.unrealizedPnlPct >= 0 ? '+' : ''}${h.unrealizedPnlPct}%）`
    );
    lines.push(`当前持仓：${holdingParts.join('；')}。`);
  }

  if (riskFacts && Array.isArray(riskFacts.plainFacts) && riskFacts.plainFacts.length > 0) {
    lines.push(`风险与对比事实：${riskFacts.plainFacts.join('；')}。`);
  }

  const verifiedCards = researchCards.filter((c) => c.status === 'confirmed' || c.status === 'falsified');
  if (verifiedCards.length > 0) {
    const cardNotes = verifiedCards
      .slice(0, 3)
      .map((c) => `${c.symbol}（${c.title}）：${c.verification_note || c.status}`);
    lines.push(`近期研究回验：${cardNotes.join('；')}。`);
  }

  if (activeLessons.length > 0) {
    const lessonNotes = activeLessons
      .slice(0, 3)
      .map((l) => `${l.ruleText}（基于 ${l.sampleSize} 笔 ${l.evidenceType} 样本）`);
    lines.push(`已记下的经验：${lessonNotes.join('；')}。`);
  }

  const text = lines.join('\n');
  for (const phrase of FORBIDDEN_DISCLAIMER_PATTERNS) {
    if (text.includes(phrase)) {
      throw new Error(`briefing_style_violation:contains_forbidden_disclaimer_${phrase}`);
    }
  }
  return text;
}
