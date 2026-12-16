import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  computeDynamicPositionWeight,
  createMarketDesk,
  diagnoseBacktestWeakness,
  indicators,
  PRESET_STRATEGIES,
  proposeNextStrategyHypothesis,
  resolveOptimalStrategyForSymbol,
  runDeterministicCommitteeDebate,
  runEventStudyOnSymbolBars,
  runGoldenTriangleCommittee,
  runRdAgentEvolutionLoop,
  runSelfEvolvingQuantPipeline,
} from '../app/market/index.mjs';
import {
  buildQuantHubState,
  compactUniverseItem,
  evaluateSymbolAcrossTracks,
  normalizeInputSymbol,
  QUANT_HUB_SCHEMA_CONTRACT,
  syncHtmlSnapshot,
} from '../scripts/sync-quant-hub.mjs';

/**
 * 构造包含“空头阴跌陷阱 + 多头趋势浅回撤反弹”的合成 K 线：
 * - 无大势过滤且窄止损(-3.5%)的基线 v0 会在空头阶段和反弹前夜频繁止损失败；
 * - 具备 MA120 多头门禁 + 双模态左转右 + 宽安全垫的 H3 策略能过滤阴跌并在样本外稳定获利且满足 OOS >= 30 笔。
 */
function buildRegimeEvolutionBars(symbol, totalDays = 500, seedOffset = 0) {
  const bars = [];
  let price = 100;
  const startMs = new Date('2024-01-01T00:00:00Z').getTime();

  for (let i = 0; i < totalDays; i += 1) {
    const dt = new Date(startMs + i * 86400000).toISOString().slice(0, 10);
    const prev = price;
    let open = prev;
    let close = prev;

    if (i < 125) {
      // 温和上升建构 MA120 基座
      open = prev * 1.0005;
      close = prev * 1.0008;
    } else {
      // 25日周期：确保前一次回调完全移出 20 日布林窗口，使每次回调时 18/20 根K线在高位平台，Z20 稳定约 -2.8
      const cycle = (i + seedOffset) % 25;
      if (cycle < 21) {
        open = prev * 1.0002;
        close = prev * 1.0005;
      } else if (cycle === 21) {
        // 急跌 -5.0%
        open = prev * 0.995;
        close = prev * 0.95;
      } else if (cycle === 22) {
        // 左转右信号日：微幅收阳 ret(1) > 0，此时窗口前18根在100附近、仅2根在95附近，Z20 ≈ -2.8 <= -1.4
        open = prev * 0.998;
        close = prev * 1.002;
      } else if (cycle === 23) {
        // 入场日：开盘买入后当日下探 -4.0%（打穿 v0 的 -3.5% 窄止损，不触发 H3 的 -10% 宽止损）
        open = prev * 1.0;
        close = prev * 0.96;
      } else {
        // v0 在今日早盘低开 (0.99) 止损割肉亏 ~4.9%；而 H3 持有并在今日强力收复失地回到平台上方 (Z20 >= 0.3)
        open = prev * 0.99;
        close = prev * 1.102;
      }
    }

    price = Number(close.toFixed(4));
    bars.push({
      symbol,
      timeframe: '1d',
      event_time: `${dt}T15:00:00+08:00`,
      available_time: `${dt}T15:00:00+08:00`,
      open: Number(open.toFixed(4)),
      high: Number((Math.max(open, close) * 1.008).toFixed(4)),
      low: Number((Math.min(open, close) * 0.992).toFixed(4)),
      close: price,
      volume: 200000,
      amount: 200000 * price,
      adj_type: 'qfq',
      suspended: 0,
    });
  }
  return bars;
}

test('RD-Agent 诊断器与假设合成器：纯 JSON 安全校验，自动识别窄止损洗盘、大势盲区与样本外不足', () => {
  const mockFailedReport = {
    oosPassed: false,
    outOfSampleTrades: 18,
    eventStudy: {
      full: {
        totalEvents: 50,
        avgLossNetPct: -4.18,
        exitReasons: { stop_loss: 20, time_stop: 18, rule_matched: 8, take_profit: 4 },
      },
      outOfSample: {
        winRateNetPct: 44.0,
      },
    },
    portfolioSummary: {
      full: { cumulativeNetReturnPct: -14.08, maxDrawdownPct: 23.61 },
      outOfSample: { cumulativeNetReturnPct: -19.19 },
    },
  };

  const diag = diagnoseBacktestWeakness(mockFailedReport, PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING);
  const codes = diag.bottlenecks.map((b) => b.code);
  assert.ok(codes.includes('regime_blindness'));
  assert.ok(codes.includes('stop_loss_whipsaw'));
  assert.ok(codes.includes('insufficient_oos_trades'));
  assert.ok(codes.includes('time_stop_stagnation'));

  const h1 = proposeNextStrategyHypothesis(PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING, diag, 1);
  assert.match(h1.name, /H1/);
  assert.equal(h1.exit.stopLossPct, 8.0);

  const h2 = proposeNextStrategyHypothesis(h1, diag, 2);
  assert.match(h2.name, /H2/);

  const h3 = proposeNextStrategyHypothesis(h2, diag, 3);
  assert.match(h3.name, /H3/);
  assert.equal(h3.exit.maxHoldBars, 14);
});

test('RD-Agent 四轮自主演化闭环：从窄止损亏损基线 v0 自主演化至 H3 过关并沉淀研究卡与实证教训', () => {
  const barsBySymbol = {
    'QQQ.US': buildRegimeEvolutionBars('QQQ.US', 500, 0),
    'QQQM.US': buildRegimeEvolutionBars('QQQM.US', 500, 4),
    '560530.SH': buildRegimeEvolutionBars('560530.SH', 500, 8),
    '510300.SH': buildRegimeEvolutionBars('510300.SH', 500, 12),
    'IAU.US': buildRegimeEvolutionBars('IAU.US', 500, 16),
    '518880.SH': buildRegimeEvolutionBars('518880.SH', 500, 20),
  };

  const desk = createMarketDesk();
  const loopRes = runRdAgentEvolutionLoop({
    strategyService: desk.strategyService,
    learningService: desk.learningService,
    researchService: desk.researchService,
    barsBySymbol,
    baseStrategyDef: PRESET_STRATEGIES.GOLDEN_TRIANGLE_SWING,
    maxRounds: 3,
    autoPromoteWinner: true,
    recordLesson: true,
    origin: 'market-auto',
    nowIso: '2026-11-15T12:00:00Z',
  });

  // 1. 4 轮完整存证（Round 0 基线 + Round 1..3 演化），绝不隐瞒失败轮次
  assert.equal(loopRes.roundsRun, 4);
  const allSavedBacktests = desk.strategyService.listBacktests('owner-chat');
  assert.equal(allSavedBacktests.length, 4);

  // 2. 基线 v0 被窄止损洗盘未通过，演化后优胜者正式通过 oosPassed 门禁并晋级 live
  assert.equal(loopRes.baseline.oosPassed, false);
  assert.equal(loopRes.bestCandidate.oosPassed, true);
  assert.ok(loopRes.bestCandidate.outOfSampleTrades >= 30);
  assert.ok(loopRes.bestCandidate.portfolioOosNetPct > 0);
  assert.equal(loopRes.promotionResult?.promoted, true);
  assert.equal(loopRes.promotionResult?.status, 'live');

  // 3. 自动沉淀为实证经验教训与研究卡
  assert.equal(loopRes.lessonResult?.added, true);
  assert.ok(loopRes.researchCardResult?.id);
});

test('TradingAgents 黄金三角投委会：支持 Zero-API 确定性辩论、杠杆 ETF 硬否决与 DeepSeek API 双模驱动', async () => {
  const desk = createMarketDesk();
  const qqqmBars = buildRegimeEvolutionBars('QQQM.US', 200, 0);

  // 1. Zero-API 确定性模式 + 自动写入 ResearchService 研究卡
  const zeroApiRes = await runGoldenTriangleCommittee({
    symbol: 'QQQM.US',
    bars: qqqmBars,
    researchService: desk.researchService,
    persistCard: true,
    nowIso: '2026-11-15T20:00:00Z',
  });
  assert.equal(zeroApiRes.engineMode, 'deterministic_quant_v1');
  assert.ok(zeroApiRes.agents.regimeAgent);
  assert.ok(zeroApiRes.agents.quantAgent);
  assert.ok(zeroApiRes.agents.riskAgent);
  assert.ok(zeroApiRes.researchCard?.id);

  // 2. 杠杆/反向 ETF（如 SNXX.US / SOXS.US）触发风控官硬否决
  const leveragedRes = await runGoldenTriangleCommittee({
    symbol: 'SNXX.US',
    bars: qqqmBars,
  });
  assert.equal(leveragedRes.action, 'EXCLUDE_LEVERAGED_TICKER');
  assert.equal(leveragedRes.agents.riskAgent.hasVeto, true);

  // 3. DeepSeek API 模式（注入 mock fetch 验证 OpenAI 兼容 JSON 协议与门禁不越权）
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    json: async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              bullArgument: 'MA120 趋势向上且回调动能衰竭',
              bearArgument: '需防范短期美债收益率扰动',
              pmVerdict: '服从 H3 规则门禁，按计划执行',
            }),
          },
        },
      ],
    }),
  });

  const deepseekRes = await runGoldenTriangleCommittee({
    symbol: 'QQQM.US',
    bars: qqqmBars,
    enableDeepSeek: true,
    deepseekApiKey: 'sk-test-deepseek-only',
    deepseekModel: 'deepseek-chat',
    fetchImpl: mockFetch,
  });
  assert.equal(deepseekRes.engineMode, 'deepseek_deepseek-chat_plus_quant_gate');
  assert.equal(deepseekRes.deepseekCommentary?.provider, 'deepseek');
  assert.match(deepseekRes.deepseekCommentary?.bullArgument, /MA120/);
});

test('回归测试：修复百分比止损价负值 Bug、deepseek-reasoner 协议兼容、asOfTimeIso 防未来泄漏与熊市浅抄底否决优先级', async () => {
  // 构造 150 根下跌趋势 K 线（使最后收盘价位于 MA120 下方，且 Z20 处于 -1.5 左右浅超卖、未拐头）
  const bearBars = [];
  let p = 750;
  const startMs = new Date('2026-01-01T00:00:00Z').getTime();
  for (let i = 0; i < 150; i += 1) {
    const dt = new Date(startMs + i * 86400000).toISOString().slice(0, 10);
    if (i < 128) {
      p = 740 - i * 0.25;
    } else if (i < 145) {
      // 在 696 附近上下波动 ±12，使 20 日标准差约 11，均线低于 MA120 (~720)
      p = i % 2 === 0 ? 708 : 686;
    } else if (i < 148) {
      p = 684;
    } else if (i === 148) {
      // 第 148 根（2026-05-29）：收盘跌至 679.89，位于 MA120 下方，Z20 ≈ -1.5 浅超卖且 ΔRSI_3 < 0
      p = 679.89;
    } else {
      // 第 149 根（2026-05-30，未来 K 线）：暴涨至 999.99，用于测试 asOfTimeIso 截断
      p = 999.99;
    }
    bearBars.push({
      symbol: 'QQQ.US',
      timeframe: '1d',
      event_time: `${dt}T16:00:00-05:00`,
      available_time: `${dt}T16:20:00-05:00`,
      open: p,
      high: Number((p * 1.005).toFixed(4)),
      low: Number((p * 0.995).toFixed(4)),
      close: p,
      volume: 100000,
      amount: 100000 * p,
      adj_type: 'qfq',
      suspended: 0,
    });
  }

  const cutoffIso = bearBars[148].available_time;
  const res = await runGoldenTriangleCommittee({
    symbol: 'QQQ.US',
    bars: bearBars,
    strategyDef: PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME,
    asOfTimeIso: cutoffIso,
  });

  // 1. 验证 asOfTimeIso 截断生效：绝不泄漏第 149 根的 999.99 未来价格
  assert.equal(res.snapshot.close, 679.89);

  // 2. 验证百分比换算修复：takeProfitPct=4.5 -> 710.485，stopLossPct=10.0 -> 611.901（绝不为负数 -6119.01）
  assert.equal(res.pmDecision.takeProfitPrice, 710.485);
  assert.equal(res.pmDecision.stopPrice, 611.901);
  assert.match(res.agents.riskAgent.stopLossRule, /-10\.0%/);

  // 3. 验证熊市浅抄底硬风控否决（AVOID_BEAR_SHALLOW_DIP）优先级高于 WAIT_RIGHT_TURN
  assert.equal(res.snapshot.regime, 'SUB_MA120_BEAR_OR_CHOP');
  assert.ok(res.snapshot.z20 <= -1.1 && res.snapshot.z20 > -2.0);
  assert.equal(res.action, 'AVOID_BEAR_SHALLOW_DIP');
  assert.equal(res.targetDirection, 'bearish');

  // 4. 验证 deepseek-reasoner (R1) 协议兼容：不传 temperature 与 response_format，支持提取 reasoning_content 与包裹在文本中的 JSON
  let capturedBody = null;
  const reasonerMockFetch = async (_url, options) => {
    capturedBody = JSON.parse(options.body);
    return {
      ok: true,
      status: 200,
      json: async () => ({
        choices: [
          {
            message: {
              reasoning_content: '先核查 MA120 水位与 Z20 阈值，确认处于水下浅跌禁区。',
              content: '下面是总结结果：\n```json\n{"bullArgument":"超跌但无趋势保护","bearArgument":"水下浅跌易接飞刀","pmVerdict":"严格执行 AVOID_BEAR_SHALLOW_DIP"}\n```',
            },
          },
        ],
      }),
    };
  };

  const reasonerRes = await runGoldenTriangleCommittee({
    symbol: 'QQQ.US',
    bars: bearBars,
    strategyDef: PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME,
    asOfTimeIso: cutoffIso,
    enableDeepSeek: true,
    deepseekApiKey: 'sk-test-reasoner',
    deepseekModel: 'deepseek-reasoner',
    fetchImpl: reasonerMockFetch,
  });

  assert.equal(capturedBody.model, 'deepseek-reasoner');
  assert.equal(capturedBody.temperature, undefined);
  assert.equal(capturedBody.response_format, undefined);
  assert.equal(reasonerRes.deepseekCommentary?.pmVerdict, '严格执行 AVOID_BEAR_SHALLOW_DIP');
  assert.match(reasonerRes.deepseekCommentary?.reasoningContent, /MA120/);
});

test('分品种最优轨道映射与 RD-Agent + TradingAgents 一体化闭环流水线（无需外部宿主即可完成策略自我迭代+Agent开会）', async () => {
  // 1. 验证四川路桥(600039.SH -> B1 T=14)、长江电力(600900.SH -> B2 T=22)、VOO(H2)、隆基绿能(淘汰池)自动分轨
  const luqiao = resolveOptimalStrategyForSymbol('600039.SH');
  assert.equal(luqiao.presetKey, 'ASHARE_CYCLICAL_DIVIDEND_B1');
  assert.equal(luqiao.strategyDef.exit.maxHoldBars, 14);
  assert.equal(luqiao.strategyDef.exit.stopLossPct, 12.0);

  const cy = resolveOptimalStrategyForSymbol('600900.SH');
  assert.equal(cy.presetKey, 'ASHARE_DEFENSIVE_SAVINGS_B2');
  assert.equal(cy.strategyDef.exit.maxHoldBars, 22);
  assert.equal(cy.strategyDef.exit.takeProfitPct, 3.8);

  const longi = resolveOptimalStrategyForSymbol('601012.SH');
  assert.equal(longi.isFalsified, true);

  // 2. 验证 RD-Agent 策略自我进化 -> TradingAgents 投委会开会 一体化闭环 + API 路由
  const desk = createMarketDesk();
  // 提供足够的完整样本外交易周期，独立现金起步和期末留仓后仍应满足门禁。
  const barsBySymbol = {
    '600039.SH': buildRegimeEvolutionBars('600039.SH', 600, 0),
    '600900.SH': buildRegimeEvolutionBars('600900.SH', 600, 4),
    '512890.SH': buildRegimeEvolutionBars('512890.SH', 600, 8),
    '510300.SH': buildRegimeEvolutionBars('510300.SH', 600, 12),
    '560530.SH': buildRegimeEvolutionBars('560530.SH', 600, 16),
    '601012.SH': buildRegimeEvolutionBars('601012.SH', 600, 20),
  };

  const pipelineRes = await desk.routes['POST /api/market/quant-pipeline']({
    barsBySymbol,
    maxRounds: 3,
    persistCards: true,
    nowIso: '2026-11-16T15:00:00Z',
  });

  assert.equal(pipelineRes.ok, true);
  assert.equal(pipelineRes.evolutionSummary.winnerOosPassed, true);
  assert.equal(pipelineRes.committeeMeetings.length, 6);

  // 验证 601012.SH 被风控官自动拦截为 EXCLUDE_FALSIFIED_TICKER
  const longiMeeting = pipelineRes.committeeMeetings.find((m) => m.symbol === '601012.SH');
  assert.equal(longiMeeting.action, 'EXCLUDE_FALSIFIED_TICKER');

  // 验证 600039.SH 绑定 B1 (T=14)，600900.SH 绑定 B2 (T=22)
  const luqiaoMeeting = pipelineRes.committeeMeetings.find((m) => m.symbol === '600039.SH');
  assert.equal(luqiaoMeeting.pmDecision.maxHoldBars, 14);
  const cyMeeting = pipelineRes.committeeMeetings.find((m) => m.symbol === '600900.SH');
  assert.equal(cyMeeting.pmDecision.maxHoldBars, 22);
});

test('QuantHub 可扩展架构与面板路由：测试 pools/committee/evolution 路由、状态生成、多轨自动寻宝及 HTML 快照标记同步', async () => {
  const desk = createMarketDesk();
  const sampleBars = buildRegimeEvolutionBars('600519.SH', 300, 0);
  desk.client.saveBars(sampleBars, '2026-11-16T08:00:00Z');

  // 1. 测试新增 routes.mjs 接口
  const poolsRes = desk.routes['GET /api/market/pools']();
  assert.equal(poolsRes.ok, true);
  assert.ok(poolsRes.pools.ashareSlowSwingPool.includes('600039.SH'));

  const committeeRes = await desk.routes['POST /api/market/committee']({
    symbol: '600519.SH',
    bars: sampleBars,
    persistCard: true,
    nowIso: '2026-11-16T08:00:00Z',
  });
  assert.equal(committeeRes.ok, true);
  assert.ok(committeeRes.debate.researchCard?.id);

  // 2. 测试代码规范化、多轨寻宝评估与状态构建/HTML快照更新
  assert.equal(normalizeInputSymbol('600519'), '600519.SH');
  assert.equal(normalizeInputSymbol('000333'), '000333.SZ');
  assert.equal(normalizeInputSymbol('nvda'), 'NVDA.US');

  const evalTrack = evaluateSymbolAcrossTracks('600519.SH', sampleBars);
  assert.equal(evalTrack.allTracks.length, 8);
  assert.ok(evalTrack.bestTrack);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'quanthub-test-'));
  const tmpStatePath = path.join(tmpDir, 'quant_hub_state.json');
  const tmpHtmlPath = path.join(tmpDir, 'quant_command_center.html');
  fs.writeFileSync(
    tmpHtmlPath,
    'const INITIAL_COMPACT_UNIVERSE = /* QUANTHUB_SNAPSHOT_START */[]/* QUANTHUB_SNAPSHOT_END */;',
    'utf8'
  );

  const statePayload = await buildQuantHubState(desk, {
    statePath: tmpStatePath,
    customWatchlist: ['600519.SH'],
    customTrackOverrides: { '600519.SH': 'ASHARE_DEFENSIVE_SAVINGS_B2' },
  });
  assert.equal(statePayload.totalSymbols, 1);
  assert.equal(statePayload.universeItems[0].routedTrack, 'ASHARE_DEFENSIVE_SAVINGS_B2');

  const compact = compactUniverseItem(statePayload.universeItems[0]);
  assert.equal(compact.s, '600519.SH');
  assert.equal(compact.mh, 22);

  const updated = syncHtmlSnapshot(statePayload, [tmpHtmlPath]);
  assert.equal(updated, 1);
  const nextHtml = fs.readFileSync(tmpHtmlPath, 'utf8');
  assert.match(nextHtml, /600519\.SH/);
  assert.ok(QUANT_HUB_SCHEMA_CONTRACT.browserPluginSdk.length >= 4);

  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('Bug修复回归：水下 Z20<=-2.0 但 RSI14>30 时风控否决项与动作一致、以及超卖已拐头但受限于大势/RSI时的信号官描述', () => {
  // 1. 水下 Z20 = -2.08 (<= -2.0) 但 RSI14 = 33.7 (> 30) 时，未达 BEAR_EXTREME_CAPITULATION，
  //    投委会动作是 AVOID_BEAR_SHALLOW_DIP，风控官 vetoes 必须同步包含 VETO_BEAR_SHALLOW_DIP
  const debateUnderwaterRsiHigh = runDeterministicCommitteeDebate({
    symbol: '518880.SH',
    market: 'SH',
    close: 7.852,
    z20: -2.078,
    rsi14: 33.7,
    deltaRsi3: 1.5,
    ret1dPct: 0.4,
    ma20: 8.207,
    ma60: 8.45,
    ma120: 8.721,
    aboveMa120: false,
    ma120Rising: false,
    turnUpConfirmed: true,
    regime: 'SUB_MA120_BEAR_OR_CHOP',
    entryMatched: false,
    exitMatched: false,
  });
  assert.equal(debateUnderwaterRsiHigh.action, 'AVOID_BEAR_SHALLOW_DIP');
  assert.equal(debateUnderwaterRsiHigh.agents.riskAgent.hasVeto, true);
  assert.ok(
    debateUnderwaterRsiHigh.agents.riskAgent.vetoes.some((v) => v.includes('VETO_BEAR_SHALLOW_DIP')),
    '水下 Z20<=-2.0 但 RSI14>30 时应明确触发 VETO_BEAR_SHALLOW_DIP 否决说明'
  );
  // 2. 同时验证 LeftToRightQuant 在 Z20<=-1.1 且已右转但受大势拦截时，不应误报“处于波段中间区”
  assert.ok(
    !debateUnderwaterRsiHigh.agents.quantAgent.summary.includes('波段中间区'),
    'Z20=-2.078 且已右转时绝不应误报为波段中间区'
  );
  assert.match(debateUnderwaterRsiHigh.agents.quantAgent.summary, /已处超卖区.*出现右转拐头/);

  // 3. 验证 resolveOptimalStrategyForSymbol 对裸代码（'600039' / '600900' / '601012'）也能正确匹配专属轨道与淘汰池
  assert.equal(resolveOptimalStrategyForSymbol('600039').presetKey, 'ASHARE_CYCLICAL_DIVIDEND_B1');
  assert.equal(resolveOptimalStrategyForSymbol('600900').presetKey, 'ASHARE_DEFENSIVE_SAVINGS_B2');
  assert.equal(resolveOptimalStrategyForSymbol('601012').isFalsified, true);
});

test('策略引擎升级回归：H4 跨日记忆捕 V 反、R1 右侧放量突破、ATR 移动止盈与前复权负值价格清洗', async () => {
  // 1. 验证 R1 救活高Beta科技资产分轨映射 + RD-Agent Round 4/5 演进
  const star50 = resolveOptimalStrategyForSymbol('588000.SH');
  assert.equal(star50.presetKey, 'RIGHT_SIDE_BREAKOUT_R1');
  assert.equal(star50.isFalsified, false);

  const gold = resolveOptimalStrategyForSymbol('518880.SH');
  assert.equal(gold.presetKey, 'GOLDEN_TRIANGLE_H5_CLIMAX');

  const h4Prop = proposeNextStrategyHypothesis(
    PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME,
    { bottlenecks: [{ code: 'v_bounce_lag_miss' }] },
    4
  );
  assert.match(h4Prop.name, /H4/);
  assert.equal(h4Prop.exit.trailingActivatePct, 3.2);
  assert.equal(h4Prop.exit.trailingAtrMult, 1.3);

  const r1Prop = proposeNextStrategyHypothesis(
    PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME,
    { bottlenecks: [{ code: 'trend_asset_mean_reversion_mismatch' }] },
    4
  );
  assert.match(r1Prop.name, /R1/);
  assert.equal(r1Prop.exit.trailingActivatePct, 4.0);

  // 2. 构造 V 反日场景：前一日急跌至 Z20 <= -1.1，今日收阳弹回 Z20 ≈ -0.7（H3 踏空，H4 跨日记忆成功捕获 BUY_SWING_DIP）
  const vBars = [];
  const startMs = new Date('2025-01-01T00:00:00Z').getTime();
  for (let i = 0; i < 150; i += 1) {
    const dt = new Date(startMs + i * 86400000).toISOString().slice(0, 10);
    let close = 100 + i * 0.15;
    if (i >= 130 && i < 148) close = 122 + (i % 2 === 0 ? 0.4 : -0.4);
    if (i === 148) close = 119.5; // 前日急跌，Z20 约 -2.8 <= -1.1
    if (i === 149) close = 121.45; // 今日收阳 V 反 (+1.63%)，Z20 回弹至约 -0.7 (高于 H3 的 -1.1 导致 H3 踏空，但满足 H4 跨日记忆且 <= -0.4)
    vBars.push({
      symbol: '518880.SH',
      timeframe: '1d',
      event_time: `${dt}T15:00:00+08:00`,
      available_time: `${dt}T15:00:00+08:00`,
      open: Number((close * 0.998).toFixed(4)),
      high: Number((close * 1.005).toFixed(4)),
      low: Number((close * 0.995).toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: 100000,
      amount: 100000 * close,
      adj_type: 'qfq',
      suspended: 0,
    });
  }

  const h3Miss = await runGoldenTriangleCommittee({
    symbol: '518880.SH',
    bars: vBars,
    strategyDef: PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME,
  });
  const h4Catch = await runGoldenTriangleCommittee({
    symbol: '518880.SH',
    bars: vBars,
    strategyDef: PRESET_STRATEGIES.GOLDEN_TRIANGLE_H4_MEMORY,
  });
  assert.notEqual(h3Miss.action, 'BUY_SWING_DIP');
  assert.equal(h4Catch.action, 'BUY_SWING_DIP');
  assert.equal(h4Catch.snapshot.lagMemoryTriggered, true);

  // 3. 构造 R1 右侧放量过前高 + 后续主升浪回撤触发 ATR 吊灯移动止盈 (trailing_stop)
  const r1Bars = [];
  for (let i = 0; i < 140; i += 1) {
    const dt = new Date(startMs + i * 86400000).toISOString().slice(0, 10);
    let close = 10 + i * 0.05;
    let vol = 100000;
    if (i >= 100 && i < 120) {
      close = 15.0 + (i % 3) * 0.1; // 平台整理，20日前高约 15.2
    } else if (i === 120) {
      close = 15.55; // 放量突破 20 日前高！
      vol = 260000;
    } else if (i === 121) {
      close = 15.8; // 次日开盘入场并上涨
    } else if (i >= 122 && i <= 125) {
      close = 15.8 + (i - 121) * 0.45; // 主升浪最高涨至 17.6 (+11%，远超 +4% 启动线)
    } else if (i === 126) {
      close = 16.4; // 自高点回撤超过 1.8*ATR，触发 trailing_stop
    } else if (i > 126) {
      close = 16.3;
    }
    const open = i === 121 ? 15.6 : Number((close * 0.996).toFixed(4));
    r1Bars.push({
      symbol: '588000.SH',
      timeframe: '1d',
      event_time: `${dt}T15:00:00+08:00`,
      available_time: `${dt}T15:00:00+08:00`,
      open,
      high: Number((Math.max(open, close) * 1.006).toFixed(4)),
      low: Number((Math.min(open, close) * 0.994).toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: vol,
      amount: vol * close,
      adj_type: 'qfq',
      suspended: 0,
    });
  }

  // 在突破当日 (i=120) 开投委会应输出 BUY_BREAKOUT
  const r1BreakoutMeeting = await runGoldenTriangleCommittee({
    symbol: '588000.SH',
    bars: r1Bars.slice(0, 121),
    strategyDef: PRESET_STRATEGIES.RIGHT_SIDE_BREAKOUT_R1,
  });
  assert.equal(r1BreakoutMeeting.action, 'BUY_BREAKOUT');
  assert.equal(r1BreakoutMeeting.snapshot.isBreakoutStrategy, true);

  // 全程跑 R1 事件回测，确认触发了 trailing_stop 移动止盈退出
  const r1Study = runEventStudyOnSymbolBars(PRESET_STRATEGIES.RIGHT_SIDE_BREAKOUT_R1, {
    '588000.SH': r1Bars,
  });
  assert.ok(r1Study.totalEvents >= 1, 'R1 至少触发 1 笔右侧突破交易');
  assert.ok(
    Number(r1Study.exitReasons.trailing_stop || 0) >= 1,
    `R1 主升浪回撤应触发 trailing_stop，实际 exitReasons=${JSON.stringify(r1Study.exitReasons)}`
  );

  // 4. 验证前复权负值/极小值清洗防失真保护（模拟东财高分红股早年加法前复权出现负价）
  const qfqCorruptedBars = vBars.map((b, idx) =>
    idx < 20
      ? { ...b, symbol: '601088.SH', open: -1.2, high: -1.0, low: -1.5, close: -1.1 }
      : { ...b, symbol: '601088.SH' }
  );
  const cleanStudy = runEventStudyOnSymbolBars(PRESET_STRATEGIES.GOLDEN_TRIANGLE_H4_MEMORY, {
    '601088.SH': qfqCorruptedBars,
  });
  for (const ev of cleanStudy.events) {
    assert.ok(ev.entryQuotePrice > 0, '清洗后入场价必须严格为正');
    assert.ok(Math.abs(ev.netReturnPct) < 100, '绝不应因负值前复权产生异常暴涨失真收益');
  }
});

test('H5 恐慌放量弹簧、微观结构新因子 (IBS/body_ret/gap_ret/atr_pct)、高开限价保护与动态波动率配重测试', async () => {
  // 1. 验证新指标函数计算准确性
  assert.equal(indicators.ibs({ open: 100, high: 110, low: 90, close: 92 }), 0.1);
  assert.equal(indicators.bodyRet({ open: 100, high: 105, low: 95, close: 98 }), -0.02);
  assert.equal(
    indicators.gapRet([
      { close: 100 },
      { open: 105, close: 103 },
    ]),
    0.05
  );

  // 2. 验证动态波动率×信念度仓位权重：低波资产权重显著高于高 Beta 高波资产
  const lowVolWeight = computeDynamicPositionWeight({ atrPctVal: 0.95, z20Val: -2.2, vr5Val: 1.6 });
  const highVolWeight = computeDynamicPositionWeight({ atrPctVal: 4.5, z20Val: -1.3, vr5Val: 1.1 });
  assert.ok(lowVolWeight.weightPct >= 36, `低波高信念应上浮仓位: ${lowVolWeight.weightPct}%`);
  assert.ok(highVolWeight.weightPct <= 22, `高波资产应自动降权防回撤: ${highVolWeight.weightPct}%`);
  assert.ok(lowVolWeight.convictionScore > highVolWeight.convictionScore);

  // 3. 构造长牛底座下恐慌放量极值日（模拟 11-20 SMH/QQQ 血筹出清）+ 测试 maxEntryGapPct 高开限价保护
  const climaxBars = [];
  const startMs = new Date('2025-01-01T00:00:00Z').getTime();
  for (let i = 0; i < 230; i += 1) {
    const dt = new Date(startMs + i * 86400000).toISOString().slice(0, 10);
    let close = 100 + i * 0.25; // 长牛底座确保 MA200 持续向上
    let open = close * 0.998;
    let vol = 100000;
    if (i >= 210 && i < 226) {
      close = 155 + (i % 2 === 0 ? 0.5 : -0.5);
      open = close;
    } else if (i === 226) {
      close = 152.0;
      open = 154.0;
    } else if (i === 227) {
      // 恐慌放量暴跌日：当日收阴，但 Z20 <= -2.1, RSI <= 28, VR5 >= 1.55！
      open = 151.0;
      close = 144.0;
      vol = 260000;
    } else if (i === 228) {
      // 次日温和开盘 (+1.0% <= 2.2% 限价上限) 并强力反弹
      open = 145.4;
      close = 154.5; // 超过 H5 的 5.8% 止盈门槛，下一根开盘有真实退出。
    } else if (i === 229) {
      open = 154.0;
      close = 155.0;
    }
    climaxBars.push({
      symbol: 'SMH.US',
      timeframe: '1d',
      event_time: `${dt}T16:00:00-05:00`,
      available_time: `${dt}T16:00:00-05:00`,
      open: Number(open.toFixed(4)),
      high: Number((Math.max(open, close) * 1.004).toFixed(4)),
      low: Number((Math.min(open, close) * 0.996).toFixed(4)),
      close: Number(close.toFixed(4)),
      volume: vol,
      amount: vol * close,
      adj_type: 'qfq',
      suspended: 0,
    });
  }

  // 在 i=227 收盘（当日为大阴线，未右转），H4 等待右转不触发，H5 触发通道 C 恐慌放量弹簧 BUY_SWING_DIP！
  const h4AtClimax = await runGoldenTriangleCommittee({
    symbol: 'SMH.US',
    bars: climaxBars.slice(0, 228),
    strategyDef: PRESET_STRATEGIES.GOLDEN_TRIANGLE_H4_MEMORY,
  });
  const h5AtClimax = await runGoldenTriangleCommittee({
    symbol: 'SMH.US',
    bars: climaxBars.slice(0, 228),
    strategyDef: PRESET_STRATEGIES.GOLDEN_TRIANGLE_H5_CLIMAX,
  });
  assert.equal(h4AtClimax.action, 'WAIT_RIGHT_TURN');
  assert.equal(h5AtClimax.action, 'BUY_SWING_DIP');
  assert.equal(h5AtClimax.snapshot.climaxSpringTriggered, true);
  assert.ok(h5AtClimax.pmDecision.entryLimitCeiling > 144.0);

  // 验证温和开盘 (+1.0%) 时 H5 正常成交，而若次日跳空高开 +10% (> maxEntryGapPct 2.2%) 则自动限价放弃追高！
  const normalFillStudy = runEventStudyOnSymbolBars(PRESET_STRATEGIES.GOLDEN_TRIANGLE_H5_CLIMAX, {
    'SMH.US': climaxBars,
  });
  assert.equal(normalFillStudy.totalEvents, 1);

  const overGappedBars = climaxBars.map((b, idx) =>
    idx === 228 ? { ...b, open: 159.0, high: 160.0, low: 150.0, close: 151.0 } : b
  );
  const gapProtectedStudy = runEventStudyOnSymbolBars(PRESET_STRATEGIES.GOLDEN_TRIANGLE_H5_CLIMAX, {
    'SMH.US': overGappedBars,
  });
  assert.equal(gapProtectedStudy.totalEvents, 0, '次日开盘高开超 +2.2% 应触发限价保护放弃追高');

  // 2. 验证 H5 通道 C 触发时 hypothesis 不出现“ΔRSI_3=-xx > 0”的逻辑矛盾文案
  assert.doesNotMatch(h5AtClimax.pmDecision.hypothesis, /ΔRSI_3=.*> 0/);
  assert.match(h5AtClimax.pmDecision.hypothesis, /恐慌放量极值弹簧/);

  // 3. 验证 equal 仓位轨道 (如 H3/R1) 推荐仓位不超过 maxWeightPerPosition，且 ATR/IBS 对异常 OHLC 不产 NaN
  const eqDebate = await runGoldenTriangleCommittee({
    symbol: '510300.SH',
    bars: climaxBars.slice(0, 228),
    strategyDef: PRESET_STRATEGIES.GOLDEN_TRIANGLE_DUAL_REGIME,
  });
  assert.ok(eqDebate.pmDecision.recommendedWeightPct <= 33.01);
  assert.ok(Number.isFinite(indicators.atr(
    Array.from({ length: 20 }, (_, i) => ({ open: 100, close: 100 + (i % 2), high: undefined, low: undefined })),
    14
  )));
  assert.equal(indicators.ibs({ open: 330.89, high: 329.59, low: 327.57, close: 328.58 }) >= 0, true);
  assert.equal(indicators.ibs({ open: 330.89, high: 329.59, low: 327.57, close: 328.58 }) <= 1, true);

  // 4. 验证 backtest.mjs 跨 raw/qfq 复权断崖保护：在复权切换冷却期内不生成假信号
  const mixedAdjBars = climaxBars.map((b, idx) =>
    idx < 215 ? { ...b, adj_type: 'raw', open: b.open * 3, high: b.high * 3, low: b.low * 3, close: b.close * 3 } : { ...b, adj_type: 'qfq' }
  );
  const mixedStudy = runEventStudyOnSymbolBars(PRESET_STRATEGIES.GOLDEN_TRIANGLE_H5_CLIMAX, {
    'SMH.US': mixedAdjBars,
  });
  assert.equal(mixedStudy.totalEvents, 0, '复权口径切换后 20 日冷却期内不应触发跨口径假信号');
});


