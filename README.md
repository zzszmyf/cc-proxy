# cc-proxy

Zero-dependency local Anthropic Messages failover proxy for **Claude Code** — built for seamless automatic account/provider switching on rate limits (e.g., **OpenCode Go → DeepSeek Official API**), with model ID rewriting, SSE streaming pass-through, gzip request decoding, and automatic cooldown recovery.

> 零依赖本地 Claude Code 限流自动切号代理：主力（如 OpenCode Go）触发 429/5xx 时，在同一次请求内无感切换至兜底上游（如 DeepSeek 官方 API），冷却结束后自动探活切回主力，支持实时手动切号而无需重启 Claude Code。

---

## Architecture

```text
Claude Code (ANTHROPIC_BASE_URL=http://127.0.0.1:18789)
  │
  ▼
cc-proxy (Node.js 22+, zero npm dependencies, native --use-env-proxy)
  ├─ [Priority 1] OpenCode Go        (dynamic `opencode-console token --json` or static key)
  │     └── 429 / 402 / 5xx / timeout ──► enters cooldown (respects Retry-After)
  ├─ [Priority 2] DeepSeek Official  (auto model rewrite: opencode-go/* -> deepseek-flash[1m])
  └─ [Priority N] Any additional Anthropic-compatible upstream account
```

## Features

- **Request-level seamless failover**: Retries the next upstream *before* writing response bytes to Claude Code when `429`, `402`, `5xx`, or TTFB timeout occurs.
- **Zero-cost half-open recovery**: Honors `Retry-After` headers (capped at 2h) or stepped backoff (`2m -> 5m -> 15m -> 30m`), then uses the next real request to probe recovery — no synthetic health-check token burn.
- **Model ID mapping**: Rewrites model names per upstream (e.g., `opencode-go/deepseek-v4.1-flash` → `deepseek-flash[1m]`, `opencode-go/claude-haiku-5-5` → `deepseek-flash`), including `gzip` / `deflate` / `br`-compressed large JSON request bodies.
- **Flexible auth providers**: Supports dynamic CLI token helpers (`command`, e.g., `opencode-console token --json` with expiry caching and automatic 401 refresh), `.env` files (`envFile`), environment variables (`env`), and static keys (`static`).
- **Live control without restarting Claude Code**: Switch to a specific account (`cc-proxy pin <id>`), return to auto failover (`cc-proxy auto`), hot-reload config (`cc-proxy reload`), or inspect live status (`cc-proxy status`).
- **macOS `launchd` & notifications**: One-command background service installation (`cc-proxy install-launchd`) and desktop notifications on failover/recovery.
- **Zero dependencies**: Pure Node.js 22+ built-in modules (`node:http`, `node:zlib`, native `fetch` with `--use-env-proxy`).

---

## Requirements

- **Node.js 22+** (uses built-in `fetch` and `--use-env-proxy`)
- Claude Code CLI

---

## Quick Start

### 1. Install

```bash
git clone https://github.com/zzszmyf/cc-proxy.git
cd cc-proxy
npm link
```

### 2. Initialize configuration

```bash
cc-proxy init
```

This creates `~/.config/cc-proxy/config.json` (`chmod 600`) from [`config.example.json`](./config.example.json). Edit it to configure your upstream accounts.

#### Supported `auth` types

| `auth.type` | Example | Notes |
| :--- | :--- | :--- |
| `command` | `{ "type": "command", "command": "~/.local/share/opencode-console/cli/opencode-console", "args": ["token", "--json"], "header": "x-api-key" }` | Parses `{ access_token, expires_in }` or plain stdout; caches until 60s before expiry; refreshes once on 401 |
| `env` | `{ "type": "env", "envVar": "DEEPSEEK_API_KEY", "header": "bearer" }` | Reads from environment variable |
| `envFile` | `{ "type": "envFile", "path": "/path/to/.env", "key": "DEEPSEEK_API_KEY", "header": "bearer" }` | Hot-reloads when file mtime changes; avoids duplicating secrets |
| `static` | `{ "type": "static", "apiKey": "sk-...", "header": "bearer" }` | Direct API key in `chmod 600` config |

`auth.header` accepts `"bearer"` (`Authorization: Bearer ...`), `"x-api-key"` (`x-api-key: ...`), or `"both"`.

### 3. Start the proxy

**macOS (recommended — background `launchd` service):**

```bash
cc-proxy install-launchd
```

**Foreground / Linux / debugging:**

```bash
cc-proxy serve
```

### 4. Point Claude Code to `cc-proxy`

In `~/.claude/settings.json` (note: Claude Code's `settings.json` `env` block overrides shell env vars):

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://127.0.0.1:18789",
    "NO_PROXY": "127.0.0.1,localhost,::1",
    "no_proxy": "127.0.0.1,localhost,::1"
  }
}
```

> If you use a local HTTP/HTTPS proxy (e.g. `HTTP_PROXY=http://127.0.0.1:7890`), make sure `NO_PROXY` includes `127.0.0.1,localhost,::1` so Claude Code reaches `cc-proxy` directly while `cc-proxy` uses `--use-env-proxy` for upstream requests.

---

## CLI Commands

```bash
cc-proxy status [--json]     # Show live mode, upstream health, cooldowns, and counters
cc-proxy pin <id>            # Lock all traffic to one upstream (no Claude Code restart)
cc-proxy auto                # Resume automatic rate-limit failover
cc-proxy reset [id]          # Clear cooldowns and token caches immediately
cc-proxy reload              # Hot-reload ~/.config/cc-proxy/config.json
cc-proxy test [id]           # Send a minimal probe to verify each upstream
cc-proxy logs [-f]           # Inspect proxy logs (macOS LaunchAgent)
cc-proxy start|stop|restart  # Control macOS LaunchAgent service
```

---

## Development & Tests

```bash
npm test
```

## Roadmap & Design Docs

- [Architecture, Industry Research & Optimization Roadmap](./docs/architecture-and-optimization.md) — Prompt-cache-aware routing, long-session governance, cold-cache pruning, and `v1.1`–`v1.3` plans.

## License

[MIT](./LICENSE)
