import {
  createMarketDesk,
  fetchHistoricalBarsWithFallback,
} from '../app/market/index.mjs';

const SYMBOLS = [
  { symbol: '600039.SH', name: '四川路桥（高股息基建代表）' },
  { symbol: '600900.SH', name: '长江电力（水电红利慢牛代表）' },
  { symbol: '601088.SH', name: '中国神华（煤炭高股息代表）' },
  { symbol: '512890.SH', name: '红利低波ETF（一篮子高股息ETF）' },
  { symbol: '601012.SH', name: '隆基绿能（单边下跌周期股反面对照）' },
];

async function main() {
  const desk = createMarketDesk({
    dbPath: './data/golden_triangle_cache.sqlite',
    enableLiveSources: true,
  });
  desk.db.prepare('DELETE FROM market_source_health').run();

  for (const item of SYMBOLS) {
    const res = await fetchHistoricalBarsWithFallback(desk.client, item.symbol, '1d', {
      startDate: '2020-01-01',
      endDate: '2026-11-16',
      limit: 2000,
    });
    console.log(`[OK] ${item.symbol} (${item.name}): source=${res.source}, bars=${res.count}`);
  }
}

main().catch((err) => {
  console.error('[ERR]', err.message);
  process.exit(1);
});
