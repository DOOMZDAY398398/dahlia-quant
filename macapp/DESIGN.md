# Dahlia Quant 设计规范 v0.1

> 当前阶段：原生 macOS 外壳（`macapp/`）+ 沿用现有看板页面。
> 下一阶段：按本规范用 SwiftUI 逐页原生重写。

## 1. 品牌

- 名称：**Dahlia Quant**（中文场景可写「达莉娅量化」）
- 形象：达莉娅头像（黑发 + 粉色大丽花）
- 图标：满版 K 线（红涨绿跌 + 金色均线）为底，居中放大达莉娅头像圆章（品红渐变描边）
- 应用内 Logo：同款头像圆章（`DrawIcon.swift --badge` 生成，内嵌进看板顶栏）
- 关键词：夜盘终端、克制、数据优先；花朵粉只用于品牌和主操作，不抢数据色

## 2. 色彩（深色为默认）

| Token | 色值 | 用途 |
|---|---|---|
| `bg` | `#0B0E17` | 窗口底色（墨黑，带一点紫） |
| `surface` | `#131622` | 卡片 |
| `surfaceSoft` | `#191D2B` | 输入框、分段控件底 |
| `surfaceHover` | `#212536` | 悬停 |
| `border` | `rgba(180,170,210,.11)` | 分隔线 |
| `text` / `textSec` / `textMuted` | `#F3F1F5` / `#A29DB2` / `#6B6780` | 三级文字 |
| `accent` | `#FF5C8A` | 品牌强调色（选中、焦点、买入观察标签） |
| `brandGradient` | `#E0306A → #FF6F7D → #FFA26B` | 主按钮、Logo 文字 |
| `gold` | `#FFC56B` | 均线、重点数字高亮 |
| `up`（涨） | `#FF4D5E` | A 股习惯：红涨 |
| `down`（跌） | `#22C58B` | 绿跌 |
| `warn` | `#FBBF24` | 风险/降级 |

> [!NOTE]
> 品牌粉 `#FF5C8A` 和涨红 `#FF4D5E` 色相接近，所以规定：**涨跌只出现在数字和 K 线上，品牌粉只出现在控件上**。两者不在同一种元素上混用。

## 3. 字体

- 正文：SF Pro / 苹方（系统默认）
- 数字：SF Mono，等宽数字（`.monospacedDigit()`），价格、涨跌幅、仓位统一右对齐
- 字号阶梯：28 标题 / 17 卡片标题 / 13 正文 / 12 辅助 / 11 标签

## 4. 布局（SwiftUI 重写目标）

```mermaid
flowchart LR
  A["侧边栏 NavigationSplitView"] --> B["今日推荐"]
  A --> C["查股票"]
  A --> D["三桶模拟盘"]
  A --> E["投委会 / RD-Agent"]
  B --> F["内容区：卡片网格 + 表格"]
  F --> G["右侧 Inspector：个股详情 / K 线"]
```

- 窗口：透明标题栏 + 侧边栏（毛玻璃 `.sidebar` 材质）
- 卡片：圆角 12，1px 边框，不用重阴影
- 表格：SwiftUI `Table`，行高 32，斑马纹不用，悬停高亮
- K 线：Swift Charts（`RectangleMark` 画实体，`RuleMark` 画影线）

## 5. 数据接口

原生版直接调用现有本地服务 `http://127.0.0.1:3721`（`/api/quant-hub/*`、`/api/paper/*`、`/api/market/*`），后端不用改。外壳已负责拉起和关闭 node 服务。

## 6. 文件

- 图标源码：`macapp/icon/DrawIcon.swift`（头像版）、`DrawIconFlower.swift`（纯花朵备选）
- 外壳源码：`macapp/Sources/main.swift`
- 构建安装：`./macapp/build.sh`
