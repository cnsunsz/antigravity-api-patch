<h1 align="center">Antigravity Custom Model Enabler (Standalone Hermes Edition)</h1>

<p align="center">
  <strong>Your providers. Your local models. Inside Antigravity Desktop.</strong><br>
  Zero-dependency Hermes-compatible model configuration, unified 5-level reasoning router, and frosted UI theme patch.
</p>

<p align="center">
  <a href="https://github.com/Luofeng-Cloud/antigravity-api-patch/actions/workflows/ci.yml"><img src="https://github.com/Luofeng-Cloud/antigravity-api-patch/actions/workflows/ci.yml/badge.svg?branch=main" alt="CI"></a>
  <a href="#run-from-source"><img src="https://img.shields.io/badge/Node.js-22.12%2B-339933?logo=nodedotjs&logoColor=white" alt="Node.js 22.12 or newer"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache--2.0-2563eb" alt="Apache License 2.0"></a>
</p>

<p align="center">
  <strong>English</strong> · <a href="README_zh.md">简体中文</a>
</p>

---

## Key Capabilities

- **100% Standalone Hermes-Style Config**: Stores provider/model declarations in `~/.gemini/antigravity/hermes_models.yaml` and secrets in `~/.gemini/antigravity/.env` — no Python or Hermes Agent runtime required.
- **Visual Settings Management**: Accordion provider credentials/base URL setup, multi-protocol model discovery (OpenAI `/models`, Anthropic `/v1/models`, Gemini `/v1beta/models`, Ollama `/api/tags`, Vertex Express fallback), model search/checklists, thinking-level toggles, and inline model renaming in [`src/customPreload.ts`](src/customPreload.ts).
- **Unified 5-Level Reasoning Effort Router**: Keeps `Low / Medium / High / XHigh / Max` independent with native `>` submenu grouping (`>= 2` levels), smart provider clamping & wire-shape adaptation (`src/hermes/reasoningPolicy.ts`), and automatic HTTP `400/422` downgrade + runtime caching in [`src/proxy/customRequest.ts`](src/proxy/customRequest.ts).
- **Protocol Translation & Antigravity Hardening**: Translates OpenAI, Anthropic, and Google Gemini protocols, preserves/recovers `thoughtSignature`, supports Gemini 4 multi-hop `continuationToken` Long Decode, handles `MAX_TOKENS` / `SAFETY` gracefully, and protects loopback/origin boundaries.
- **Optional Frosted UI Theme Patch**: Live metrics pill, i18n, and preset theme daemon under [`theme-patch/`](theme-patch/README.md).

## Documentation

| Topic | Document |
| --- | --- |
| Supported builds, backups & recovery | [`docs/compatibility.md`](docs/compatibility.md) |
| Configuration schema, thinking router & compaction | [`docs/configuration.md`](docs/configuration.md) |
| Providers, endpoints & fallback chains | [`docs/providers.md`](docs/providers.md) |
| Architecture & feature boundary | [`docs/feature-parity.md`](docs/feature-parity.md) |
| Frosted theme & live metrics daemon | [`theme-patch/README.md`](theme-patch/README.md) |

## Run from Source

Requires **Node.js 22.12.0+** and a supported standalone **Antigravity Desktop** installation (`2.33.0`–`2.43.1` verified). Always close Antigravity before deploying or restoring.

```sh
npm ci --ignore-scripts
npm run build
npm test
npm run lint
```

### Deploy, Check, or Restore

```sh
# Preflight without modifying files
node scripts/deploy.mjs --check --patch-language-server

# Apply patch (Windows wrapper: .\deploy.ps1 --patch-language-server or repatch.bat)
node scripts/deploy.mjs --patch-language-server

# Run read-only diagnostics
npm run doctor

# Restore verified original application files
node scripts/deploy.mjs --restore
```

Platform wrappers in this directory (`repatch.bat`, `deploy.ps1`, `deploy.sh`, `deploy_linux.sh`) forward CLI flags directly to `scripts/deploy.mjs`. External original backups are stored cleanly under `~/.gemini/antigravity/patch-backups`.

## Update Preflight (Before Official Antigravity Updates)

```sh
node scripts/update-preflight.mjs check --resources "C:\path\to\Antigravity\resources" --json
node scripts/update-preflight.mjs prepare --resources "C:\path\to\Antigravity\resources"
```

After updating Antigravity cleanly, rebuild (`npm run build`) and re-run `node scripts/deploy.mjs --check`.

## License

Licensed under the [Apache License 2.0](LICENSE).
