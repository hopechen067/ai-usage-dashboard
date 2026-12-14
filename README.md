# AI Usage & Quota Global Dashboard (`ai-usage-dashboard`)

> 本地汇总 Claude Code / Desktop、OpenAI Codex、Google Antigravity 和 OMP CLI 的 Token 用量、API 等价估值与订阅配额。提供网页看板、Windows 桌面悬浮球和任务栏监控条，无需安装第三方运行依赖。

![Node.js >= 22](https://img.shields.io/badge/Node.js-%3E%3D22.0.0-339933?logo=node.js&logoColor=white)
![Zero Dependencies](https://img.shields.io/badge/Dependencies-0-brightgreen)
![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)
![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-informational)

---

## 订阅和实时监控

- 在看板右上角打开 **管理订阅**，勾选 Claude Code、OpenAI Codex、AGY Gemini、AGY 第三方，点击 **保存订阅**。旧设置默认全部显示，选择保存在本机 `data/settings.json` 的 `visibleSubscriptions`。
- 仅选一项时，桌面宽屏会把配额排成通栏。选择 **全部隐藏** 后，图表使用整行空间，桌面组件保留今日总量。隐藏不影响日志读取、历史记录或费用统计。OMP 的独立 Gemini 订阅明细跟随 Gemini 展示，不占用 Antigravity 配额。
- 网页可见时每次读取完成约 10 秒后刷新，切回页面会检查数据时效。任务栏和悬浮球约每 15 秒读取一次。各平台官方配额有独立的同步周期。登录过期时，桌面平台名旁的星号提示数据可能过时。
- 顶部周期按所选时区的自然日统计，包含今天。订阅回本倍数使用过去 30 × 24 小时的等价估值除以月费，5 小时和周配额按各自的重置时间计算。仅有总 Token 的 Codex 记录会估算输入、输出和缓存拆分。金额不代表实际账单。
- 后台通过工作线程扫描。网页概览请求 `/api/snapshot?view=overview`，打开档位成本或编排分析才加载完整快照。桌面使用 `/api/monitor`，旧服务会回退到 `/api/snapshot?days=today`。运行 `npm test` 可验证读取、统计和接口。

## 📸 旧版界面示例 (Screenshots)

### 1. 全局实时仪表盘（深色模式）
![Global Dashboard Dark](./docs/screenshots/dashboard-dark.png)

### 2. Windows 原生任务栏嵌入式胶囊 & 桌面悬浮球 HUD
![Windows Native Taskbar & Floating HUD](./docs/screenshots/widget-hud.png)

### 3. 模型消耗、工作区排行与活跃会话三表同屏明细
![Details Modal](./docs/screenshots/details-modal.png)

<details>
<summary>🌞 <b>点击展开：浅色主题看板预览 (Light Mode)</b></summary>
<br/>

![Global Dashboard Light](./docs/screenshots/dashboard-light.png)

</details>

---

## ✨ 核心特性 (Features)

1. **双平台全自动本地扫描（零配置即插即用）**
   - **Claude Code / Claude Desktop**：自动扫描 `~/.claude/projects` 下的 `.jsonl` 会话日志，按 `message.id` 精准去重，支持主会话与 Subagent 自动归并。
   - **Google Antigravity**：自动扫描 `~/.gemini/antigravity*`（支持 Antigravity 2.0、CLI、IDE）下的 `brain/*/transcript.jsonl` 与内置 SQLite `conversation_summaries.db`（使用 Node 22 原生 `node:sqlite` 读取，无需编译任何 C++ 依赖）。
2. **官方实时配额直连与周期对齐 (Official Live Quota Sync)**
   - **Antigravity 双池配额直连**：自动探测本地运行中的 Antigravity `language_server` RPC 接口（`GetUserStatus` & `RetrieveUserQuotaSummary`），实时同步 **Gemini 模型池 (5h / 7d)** 与 **第三方 Claude & GPT 模型池 (5h / 7d)** 的官方剩余百分比与精确重置时间（`resetTime`）。
   - **Claude 官方配额校准**：支持直连 Claude Desktop 本地 `plan-usage-history.json` 采样历史以及 Claude Code `statusLine` 实时 Hook，自动推算并校准 5 小时与 7 天滚动窗口的重置边界与等价美元预算。
3. **今日实时统计 & 30 天订阅回本率 (ROI) 分析**
   - 独立展示 **今日（00:00 起）** 的实时花费、对话轮数、活跃会话数、模型分布与缓存节省金额。
   - 内置各主流模型（Claude Opus / Sonnet / Haiku / Fable、Gemini 4 Carbon / Neon / Argon / Hydrogen 与 Orchestrator 模式、Gemini 3.8 Flash / 3 Pro、GPT-OSS 120B）的官方 Token 定价与缓存命中折算，直观计算 \$20 / \$100 / \$125 / \$200 / \$250 等各档订阅套餐的 **30 天等价 API 价值与回本倍数 (ROI)**。
4. **Windows 原生桌面悬浮球 & 任务栏嵌入式胶囊 (WPF HUD)**
   - 提供纯 PowerShell + WPF 编写的轻量级桌面监控组件（`src/floating-ball.ps1`），支持：
     - **任务栏无缝嵌入模式**（防遮挡推荐，支持拖拽贴合底部任务栏）与 **自由悬浮球模式**。
     - 鼠标悬停/点击展开 **完整 HUD 详情面板**（涵盖今日总消耗、Claude 5H/7D、Gemini 5H/7D、3P 5H/7D 进度条与倒计时）。
     - 支持明暗主题切换、三档不透明度调节、剩余%/已用%切换、系统托盘菜单及单实例唤醒。
5. **极速增量缓存**
   - Codex 追加日志会从 SQLite 保存的字节位置续读，校验文件身份和旧文件首尾各 4 KiB。检测到截断、替换或边界变化时会重新解析。中段被原地改写且随即追加时可能漏检。超过 8 MiB 的单行会跳过。
   - 所有个人配额与缓存数据均保存在本地 `data/` 目录（已默认加入 `.gitignore`，绝不上传云端）。

---

## 🚀 快速开始 (Quick Start)

### 环境要求
- **Node.js `>= 22.0.0`**（使用了 Node 22 内置的 `node:sqlite` 模块，无需 `npm install` 任何第三方包）
- Windows 10 / 11（若需使用原生桌面悬浮球 / 任务栏 HUD；Web 仪表盘与 CLI 支持全平台）

### 1. 克隆仓库
```bash
git clone https://github.com/hopechen067/ai-usage-dashboard.git
cd ai-usage-dashboard
```

### 2. 启动 Web 仪表盘
```bash
# 启动服务并自动在浏览器打开 http://127.0.0.1:4321
npm run open

# 或仅启动后台服务
npm start
```
> **Windows 用户快捷方式**：直接双击根目录下的 **`启动仪表盘.bat`** 即可一键启动并打开浏览器看板。

### 3. 启动 Windows 桌面悬浮球 / 任务栏胶囊
```bash
# 启动后端服务并同时唤起 Windows 桌面悬浮球
npm run widget
```
> **Windows 用户快捷方式**：
> - 直接双击 **`启动悬浮球.exe`**（无黑框原生启动器）或 **`启动悬浮球.bat`**。
> - 若悬浮球运行时后台服务尚未启动，悬浮球会自动在后台静默拉起 `src/server.mjs`。

### 4. 终端 CLI 速览模式
无需打开浏览器，直接在终端打印漂亮的全局统计报表：
```bash
# 默认查看近 30 天 + 今日实时统计 + 实时配额池状态
npm run cli

# 查看今日统计
node src/cli.mjs today

# 查看全部历史统计
node src/cli.mjs all
```

---

## 🔗 可选：配置 Claude Code StatusLine 实时 Hook

如果你希望在 Claude Code CLI 底部状态栏实时显示当前模型、5h/7d 配额与花费，并将官方 `rate_limits` 实时推送给本仪表盘，可在 `~/.claude/settings.json` 中添加：

```json
{
  "statusLine": {
    "type": "command",
    "command": "node \"/path/to/ai-usage-dashboard/src/hook-receiver.mjs\" --claude-statusline"
  }
}
```
*(Web 仪表盘页面底部也提供了一键复制当前机器绝对路径配置的功能。)*

---

## 🧩 新模型自动发现 (Auto Model Discovery)

新模型上线（如 Gemini 4 Carbon）无需改代码即可被识别：

- **自动发现**：每次刷新看板时，从 Antigravity `language_server` 的 `GetUserStatus.clientModelConfigs` 同步实时模型列表，并记录对话日志中出现的未登记模型，保存到 `data/discovered_models.json`。
- **自动估价**：未在 `pricing.mjs` 内置定价表中的模型，会继承同厂商、同大版本最接近的模型价格（如 Carbon ← Argon，含其日期阶梯价），在 CLI 中标记为「继承估价」。
- **手动定价覆盖（可选）**：官方价格公布后，创建 `data/model_overrides.json`，保存即实时生效：
  ```json
  { "gemini-4-carbon": { "inputPer1M": 3, "outputPer1M": 15, "cacheReadPer1M": 0.15, "quotaWeight": 1.5 } }
  ```
  可选字段：`cacheWritePer1M`、`label`、`inheritFrom`（指定继承的内置模型 key）。
- **查看当前模型列表与定价来源**：`npm run models`

### 按实际调用模型计费 (Per-call Model Attribution)

Antigravity 会话（含 swarm worker 与 `invoke_subagent` 子代理）的每一轮都按**实际调用的模型**计费与归池：从 `~/.gemini/antigravity*/conversations/<id>.db` 的 `gen_metadata` 读取每次 LLM 调用的真实模型，并与对话日志按 token 数对齐；缺失时才回退到 swarm 成员名册 / `invoke_subagent` 参数 / 父会话模型。

---

## 📁 目录结构 (Project Structure)

```text
ai-usage-dashboard/
├── docs/
│   └── screenshots/            # README 预览截图
├── public/
│   ├── index.html              # 单文件响应式 Web 仪表盘 (支持深浅色主题、年度热力图、趋势图、明细表)
│   └── voxel-orb.ico           # 多尺寸 Voxel HUD 图标
├── src/
│   ├── server.mjs              # 零依赖 HTTP API 与静态资源服务 (默认端口 4321)
│   ├── collector-worker.mjs    # 独立扫描线程，复用解析缓存与配额状态
│   ├── collector.mjs           # 核心日志扫描、SQLite 解析、LanguageServer RPC 探测与配额对齐引擎
│   ├── pricing.mjs             # 模型 Token 定价表、缓存节省计算与订阅套餐预算定义
│   ├── cli.mjs                 # 命令行终端报表工具
│   ├── hook-receiver.mjs       # Claude Code statusLine & Antigravity 生命周期 Hook 接收器
│   ├── floating-ball.ps1       # Windows WPF 原生桌面悬浮球 / 任务栏嵌入式胶囊组件
│   ├── floating-ball-ui.json   # 悬浮球界面文案配置
│   └── build-icon.ps1          # 图标与无窗口启动器 (启动悬浮球.exe) 生成脚本
├── data/                       # [Git 忽略] 本地运行时生成的缓存、用户设置与实时配额快照
├── 启动仪表盘.bat               # Windows 一键启动 Web 看板脚本
├── 启动悬浮球.bat               # Windows 一键启动桌面悬浮球脚本
├── 启动悬浮球.exe               # Windows 原生无黑框悬浮球启动程序
└── package.json
```

---

## 🔒 隐私与安全说明 (Privacy)

- **100% 本地运行**：本项目仅监听 `127.0.0.1:4321`，不向任何外部服务器发送任何遥测或统计数据。
- **敏感数据隔离**：本地扫描生成的 `data/parsed_cache.json`、`data/live_quota.json`、`data/settings.json` 与 `data/widget_state.json` 已在 `.gitignore` 中严格排除，确保你的工作区路径、会话标题与账号信息只保留在本地机器。

---

## 📄 开源协议 (License)

本项目基于 [MIT License](./LICENSE) 开源。
