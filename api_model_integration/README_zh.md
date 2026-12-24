<h1 align="center">Antigravity 自定义模型接入补丁（独立 Hermes 同构版）</h1>

<p align="center">
  <strong>属于你的服务商。属于你的本地模型。独立运行于 Antigravity 桌面端。</strong><br>
  零外部依赖的 Hermes 声明式配置体系、统一 5 档思考路由与磨砂主题补丁。
</p>

<p align="center">
  <a href="https://github.com/Luofeng-Cloud/antigravity-api-patch/actions/workflows/ci.yml"><img src="https://github.com/Luofeng-Cloud/antigravity-api-patch/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="#从源码运行与部署"><img src="https://img.shields.io/badge/Node.js-22.12%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22.12 or newer"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-2563eb" alt="Apache License 2.0"></a>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

---

## 核心特性

- **100% 独立纯 TypeScript 实现**：模型声明写入 `~/.gemini/antigravity/hermes_models.yaml`，API 密钥隔离存入 `~/.gemini/antigravity/.env`，完全不依赖 Python 或本地 Hermes Agent。
- **可视化设置与多协议模型发现**：在 Antigravity 设置页内嵌「已选模型与思考等级」+「提供方与密钥」双栏控制台，支持一键探测 OpenAI、Anthropic、Gemini、Ollama 与自定义中转节点，支持单模型行内改名及一键恢复默认精简显示名（[`src/customPreload.ts`](src/customPreload.ts)）。
- **统一 5 档思考智能路由 & 400 自动降级**：完整保留 `Low / Medium / High / XHigh / Max` 五档及原生 `>` 二级子菜单折叠；[`src/hermes/reasoningPolicy.ts`](src/hermes/reasoningPolicy.ts) 内置主流模型先验映射（MiMo、Ollama Cloud、DeepSeek V4、GLM-5.x、Kimi K2/K3、Claude 4.6/4.7+、Gemini 3/4、OpenRouter、MiniMax M3），未知模型遇 HTTP `400/422` 拒绝时自动沿梯子降级重试并按 `(apiUrl, model)` 缓存可用上限。
- **协议转换与稳定性防线**：原生保留 `thoughtSignature` 400 自动修复、Gemini 4 Long Decode 多跳续传（`continuationToken`）、推理耗尽 `max_tokens` 时正确透传 `MAX_TOKENS`（避免空输出报错）及本地回环安全校验。
- **可选主题与上下文监控守护（`theme-patch`）**：支持基于 `hermes_models.yaml` 的上下文上限与消费估算徽章（[`theme-patch/README.md`](theme-patch/README.md)）。

## 相关文档

| 主题 | 文档 |
| --- | --- |
| 兼容性、外置备份与还原恢复 | [`docs/compatibility.md`](docs/compatibility.md) |
| 配置字段、思考路由与上下文压缩 | [`docs/configuration.md`](docs/configuration.md) |
| 服务商预设、端点与故障回退链 | [`docs/providers.md`](docs/providers.md) |
| 功能模块边界与源码实现说明 | [`docs/feature-parity.md`](docs/feature-parity.md) |
| 主题与实时监控模块说明 | [`theme-patch/README.md`](theme-patch/README.md) |

## 从源码运行与部署

环境要求：**Node.js 22.12.0+** 与受支持的独立桌面版 **Antigravity**（已验证 `2.33.0`–`2.43.1`）。注入补丁或还原前请先完全关闭 Antigravity 主程序与语言服务器。

```sh
npm ci --ignore-scripts
npm run build
npm test
npm run lint
```

### 检查、注入与还原

```sh
# 预检（只读，不改动任何文件）
node scripts/deploy.mjs --check --patch-language-server

# 注入补丁（Windows 亦可使用 .\deploy.ps1 --patch-language-server 或 repatch.bat）
node scripts/deploy.mjs --patch-language-server

# 只读诊断
npm run doctor

# 还原为官方原始程序文件
node scripts/deploy.mjs --restore
```

原始备份外置存放于 `~/.gemini/antigravity/patch-backups`，避免污染安装目录或触发官方升级时的路径长度限制。

## 官方版本升级前预检

```sh
node scripts/update-preflight.mjs check --resources "C:\path\to\Antigravity\resources" --json
node scripts/update-preflight.mjs prepare --resources "C:\path\to\Antigravity\resources"
```

升级完成后，重新执行 `npm run build` 与 `node scripts/deploy.mjs --check` 确认钩子兼容性后再注入。

## 开源协议

基于 [Apache License 2.0](LICENSE) 开源。
