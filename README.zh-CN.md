# 达莉娅投研台（Dahlia Market Desk）— 量化研究、组合风控与防泄漏回测系统

[![CI](https://github.com/DOOMZDAY398398/dahlia-quant/actions/workflows/ci.yml/badge.svg)](https://github.com/DOOMZDAY398398/dahlia-quant/actions/workflows/ci.yml)
![Node.js](https://img.shields.io/badge/Node.js-22.5%2B%20(零第三方依赖)-339933?logo=node.js&logoColor=white)
![License](https://img.shields.io/badge/License-MIT-22c55e)
[![在线展示页](https://img.shields.io/badge/在线展示页-GitHub%20Pages-0ea5e9)](https://doomzday398398.github.io/dahlia-quant/)
[![1页英文简报 PDF](https://img.shields.io/badge/1页英文简报-PDF-f97316)](docs/Dahlia-Quant-Project-Portfolio.pdf)

[English README](README.md) · [在线展示页](https://doomzday398398.github.io/dahlia-quant/) · [1 页英文简报 PDF](docs/Dahlia-Quant-Project-Portfolio.pdf)

> **独立量化研究与模拟仓系统（v0.6.7）**：基于 **Node.js >= 22.5.0 原生 ESM + 内置 `node:sqlite` + `node:test`** 从零构建，**零第三方 npm 依赖**。核心聚焦于防未来函数统计回测、多币种组合风控、行为金融归因与可复现模拟盘演练。
>
> *免责声明*：本项目仅用于量化研究、统计回测与离线模拟仓教学演示，**不执行任何实盘券商下单**，不包含真实账户凭据或个人财务隐私数据。

## 可视化总览：12.8–14.8 年多市场实证回测与风控矩阵

![Dahlia Market Desk 量化实证与风控总览](docs/images/quant-overview.svg)

---

## 核心模块与技术亮点

| 模块路径 | 核心能力 |
| --- | --- |
| `app/market/indicators.mjs` | 无未来函数指标库：MA5 斜率恒等式、`BOLL(20,2)` 总体标准差（`%B = 0.5 + Z20/4`）、Wilder `RSI(14)` 与 `ΔRSI_3`、同窗口相对成交额与相对强弱 |
| `app/market/strategy/` | 纯 JSON 声明式安全策略 DSL（禁用 `eval/Function/require/import/process`、检测 `%B` 与 `Z20` 共线）；时点正确股票池（防幸存者偏差）；**70/30 样本切分 + OOS ≥ 30 笔门禁 + Walk-Forward 滚动 + 交易日聚类分块 Bootstrap 95% 置信区间 + 成本压力测试 + 跌停顺延** |
| `app/market/portfolio/` | CNY/USD 多币种账本与换汇、A 股 100 股整手与 T+1 锁仓、真实费率模型；**风控引擎（HHI 集中度、最大回撤、汇率敞口、协方差波动率 $w^T \Sigma w$、基准对比）** |
| `app/market/behavior/` & `research/` | 不可覆盖交易前决策日志（防事后诸葛亮）、相邻换仓机会检测、四类竞争退出归因与**“逻辑兑现 vs 大盘普涨运气”**拆分、可证伪研究卡到期自动回验 |
| `app/market/sources/` & `cycles.mjs` | 多行情源自动切换与熔断退避、只读安全锁、融资余额次日 `09:00` 可见时间防泄漏、心跳故障隔离 |
| `app/market/agents/` & `rdagent/` | 4 角色本地投委会辩论（可选环境变量接入兼容 OpenAI 协议 LLM）与策略演化实验闭环 |
| `tests/` | **18 套自动化测试套件**（覆盖可手算数学恒等式、风控边界、防泄漏回测、行为归因与 API 接口） |

---

## 快速运行（零 `npm install`）

环境要求：Node.js >= 22.5.0

```bash
# 1. 运行全部 18 套自动化单元测试
npm test

# 2. 运行离线合成数据端到端审计演示
npm run demo
```
