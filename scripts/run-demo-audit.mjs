import {
  createMarketDesk,
  detectOpportunityReplacements,
  PRESET_STRATEGIES,
} from '../app/market/index.mjs';

function buildDemoBars(symbol, days = 160, edge = 'choppy') {
  const bars = [];
  let close = 20;
  const start = new Date('2025-02-01T00:00:00Z');
  for (let i = 0; i < days; i += 1) {
    const dt = new Date(start.getTime() + i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const prev = close;
    let open = prev;
    let nextClose = prev;
    if (edge === 'positive_edge') {
      if (i % 2 === 0) {
        open = prev * 0.996;
        nextClose = prev * 1.012;
      } else {
        open = prev * 1.014;
        nextClose = prev * 0.992;
      }
    } else {
      if (i % 2 === 0) {
        open = prev * 0.999;
        nextClose = prev * 1.003;
      } else {
        open = prev * 0.994;
        nextClose = prev * 0.997;
      }
    }
    close = Number(nextClose.toFixed(4));
    bars.push({
      symbol,
      timeframe: '1d',
      event_time: `${dt}T15:00:00+08:00`,
      available_time: `${dt}T15:00:00+08:00`,
      open: Number(open.toFixed(4)),
      high: Number((Math.max(open, close) * 1.012).toFixed(4)),
      low: Number((Math.min(open, close) * 0.988).toFixed(4)),
      close,
      volume: 150000,
      amount: 150000 * close,
    });
  }
  return bars;
}

async function main() {
  console.log('=== 达莉娅投研台原型 · 全链路合成演练 ===\n');

  const desk = createMarketDesk({
    nowIso: '2026-11-15T02:00:00Z',
    clientOptions: {
      failureThreshold: 2,
      adapters: {
        eastmoney: {
          async fetchQuote() {
            throw new Error('eastmoney_snapshot_timeout');
          },
        },
        tencent: {
          async fetchQuote(symbol, { nowIso }) {
            return { symbol, price: 21.5, prevClose: 21.0, eventTime: nowIso, availableTime: nowIso };
          },
        },
        yahoo: {
          async fetchQuote(symbol, { nowIso }) {
            const prices = { 'AAPL.US': 224.0, 'GOOGL.US': 282.16, 'KO.US': 64.5 };
            return {
              symbol,
              price: prices[symbol] || 100.0,
              prevClose: (prices[symbol] || 100.0) * 0.99,
              eventTime: nowIso,
              availableTime: nowIso,
            };
          },
        },
      },
    },
  });

  // 1. 模拟东财断连 + 心跳故障隔离，达莉娅照常做慢循环决定
  const cyc1 = await desk.heartbeat.runHeartbeat({
    watchlistSymbols: ['600519.SH', 'GOOGL.US', 'KO.US'],
    universeScanner: async () => {
      throw new Error('eastmoney_full_market_scan_unavailable');
    },
    decisionMaker: async () => ({
      action: 'buy',
      symbol: 'GOOGL.US',
      shares: 20,
      reason: '先买一点熟悉的美股科技底仓，美元现金还充裕',
    }),
    nowIso: '2026-11-15T06:30:00Z',
  });
  console.log('1) 心跳与故障隔离:', cyc1);

  // 2. 策略实验室：对比“尾盘追涨（预期亏钱）”与“合成正期望样本（允许晋级）”
  const s1 = desk.strategyService.createStrategy({
    origin: 'market-auto',
    strategyDef: PRESET_STRATEGIES.TAIL_MA5_RISING,
  });
  const bt1 = desk.strategyService.runBacktest({
    origin: 'market-auto',
    strategyId: s1.id,
    barsBySymbol: {
      '600000.SH': buildDemoBars('600000.SH', 140, 'choppy'),
      '600036.SH': buildDemoBars('600036.SH', 140, 'choppy'),
    },
  });
  const promote1 = desk.strategyService.promoteStrategy({ origin: 'market-auto', strategyId: s1.id });
  console.log('2) 策略验证(亏损基线被拦截晋级):', {
    strategy: s1.name,
    oosTrades: bt1.outOfSampleTrades,
    oosPassed: bt1.oosPassed,
    hindsightBiasGapPct: bt1.eventStudy.full.hindsightBiasGapPct,
    promoteResult: promote1,
  });

  // 3. 研究卡证实/证伪与复盘归因
  const card = desk.researchService.createResearchCard({
    symbol: 'GOOGL',
    title: 'GOOGL 季报后估值消化跟踪',
    hypothesis: '5个交易日内反弹超 2%',
    falsificationRule: '若继续跌超 2% 且跑输纳指则证伪',
    entryReferencePrice: 280.0,
  });
  const cardEval = desk.researchService.evaluateResearchCard({
    cardId: card.id,
    currentPrice: 289.5,
    benchmarkReturnPct: 0.01,
  });
  console.log('3) 研究卡跟踪回验:', cardEval);

  const review = desk.reviewService.createTradeReview({
    tradeId: 'demo_trd_1',
    symbol: 'KO',
    realizedReturnPct: 2.8,
    benchmarkReturnPct: 4.1,
    holdingDays: 6,
    postExit5dReturnPct: 1.2,
    replacedBySymbol: 'QQQM.US',
  });
  console.log('4) 卖出复盘与四竞争解释:', review);

  // 4. 检测相邻换仓线索
  const swaps = detectOpportunityReplacements([
    { id: 's1', symbol: 'KO', side: 'sell', amount: 2291, event_time: '2026-10-15T01:02:08Z' },
    { id: 'b1', symbol: 'QQQM', side: 'buy', amount: 1506, event_time: '2026-10-15T01:02:14Z' },
  ]);
  console.log('5) 相邻换仓线索检测:', swaps);

  // 5. 面板总览与大白话简报
  const overview = desk.routes['GET /api/portfolio/overview']({ nowIso: '2026-11-15T06:35:00Z' });
  console.log('\n6) 给达莉娅看的大白话投研简报:\n' + overview.briefing);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
