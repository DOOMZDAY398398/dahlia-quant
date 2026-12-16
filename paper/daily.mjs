import { readFileSync, writeFileSync } from 'node:fs';
import { POOLS, signal, INITIAL } from '../scripts/bluechip-engine.mjs';
import { equity } from './desk.mjs';
import { entryFromBars, routeExit } from '../scripts/swing-entry.mjs';
import { parseSymbolMeta } from '../app/market/symbols.mjs';
const [group, input, output] = process.argv.slice(2);
if (!POOLS[group] || !input || !output) throw new Error('usage: node paper/daily.mjs US|CN quotes-and-bars.json output.md');
const source = JSON.parse(readFileSync(input));
const account = JSON.parse(readFileSync(new URL('./' + group.toLowerCase() + '-account.json', import.meta.url)));
if (!Number.isFinite(Date.parse(source.asOf))) throw new Error('invalid_asOf');
const ageMs = Date.now() - Date.parse(source.asOf);
const fresh = ageMs >= 0 && ageMs <= 15 * 60000;
for (const symbol of POOLS[group]) {
  const bars = source.barsBySymbol?.[symbol];
  if (!(source.prices[symbol] > 0) || !Array.isArray(bars) || bars.length < 61) throw new Error('missing_data:' + symbol);
  let previous = '';
  for (const bar of bars) {
    if (!bar.date || bar.date <= previous || Date.parse(bar.date + 'T00:00:00Z') > Date.parse(source.asOf)
        || !(Number.isFinite(bar.close) && bar.close > 0)) throw new Error('invalid_history:' + symbol);
    previous = bar.date;
  }
}
const value = equity(account.strategy, source);
const threshold = 0.95 * Math.max(INITIAL, account.strategy.peak, value);
const paused = account.strategy.paused || value <= threshold;
let text = '# ' + group + ' 每日观察\n\n报价时间 ' + source.asOf + (fresh ? '，报价在15分钟内' : '，报价已过时') +
  '。净值 ' + value.toFixed(2) + '，停机线 ' + threshold.toFixed(2) + '，缓冲 ' + (value-threshold).toFixed(2) +
  (paused ? '，暂停买入。' : '，可复查信号。') + '确保价格与历史收盘口径一致，核实日线已完成、停牌和涨跌停。\n\n| 标的 | 最新价 | 入场观察线 | 波段卖出线 | 判断 |\n|---|---:|---:|---|---|\n';
for (const symbol of POOLS[group]) {
  const s = signal(source.barsBySymbol[symbol]), position = account.strategy.positions[symbol];
  const bars = source.barsBySymbol[symbol];
  const entry = entryFromBars(bars, s, { market: parseSymbolMeta(symbol).market });
  const ma60 = bars.slice(-60).reduce((sum, b) => sum + b.close, 0) / 60;
  const route = position?.entryRoute;
  const avgCost = position?.swing ? position.swingCost / position.swing : null;
  const sell = !avgCost ? '无持仓' : route === 'reclaim' ? '跌破 ' + ma60.toFixed(2)
    : Math.max(s.average, avgCost * (route === 'pullback' ? 1.01 : 1.03)).toFixed(2);
  const exit = avgCost && routeExit(route, { ...s, ma60, avgCost });
  const action = !fresh ? '报价过时，观察' : exit ? exit.reason : paused ? '暂停新买' :
    position?.swing ? '核对持仓退出条件' : entry.confirmed ? '技术条件满足，次日核对风控和预算' : entry.reason;
  text += '| ' + symbol + ' | ' + source.prices[symbol].toFixed(2) + ' | ' + entry.label + ' ' + entry.line.toFixed(3) +
    ' | ' + sell + ' | ' + action + ' |\n';
}
writeFileSync(output, text);
