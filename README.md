<div align="center">

<h1>Antigravity Third-Party Model &amp; Theme Patch</h1>

<p>
  <strong>面向 Antigravity Desktop（<code>2.33.0</code>–<code>2.43.1</code>）的第三方模型接入、xAI 会员 OAuth、v2rayN 系统代理适配、自动更新与贺岁新春 / iOS 27 昼夜主题补丁</strong>
</p>

<p>
  <a href="https://github.com/cnsunsz/antigravity-api-patch/actions/workflows/ci.yml">
    <img src="https://github.com/cnsunsz/antigravity-api-patch/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI">
  </a>
  <img src="https://img.shields.io/badge/Antigravity-2.33.0--2.43.1-111827?style=flat-square" alt="Antigravity 2.33.0-2.43.1">
  <img src="https://img.shields.io/badge/Proxy-v2rayN_%7C_PAC_%7C_SOCKS5-0EA5E9?style=flat-square" alt="v2rayN Proxy">
  <img src="https://img.shields.io/badge/xAI-SuperGrok_OAuth-1F2937?style=flat-square" alt="xAI OAuth">
  <img src="https://img.shields.io/badge/Theme-贺岁新春_%26_iOS27-C8232C?style=flat-square" alt="Theme">
  <img src="https://img.shields.io/badge/Node.js-%3E%3D22.12.0-339933?style=flat-square&logo=nodedotjs&logoColor=white" alt="Node.js >= 22.12.0">
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-Apache--2.0-2563EB?style=flat-square" alt="Apache-2.0">
  </a>
</p>

</div>

> [!NOTE]
> **原项目声明**：本项目基于 [Luofeng-Cloud/antigravity-api-patch](https://github.com/Luofeng-Cloud/antigravity-api-patch)（Apache-2.0 协议）进行二次开发与长期维护，版本号采用 **`v<Antigravity版本>.<迭代号>`** 格式（当前对齐官方 **`2.43.1`**，迭代版 **`v2.43.1.3`**）。

---

## 本分支核心增强

在原项目纯 TypeScript 第三方模型接入与主题守护的基础上，本仓库新增并打磨了以下 5 项核心能力：

### 1. 零依赖统一出站代理（彻底解决 v2rayN 非 TUN 模式断连）
- **源码**：[`api_model_integration/src/proxy/outboundProxy.ts`](api_model_integration/src/proxy/outboundProxy.ts)
- **问题解决**：Node.js 原生 `http/https.request` 会忽略 Windows 系统代理与代理环境变量，导致在 v2rayN 系统代理/PAC 模式下直连超时（`120s timeout` / `socket hang up` / `ENOTFOUND`）。
- **实现能力**：
  - **决策优先级**：回环地址强制直连（`localhost` / `127.0.0.0/8` / `::1`） → 环境变量（`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY` / `NO_PROXY`） → Electron `session.defaultSession.resolveProxy`（**热感知 v2rayN 系统代理与 PAC，切换免重启**） → Windows 注册表 `Internet Settings` 兜底（同时兼容 `127.0.0.1:10808` 混合端口与 `http=...;https=...;socks=...` 分协议格式）。
  - **全协议原生隧道**：内置 HTTP/HTTPS `CONNECT`（含 Basic Auth）、SOCKS5/SOCKS5h（域名始终远端 DNS 解析，根治 DNS 污染）与 SOCKS4a；支持多级 PAC 候选故障转移，以及纯 SOCKS5 本地端口被误填为无前缀代理地址时的自动降级。
  - **全量接入**：已覆盖 `proxy.ts`、`cloudCodeRouting.ts`、`customRequest.ts`、`modelDiscovery.ts` 全部 8 处外部出站请求。

### 2. 各大 AI 官方 Plan / 会员 OAuth 免密钥登录
- **源码**：[`api_model_integration/src/hermes/xaiOAuth.ts`](api_model_integration/src/hermes/xaiOAuth.ts)、[`api_model_integration/src/hermes/planOAuth.ts`](api_model_integration/src/hermes/planOAuth.ts)
- **覆盖范围**：
  - **`xAI Grok 会员 (SuperGrok)`**（`xai-oauth`）：OIDC + Device Code 一键登录，自动路由 `cli-chat-proxy.grok.com` 并注入必需请求头。
  - **`ChatGPT / Codex Plan (OAuth)`**（`openai-codex`）：OpenAI Device Code 登录，自动提取 JWT `ChatGPT-Account-ID` 与驻留区头，直连 `chatgpt.com/backend-api/codex`（兼容 `~/.codex/auth.json` 与 `~/.hermes/auth.json`）。
  - **`MiniMax Coding Plan 国际 / 国内 (OAuth)`**（`minimax-oauth` / `minimax-oauth-cn`）：官方 User Code + PKCE S256 登录，Anthropic Messages Bearer 自动续期。
  - **`Nous Portal (OAuth)`**（`nous`）：官方 Device Code 登录与推理域名白名单校验。
  - **`OpenRouter` OAuth PKCE**：支持在「OpenRouter」密钥行一键「OAuth 获取 Key」，本地回环回调自动换取并写入 `OPENROUTER_API_KEY`。
  - **`Qwen Portal (OAuth 兼容)`**（`qwen-oauth`）：兼容自动刷新本机已有 `~/.qwen/oauth_creds.json`（官方已于 2026-04-15 停用新 OAuth，新用户推荐 Alibaba Cloud Coding Plan）。
- **安全与稳定性**：所有令牌原子保存在 `~/.gemini/antigravity/`（`0600` 权限），绝不向渲染层泄露明文；内置单飞刷新锁（防并发消耗单次轮换 `refresh_token`）与 HTTP 401 自动强刷重试。

### 3. 昼夜双态「贺岁新春」主题（宣纸绛红香槟金）
- **源码**：[`theme-patch/core/theme.css`](api_model_integration/theme-patch/core/theme.css)、[`runtime.js`](api_model_integration/theme-patch/core/runtime.js)、[`daemon.mjs`](api_model_integration/theme-patch/core/daemon.mjs)
- **配色设计（60-30-10 高级克制美学）**：
  - **浅色·宣纸朱砂金（`spring-festival`）**：60% 宣纸象牙白（`#FBF9F5`）+ 浅米宣灰侧栏（`#F4EFE7`），30% 松烟墨文字（`#231C19`），10% 宫灯绛红（`#B8292F`）与香槟金细线（`#D4AF37`），首页右上角含极淡雅窗棂梅影暗纹（聊天区 100% 纯净无干扰）。
  - **深色·黑曜宫灯金（`dark-spring`）**：黑曜红檀墨底（`#141010`）+ 乌木侧栏（`#0E0A0A`）+ 御窑暗绯选中态（`#2B1D1D`）+ 香槟金细线描边（`#E6C567`），昼夜切换自动配对。
- **`ios27` 液态玻璃主题**：`PART V` 核心规则与原分支保持 100% 一致，未做破坏性改动。

### 4. 「第三方模型接入」原生页面融合 UI
- **源码**：[`api_model_integration/src/customPreload.ts`](api_model_integration/src/customPreload.ts)
- 将原设置页标题精简为 **「第三方模型接入」**，移除外层套娃边框大盒子，改为与上方原生「Gemini API 密钥」区块同源的透明平铺 + 柔和毛玻璃圆角卡片 + 原生分段胶囊 Tab，自然融入浅色、深色、`ios27` 液态玻璃与贺岁新春主题。

### 5. 个人仓库自动更新与一键原厂恢复
- **自动更新**：[`src/patchUpdate.ts`](api_model_integration/src/patchUpdate.ts) + [`scripts/self-update.mjs`](api_model_integration/scripts/self-update.mjs) + [`Antigravity自动更新补丁.bat`](Antigravity自动更新补丁.bat)
  - 仅同步本仓库（`cnsunsz/antigravity-api-patch`）最新 Release；设置页内置「检查补丁更新」与「一键更新并重启」入口，自动拉起独立终端经本地代理完成拉取、编译、只读预检、注入与重启，支持 Git 仓库与 ZIP 便携目录双模式。
- **一键恢复**：[`Antigravity原厂恢复.bat`](Antigravity原厂恢复.bat)
  - 官方客户端推送更新前双击即可关闭进程并事务化还原原厂 `app.asar` 与 `language_server.exe`，完整保留 `~/.gemini/antigravity/` 下的模型配置、密钥与主题个人设置（支持 `--with-theme` 连同主题守护一起卸载）。

---

## 完整功能总览

| 模块 | 核心能力 | 主要源码 |
| :--- | :--- | :--- |
| **本地回环代理网关** | 监听 `127.0.0.1:50999`，支持 OpenAI Chat、OpenAI Responses (`/v1/responses`)、Anthropic Messages、Gemini Native 四协议翻译；内置 Cloud Code 容错透传、`thoughtSignature`/Claude `thinking` 签名自愈与 Gemini Long Decode 续传 | [`src/proxy.ts`](api_model_integration/src/proxy.ts)<br>[`src/proxy/`](api_model_integration/src/proxy) |
| **32 个预设与 5 档思考路由** | 零 Python 依赖 YAML / `.env` 原子配置；支持 `Low / Medium / High / XHigh / Max` 五档与原生 `Orchestrator / Executor` 角色；捕获 HTTP 400/422 与流内错误自动降级并记忆 7 天；配置修改免重启热刷新 | [`src/hermes/`](api_model_integration/src/hermes)<br>[`src/customIpc.ts`](api_model_integration/src/customIpc.ts) |
| **内置浏览器网页翻译** | 隔离世界无损 DOM 翻译，地址栏原生 `G文` 图标、`Alt+T` 快捷键、Google 优先 + Bing 自动回退，AI 浏览器子代理接管时自动静默 | [`src/browserTranslate.ts`](api_model_integration/src/browserTranslate.ts) |
| **主题、图标、命名、汉化与实时指标** | 纯运行时 CDP 守护进程，提供全厂商 AI 品牌模型图标（28 家 Logo，模型选择器按钮/下拉菜单/Executor 子菜单全覆盖）与原生风格模型命名统一（重名自动保留来源标签），`贺岁新春` / `ios27` 液态玻璃 / `夏日暖橙` / `清透冰蓝` / `极夜炭灰` / `暗夜深蓝`；2,308 条 `2.43.1` 全量汉化词库（0ms 局内中英切换）与基于 `node:sqlite` 的 `tok/s / TTFT / 上下文水位 / 费用` 实时胶囊 | [`theme-patch/`](api_model_integration/theme-patch) |
| **可逆安全部署** | 增量 AST 修补 `app.asar` 与 `language_server.exe`，原厂备份外置至 `~/.gemini/antigravity/patch-backups`，内置 `--check` 预检、`--restore` 回滚与防误删护栏 | [`scripts/deploy.mjs`](api_model_integration/scripts/deploy.mjs) |

---

## 快速开始

### 环境要求
- **Node.js `>= 22.12.0`**（推荐 `>= 22.13.0`，解锁 `node:sqlite` 实时指标胶囊）
- 独立桌面版 **Antigravity Desktop**（`2.33.0`–`2.43.1`）

### Windows 一键脚本（推荐）

克隆仓库后，在仓库根目录直接双击使用对应批处理脚本：

| 脚本 | 用途 |
| :--- | :--- |
| [`Antigravity补丁重打.bat`](Antigravity补丁重打.bat) | 编译源码 → 只读兼容性预检 → 注入模型补丁 → 同步主题守护 → 重启并验收 |
| [`Antigravity自动更新补丁.bat`](Antigravity自动更新补丁.bat) | 自动经本地代理检查 `cnsunsz/antigravity-api-patch` 新 Release → 拉取编译 → 预检重打并重启（支持 `--force` 强制重打） |
| [`Antigravity原厂恢复.bat`](Antigravity原厂恢复.bat) | 官方客户端更新前一键还原原厂文件，保留个人模型、密钥与主题配置（加 `--with-theme` 可同步卸载主题守护） |

### 命令行构建与部署（Windows / macOS / Linux）

```bash
git clone https://github.com/cnsunsz/antigravity-api-patch.git
cd antigravity-api-patch/api_model_integration

npm ci --ignore-scripts
npm run build
npm test
npm run lint

# 只读兼容性预检（不改动客户端文件）
node scripts/deploy.mjs --check --patch-language-server

# 关闭 Antigravity 后执行注入
node scripts/deploy.mjs --patch-language-server

# （可选）安装主题、汉化与实时指标守护进程
node theme-patch/install.mjs install
```

### 官方客户端升级流程
1. 双击 [`Antigravity原厂恢复.bat`](Antigravity原厂恢复.bat) 将客户端还原为原厂文件。
2. 正常更新 Antigravity 官方客户端。
3. 双击 [`Antigravity补丁重打.bat`](Antigravity补丁重打.bat)（或 [`Antigravity自动更新补丁.bat`](Antigravity自动更新补丁.bat)）重新注入补丁。

---

## 用户配置目录说明

所有个人凭据、模型声明与原厂备份均保存在 `~/.gemini/antigravity/`（Windows 为 `%USERPROFILE%\.gemini\antigravity\`），与源码仓库完全隔离：

| 文件 / 目录 | 说明 |
| :--- | :--- |
| `hermes_models.yaml` | 第三方服务商、已启用模型、5 档思考等级与上下文窗口配置 |
| `.env` | 各服务商 API 密钥（参考 [`.env.example`](.env.example)），仅存于本地 |
| `xai_oauth.json` / `plan_oauth.json` | xAI 与各大 AI 官方 Plan OAuth 访问与刷新令牌（`0600` 权限，自动轮换续期） |
| `patch-update.json` | 记录本地源码目录与同步源仓库，供设置页「一键更新并重启」调用 |
| `patch-backups/` | 外置原厂 `app.asar` 与 `language_server.exe` 校验备份 |
| `theme-patch/user/` | 升级无损保留的主题偏好、自定义 CSS/JS 与词库覆盖 |

---

## 仓库目录结构

```text
antigravity-api-patch/
├── Antigravity补丁重打.bat                 # Windows 一键编译预检、注入与重启
├── Antigravity自动更新补丁.bat             # Windows 个人仓库一键自动更新与重打
├── Antigravity原厂恢复.bat                 # Windows 升级前一键原厂恢复
├── .env.example                            # API 密钥环境变量示例
├── api_model_integration/
│   ├── src/
│   │   ├── proxy.ts                        # 本地回环代理主路由
│   │   ├── patchUpdate.ts                  # 个人 GitHub 仓库版本检查与外部更新触发
│   │   ├── customPreload.ts / customIpc.ts # 「第三方模型接入」融合 UI、热刷新与 IPC 桥
│   │   ├── browserTranslate.ts             # 内置浏览器网页翻译引擎
│   │   ├── desktop.ts                      # 运行时入口挂钩与 CDP 端口恢复
│   │   ├── hermes/                         # 配置解析、模型发现、5 档思考路由与 xaiOAuth.ts
│   │   ├── proxy/                          # outboundProxy.ts、多协议翻译器与路由容错
│   │   └── __tests__/                      # 55 组 Vitest 单元与部署夹具测试（1,324 passed）
│   ├── scripts/                            # deploy.mjs / self-update.mjs / doctor.mjs / audit-i18n.mjs 等
│   ├── theme-patch/                        # 昼夜主题（含贺岁新春与 ios27）、汉化与 SQLite 实时指标守护
│   └── dist/                               # 与 src/ 严格同步的预编译产物
└── LICENSE                                 # Apache License 2.0
```

---

## 致谢与开源协议

- 原项目：[Luofeng-Cloud/antigravity-api-patch](https://github.com/Luofeng-Cloud/antigravity-api-patch)
- xAI OAuth 协议参考：[NousResearch/hermes-agent](https://github.com/NousResearch/hermes-agent)
- 开源协议：遵循 [Apache License 2.0](LICENSE)
