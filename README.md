<div align="center">

<h1>Antigravity Third-Party Model &amp; Theme Patch</h1>

<p>
  <strong>面向 Antigravity Desktop 的第三方模型接入引擎（含 xAI SuperGrok 会员登录、v2rayN 系统代理/PAC 支持、个人库一键自动更新与贺岁新春 / iOS 27 昼夜主题全栈补丁）</strong><br>
  <em>Standalone Pure-TypeScript Third-Party Model Gateway (with xAI SuperGrok OAuth, v2rayN/System Proxy Tunneling, Self-Updater) &amp; Spring Festival / Liquid Glass Theme Patch for Antigravity Desktop (2.33.0–2.43.1).</em>
</p>

<p>
  <a href="https://github.com/cnsunsz/antigravity-api-patch/actions/workflows/ci.yml">
    <img src="https://github.com/cnsunsz/antigravity-api-patch/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI">
  </a>
  <img src="https://img.shields.io/badge/Antigravity-2.33.0--2.43.1-111827?style=flat-square" alt="Antigravity 2.33.0-2.43.1">
  <img src="https://img.shields.io/badge/Proxy-v2rayN_%7C_PAC_%7C_SOCKS5-0EA5E9?style=flat-square" alt="v2rayN System Proxy">
  <img src="https://img.shields.io/badge/xAI-SuperGrok_OAuth-111827?style=flat-square" alt="xAI SuperGrok OAuth">
  <img src="https://img.shields.io/badge/Theme-Spring_Festival_%26_iOS27-C8232C?style=flat-square" alt="Spring Festival & iOS27 Theme">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.12.0-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22.12.0">
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-Apache--2.0-2563EB?style=flat-square" alt="Apache-2.0 License">
  </a>
</p>

<p>
  <a href="#-项目定位与核心亮点">核心亮点</a> ·
  <a href="#-系统架构与核心工作流">系统架构</a> ·
  <a href="#-源码目录结构">目录结构</a> ·
  <a href="#-快速开始-run-from-source">快速开始</a> ·
  <a href="#-配置与进阶文档">配置文档</a> ·
  <a href="#-贡献指南与开源协议">开源协议</a>
</p>

<p>
  <a href="api_model_integration/README.md">English Module Docs</a> ·
  <a href="api_model_integration/README_zh.md">简体中文模块说明</a> ·
  <a href="gemini的Vertex和Studio模型分别接入antigravity与Hermes的说明.md">Gemini Vertex / AI Studio 接入指南</a> ·
  <a href="源码改动盘点.md">源码改动盘点</a>
</p>

</div>

---

## ✨ 项目定位与核心亮点

本项目为独立桌面版 **Antigravity Desktop（已实测适配 `2.33.0`–`2.43.1`）** 提供一套**100% 独立、零 Python 依赖、声明式配置与可逆增量注入**的第三方大模型接入与 UI 增强体系。它原生内嵌 Hermes 同构配置引擎（`hermes_models.yaml` + `.env`）、零依赖统一出站代理引擎（支持 v2rayN / Clash 系统代理、PAC 与 HTTP/HTTPS/SOCKS5 代理）、免重启热刷新链路、全厂商 4 层通用思考路由与流内泛 400 自动降级学习代理、官方 Cloud Code 容错透传层，以及纯运行时 CDP 昼夜液态玻璃主题、全界面汉化（支持局内一键切换原版英文）与实时遥测守护进程。

| 能力维度 | 传统接入 / 手动魔改方案 | 本项目方案（Standalone Hermes-Compatible Patch） | 核心源码入口 |
| :--- | :--- | :--- | :--- |
| **运行依赖与配置解耦** | 需独立部署 Python / 外部代理服务，或把密钥与模型混存在单一 JSON 文件中 | **纯 TypeScript 零外部运行依赖**；拓扑声明存于 `~/.gemini/antigravity/hermes_models.yaml`，密钥隔离存于 `.env`，支持原子读写与占位符过滤 | [`src/hermes/configLoader.ts`](api_model_integration/src/hermes/configLoader.ts)<br>[`src/hermes/configWriter.ts`](api_model_integration/src/hermes/configWriter.ts) |
| **零依赖出站代理与 v2rayN 支持** | Node.js 原生 `http/https.request` 忽略系统代理，不开 TUN 时直连超时/报 `ENOTFOUND` | 全量出站请求接入零依赖隧道引擎：支持 **v2rayN 系统代理（`127.0.0.1:10808` 混合/分协议）与 PAC 热切换**、HTTP/HTTPS `CONNECT`、SOCKS5/SOCKS5h（远端 DNS 解析）及环境变量 `HTTPS_PROXY`/`NO_PROXY`，回环流量强制直连 | [`src/proxy/outboundProxy.ts`](api_model_integration/src/proxy/outboundProxy.ts) |
| **xAI SuperGrok 会员 OAuth 登录** | 仅支持按量付费的 `XAI_API_KEY`，无法使用 SuperGrok / X Premium+ 订阅额度 | 内置官方 `auth.x.ai` OIDC + Device Code 免密钥一键登录，自动对接 `cli-chat-proxy.grok.com/v1` 并注入必需客户端头，内置单飞刷新锁与 HTTP 401 自动续期，兼容 `~/.hermes/auth.json` | [`src/hermes/xaiOAuth.ts`](api_model_integration/src/hermes/xaiOAuth.ts) |
| **第三方模型原生融合控制台** | 修改模型需重启客户端，外挂面板样式与原生设置页割裂 | 设置页原生融合呈现 **「第三方模型接入」**（32 个主流预设含 `xAI Grok 会员` + 自定义节点），去外层套娃框自适应浅/深色/玻璃/新春主题，支持免重启热刷新与**个人仓库一键自动检查更新** | [`src/customPreload.ts`](api_model_integration/src/customPreload.ts)<br>[`src/patchUpdate.ts`](api_model_integration/src/patchUpdate.ts) |
| **5 档思考与全厂商 4 层自适应** | 不同厂商思考参数不兼容，选错档位直接 HTTP 400 或 SSE 流内 `Invalid request` 中断 | 保留原生 `>` 五档并默认对支持 `high` 的模型启用 **`High`**；支持原生 **`Orchestrator / Executor`** 角色（含 `Gemini Helium`、菜单独立 `Executor` 行、非 Pro 账号与冷启动 `/connect-websocket` `GetMendelFlags` 第 0 帧即显）；统一捕获 HTTP `400/422`、SSE 首包与 JSON `error` 执行保守降级并持久化学习 7 天 | [`src/hermes/reasoningPolicy.ts`](api_model_integration/src/hermes/reasoningPolicy.ts)<br>[`src/proxy/customRequest.ts`](api_model_integration/src/proxy/customRequest.ts) |
| **官方 Cloud Code 与缓存容错** | 切换模型后历史 `thoughtSignature` / `thinking` 签名失效报 400、缺省工具 ID 每轮随机变化击穿前缀缓存，或缺少 Responses 协议支持 | 完整支持 **`OpenAI Chat` / `OpenAI Responses (/v1/responses)` / `Anthropic` / `Gemini Native`** 四协议翻译；保留 `thoughtSignature` 400 自动修复、**Cloud Code Claude `thinking` 签名异常自愈**、**确定性 SHA-256 工具调用 ID + 参数稳定序列化**、Anthropic `cache_control` 断点降级兜底与 **Gemini 4 Long Decode 多跳续传** | [`src/proxy.ts`](api_model_integration/src/proxy.ts)<br>[`src/proxy/translators/responses.ts`](api_model_integration/src/proxy/translators/responses.ts) |
| **内置浏览器 Chrome 风格网页翻译** | Antigravity 内置浏览器缺乏原生整页翻译，或悬浮窗遮挡网页正文与干扰 AI 浏览器子代理 | 隔离世界无损 DOM 翻译引擎（默认整页替换 + 0ms 还原原文 / 双语对照），地址栏原生嵌入 `G文` 按钮、Google 翻译优先 + Bing 自动回退 + 4000 条 LRU 缓存、右键菜单与 `Alt+T` 快捷键，并严格排除 `mcpAppViews`（`agy-mcp-app://`）及在 AI 子代理接管时自动静默 | [`src/browserTranslate.ts`](api_model_integration/src/browserTranslate.ts)<br>[`src/customPreload.ts`](api_model_integration/src/customPreload.ts) |
| **昼夜主题、贺岁新春与实时指标** | 硬改前端 bundle 易随小版本失效，且无法感知自定义模型上下文上限 | **纯运行时 CDP 非侵入守护进程**（`core/` 内核 + `user/` 2.5s 热重载），提供 **`贺岁新春`（昼·宣纸朱砂金 / 夜·宫灯墨金）**、`ios27` 液态玻璃、暖橙、冰蓝与深色预设，原型安全深度汉化（`2,308` 条 `2.43.1` 全量词库 + 0ms 局内中英文切换）与 SQLite 实时 `tok/s / TTFT / 压缩水位 / 费用` 胶囊 | [`theme-patch/core/daemon.mjs`](api_model_integration/theme-patch/core/daemon.mjs)<br>[`theme-patch/core/theme.css`](api_model_integration/theme-patch/core/theme.css) |
| **部署安全性与可逆回滚** | 覆盖原厂文件难还原，安装目录残留备份易影响客户端自更新 | 增量 AST 修补 `app.asar` 与语言服务器，**原厂备份统一外置至 `~/.gemini/antigravity/patch-backups`**，内置 `deploy.mjs --check / --restore` 与批处理回滚原件防误删护栏 | [`scripts/deploy.mjs`](api_model_integration/scripts/deploy.mjs)<br>[`scripts/runtime-patch.mjs`](api_model_integration/scripts/runtime-patch.mjs) |

---

## 🏗️ 系统架构与核心工作流

```mermaid
flowchart TD
    subgraph Client["Antigravity Desktop (Electron 2.33.0–2.43.1)"]
        UI["渲染层与两栏设置面板<br/>(customPreload.ts)"]
        IPC["主进程安全 IPC 桥 & 免重启热刷新<br/>(customIpc.ts · LS Connect RPC + Redux 同步)"]
        Translate["内置浏览器网页翻译<br/>(browserTranslate.ts · Google/Bing 双引擎)"]
        Desktop["运行时入口加固<br/>(desktop.ts · 恢复 CDP 调试端口)"]
    end

    subgraph Config["~/.gemini/antigravity/ (用户数据完全外置)"]
        YAML["hermes_models.yaml<br/>(服务商、模型、5档思考与上下文上限)"]
        ENV[".env<br/>(API Keys 物理隔离存储)"]
        SLOTS["custom_model_identities.json & runtime_effort_caps.json<br/>(无冲突槽位映射 & 7 天自适应学习上限)"]
    end

    subgraph Proxy["本地回环代理与协议引擎 (127.0.0.1:50999)"]
        Router["请求分流器 (proxy.ts)"]
        Policy["5 档思考路由 & 400/422 降级学习缓存<br/>(reasoningPolicy.ts)"]
        CloudGuard["官方 Cloud Code 透传保护<br/>(thoughtSignature 400 重试 / 目录缓存)"]
        Trans["多协议翻译层<br/>(OpenAI Chat & Responses · Anthropic · Gemini Native)"]
    end

    subgraph ThemeDaemon["可选 CDP 主题与遥测守护进程 (theme-patch)"]
        Daemon["daemon.mjs<br/>(node:sqlite O(1) 增量遥测 + 2.5s 热重载)"]
        Inject["runtime.js + theme.css + i18n.json<br/>(ios27 液态玻璃 / 中英实时切换 / 实时指标胶囊)"]
    end

    UI <-->|"配置读写 / 模型自动发现"| IPC
    IPC <-->|"零依赖 YAML / dotenv 原子读写"| YAML
    IPC <-->|"凭据解析与脱敏掩码"| ENV
    YAML --> SLOTS

    Client -->|"模型请求"| Router
    Router -->|"官方原生模型"| CloudGuard
    Router -->|"自定义第三方模型"| Policy
    Policy --> Trans
    Trans -->|"HTTP 400/422 自动沿梯子降级重试"| Policy
    Trans -->|"OpenAI / Anthropic / Vertex / AI Studio / Ollama"| Upstream["31 个主流服务商 & 自定义中转节点"]

    Desktop -.->|"--remote-debugging-port=0 / 9222"| Daemon
    YAML -.->|"读取上下文窗口与模型定价"| Daemon
    Daemon -->|"CDP 实时注入"| Inject
    Inject -.->|"无损增强渲染与顶栏自愈"| UI
```

### 关键工程底座与技术深解

1. **零外部依赖的 Hermes 同构配置内核（`src/hermes/`）**
   - 内置纯 TypeScript 编写的 `yamlParser.ts`（支持嵌套映射、列表、行内 `{}`/`[]` 与奇偶反斜杠转义校验）与 `dotenv.ts`（优先读取 `.env` 并过滤占位符密钥），无需安装 Python 或本地 Hermes Agent。
   - `configWriter.ts` 对渲染层只返回 `maskSecret()` 脱敏掩码并采用原子写盘；`configLoader.ts` 与 `configWriter.ts` 对纯中文或非 ASCII 自定义节点自动生成带 SHA-256 短哈希的 `slugSegment` 与独立 `HERMES_CUSTOM_*_API_KEY`，杜绝模型 ID 冲突与 `.env` 密钥误覆盖。
2. **全厂商 4 层通用思考路由、全通道自愈降级与免重启热刷新（`src/hermes/reasoningPolicy.ts`、`src/proxy/customRequest.ts` & `src/customIpc.ts`）**
   - 保留 `Low / Medium / High / XHigh / Max` 五档与原生 `>` 二级折叠菜单（对支持 `high` 的原生与自定义系列统一设置默认思考档位 `defaultThinkingSuffix: 'high'`；`formatCompactModelDisplayName` 严格将渠道短标签 `(<shortTag>)` 置于档位后缀之前以防破坏原生分组）。
   - **4 层优先级路由 + 全通道捕获**：建立 `运行时实测学习上限 > /models 声明 supportedEfforts > 静态先验（含 DeepSeek V4/Flash 等） > 原样透传` 路由，同时拦截 HTTP `400/422`、HTTP `200` SSE 首包 `chunk.error` 与非流式 JSON `error`；对脱敏泛 400（如 NVIDIA NIM `Invalid request`）执行受限 2 步保守试探降级，仅在收到有效模型输出后才写入 7 天 TTL 的 `runtime_effort_caps.json`。
   - **配置变更免重启热刷新与冷启动角色秒显**：增删改模型、改名、切换思考档位或勾选原生 **`Orchestrator / Executor`** 角色后，通过 `markLocalCatalogFastRefresh()` + 回环 Connect RPC `GetAvailableModels(forceRefresh: true)`（单飞 + 尾随重跑锁）+ `orchestrator-model-roles` 与 Hub 状态同步即时生效；同时在主世界回环 `/connect-websocket` 上拦截 `GetMendelFlags`，确保非 Pro 账号与冷启动第 0 帧即显角色选择器（含补齐 `Gemini Helium`）。
3. **官方 Cloud Code 容错、前缀缓存加固与多协议翻译（`src/proxy.ts`、`src/proxy/translators/` & `src/hermes/geminiNativeAdapter.ts`）**
   - 切模型或历史消息触发签名校验 HTTP 400 时，自定义 Gemini 通道启用 `forceThoughtSignatureSentinel`（`src/proxy/translators/google.ts` + `customRequest.ts`），Cloud Code Claude 通道按会话剥离失效 `thinking` 块并降级重试；原生模型列表请求具备磁盘缓存 `last_native_catalog.json` 与断连新 socket 重试兜底，并支持在 `/v1internal:listExperiments` 中无损合入自定义模型原生角色。
   - **OpenAI Responses API 与 Prompt Cache 加固**：新增 `responses.ts` 实现 `/v1/responses` 全双工 SSE/非流式翻译与工具调用回退去重；OpenAI 与 Anthropic 翻译器统一使用确定性工具调用 ID（`deriveDeterministicToolCallId`）与键序稳定序列化（`stableSerialize`）稳固前缀缓存命中率；Anthropic 协议自动注入 `cache_control` 断点（严格 ≤ 4 断点）并在网关拒收时自动降级重发。
   - 针对 Gemini 3.6+/4 自动清理废弃的 `temperature / topP / topK`，并在 `finishReason: CONTINUATION` 时通过 `continuationToken` 执行多跳长输出续传并合并 Token 用量；OpenAI 思考模型耗尽 `max_tokens` 时正确透传 `MAX_TOKENS` 防止空输出静默失败。
4. **内置浏览器 Chrome 风格网页翻译与 CDP 液态玻璃主题（`src/browserTranslate.ts`、`src/desktop.ts` & `theme-patch/`）**
   - `browserTranslate.ts` 在独立隔离世界（`TRANSLATE_ISOLATED_WORLD_ID = 9942`）运行无损 DOM 翻译，默认整页替换（`replace`）并支持 0ms 还原原文与双语对照；主进程 `net.fetch` 走系统代理绕过 CSP/CORS，默认 Google 翻译批量 POST 优先并在异常时无缝回退 Bing 翻译；渲染层在地址栏最右侧原生嵌入 `G文` 图标、提供右键菜单与 `Alt+T` / `Alt+Shift+T` 快捷键，且在 AI 浏览器子代理接管标签页时自动静默。
   - 补回 `2.33.0+` 客户端移除的默认 `--remote-debugging-port=0` 供 CDP 连接；修复内置浏览器透明打孔黑边、`2.35.2+` 顶栏对齐与防重叠自愈、Windows `titleBarOverlay` 冷启动纯白块自愈、侧边栏展开态冗余 Tooltip 抑制，并取消最新一轮对话原生 `75cqh` 底部空白撑高。
   - `theme-patch/core/daemon.mjs` 在 Node.js `>= 22.13.0` 自动解锁 `node:sqlite` `O(1)` 增量会话遥测，实时读取 `hermes_models.yaml` 上下文上限展示 `tok/s / TTFT / 压缩水位 / 费用` 胶囊，支持 `user/` 层 2.5 秒热重载；并内置**局内中/英文即时切换**（外观界面 `主题模式` 行 `[ 中 | EN ]` 胶囊 + 指标悬停卡片右上角单键），切英文时秒级调用 `restoreAllTranslations` 无损还原官方英文，并同步将主题/指标自建 UI 切为英文后持久化至 `user/config.json`。

---

## 📁 源码目录结构

```text
antigravity-api-patch/
├── .github/workflows/ci.yml                # GitHub Actions 跨平台自动构建、测试、Lint 与 dist 一致性校验
├── .env.example                            # 脱敏 API 密钥环境变量模板（供复制到 ~/.gemini/antigravity/.env）
├── .gitignore                              # 严密忽略 node_modules、release/、运行时密钥、缓存与字体二进制
├── LICENSE                                 # Apache License 2.0 开源协议
├── README.md                               # 项目主文档
├── Antigravity原厂恢复.bat                  # Windows 一键恢复官方原厂文件脚本（升级前安全还原，保留模型与主题配置）
├── Antigravity自动更新补丁.bat              # Windows 一键从个人仓库检查、拉取最新 Release、预检并自动重打重启脚本
├── Antigravity补丁重打.bat                  # Windows 一键重打脚本（含回滚现场防误删护栏、模型补丁 + 主题同步 + 实机验证）
├── gemini的Vertex和Studio模型分别接入antigravity与Hermes的说明.md  # Vertex Express / AI Studio 双渠道深度指南
├── 源码改动盘点.md                          # 全量源码模块与重构改动盘点文档
└── api_model_integration/                  # 核心 TypeScript 补丁与主题守护工程
    ├── package.json                        # 工程脚本（build / test / lint / doctor / update:check / update:prepare / patch:check / patch:restore / audit:i18n）
    ├── repatch.bat / deploy.ps1 / deploy.sh / deploy_linux.sh  # 跨平台补丁执行入口
    ├── src/
    │   ├── desktop.ts / main.ts / preload.ts          # Electron 主进程与预加载入口挂钩（含 2.33.0+ CDP 端口恢复）
    │   ├── browserTranslate.ts                        # 内置浏览器 Chrome 风格网页翻译（隔离 mcpAppViews + Google/Bing 双引擎）
    │   ├── customPreload.ts / customIpc.ts            # 设置页两栏交互控制台、免重启热刷新与地址栏 G文 翻译入口
    │   ├── proxy.ts                                   # 本地回环代理主路由与 Cloud Code 容错透传层
    │   ├── hermes/                                    # 独立 Hermes 同构核心引擎（9 个零依赖纯 TS 模块）
    │   │   ├── dotenv.ts / yamlParser.ts              # 零依赖 .env 与 YAML 解析器
    │   │   ├── providerRegistry.ts                    # 31 个服务商预设、别名归一化与紧凑渠道标签格式化
    │   │   ├── configLoader.ts / configWriter.ts      # 原子配置读写、密钥掩码、原生 > 子菜单展开与防撞哈希
    │   │   ├── modelDiscovery.ts                      # 多协议模型自动发现（含 supportedEfforts 透传）与磁盘缓存引擎
    │   │   ├── reasoningPolicy.ts                     # 4 层通用思考路由与全通道 400 降级学习缓存
    │   │   ├── geminiNativeAdapter.ts                 # Vertex Express / AI Studio 规范化与 Gemini 4 Long Decode 续传
    │   │   └── anthropicAdapter.ts                    # Claude 4.6+ / MiniMax M3 自适应思考适配
    │   ├── proxy/                                     # 代理子系统（modelCatalog、cloudCodeRouting、subagentRouting、customRequest、requestOptions、translators/{openai,responses,anthropic,google}）
    │   └── __tests__/                                 # 50 组 Vitest 单元与夹具部署测试（1,288 passed, 2 skipped）
    ├── dist/                                          # 与 src/ 严格同步的预编译 JS 产物（CI 自动校验一致性）
    ├── scripts/                                       # deploy.mjs / runtime-patch.mjs / language-server-binary-patch.mjs / doctor.mjs / update-preflight.mjs / audit-i18n.mjs / i18n-ignore.json
    ├── docs/                                          # compatibility / configuration / providers / feature-parity 专题文档
    └── theme-patch/                                   # 昼夜液态玻璃主题、全界面汉化与 SQLite 实时指标守护进程
        ├── README.md                                  # 主题配置、汉化架构与热重载使用说明
        ├── install.mjs                                # 跨平台生命周期 CLI（doctor / install / verify / rollback / uninstall）
        ├── core/                                      # manifest.json / daemon.mjs / runtime.js / theme.css / i18n.json
        └── user/                                      # 升级无损保留的个人改装层（config.json / custom.css / custom.js / i18n.override.json）
```

---

## 🚀 快速开始 (Run from Source)

### 1. 环境要求

- **Node.js `>= 22.12.0`**（推荐 **`>= 22.13.0`**，以自动解锁主题补丁基于 `node:sqlite` 的实时会话指标胶囊）
- 独立桌面版 **Antigravity Desktop**（已验证支持 **`2.33.0`–`2.43.1`**）
- 执行补丁注入或还原前，请先**完全关闭 Antigravity 客户端与 `language_server` 进程**

> [!IMPORTANT]
> 所有个人模型声明与 API 密钥均独立存放在用户目录 `~/.gemini/antigravity/`（Windows 为 `%USERPROFILE%\.gemini\antigravity\`），与本源码仓库完全解耦。切勿将 `.env` 或包含个人端点的 `hermes_models.yaml` 提交至任何代码仓库。

### 2. 克隆源码、构建并运行全量测试

```bash
git clone https://github.com/cnsunsz/antigravity-api-patch.git
cd antigravity-api-patch/api_model_integration

npm ci --ignore-scripts
npm run build
npm test
npm run lint
```

### 3. 预检、注入模型补丁与安装主题守护

```bash
# 1. 只读预检（不修改任何客户端文件，验证钩子与版本兼容性）
node scripts/deploy.mjs --check --patch-language-server

# 2. 注入第三方自定义模型补丁（原厂备份自动外置至 ~/.gemini/antigravity/patch-backups）
node scripts/deploy.mjs --patch-language-server

# 3. 运行只读健康诊断
npm run doctor

# 4. （可选）在 api_model_integration/ 下安装昼夜液态玻璃主题、深度汉化与实时指标守护进程
node theme-patch/install.mjs doctor
node theme-patch/install.mjs install
# 启动 Antigravity 客户端后执行实机验收：
node theme-patch/install.mjs verify --wait
```

> [!TIP]
> **Windows 用户便捷入口**：在克隆完成的仓库根目录可直接运行 [`Antigravity补丁重打.bat`](Antigravity补丁重打.bat)，脚本会先完成编译与只读兼容性预检（默认附带 `--patch-language-server`，预检不通过则不关闭客户端），确认通过后再自动关闭进程、校验无残留回滚现场、注入模型补丁、同步安装 `theme-patch` 并在重启 Antigravity 后执行实时窗口验证。

### 4. 客户端升级前预检与一键还原

```bash
# Antigravity 官方升级前预检
cd api_model_integration
node scripts/update-preflight.mjs check --resources "/path/to/Antigravity/resources" --json

# 如需完全还原官方原始客户端文件与主题
node scripts/deploy.mjs --restore
node theme-patch/install.mjs uninstall
```

---

## ⚙️ 配置与进阶文档

注入补丁并打开 Antigravity 后，推荐直接进入 **设置 → 模型与用量 → 第三方模型接入** 完成可视化填 Key、xAI 会员一键登录、自动发现模型、5 档思考勾选与补丁自动检查更新；也可以直接编辑 `~/.gemini/antigravity/` 下的声明式配置文件。

<details>
<summary><b>展开查看 <code>~/.gemini/antigravity/.env</code> 与 <code>hermes_models.yaml</code> 配置示例</b></summary>

1. **参考根目录 [`.env.example`](.env.example) 创建 `~/.gemini/antigravity/.env`**：

```env
# 按需填写你实际使用的服务商密钥（未使用的留空或删除）
OPENAI_API_KEY=your_openai_api_key
ANTHROPIC_API_KEY=your_anthropic_api_key
# Google AI Studio（gemini 预设，AIzaSy... 密钥）
GOOGLE_API_KEY=your_google_ai_studio_key
# Google Vertex AI Express（vertex-express 预设，AQ. 密钥，替换 <PROJECT_ID> 为 GCP 项目 ID）
VERTEX_EXPRESS_API_KEY=your_vertex_express_aq_key
VERTEX_EXPRESS_BASE_URL=https://aiplatform.googleapis.com/v1beta1/projects/<PROJECT_ID>/locations/global/publishers/google
# 注：同时向下兼容旧版 GEMINI_API_KEY / GEMINI_BASE_URL（如 3.8-flash 短地址 https://aiplatform.googleapis.com/v1beta1/publishers/google）
XIAOMI_API_KEY=your_xiaomi_mimo_api_key
OPENROUTER_API_KEY=your_openrouter_api_key
NVIDIA_API_KEY=your_nvidia_nim_api_key
```

2. **示例 `~/.gemini/antigravity/hermes_models.yaml`**：

```yaml
providers:
  xiaomi:
    name: Xiaomi MiMo
    provider: xiaomi
    base_url: https://api.xiaomimimo.com/v1
    key_env: XIAOMI_API_KEY
    api_mode: chat_completions
    models:
      mimo-v2.6-pro:
        thinking_levels: [low, medium, high, xhigh]
      mimo-v2.6-flash:
        thinking_levels: [low, medium, high, xhigh]

  google_ai_studio:
    name: Google AI Studio
    provider: gemini
    base_url: https://generativelanguage.googleapis.com/v1beta
    key_env: GOOGLE_API_KEY
    api_mode: gemini_native
    supports_vision: true
    models:
      gemini-3.8-flash:
        thinking_levels: [low, medium, high, xhigh]

  vertex_express:
    name: Google Vertex Express
    provider: vertex-express
    base_url: ${VERTEX_EXPRESS_BASE_URL}
    key_env: VERTEX_EXPRESS_API_KEY
    api_mode: gemini_native
    supports_vision: true
    models:
      gemini-4-argon:
        thinking_levels: [low, medium, high, xhigh]
      gemini-4-neon:
        thinking_levels: [low, medium, high, xhigh]
```

</details>

<details>
<summary><b>展开查看全量专题文档索引</b></summary>

| 专题 | 文档路径 |
| :--- | :--- |
| 兼容性、外置备份与还原机制 | [`api_model_integration/docs/compatibility.md`](api_model_integration/docs/compatibility.md) |
| 配置字段、5 档思考路由与上下文压缩 | [`api_model_integration/docs/configuration.md`](api_model_integration/docs/configuration.md) |
| 31 个服务商预设、端点规范与故障回退 | [`api_model_integration/docs/providers.md`](api_model_integration/docs/providers.md) |
| 功能模块边界与源码实现说明 | [`api_model_integration/docs/feature-parity.md`](api_model_integration/docs/feature-parity.md) |
| Gemini Vertex Express 与 AI Studio 双渠道接入说明 | [`gemini的Vertex和Studio模型分别接入antigravity与Hermes的说明.md`](gemini的Vertex和Studio模型分别接入antigravity与Hermes的说明.md) |
| 昼夜液态玻璃主题、汉化与热重载改装指南 | [`api_model_integration/theme-patch/README.md`](api_model_integration/theme-patch/README.md) |
| 全量源码重构与加固盘点 | [`源码改动盘点.md`](源码改动盘点.md) |

</details>

---

## 🤝 贡献指南与开源协议

- **参与贡献**：欢迎提交 Issue 反馈新版 Antigravity 兼容性或通过 Pull Request 补充新服务商预设与测试用例；提交前请确保在 `api_model_integration/` 下通过 `npm run build`、`npm test`、`npm run lint` 以及 `git diff --exit-code -- dist`（若改动 `theme-patch/core/`，需先运行 `node theme-patch/install.mjs build-manifest` 同步校验清单）。
- **开源协议**：本项目基于 [Apache License 2.0](LICENSE) 协议开源。
