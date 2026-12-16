import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { POOLS, signal } from '../scripts/bluechip-engine.mjs';
const rows = JSON.parse(gunzipSync(readFileSync('data/bluechip-snapshot.json.gz')))
  .filter((row) => row.open > 0 && row.close > 0 && row.low > 0);
const names = {
  'KO.US':'可口可乐', 'GOOGL.US':'Alphabet', 'JNJ.US':'强生', 'SPY.US':'标普500 ETF', 'XLF.US':'金融行业 ETF', 'IAU.US':'黄金 ETF',
  '600900.SH':'长江电力', '601088.SH':'中国神华', '600036.SH':'招商银行', '000333.SZ':'美的集团', '510300.SH':'沪深300 ETF', '518880.SH':'黄金 ETF',
};
let output = '# Day 1 纸面观察单\n\n制作日期 2026-11-26。账户从现金起步，研究基线与模拟对照各为 100,000 美元和 100,000 人民币。所有价格均为历史前复权收盘价，不能直接作为今天的实际委托价。美国行情截至 2026-11-23，中国行情截至 2026-11-24，需更新行情并重新计算。\n\n';
for (const [group, symbols] of Object.entries(POOLS)) {
  output += `## ${group === 'US' ? '美股，美元账户' : 'A 股，人民币账户'}\n\n策略账户与买入持有对照账户各持现金 100,000，净值 100,000，5% 停机线 95,000，缓冲 5,000。今日观察，暂不成交。策略底仓每只最多投入 10,000，机动第一笔最多 3,333.33，第二笔需反弹且高于首笔实际成交价，全部受现金与停机约束。对照账户待取得有效报价后每只最多投入 16,666.67。\n\n| 标的 | 缓存收盘 | 60 日高点的 92% | 20 日均价 | 当前判断 |\n| --- | ---: | ---: | ---: | --- |\n`;
  for (const symbol of symbols) {
    const bars = rows.filter((row) => row.symbol === symbol);
    const s = signal(bars);
    const action = s.dip <= -0.08 ? '历史回调已达观察线，需更新报价确认' : '未达回调观察线';
    output += `| ${symbol} ${names[symbol]} | ${s.close.toFixed(2)} | ${(s.high*0.92).toFixed(2)} | ${s.average.toFixed(2)} | ${action} |\n`;
  }
  output += '\n已有波段仓时，前收盘同时高于 20 日均价和该仓含费均价 3%，下一交易日才考虑卖出；空仓没有卖出价。底仓长期持有。第二笔条件与行情刷新要求见操作说明。\n\n';
}
writeFileSync('paper/day1.md',output);
