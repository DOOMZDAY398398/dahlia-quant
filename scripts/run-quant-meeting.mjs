import {
  createMarketDesk,
  runSelfEvolvingQuantPipeline,
  VERIFIED_QUANT_POOLS,
} from '../app/market/index.mjs';

/**
 * 独立量化双引擎一键运行脚本（无需对接达莉娅，直接跑通 RD-Agent 策略自我进化 -> TradingAgents 投委会开会）
 *
 * 用法：
 * - 零成本本地确定性模式：node scripts/run-quant-meeting.mjs
 * - 开启 DeepSeek API 辩论模式：DEEPSEEK_API_KEY=sk-xxx node scripts/run-quant-meeting.mjs --deepseek
 */
async function main() {
  const args = process.argv.slice(2);
  const enableDeepSeek = args.includes('--deepseek') || Boolean(process.env.DEEPSEEK_API_KEY);
  const deepseekModel = args.includes('--reasoner') ? 'deepseek-reasoner' : 'deepseek-chat';

  const desk = createMarketDesk({
    dbPath: './data/golden_triangle_cache.sqlite',
    enableLiveSources: false,
  });

  const targetSymbols = [
    '600039.SH', // 四川路桥 (B1: T=14 周期红利快撤退轨)
    '600900.SH', // 长江电力 (B2: T=22 纯防守水电慢波段轨)
    '601088.SH', // 中国神华 (B1: T=14 煤炭高股息龙头)
    '512890.SH', // 红利低波ETF (B2: T=22 一篮子高股息)
    '518880.SH', // 华安黄金ETF (H3: 双栖黄金波段)
    '510300.SH', // 沪深300ETF (H3: 大盘宽基)
    '560530.SH', // 摩根中证A500ETF (H3: 核心宽基)
    'QQQM.US',   // 纳指100迷你ETF (H3: 美股核心宽基)
    'IAU.US',    // 美股黄金ETF (H3: 美元黄金波段)
    '601012.SH', // 隆基绿能 (对照：实证证伪淘汰池)
  ];

  const barsBySymbol = {};
  for (const sym of targetSymbols) {
    const bars = desk.client.getBars(sym, '1d', { limit: 2000 });
    if (bars.length > 0) {
      barsBySymbol[sym] = bars;
    }
  }

  const pipelineRes = await runSelfEvolvingQuantPipeline({
    strategyService: desk.strategyService,
    learningService: desk.learningService,
    researchService: desk.researchService,
    barsBySymbol,
    maxRounds: 3,
    useSymbolSpecificTrack: true,
    enableDeepSeek,
    deepseekModel,
    persistCards: true,
  });

  console.log('================================================================================');
  console.log(`🚀 独立量化双引擎流水线 (${pipelineRes.pipelineMode})`);
  console.log('================================================================================');
  console.log(
    `[Step 1 · RD-Agent 策略自我进化] 运行 ${pipelineRes.evolutionSummary.roundsRun} 轮 | 胜出策略: ${pipelineRes.evolutionSummary.winnerName}`
  );
  console.log(
    `  ├─ 样本外门禁 (oosPassed): ${pipelineRes.evolutionSummary.winnerOosPassed} (${pipelineRes.evolutionSummary.winnerOosTrades} 笔, 胜率 ${pipelineRes.evolutionSummary.winnerOosWinRatePct}%, 净收益 ${pipelineRes.evolutionSummary.winnerOosNetReturnPct}%)`
  );
  console.log('--------------------------------------------------------------------------------');
  console.log('[Step 2 · TradingAgents 四角色投委会最新截面表决]');
  for (const m of pipelineRes.committeeMeetings) {
    console.log(
      `  • ${m.symbol.padEnd(10)} | 分轨: ${m.routedPresetKey.padEnd(28)} | 现价: ${String(m.snapshot.close).padEnd(8)} | Z20: ${String(m.snapshot.z20).padEnd(6)} | ΔRSI_3: ${String(m.snapshot.deltaRsi3).padEnd(6)} | 决议: ${m.action} (TP=${m.pmDecision.takeProfitPrice}, SL=${m.pmDecision.stopPrice}, T=${m.pmDecision.maxHoldBars}d)`
    );
  }
  console.log('================================================================================');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
