/**
 * 策略实验室声明式语言定义（schema.mjs）
 * 严格遵守：
 * 1. 策略是纯数据，不是代码：时间框架 1d/5m/10m/15m/30m/60m；
 * 2. 窗口与状态函数：ma/ema/rsi/delta_rsi/atr/std/ret/vr/rvol_window/rs_window/hhv/llv/boll_pct_b/boll_bw/boll_lower/boll_upper/zscore/ma_slope/ma_just_turned_up；
 * 3. 比较算子：above/below/crossUp/crossDown/gt/lt/gte/lte/between；
 * 4. 任何字段出现 eval/Function/require/import/process 等危险关键字一律拒绝；
 * 5. 自动检测同源共线指标（如同一周期同时使用 boll_pct_b 与 zscore）。
 */

import { normalizeSymbol } from '../symbols.mjs';

export const ALLOWED_TIMEFRAMES = new Set(['1d', '5m', '10m', '15m', '30m', '60m']);

export const ALLOWED_FUNCTIONS = new Set([
  'close',
  'open',
  'high',
  'low',
  'volume',
  'amount',
  'ma',
  'ema',
  'rsi',
  'delta_rsi',
  'atr',
  'atr_pct',
  'ibs',
  'body_ret',
  'gap_ret',
  'std',
  'ret',
  'vr',
  'rvol_window',
  'rs_window',
  'hhv',
  'llv',
  'boll_pct_b',
  'boll_bw',
  'boll_lower',
  'boll_upper',
  'zscore',
  'ma_slope',
  'ma_just_turned_up',
]);

export const ALLOWED_OPERATORS = new Set([
  'above',
  'below',
  'crossUp',
  'crossDown',
  'gt',
  'lt',
  'gte',
  'lte',
  'between',
]);

const FORBIDDEN_CODE_PATTERNS = /\b(eval|Function|require|import|process|globalThis|child_process|__proto__|constructor)\b/;

export function scanForForbiddenCodeTokens(value, pathTrace = 'root') {
  if (typeof value === 'string') {
    const match = value.match(FORBIDDEN_CODE_PATTERNS);
    if (match) {
      throw new Error(`strategy_security_rejected:forbidden_token_${match[1]}_at_${pathTrace}`);
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => scanForForbiddenCodeTokens(item, `${pathTrace}[${idx}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      scanForForbiddenCodeTokens(k, `${pathTrace}.key(${k})`);
      scanForForbiddenCodeTokens(v, `${pathTrace}.${k}`);
    }
  }
}

function validateOperand(operand, pathTrace) {
  if (typeof operand === 'number') {
    if (!Number.isFinite(operand)) {
      throw new Error(`invalid_number_at_${pathTrace}`);
    }
    return;
  }
  if (Array.isArray(operand) && operand.length === 2 && operand.every((x) => typeof x === 'number')) {
    return;
  }
  if (!operand || typeof operand !== 'object') {
    throw new Error(`invalid_operand_at_${pathTrace}`);
  }
  if (!ALLOWED_FUNCTIONS.has(operand.fn)) {
    throw new Error(`unsupported_indicator_fn:${operand.fn}_at_${pathTrace}`);
  }
  const tf = operand.timeframe || '1d';
  if (!ALLOWED_TIMEFRAMES.has(tf)) {
    throw new Error(`unsupported_timeframe:${tf}_at_${pathTrace}`);
  }
  if (operand.period !== undefined) {
    if (!Number.isInteger(operand.period) || operand.period < 1 || operand.period > 500) {
      throw new Error(`invalid_period:${operand.period}_at_${pathTrace}`);
    }
  }
}

function validateRuleItem(rule, trace, collectIndicators) {
  if (!rule || typeof rule !== 'object') {
    throw new Error(`invalid_rule_at_${trace}`);
  }
  if (Array.isArray(rule.any)) {
    if (rule.any.length === 0) {
      throw new Error(`empty_any_group_at_${trace}`);
    }
    rule.any.forEach((sub, idx) => validateRuleItem(sub, `${trace}.any[${idx}]`, collectIndicators));
    return;
  }
  if (Array.isArray(rule.all)) {
    if (rule.all.length === 0) {
      throw new Error(`empty_all_group_at_${trace}`);
    }
    rule.all.forEach((sub, idx) => validateRuleItem(sub, `${trace}.all[${idx}]`, collectIndicators));
    return;
  }
  if (!ALLOWED_OPERATORS.has(rule.op)) {
    throw new Error(`unsupported_operator:${rule.op}_at_${trace}`);
  }
  validateOperand(rule.left, `${trace}.left`);
  validateOperand(rule.right, `${trace}.right`);
  if (collectIndicators) {
    for (const side of [rule.left, rule.right]) {
      if (side && typeof side === 'object' && side.fn) {
        collectIndicators.push({
          fn: side.fn,
          timeframe: side.timeframe || '1d',
          period: side.period || 20,
        });
      }
    }
  }
}

function validateOptionalPositiveNumber(val, fieldName) {
  if (val === undefined || val === null) {
    return null;
  }
  const num = Number(val);
  if (!Number.isFinite(num) || num <= 0) {
    throw new Error(`invalid_positive_number:${fieldName}`);
  }
  return num;
}

export function validateStrategySchema(strategyDef) {
  if (!strategyDef || typeof strategyDef !== 'object') {
    throw new Error('invalid_strategy_definition');
  }
  scanForForbiddenCodeTokens(strategyDef);

  if (!strategyDef.name || typeof strategyDef.name !== 'string') {
    throw new Error('strategy_missing_name');
  }
  if (!strategyDef.hypothesis || typeof strategyDef.hypothesis !== 'string') {
    throw new Error('strategy_missing_hypothesis');
  }
  if (!strategyDef.competingExplanation || typeof strategyDef.competingExplanation !== 'string') {
    throw new Error('strategy_missing_competing_explanation');
  }
  const primaryTf = strategyDef.timeframe || '1d';
  if (!ALLOWED_TIMEFRAMES.has(primaryTf)) {
    throw new Error(`unsupported_primary_timeframe:${primaryTf}`);
  }

  const entryMode = strategyDef.entry?.mode || 'all';
  if (entryMode !== 'all' && entryMode !== 'any') {
    throw new Error(`unsupported_rule_mode:entry.${entryMode}`);
  }
  const entryRules = strategyDef.entry?.rules;
  if (!Array.isArray(entryRules) || entryRules.length === 0) {
    throw new Error('strategy_missing_entry_rules');
  }

  const usedIndicators = [];
  entryRules.forEach((rule, idx) => {
    validateRuleItem(rule, `entry.rules[${idx}]`, usedIndicators);
  });

  const exitMode = strategyDef.exit?.mode || 'all';
  if (exitMode !== 'all' && exitMode !== 'any') {
    throw new Error(`unsupported_rule_mode:exit.${exitMode}`);
  }
  const exitRules = strategyDef.exit?.rules || [];
  exitRules.forEach((rule, idx) => {
    validateRuleItem(rule, `exit.rules[${idx}]`, null);
  });

  const maxHoldBars =
    strategyDef.exit?.maxHoldBars !== undefined && strategyDef.exit?.maxHoldBars !== null
      ? Number(strategyDef.exit.maxHoldBars)
      : null;
  if (maxHoldBars !== null && (!Number.isInteger(maxHoldBars) || maxHoldBars < 1 || maxHoldBars > 250)) {
    throw new Error(`invalid_maxHoldBars:${strategyDef.exit.maxHoldBars}`);
  }
  const takeProfitPct = validateOptionalPositiveNumber(strategyDef.exit?.takeProfitPct, 'exit.takeProfitPct');
  const stopLossPct = validateOptionalPositiveNumber(strategyDef.exit?.stopLossPct, 'exit.stopLossPct');
  const trailingActivatePct = validateOptionalPositiveNumber(
    strategyDef.exit?.trailingActivatePct,
    'exit.trailingActivatePct'
  );
  const trailingAtrMult = validateOptionalPositiveNumber(
    strategyDef.exit?.trailingAtrMult,
    'exit.trailingAtrMult'
  );
  const stopLossAtrMult = validateOptionalPositiveNumber(
    strategyDef.exit?.stopLossAtrMult,
    'exit.stopLossAtrMult'
  );
  const maxEntryGapPct = validateOptionalPositiveNumber(
    strategyDef.exit?.maxEntryGapPct,
    'exit.maxEntryGapPct'
  );
  const preventOverlappingEntries = Boolean(strategyDef.exit?.preventOverlappingEntries);

  const sizingMode = strategyDef.positionSizing?.sizingMode || 'equal';
  if (sizingMode !== 'equal' && sizingMode !== 'vol_conviction') {
    throw new Error(`unsupported_sizing_mode:${sizingMode}`);
  }
  const minWeightPerPosition =
    validateOptionalPositiveNumber(
      strategyDef.positionSizing?.minWeightPerPosition,
      'positionSizing.minWeightPerPosition'
    ) ?? 0.18;
  const targetAtrPct =
    validateOptionalPositiveNumber(
      strategyDef.positionSizing?.targetAtrPct,
      'positionSizing.targetAtrPct'
    ) ?? 1.75;

  // 检测 %B 与 Z-Score 同源线性共线（%B = 0.5 + Z / 4，量化规范 Phase 3去重规范）
  const warnings = [];
  for (let i = 0; i < usedIndicators.length; i += 1) {
    for (let j = i + 1; j < usedIndicators.length; j += 1) {
      const a = usedIndicators[i];
      const b = usedIndicators[j];
      const fns = new Set([a.fn, b.fn]);
      if (
        a.timeframe === b.timeframe &&
        a.period === b.period &&
        fns.has('boll_pct_b') &&
        fns.has('zscore')
      ) {
        warnings.push(
          `collinear_indicators:timeframe=${a.timeframe},period=${a.period}:boll_pct_b_and_zscore_are_linearly_identical(%B=0.5+Z/4)`
        );
      }
    }
  }

  return {
    valid: true,
    warnings,
    normalized: {
      ...strategyDef,
      timeframe: primaryTf,
      positionSizing: {
        maxPositions: strategyDef.positionSizing?.maxPositions ?? 5,
        maxWeightPerPosition: strategyDef.positionSizing?.maxWeightPerPosition ?? 0.2,
        sizingMode,
        minWeightPerPosition,
        targetAtrPct,
      },
      entry: {
        ...strategyDef.entry,
        mode: entryMode,
        rules: entryRules,
      },
      exit: {
        holdBars: strategyDef.exit?.holdBars ?? 1,
        mode: exitMode,
        maxHoldBars,
        takeProfitPct,
        stopLossPct,
        trailingActivatePct,
        trailingAtrMult,
        stopLossAtrMult,
        maxEntryGapPct,
        preventOverlappingEntries,
        rules: exitRules,
      },
    },
  };
}

/**
 * 内置三套来自 量化研究规范 实证对话的标准策略模板（纯 JSON 数据）
 */
export const PRESET_STRATEGIES = Object.freeze({
  TAIL_MA5_RISING: {
    name: '尾盘首日转红 + 10m MA5持续向上（原帖宽松版）',
    timeframe: '1d',
    hypothesis: '前一日未上涨、今日尾盘转红且短周期均线向上，买盘可能延续至次日早盘。',
    competingExplanation: '尾盘拉升可能只是日内杂波，隔夜跳空与交易成本（约21.2bps）会吞噬微弱毛收益。',
    entry: {
      rules: [
        { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0 },
        { op: 'gt', left: { fn: 'ma_slope', timeframe: '1d', period: 5 }, right: 0 },
      ],
    },
    exit: {
      holdBars: 1,
      rules: [],
    },
    positionSizing: { maxPositions: 5, maxWeightPerPosition: 0.2 },
  },
  TAIL_MA5_JUST_TURNED_UP: {
    name: '尾盘首日转红 + 10m MA5刚刚上拐（原帖严格版）',
    timeframe: '1d',
    hypothesis: '短周期均线刚刚由平/跌转为上扬代表转折起点，次日早盘有望冲高。',
    competingExplanation: '单根均线拐头噪音极大，连零成本下都可能为负收益。',
    entry: {
      rules: [
        { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0 },
        { op: 'gt', left: { fn: 'ma_just_turned_up', timeframe: '1d', period: 5 }, right: 0.5 },
      ],
    },
    exit: {
      holdBars: 1,
      rules: [],
    },
    positionSizing: { maxPositions: 5, maxWeightPerPosition: 0.2 },
  },
  BOLL_RSI_OVERSOLD_REVERSAL_C: {
    name: '前日布林下轨+RSI超卖 + 今日尾盘动量转强（量化研究规范 C版）',
    timeframe: '1d',
    hypothesis: '前一日触及布林下轨且RSI(14)<=30代表短期卖压释放，今日尾盘转强确认卖压减轻，次日有望修复。',
    competingExplanation: '多只股票同一天超卖往往是市场系统性暴跌中的集体反抽，独立样本日期少，共同市场风险高。',
    entry: {
      rules: [
        { op: 'lte', left: { fn: 'boll_pct_b', timeframe: '1d', period: 20, lag: 1 }, right: 0.1 },
        { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14, lag: 1 }, right: 32 },
        { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0 },
      ],
    },
    exit: {
      holdBars: 1,
      rules: [],
    },
    positionSizing: { maxPositions: 5, maxWeightPerPosition: 0.2 },
  },
  GOLDEN_TRIANGLE_SWING: {
    name: '黄金三角低估左转右波段（卖飞无所谓·四维干脆退出）',
    timeframe: '1d',
    hypothesis: '宽基/黄金ETF在短周期极端低估（Z20 <= -1.4）后出现左转右止跌确认，回到20日均线上方（Z20 >= +0.4）或达到固定止盈即干净离场，回避“卖飞后坐过山车”与个股暗雷。',
    competingExplanation: '若宏观进入单边熊市阴跌，均线均值回归失效，可能连续触发证伪止损或时间止损。',
    entry: {
      mode: 'all',
      rules: [
        { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -1.4 },
        {
          any: [
            { op: 'gt', left: { fn: 'delta_rsi', timeframe: '1d', period: 14, deltaLag: 3 }, right: 0 },
            { op: 'gt', left: { fn: 'ma_just_turned_up', timeframe: '1d', period: 5 }, right: 0.5 },
            { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0 },
          ],
        },
      ],
    },
    exit: {
      mode: 'any',
      maxHoldBars: 8,
      takeProfitPct: 4.0,
      stopLossPct: 3.5,
      preventOverlappingEntries: true,
      rules: [
        { op: 'gte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: 0.4 },
      ],
    },
    positionSizing: { maxPositions: 3, maxWeightPerPosition: 0.33 },
  },
  GOLDEN_TRIANGLE_MA120_TREND: {
    name: 'RD-Agent演化H2：黄金三角MA120多头趋势回调波段（防窄止损洗盘）',
    timeframe: '1d',
    hypothesis: '宽基与黄金ETF无个股退市风险，在MA120上方或MA120斜率向上时买入超跌回调(Z20<=-1.2且RSI<=42)，取消-3.5%窄止损洗盘，回到Z20>=+0.2即兑现。',
    competingExplanation: '若遇牛转熊初期MA120尚未跌破但快速下杀，15日时间止损可能承受阶段浮亏。',
    entry: {
      mode: 'all',
      rules: [
        {
          any: [
            { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 120 } },
            { op: 'gt', left: { fn: 'ma_slope', timeframe: '1d', period: 120 }, right: 0 },
          ],
        },
        { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -1.2 },
        { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 42 },
        {
          any: [
            { op: 'gt', left: { fn: 'delta_rsi', timeframe: '1d', period: 14, deltaLag: 2 }, right: 0 },
            { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0 },
          ],
        },
      ],
    },
    exit: {
      mode: 'any',
      maxHoldBars: 15,
      takeProfitPct: 5.0,
      stopLossPct: 12.0,
      preventOverlappingEntries: true,
      rules: [
        { op: 'gte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: 0.2 },
      ],
    },
    positionSizing: { maxPositions: 3, maxWeightPerPosition: 0.33 },
  },
  GOLDEN_TRIANGLE_DUAL_REGIME: {
    name: 'RD-Agent演化H3：黄金三角双模态左转右波段（多头浅回撤+空头深恐慌·OOS过关版）',
    timeframe: '1d',
    hypothesis: '区分大势状态：1) 多头期(Close>MA120)温和回撤(Z20<=-1.1)即可左转右入场；2) 空头期仅在极端恐慌错杀(Z20<=-2.0且RSI<=30)出手；3) 取消窄止损洗盘，反弹刚过均线(Z20>=+0.15)即干脆止盈（不怕卖飞）。',
    competingExplanation: '极端宏观流动性危机下可能出现连续两轮Z20<=-2.0探底，需依赖单仓上限33%与14日时间止损控制风险。',
    entry: {
      mode: 'all',
      rules: [
        {
          any: [
            {
              all: [
                { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 120 } },
                { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -1.1 },
              ],
            },
            {
              all: [
                { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -2.0 },
                { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 30 },
              ],
            },
          ],
        },
        {
          any: [
            { op: 'gt', left: { fn: 'delta_rsi', timeframe: '1d', period: 14, deltaLag: 3 }, right: 0 },
            { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0 },
          ],
        },
      ],
    },
    exit: {
      mode: 'any',
      maxHoldBars: 14,
      takeProfitPct: 4.5,
      stopLossPct: 10.0,
      preventOverlappingEntries: true,
      rules: [
        { op: 'gte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: 0.15 },
      ],
    },
    positionSizing: { maxPositions: 3, maxWeightPerPosition: 0.33 },
  },
  ASHARE_CYCLICAL_DIVIDEND_B1: {
    name: 'A股方案B1：周期红利双栖快撤退版（适配四川路桥/中国神华·T=14防退潮深套）',
    timeframe: '1d',
    hypothesis: '带有资源或基建周期属性的高股息股（如600039/601088）在回撤左转右买入后，若14个交易日仍未反弹往往预示周期退潮，严守14日时间止损可避开断崖补跌。',
    competingExplanation: '若遇到极端窄幅横盘超过14天后再启动的行情，可能提前平仓错过后续反弹。',
    entry: {
      mode: 'all',
      rules: [
        {
          any: [
            {
              all: [
                {
                  any: [
                    { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 120 } },
                    { op: 'gt', left: { fn: 'ma_slope', timeframe: '1d', period: 120 }, right: 0 },
                  ],
                },
                { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -1.1 },
                { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 42 },
              ],
            },
            {
              all: [
                { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -2.0 },
                { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 30 },
              ],
            },
          ],
        },
        {
          any: [
            { op: 'gt', left: { fn: 'delta_rsi', timeframe: '1d', period: 14, deltaLag: 3 }, right: 0 },
            { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0.002 },
          ],
        },
      ],
    },
    exit: {
      mode: 'any',
      maxHoldBars: 14,
      takeProfitPct: 4.5,
      stopLossPct: 12.0,
      preventOverlappingEntries: true,
      rules: [
        { op: 'gte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: 0.15 },
      ],
    },
    positionSizing: { maxPositions: 3, maxWeightPerPosition: 0.33 },
  },
  ASHARE_DEFENSIVE_SAVINGS_B2: {
    name: 'A股方案B2：纯防守红利与现金牛慢波段版（适配长江电力/红利低波ETF·T=22织布机修复）',
    timeframe: '1d',
    hypothesis: '纯公用事业水电与一篮子红利低波ETF无周期崩盘风险但波动温和，放宽持仓上限至22日、微调止盈至3.8%/Z20>=0.10可消除超时磨损并实现95%置信区间全正。',
    competingExplanation: '若把此22天宽限误用于带强周期属性的个股，可能在破位初期延误撤离时机。',
    entry: {
      mode: 'all',
      rules: [
        {
          any: [
            {
              all: [
                {
                  any: [
                    { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 120 } },
                    { op: 'gt', left: { fn: 'ma_slope', timeframe: '1d', period: 120 }, right: 0 },
                  ],
                },
                { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -1.1 },
                { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 42 },
              ],
            },
            {
              all: [
                { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -2.0 },
                { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 30 },
              ],
            },
          ],
        },
        {
          any: [
            { op: 'gt', left: { fn: 'delta_rsi', timeframe: '1d', period: 14, deltaLag: 3 }, right: 0 },
            { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0.002 },
          ],
        },
      ],
    },
    exit: {
      mode: 'any',
      maxHoldBars: 22,
      takeProfitPct: 3.8,
      stopLossPct: 10.0,
      preventOverlappingEntries: true,
      rules: [
        { op: 'gte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: 0.10 },
      ],
    },
    positionSizing: { maxPositions: 3, maxWeightPerPosition: 0.33 },
  },
  ASHARE_BULL_ONLY_B3: {
    name: 'A股方案B3：纯水上顺势防守版（Close>MA120且斜率>0·极致压降回撤）',
    timeframe: '1d',
    hypothesis: '仅在价格站上MA120且MA120斜率向上时做回撤波段，彻底关闭水下抄底通道以压降最大回撤。',
    competingExplanation: '严格双均线条件会减少出手频率，单独跑单票时样本数偏少。',
    entry: {
      mode: 'all',
      rules: [
        { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 120 } },
        { op: 'gt', left: { fn: 'ma_slope', timeframe: '1d', period: 120 }, right: 0 },
        { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -1.1 },
        { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 42 },
        {
          any: [
            { op: 'gt', left: { fn: 'delta_rsi', timeframe: '1d', period: 14, deltaLag: 3 }, right: 0 },
            { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0.002 },
          ],
        },
      ],
    },
    exit: {
      mode: 'any',
      maxHoldBars: 22,
      takeProfitPct: 3.8,
      stopLossPct: 10.0,
      preventOverlappingEntries: true,
      rules: [
        { op: 'gte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: 0.10 },
      ],
    },
    positionSizing: { maxPositions: 3, maxWeightPerPosition: 0.33 },
  },
  GOLDEN_TRIANGLE_H4_MEMORY: {
    name: 'RD-Agent演化H4：跨日超卖记忆左转右 + 逼空延迟与ATR移动锁盈',
    timeframe: '1d',
    hypothesis: '解决H3同日超卖与收阳互斥导致的V反踏空痛点：允许前一日(lag=1)达通道A(Close>MA120且Z20<=-1.1)或通道B(Z20<=-2.0&RSI<=30)超卖门槛后，次日收阳右转(ret>0.2%)且尚未越过Z20<=-0.4时入场；出场叠加逼空延迟(Z20>=0.15且当日未大涨超+1.5%)与ATR吊灯移动止盈(+3.2%启动、回撤1.3×ATR锁盈)。',
    competingExplanation: '跨日记忆会提高出手频率，若遇到弱反弹后二次探底可能拉高部分品种的回撤，需严格限定水上多头 Close>MA120、Z20<=-0.4 上限与 14 日时间止损。',
    entry: {
      mode: 'all',
      rules: [
        { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -0.4 },
        {
          any: [
            {
              all: [
                { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 120 } },
                { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -1.1 },
              ],
            },
            {
              all: [
                { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 120 } },
                { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20, lag: 1 }, right: -1.1 },
                { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0.002 },
              ],
            },
            {
              all: [
                { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -2.0 },
                { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 30 },
              ],
            },
            {
              all: [
                { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20, lag: 1 }, right: -2.0 },
                { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14, lag: 1 }, right: 30 },
                { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0.002 },
              ],
            },
          ],
        },
        {
          any: [
            { op: 'gt', left: { fn: 'delta_rsi', timeframe: '1d', period: 14, deltaLag: 3 }, right: 0 },
            { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0.002 },
          ],
        },
      ],
    },
    exit: {
      mode: 'any',
      maxHoldBars: 14,
      takeProfitPct: 5.5,
      stopLossPct: 10.0,
      trailingActivatePct: 3.2,
      trailingAtrMult: 1.3,
      preventOverlappingEntries: true,
      rules: [
        {
          all: [
            { op: 'gte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: 0.15 },
            { op: 'lte', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0.015 },
          ],
        },
      ],
    },
    positionSizing: { maxPositions: 3, maxWeightPerPosition: 0.33 },
  },
  GOLDEN_TRIANGLE_H5_CLIMAX: {
    name: 'RD-Agent演化H5：恐慌放量极值弹簧 + 跨日记忆 + 高开限价保护 + 动态波动率加权',
    timeframe: '1d',
    hypothesis: '针对突发利好跳空V反（如11-23科技巨震）与高开闷杀双重痛点升级：1) 新增通道C“长牛底座(MA200向上/水上) + 恐慌放量极值(Z20<=-2.1 & RSI<=28 & VR5>=1.55)”，无需等次日收阳即可在血筹出清日捕获V反起点（2020-26样本外胜率82.9%）；2) 保留H4跨日记忆通道A/B；3) 新增次日开盘高开限价保护(maxEntryGapPct=2.2%)拒接突发高开派发盘；4) 启用ATR波动率反比×信号信念度动态仓位权重[18%~40%]。',
    competingExplanation: '极端系统性危机中若MA200尚未拐头向下，放量恐慌日可能仍有1~2日惯性下探，需靠动态降权与-9.5%硬止损控制单笔风险。',
    entry: {
      mode: 'all',
      rules: [
        { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -0.4 },
        {
          any: [
            // 通道 C：长牛底座 + 恐慌放量极值弹簧（无需等右转，专捕 11-20 血筹出清底部）
            {
              all: [
                {
                  any: [
                    { op: 'gt', left: { fn: 'ma_slope', timeframe: '1d', period: 200 }, right: 0 },
                    { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 200 } },
                  ],
                },
                { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -2.1 },
                { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 28 },
                { op: 'gte', left: { fn: 'vr', timeframe: '1d', period: 5 }, right: 1.55 },
              ],
            },
            // 通道 A/B：需满足右转确认的同日或跨日记忆超卖通道
            {
              all: [
                {
                  any: [
                    { op: 'gt', left: { fn: 'delta_rsi', timeframe: '1d', period: 14, deltaLag: 3 }, right: 0 },
                    { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0.002 },
                  ],
                },
                {
                  any: [
                    {
                      all: [
                        { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 120 } },
                        { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -1.1 },
                      ],
                    },
                    {
                      all: [
                        { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 120 } },
                        { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20, lag: 1 }, right: -1.1 },
                        { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0.002 },
                      ],
                    },
                    {
                      all: [
                        { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -2.0 },
                        { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: 30 },
                      ],
                    },
                    {
                      all: [
                        { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20, lag: 1 }, right: -2.0 },
                        { op: 'lte', left: { fn: 'rsi', timeframe: '1d', period: 14, lag: 1 }, right: 30 },
                        { op: 'gt', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0.002 },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    },
    exit: {
      mode: 'any',
      maxHoldBars: 14,
      takeProfitPct: 5.8,
      stopLossPct: 9.5,
      trailingActivatePct: 3.2,
      trailingAtrMult: 1.3,
      maxEntryGapPct: 2.2,
      preventOverlappingEntries: true,
      rules: [
        {
          all: [
            { op: 'gte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: 0.15 },
            { op: 'lte', left: { fn: 'ret', timeframe: '1d', period: 1 }, right: 0.015 },
          ],
        },
      ],
    },
    positionSizing: {
      maxPositions: 3,
      maxWeightPerPosition: 0.40,
      minWeightPerPosition: 0.18,
      targetAtrPct: 1.75,
      sizingMode: 'vol_conviction',
    },
  },
  RIGHT_SIDE_BREAKOUT_R1: {
    name: '右侧引擎R1：多头放量过前高 + ATR吊灯移动止盈（专攻高Beta科技/成长趋势）',
    timeframe: '1d',
    hypothesis: '半导体/科创/科技成长等高Beta趋势资产均值回归期望为负，改用纯右侧趋势突破：均线多头(Close>MA60且MA20>MA60且MA20斜率向上) + 放量创20日收盘新高(Close>HHV20_lag1 & VR5>=1.25) + 强势非极端超买(RSI 52~78)，以ATR吊灯移动止盈捕捉主升浪。',
    competingExplanation: '震荡市无主线行情时，放量突破容易遭遇假突破回踩导致小额止损磨损。',
    entry: {
      mode: 'all',
      rules: [
        { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'ma', timeframe: '1d', period: 60 } },
        { op: 'gt', left: { fn: 'ma', timeframe: '1d', period: 20 }, right: { fn: 'ma', timeframe: '1d', period: 60 } },
        { op: 'gt', left: { fn: 'ma_slope', timeframe: '1d', period: 20 }, right: 0 },
        { op: 'gt', left: { fn: 'close', timeframe: '1d' }, right: { fn: 'hhv', timeframe: '1d', period: 20, lag: 1 } },
        { op: 'gte', left: { fn: 'vr', timeframe: '1d', period: 5 }, right: 1.25 },
        { op: 'between', left: { fn: 'rsi', timeframe: '1d', period: 14 }, right: [52, 78] },
      ],
    },
    exit: {
      mode: 'any',
      maxHoldBars: 25,
      takeProfitPct: 18.0,
      stopLossPct: 7.5,
      trailingActivatePct: 4.0,
      trailingAtrMult: 1.8,
      preventOverlappingEntries: true,
      rules: [
        { op: 'lte', left: { fn: 'zscore', timeframe: '1d', period: 20 }, right: -0.5 },
      ],
    },
    positionSizing: { maxPositions: 3, maxWeightPerPosition: 0.33 },
  },
});

/**
 * 经 2020-2026 真实 K 线实证筛选通过的跨市场与 A 股慢波段优选池及分轨映射
 */
export const VERIFIED_QUANT_POOLS = Object.freeze({
  ashareSlowSwingPool: [
    '601088.SH', // 中国神华 (H4: 胜率77.4%, +52.0%, OOS +16.9%, 修正前复权负值失真后实证)
    '600795.SH', // 国电电力 (H4: 胜率66.7%, +61.2%, OOS +21.7%)
    '601288.SH', // 农业银行 (H4: 胜率82.8%, +52.5%, OOS +3.1%)
    '601988.SH', // 中国银行 (H3: 胜率85.0%, +49.1%, OOS +13.8%, 回撤7.0%)
    '600019.SH', // 宝钢股份 (H4: 胜率70.0%, +45.5%, 较H3 -24.6%彻底翻正)
    '601166.SH', // 兴业银行 (H3: 胜率72.7%, +37.9%, OOS +4.8%)
    '000333.SZ', // 美的集团 (H3: 胜率71.4%, +36.5%, OOS +3.9%)
    '600036.SH', // 招商银行 (H2: 胜率71.4%, +38.2%, OOS +5.7%, 回撤5.0%)
    '515180.SH', // 100红利ETF (H4: 30笔, +34.7%, 回撤8.9%)
    '515080.SH', // 中证红利ETF (H4: 32笔, +34.5%, 回撤7.9%)
    '600941.SH', // 中国移动 (H4: 胜率72.2%, +31.8%, OOS +3.4%, 回撤9.9%)
    '600028.SH', // 中国石化 (H4: 胜率75.9%, +30.7%, OOS +12.4%)
    '600039.SH', // 四川路桥 (严格绑定B1 T=14: 胜率85.7%, +27.0%, OOS +16.2%, 严禁放宽至22天)
    '000651.SZ', // 格力电器 (B1: 胜率75.0%, +25.4%, OOS +5.7%)
    '512890.SH', // 红利低波ETF (H4: 胜率78.1%, +19.4%, OOS +2.7%)
    '510300.SH', // 沪深300ETF (H3: 胜率66.7%, +17.9%, OOS +8.8%, 回撤5.9%)
    '518880.SH', // 华安黄金ETF (H4: 胜率77.3%, +16.1%, OOS +4.2%, 跨日记忆捕V反)
    '510500.SH', // 中证500ETF (H4: 胜率64.7%, +15.1%, OOS +8.9%)
    '601318.SH', // 中国平安 (H2: 胜率71.4%, +13.9%, OOS +8.1%)
    '600900.SH', // 长江电力 (B2: 胜率72.7%, +13.7%, 回撤2.9%, time_stop归零)
    '560530.SH', // 摩根中证A500ETF (B1: 胜率100%, +13.5%, OOS +4.0%)
    '159338.SZ', // 国泰中证A500ETF (B1: 胜率100%, +13.1%, OOS +3.7%)
    '600377.SH', // 宁沪高速 (B3: 胜率77.8%, +13.2%, OOS +7.1%)
    '601006.SH', // 大秦铁路 (B2: 胜率76.5%, +18.8%)
    '601899.SH', // 紫金矿业 (B2: 胜率93.3%, +77.0%)
  ],
  rightSideTrendPool: [
    '588000.SH', // 科创50ETF (R1右侧突破翻正救活: 胜率58.3%, +30.3%, OOS +23.0%, 回撤11.8%)
    '159915.SZ', // 创业板ETF (R1右侧突破翻正救活: +35.1%, OOS +27.2%, 回撤13.4%)
    '512480.SH', // 半导体ETF (R1右侧突破翻正救活: 胜率50.0%, +48.9%, OOS +31.2%, 高波动)
    '600887.SH', // 伊利股份 (R1右侧突破翻正救活: +40.9%, OOS +15.0%, 回撤15.3%)
    '600025.SH', // 华能水电 (R1: 胜率60.9%, +111.7%, OOS +11.0%, 回撤12.4%)
    '601857.SH', // 中国石油 (R1: +36.3%, OOS +45.1%)
    'TSLA.US',   // 特斯拉 (R1: 胜率50.0%, +201.0%, OOS +26.7%, 回撤15.3%)
    'META.US',   // Meta (R1: 胜率54.2%, +82.9%, OOS +7.9%, 回撤14.0%)
    'GOOGL.US',  // 谷歌 (R1: +37.2%, OOS +33.1%)
    'QQQM.US',   // 纳指100迷你ETF (R1: +19.0%, OOS +10.9%, 回撤14.6%)
    'VYM.US',    // 美股高股息ETF (R1: 胜率57.9%, +21.0%, OOS +8.1%, 回撤6.8%)
    'VIG.US',    // 美股红利增长ETF (R1: 胜率63.2%, +13.0%, OOS +5.3%, 回撤8.6%)
  ],
  crossMarketCoreEtfPool: [
    'QQQ.US',
    'QQQM.US',
    'VOO.US',
    'SPY.US',
    'RSP.US',
    'SCHD.US',
    'VIG.US',
    'VYM.US',
    'XLF.US',
    'XLP.US',
    'SMH.US',
    'IAU.US',
    'GLD.US',
    '560530.SH',
    '510300.SH',
    '510500.SH',
    '588000.SH',
    '159915.SZ',
    '518880.SH',
    '512890.SH',
    '515180.SH',
    '515080.SH',
  ],
  strategyTrackBySymbol: {
    // 1. 严格周期红利轨 B1（14天不涨即退潮，严禁拖到22天）
    '600039.SH': 'ASHARE_CYCLICAL_DIVIDEND_B1',
    '000651.SZ': 'ASHARE_CYCLICAL_DIVIDEND_B1',
    '560530.SH': 'ASHARE_CYCLICAL_DIVIDEND_B1',
    '159338.SZ': 'ASHARE_CYCLICAL_DIVIDEND_B1',
    // 2. 纯防守红利与现金牛慢波段轨 B2（22天织布机均值修复 + 3.8%止盈）
    '600900.SH': 'ASHARE_DEFENSIVE_SAVINGS_B2',
    '601006.SH': 'ASHARE_DEFENSIVE_SAVINGS_B2',
    '601899.SH': 'ASHARE_DEFENSIVE_SAVINGS_B2',
    '601225.SH': 'ASHARE_DEFENSIVE_SAVINGS_B2',
    '600519.SH': 'ASHARE_DEFENSIVE_SAVINGS_B2',
    // 3. 纯水上顺势防守轨 B3
    '600377.SH': 'ASHARE_BULL_ONLY_B3',
    // 4. 大盘顺势宽基与蓝筹轨 H2（纯水上顺势胜率最优）
    'SPY.US': 'GOLDEN_TRIANGLE_MA120_TREND',
    'RSP.US': 'GOLDEN_TRIANGLE_MA120_TREND',
    'XLF.US': 'GOLDEN_TRIANGLE_MA120_TREND',
    'XLE.US': 'GOLDEN_TRIANGLE_MA120_TREND',
    'XLU.US': 'GOLDEN_TRIANGLE_MA120_TREND',
    'CVX.US': 'GOLDEN_TRIANGLE_MA120_TREND',
    'AMZN.US': 'GOLDEN_TRIANGLE_MA120_TREND',
    'AAPL.US': 'GOLDEN_TRIANGLE_MA120_TREND',
    'MSFT.US': 'GOLDEN_TRIANGLE_MA120_TREND',
    'JPM.US': 'GOLDEN_TRIANGLE_MA120_TREND',
    '601318.SH': 'GOLDEN_TRIANGLE_MA120_TREND',
    '600036.SH': 'GOLDEN_TRIANGLE_MA120_TREND',
    '512010.SH': 'GOLDEN_TRIANGLE_MA120_TREND',
    // 5. 经典双模态左转右轨 H3（OOS 依然保持最优的银行/宽基/蓝筹）
    '601988.SH': 'GOLDEN_TRIANGLE_DUAL_REGIME',
    '601166.SH': 'GOLDEN_TRIANGLE_DUAL_REGIME',
    '000333.SZ': 'GOLDEN_TRIANGLE_DUAL_REGIME',
    '510300.SH': 'GOLDEN_TRIANGLE_DUAL_REGIME',
    '600674.SH': 'GOLDEN_TRIANGLE_DUAL_REGIME',
    'NVDA.US': 'GOLDEN_TRIANGLE_DUAL_REGIME',
    'KO.US': 'GOLDEN_TRIANGLE_DUAL_REGIME',
    'JNJ.US': 'GOLDEN_TRIANGLE_DUAL_REGIME',
    'XOM.US': 'GOLDEN_TRIANGLE_DUAL_REGIME',
    'XBI.US': 'GOLDEN_TRIANGLE_DUAL_REGIME',
    'XLK.US': 'GOLDEN_TRIANGLE_DUAL_REGIME',
    // 6. 升级版跨日记忆 + 逼空延迟 + ATR移动锁盈轨 H4
    '512890.SH': 'GOLDEN_TRIANGLE_H4_MEMORY',
    '515080.SH': 'GOLDEN_TRIANGLE_H4_MEMORY',
    '515180.SH': 'GOLDEN_TRIANGLE_H4_MEMORY',
    '601088.SH': 'GOLDEN_TRIANGLE_H4_MEMORY',
    '601288.SH': 'GOLDEN_TRIANGLE_H4_MEMORY',
    '600941.SH': 'GOLDEN_TRIANGLE_H4_MEMORY',
    '600795.SH': 'GOLDEN_TRIANGLE_H4_MEMORY',
    '600019.SH': 'GOLDEN_TRIANGLE_H4_MEMORY',
    'QQQ.US': 'GOLDEN_TRIANGLE_H4_MEMORY',
    'VOO.US': 'GOLDEN_TRIANGLE_H4_MEMORY',
    'XLP.US': 'GOLDEN_TRIANGLE_H4_MEMORY',
    'IWM.US': 'GOLDEN_TRIANGLE_H4_MEMORY',
    // 7. 最新演化 H5：长牛恐慌放量弹簧(VR5>=1.55) + 跨日记忆 + 次日高开限价保护(<=2.2%) + 动态波动率权重
    '518880.SH': 'GOLDEN_TRIANGLE_H5_CLIMAX',
    '510500.SH': 'GOLDEN_TRIANGLE_H5_CLIMAX',
    '600028.SH': 'GOLDEN_TRIANGLE_H5_CLIMAX',
    'GLD.US': 'GOLDEN_TRIANGLE_H5_CLIMAX',
    'IAU.US': 'GOLDEN_TRIANGLE_H5_CLIMAX',
    'SMH.US': 'GOLDEN_TRIANGLE_H5_CLIMAX',
    'SCHD.US': 'GOLDEN_TRIANGLE_H5_CLIMAX',
    'DIA.US': 'GOLDEN_TRIANGLE_H5_CLIMAX',
    'PG.US': 'GOLDEN_TRIANGLE_H5_CLIMAX',
    // 8. 纯右侧放量突破 + ATR吊灯移动止盈轨 R1（救活高Beta科技/科创/创业板与强趋势资产）
    '588000.SH': 'RIGHT_SIDE_BREAKOUT_R1',
    '159915.SZ': 'RIGHT_SIDE_BREAKOUT_R1',
    '512480.SH': 'RIGHT_SIDE_BREAKOUT_R1',
    '600887.SH': 'RIGHT_SIDE_BREAKOUT_R1',
    '600025.SH': 'RIGHT_SIDE_BREAKOUT_R1',
    '601857.SH': 'RIGHT_SIDE_BREAKOUT_R1',
    'TSLA.US': 'RIGHT_SIDE_BREAKOUT_R1',
    'META.US': 'RIGHT_SIDE_BREAKOUT_R1',
    'GOOGL.US': 'RIGHT_SIDE_BREAKOUT_R1',
    'QQQM.US': 'RIGHT_SIDE_BREAKOUT_R1',
    'VIG.US': 'RIGHT_SIDE_BREAKOUT_R1',
    'VYM.US': 'RIGHT_SIDE_BREAKOUT_R1',
  },
  falsifiedBlacklist: [
    '601012.SH', // 隆基绿能（单边下跌过气成长股，均值回归与右侧突破OOS均为负）
    '000858.SZ', // 五粮液（单边阴跌期，H4/R1样本外均为负）
    '601398.SH', // 工商银行（近两年样本外收益转弱/为负）
    '159928.SZ', // 消费ETF（单边阴跌期，均值回归与右侧突破均负期望）
    '512100.SH', // 中证1000ETF（小盘高波动，均值回归负期望且右侧回撤超20%）
    'TLT.US',    // 20年美债ETF（宏观利率趋势主导，H4/R1均深度负期望）
    '511010.SH', // 国债ETF（低波利率趋势，扣费后全轨负期望）
    '511130.SH', // 30年国债ETF（扣费后全轨负期望）
  ],
});

export function resolveOptimalStrategyForSymbol(rawSymbol) {
  let clean = String(rawSymbol || '').trim().toUpperCase();
  try {
    clean = normalizeSymbol(clean);
  } catch {
    // keep raw cleaned symbol if non-standard
  }
  const presetKey =
    VERIFIED_QUANT_POOLS.strategyTrackBySymbol[clean] || 'GOLDEN_TRIANGLE_DUAL_REGIME';
  return {
    symbol: clean,
    presetKey,
    strategyDef: PRESET_STRATEGIES[presetKey] || PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME,
    isFalsified: VERIFIED_QUANT_POOLS.falsifiedBlacklist.includes(clean),
  };
}
