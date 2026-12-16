# Dahlia Market Desk — Quantitative Research, Risk Engine & Anti-Leakage Backtester

[![CI](https://github.com/DOOMZDAY398398/dahlia-quant/actions/workflows/ci.yml/badge.svg)](https://github.com/DOOMZDAY398398/dahlia-quant/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/Node.js-22.5%2B%20(Zero%20Deps)-339933?logo=node.js&logoColor=white)
![SQLite](https://img.shields.io/badge/Storage-Built--in%20node%3Asqlite-003B57)
![License](https://img.shields.io/badge/License-MIT-22c55e)
[![Live Showcase](https://img.shields.io/badge/Live%20Showcase-GitHub%20Pages-0ea5e9)](https://doomzday398398.github.io/dahlia-quant/)
[![1-Page Brief PDF](https://img.shields.io/badge/1--Page%20Brief-PDF-f97316)](docs/Dahlia-Quant-Project-Portfolio.pdf)

[中文说明 (Chinese README)](README.zh-CN.md) · [Interactive Web Showcase](https://doomzday398398.github.io/dahlia-quant/) · [1-Page Executive Brief (PDF)](docs/Dahlia-Quant-Project-Portfolio.pdf)

> **Independent Quantitative Research & Paper-Trading Platform (v0.6.7)** — Built from scratch with **zero third-party npm dependencies** (native Node.js 22.5+ ESM, built-in `node:sqlite` and `node:test`). Designed to enforce institutional-grade anti-lookahead statistical validation, multi-currency portfolio risk analytics, and behavioral trade attribution.
>
> *Disclaimer:* This repository is an independent quantitative research, statistical backtesting, and paper-trading simulation system. It does **not** execute live brokerage orders, contains no brokerage credentials or private user data, and is intended strictly for research and educational demonstration.

---

## Visual Overview: Empirical Backtests, Stress Regimes & Risk Guardrails

![Dahlia Market Desk Quantitative Overview](docs/images/quant-overview.svg)

---

## System Architecture

```mermaid
flowchart LR
    subgraph Data["Market Data & Guardrails"]
        SRC["Multi-Source Adapters<br/>Circuit Breaker & Failover<br/>(Read-Only Broker Lock)"]
        CAL["calendar.mjs & symbols.mjs<br/>DST-Aware Sessions · T+1 Lock<br/>Price-Limit & Suspension Guards"]
    end

    subgraph Research["Anti-Leakage Quant Engine"]
        IND["indicators.mjs<br/>Zero-Lookahead MA5 Slope<br/>BOLL(20,2) %B/Z20 · Wilder RSI(14)"]
        UNI["universe.mjs & schema.mjs<br/>Point-in-Time Universe<br/>Safe JSON Strategy DSL"]
        BT["backtest.mjs<br/>70/30 OOS >= 30 Gate<br/>Walk-Forward · Block Bootstrap 95% CI"]
    end

    subgraph Risk["Multi-Currency Ledger & Behavior"]
        PORT["portfolio/ (ledger · book · risk)<br/>CNY/USD FX · A-Share Lots & Fees<br/>HHI · MaxDD · wᵀΣw Volatility"]
        BEH["behavior/ & research/<br/>Immutable Pre-Trade Thesis Logs<br/>Opportunity Replacement & Luck vs Skill"]
        AGT["agents/ & rdagent/<br/>Multi-Role Committee &<br/>Evolutionary Research Loop"]
    end

    subgraph UI["Interactive Dashboards & Tests"]
        HUB["quant_command_center.html<br/>paper_dashboard.html<br/>rdagent_interactive_lab.html"]
        TEST["18 Automated Test Suites<br/>(node:test · Math & Boundary Verification)"]
    end

    SRC --> CAL --> IND --> UNI --> BT
    CAL --> PORT
    PORT --> BEH
    BT & BEH --> AGT
    AGT & PORT --> HUB
    BT & PORT & BEH -.-> TEST
```

---

## Core Quantitative & Engineering Highlights

### 1. Anti-Leakage Statistical Backtesting (`app/market/strategy/`)
- **Point-in-Time Universe (`universe.mjs`)**: Prevents survivorship and lookahead bias by filtering delisted/ST/future-dated records and enforcing next-day `09:00` visibility windows for margin-balance series.
- **Safe Declarative Strategy DSL (`schema.mjs`)**: Pure JSON strategy definitions that explicitly reject `eval`, `Function`, `require`, `import`, and `process`, while checking collinear factor duplication (e.g., `%B` vs `Z20`).
- **Rigorous Out-of-Sample & Bootstrap Validation (`backtest.mjs`)**:
  - 70/30 train/test split with a mandatory **OOS ≥ 30 trades** promotion gate;
  - **Walk-Forward** rolling validation and transaction-cost stress-test matrices;
  - **Trading-Day Clustered Block Bootstrap 95% CI** for robust performance inference;
  - Limit-down execution deferral, deterministic `inputHash`, and residual bias tracking (`RESIDUAL_BIAS`).

### 2. Multi-Currency Portfolio Accounting & Risk Analytics (`app/market/portfolio/`)
- **Realistic Market Microstructure (`rules.mjs`, `ledger.mjs`, `book.mjs`)**: Models CNY/USD multi-currency cash & FX conversion, A-share 100-share lot sizing, T+1 settlement locks, realistic fee schedules (`ledger-fees-v1`), and transactional cash migration snapshots.
- **Quantitative Risk Engine (`risk.mjs`)**: Computes position concentration (**HHI**), **Maximum Drawdown**, **FX exposure**, **portfolio covariance volatility ($w^T \Sigma w$)**, and benchmark-relative performance.

### 3. Behavioral Finance Attribution & Hypothesis Tracking (`app/market/behavior/`, `app/market/research/`)
- **Anti-Hindsight Decision Logging**: Captures pre-trade portfolio weights and forward thesis atomically at order execution; retrospective review notes append without overwriting the original thesis.
- **Trade Attribution (`analyzer.mjs`)**: Detects adjacent opportunity-replacement trades, extracts behavioral variables (B1–B11), evaluates four competing exit explanations (price recovery, profit taking, position sizing, asset replacement), and separates **thesis realization** from **broad market beta luck**.
- **Falsifiable Research Cards (`research/service.mjs`)**: Tracks explicit hypotheses, falsification thresholds, and automated post-expiration validation against realized market paths.

### 4. Fault-Isolated Runtime & Multi-Agent Research (`app/market/cycles.mjs`, `agents/`, `rdagent/`)
- **Heartbeat Fault Isolation**: Data-source failures trip circuit breakers and mark `degraded` state without blocking slow-cycle portfolio risk checks.
- **Multi-Role Investment Committee & Evolutionary Research Loop**: Supports deterministic local 4-role debate and optional OpenAI-compatible LLM integration via environment variable (`DEEPSEEK_API_KEY` — never hardcoded).

---

## Repository Layout

```text
.
├─ app/market/                 # 31 core ESM modules (zero external npm dependencies)
│  ├─ indicators.mjs           # Zero-lookahead technical & relative-strength indicators
│  ├─ calendar.mjs             # DST-aware US/CN trading calendars & T+1 settlement rules
│  ├─ portfolio/               # Multi-currency ledger, FX book, fee rules & wᵀΣw risk engine
│  ├─ strategy/                # Safe JSON DSL, point-in-time universe, Walk-Forward & Bootstrap backtester
│  ├─ behavior/                # Opportunity-replacement detector & behavioral trade attribution
│  ├─ research/ & learning/    # Falsifiable research cards & sample-gated rule learning
│  ├─ agents/ & rdagent/       # Investment committee & iterative strategy evolution loop
│  └─ sources/                 # Multi-source failover, circuit breaker & read-only broker guards
├─ scripts/                    # 21 research & strategy runners (All-Weather, Three-Bucket, Blue-Chip, Golden Triangle)
├─ paper/                      # Synthetic paper-trading ledgers & scanner tooling
├─ tests/                      # 18 automated test suites (node --test)
├─ research/                   # Empirical research outputs & structured visualization bundles
├─ macapp/                     # Optional macOS Swift desktop shell
└─ *.html                      # Interactive local dashboards (Command Center, Paper Desk, RD-Agent Lab)
```

---

## Quick Start

Requires **Node.js >= 22.5.0** (uses native `node:sqlite` and `node:test`, zero `npm install` needed):

```bash
# 1. Run all 18 automated test suites (hand-verified math, risk bounds & full pipeline)
npm test

# 2. Run the offline synthetic end-to-end audit demonstration
npm run demo
```
