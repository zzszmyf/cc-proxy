# cc-proxy

Zero-dependency local Anthropic Messages **smart cost-optimal & failover proxy** for **Claude Code** — built for **maximum tokens at minimum spend** across **OpenCode Go + DeepSeek Official API** using an **All-Flash Online Knapsack + 3-Window PID Shadow-Price Controller**, warm-cache session stickiness, zero-buffer SSE usage telemetry, fake-200 guard, and automatic cooldown recovery.

> 零依赖本地 Claude Code 智能调度与限流切号代理：全 Flash **在线背包 + 三窗口 PID（5h / 周 / 月）影子价格控制 + 热缓存粘性锁**，平时吃满 OpenCode Go 1 折额度、深夜长程高缓存任务自动走 DeepSeek 官方闲时（97%–99% KV Cache + 0 次 429 断夜），实时统计缓存命中率与花费，支持不断流秒切。

---

## Architecture

```text
Claude Code (ANTHROPIC_BASE_URL=http://127.0.0.1:18789)
  │
  ▼
cc-proxy v2 (Node.js 22+, zero npm dependencies, native --use-env-proxy)
  ├─ [Fast Loop]  Warm-Cache Session Lock (idle < 300s -> lock upstream, protect 97%-99% KV cache)
  ├─ [Smart Mode] Online Knapsack rho_i vs 3-Window PID theta(t) (5h / week / month quotas)
  │     ├─ High value density (daytime short/med interactive) ──► OpenCode Go (Flash, 10% eff. cost)
  │     └─ Long-horizon / overnight / near-cap / 429 failover ──► DeepSeek Official (off-peak 0.5x + 99% cache)
  └─ [Slow Loop]  Zero-buffer SSE usage sniffer -> live cache hit rate, spend ledger & 429 auto-calibration
```

## Features

- **All-Flash Online Knapsack + 3-Window PID Scheduler (`smart` mode)**:
  - Tracks OpenCode Go's nested `5h` ($20), `week` ($50, Mon 08:00 CST reset), and `month` ($100) quotas with automatic calibration from `429` `resets in ...` messages.
  - Routes daytime interactive sessions to OpenCode Go (10x subscription leverage) while steering overnight/long-horizon high-cache sessions to DeepSeek Official off-peak (97%–99% KV cache, zero 5h rate-limit breaks).
  - Unifies `claude-haiku-5-5` / subagent requests onto `deepseek-v4.1-flash` to eliminate the 6.7x low-leverage quota leak.
  - **3-Channel Cross-Period Arbitrage (optional `opencode-payg`)**: When OpenCode Pay-as-you-go's flat-rate 60% off promo is active, weekday peak traffic (`Go 2x`) automatically shifts to `opencode-payg` (`1x`), concentrating Go quota into `1x` off-peak hours (+71.5% Go interactive token yield) while overnight tasks stay on DeepSeek Official (97%–99% cache).
  - **7-day heavy workload simulation**: **3-Channel Smart** cuts cash spend by **36.7%** vs. naive failover (¥180.99 → ¥114.62) and **19.9%** vs. 2-channel smart, hits **98.5%** Go weekly utilization, and drops hard 429s from **4,546 → 0**.
- **Warm-cache session stickiness**: Locks active conversations (`idle < 300s`) to their upstream so PID adjustments never break warm prompt caches mid-session.
- **Request-level seamless failover + Fake-200 SSE guard**: Buffers until the first valid non-error SSE frame before committing HTTP 200; retries the next upstream on `429`, `402`, `5xx`, TTFB timeout, or `HTTP 200 + event: error`.
- **Zero-buffer SSE usage & cache telemetry**: Live EWMA prompt cache hit rate, token counters, peak/off-peak CST pricing ledger, and optional `dailyBudgetCny` macOS alert.
- **Model ID mapping + gzip decoding**: Rewrites model names per upstream (including `gzip` / `deflate` / `br`-compressed large JSON request bodies).
- **Flexible auth providers**: Supports dynamic CLI token helpers (`command`, e.g., `opencode-console token --json` with expiry caching and automatic 401 refresh), `.env` files (`envFile`), environment variables (`env`), and static keys (`static`).
- **Live control without restarting Claude Code**: `cc-proxy mode smart|sleep|auto`, `cc-proxy sleep --until 08:30`, `cc-proxy quota set --week 50`, `cc-proxy pin <id>`, `cc-proxy reload`, and `cc-proxy status`.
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
cc-proxy status [--json]              # Show 3-window quotas, PID theta, cache hit rates & spend
cc-proxy mode <smart|sleep|auto> [--until HH:MM]
                                      # Switch scheduler mode live (no Claude Code restart)
cc-proxy sleep [--until 08:30]        # Overnight mode: route long tasks to DeepSeek Official off-peak
cc-proxy smart                        # Enable All-Flash Knapsack + 3-Window PID scheduling
cc-proxy quota set [--5h N] [--week N] [--month N]
                                      # Manually calibrate OpenCode Go quota percentages
cc-proxy pin <id>                     # Lock all traffic to one upstream (no Claude Code restart)
cc-proxy auto                         # Priority-order automatic failover
cc-proxy reset [id]                   # Clear cooldowns and token caches immediately
cc-proxy reload                       # Hot-reload ~/.config/cc-proxy/config.json
cc-proxy test [id]                    # Send a minimal probe to verify each upstream
cc-proxy logs [-f]                    # Inspect proxy logs (macOS LaunchAgent)
cc-proxy start|stop|restart           # Control macOS LaunchAgent service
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
