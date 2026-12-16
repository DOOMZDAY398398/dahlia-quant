import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isSessionDate } from '../app/market/bar-dates.mjs';
import { exchangeSession } from '../app/market/exchange-sessions.mjs';
import { ALL_WEATHER_STRATEGIES } from './all-weather-engine.mjs';
import { withWorkspaceWrite, writeFileAtomic } from './workspace-snapshots.mjs';

const LEDGER_VERSION = 2;
const DEFAULT_FILE = 'all-weather-oos-ledger-v2.json';
// Pin the loaded implementation as well as its declared version. A code change can first
// affect a future regime even when yesterday's simulated positions match exactly.
const EXECUTION_CODE_HASH = digest(Object.fromEntries(
  ['./all-weather-engine.mjs', './all-weather-execution.mjs', '../app/market/exchange-sessions.mjs',
    '../app/market/bar-dates.mjs'].map(file => [file, createHash('sha256')
      .update(fs.readFileSync(new URL(file, import.meta.url))).digest('hex')]),
));

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
  }
  return value;
}

function digest(value) {
  return createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
}

function validateLedger(ledger) {
  if (ledger.version !== LEDGER_VERSION || !ledger.strategies || Array.isArray(ledger.strategies) || typeof ledger.strategies !== 'object') {
    throw new Error('unsupported_oos_ledger');
  }
  for (const [id, state] of Object.entries(ledger.strategies)) {
    if (!Array.isArray(state?.entries)) throw new Error(`invalid_oos_entries:${id}`);
    let previous = null;
    for (const entry of state.entries) {
      const { hash, ...body } = entry;
      if (hash !== digest(body) || body.previousHash !== (previous?.hash ?? null)
          || (previous && (body.date < previous.date || body.observedAt < previous.observedAt))
          || body.segment !== (previous?.segment ?? 0) + (body.segmentReason ? 1 : 0)) {
        throw new Error(`oos_ledger_integrity_error:${id}`);
      }
      previous = entry;
    }
  }
}

function validateExecution(e) {
  const validNumberMap = map => map && typeof map === 'object' && !Array.isArray(map) &&
    Object.values(map).every(Number.isFinite);
  if (!e.version || !isSessionDate(e.date) || !e.currency || !Number.isFinite(e.nav) || e.nav <= 0 ||
      !Number.isFinite(e.benchmarkNav) || e.benchmarkNav <= 0 || !Number.isFinite(e.cash) ||
      !validNumberMap(e.cashByCurrency) || !validNumberMap(e.shares) || !validNumberMap(e.closes) ||
      !Object.keys(e.shares).length || !Object.keys(e.shares).every(s => e.closes[s] > 0) ||
      !Array.isArray(e.trades) || !Number.isFinite(Date.parse(e.sessionOpenAt)) ||
      !(Date.parse(e.sessionCloseAt) > Date.parse(e.sessionOpenAt))) {
    throw new Error(`invalid_oos_execution:${e.date ?? 'unknown'}`);
  }
}

function actualWeights(e) {
  return Object.fromEntries(Object.entries(e.shares).map(([symbol, shares]) => {
    const rate = e.currency === 'CNY' && symbol.endsWith('.US') ? e.fx?.closeRate : 1;
    if (!(rate > 0)) throw new Error(`invalid_oos_fx:${symbol}`);
    return [symbol, shares * e.closes[symbol] * rate / e.nav];
  }));
}

function checkCalendarGap(previousDate, date, market, referenceOpenDates) {
  const markets = market === 'GLOBAL' ? ['US', 'CN'] : [market];
  for (let day = Date.parse(previousDate) + 86400000; day < Date.parse(date); day += 86400000) {
    const d = new Date(day).toISOString().slice(0,10);
    const statuses = markets.map(m => exchangeSession(m, d).status);
    if (statuses.includes('open') || referenceOpenDates?.includes(d)) return { date: d, reason: 'missed_sessions' };
    if (statuses.includes('unknown')) return { date: d, reason: 'unverified_calendar' };
  }
  return null;
}

function summarize(entries, status) {
  const last = entries.at(-1);
  const current = last ? entries.filter(e => e.segment === last.segment) : [];
  const first = current[0];
  return {
    status, segmentCount: last?.segment ?? 0, segmentReason: first?.segmentReason ?? null, gapDate: first?.gapDate ?? null,
    startedAt: first?.date ?? null, startedObservedAt: first?.observedAt ?? null,
    daysTracked: current.length, returnCount: Math.max(0, current.length - 1),
    latestLockedDate: last?.date ?? null, latestObservedAt: last?.observedAt ?? null,
    executionVersion: last?.execution.version ?? null, latestExecution: last?.execution ?? null,
    latestWeights: last ? actualWeights(last.execution) : {}, cashWeight: last ? last.execution.cash / last.execution.nav : null,
    latestRegime: last?.regime ?? null, oosReturnPct: last ? last.nav - 100 : null,
    bhReturnPct: last ? last.bhNav - 100 : null, entries: current.slice(-30),
    methodology: '首次观察时冻结模拟引擎的实际持仓和待执行计划，净值从100开始。仅计入冻结后开市、逐日连续且与上日锁定状态一致的成交和盯市收益。缺档、修订或规则变化后的新段重新起算。',
  };
}

function track(id, strategy, entries, now) {
  const input = strategy?.oosInput;
  const e = input?.execution;
  if (!strategy?.available || !e || !e.sessionComplete || Date.parse(e.sessionCloseAt) > now) {
    return { summary: summarize(entries, 'awaiting_complete_session') };
  }
  validateExecution(e);
  const previous = entries.at(-1);
  const existingStatus = previous?.segmentReason ? 'awaiting_next_session' : 'tracking';
  const sourceAsOf = input.sourceAsOf ?? null;
  if (previous?.sourceAsOf && sourceAsOf && Date.parse(sourceAsOf) < Date.parse(previous.sourceAsOf)) {
    return { summary: summarize(entries, existingStatus) };
  }
  if (previous && (e.date < previous.date || now < Date.parse(previous.observedAt))) {
    return { summary: summarize(entries, existingStatus) };
  }

  const spec = ALL_WEATHER_STRATEGIES[id] || {};
  const { name, shortName, badge, desc, benchmarkLabel, ...rules } = spec;
  const modelHash = digest({ strategyId: id, rules, version: e.version, implementation: EXECUTION_CODE_HASH });
  const observedAt = new Date(now).toISOString();
  let reason = null, gap = null;
  if (!previous) reason = 'initial';
  else if (modelHash !== previous.modelHash) reason = 'version_changed';
  else if (previous.date === e.date) {
    if (digest(e) === digest(previous.execution)) return { summary: summarize(entries, existingStatus) };
    reason = 'history_revised';
  } else if (input.previousExecution?.date !== previous.date) reason = 'missed_sessions';
  else if ((gap = checkCalendarGap(previous.date, e.date, spec.market || (e.currency === 'USD' ? 'US' : 'CN'), input.referenceOpenDates))) reason = gap.reason;
  else if (digest(input.previousExecution) !== digest(previous.execution)) reason = 'history_revised';
  else if (Date.parse(previous.observedAt) >= Date.parse(e.sessionOpenAt)) reason = 'late_freeze';

  // Only scale the two NAV series. Keep the engine's shares, cash, fees, marks and plan in their original units.
  const nav = reason ? 100 : previous.nav * (e.nav / previous.execution.nav);
  const bhNav = reason ? 100 : previous.bhNav * (e.benchmarkNav / previous.execution.benchmarkNav);
  const body = {
    segment: (previous?.segment ?? 0) + (reason ? 1 : 0), segmentReason: reason, date: e.date,
    observedAt, sourceAsOf, gapDate: gap?.date ?? null, modelHash, implementationHash: EXECUTION_CODE_HASH, execution: e, nav, oosNav: nav, bhNav,
    regime: e.regime ?? null, previousHash: previous?.hash ?? null,
  };
  entries.push({ ...body, hash: digest(body) });
  return { changed: true, summary: summarize(entries, reason ? 'awaiting_next_session' : 'tracking') };
}

// The separate v2 file preserves the historical v1 method and its original snapshots.
export function recordAllWeatherOosSnapshot({ strategies, ledgerPath, root = process.cwd(), observedAt = Date.now() }) {
  const file = ledgerPath || path.join(root, 'paper', DEFAULT_FILE);
  const now = new Date(observedAt).getTime();
  if (!Number.isFinite(now)) throw new Error('invalid_oos_observation_time');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Uses the ledger directory's lock independently from concurrent workspace/dashboard publishers.
  return withWorkspaceWrite(() => {
    const ledger = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { version: LEDGER_VERSION, strategies: {} };
    validateLedger(ledger);
    let changed = false;
    const summaries = {};
    for (const [id, strategy] of Object.entries(strategies || {})) {
      const entries = ledger.strategies[id]?.entries ?? [];
      const result = track(id, strategy, entries, now);
      const pending = strategy?.oosInput?.pendingThroughDate;
      if (pending && (!result.summary.latestLockedDate || pending > result.summary.latestLockedDate)) {
        result.summary.status = 'awaiting_complete_session';
        result.summary.pendingThroughDate = pending;
      }
      if (result.changed) {
        ledger.strategies[id] = { entries };
        changed = true;
      }
      summaries[id] = result.summary;
    }
    if (changed) writeFileAtomic(file, JSON.stringify(ledger, null, 2));
    return summaries;
  }, path.dirname(file));
}
