# Architecture, Industry Research & Optimization Roadmap

> Design notes and optimization roadmap for `cc-proxy`, distilled from real-world Claude Code usage (OpenCode Go + DeepSeek Official API) and 2026 open-source / industry research.
>
> **Status**: `v2.0` All-Flash Knapsack + 3-Window PID Scheduler, Warm-Cache Stickiness, Zero-Buffer SSE Telemetry & Fake-200 Guard are now **implemented** (`src/ledger.mjs`, `src/scheduler.mjs`, `src/server.mjs`). Remaining `v2.1+` items (e.g., opt-in cold-cache pruning, persistent HTTP/2 pooling) remain on the roadmap.

---

## 1. Problem Statement & Design Philosophy

Running Claude Code across a subscription gateway (e.g., OpenCode Go with rolling 5h/weekly quotas) and a pay-as-you-go official API (e.g., DeepSeek Anthropic-compatible API) exposes four challenges that simple shell env switching cannot solve:

1. **Mid-session rate limits**: Claude Code does not reload environment variables mid-session; a `429` forces manual interruption unless a local proxy handles failover transparently.
2. **Cross-provider protocol & model drift**: Different upstreams expect different model IDs (e.g., `opencode-go/deepseek-v4.1-flash` vs `deepseek-flash[1m]`), auth headers (`x-api-key` vs `Authorization: Bearer`), dynamic OAuth/CLI tokens vs static keys, and custom headers (`x-opencode-*`).
3. **Prompt Cache economics**: Coding agents have a **Write-Once-Read-Many (WORM)** workload. Cache hits typically cost **0.02x – 0.1x** of uncached input tokens and cut TTFT by 2x–5x. Cache-blind load balancing can double or triple total cost.
4. **Long-running session bloat**: Keeping a single Claude Code session alive indefinitely causes severe cold-cache penalties after >5-minute pauses, rising latency/timeouts, and context rot.

### Account Pool Strategy (Compliance & Cost Trade-off)

- **Recommended baseline**: `1 primary subscription (OpenCode Go) → official pay-as-you-go API (DeepSeek Official)` as automatic overflow.
- **Why not farm multiple low-tier subscription accounts**: Subscription gateways explicitly monitor for multi-account abuse (same IP/payment method). Upgrading tiers (e.g., Go Plus), enabling provider balance overflow, or overflowing to official pay-as-you-go APIs avoids ban risk while keeping overflow cost predictable.
- `cc-proxy` still models `upstreams` as an ordered array so legitimate multi-workspace keys (e.g., personal + company team workspace) can be added cleanly.

---

## 2. Industry Research & Open-Source Landscape (2026)

### 2.1 Representative Open-Source Projects

| Project | Stack / Positioning | Key Design Patterns Worth Adopting |
| :--- | :--- | :--- |
| **[tokenbiryani](https://github.com/Abhi-shekes/tokenbiryani)** | Python · Claude account pooling gateway | Live mirror of `anthropic-ratelimit-*` headers (proactive avoidance vs reactive 429); `sticky_headroom` cache-aware routing; buffer until first `content_block_delta` before committing stream; tracks `cache-break` as a first-class metric |
| **[Free-Claude-Gateway](https://github.com/Hungvip69/Free-Claude-Gateway)** | Node.js · Zero-dep multi-gateway proxy | Conversation fingerprint `sha256(system + first_user_msg + model)` for sticky routing; re-pins to failover gateway to preserve newly warmed cache; detects "fake HTTP 200 + SSE `event: error`" and retries silently |
| **[Foreman](https://pkg.go.dev/github.com/Northwood-Systems/foreman)** | Go binary · Policy-driven cost gateway | **"Stick while warm"**: locks conversation to upstream for `prompt_cache.ttl_seconds`, releases only when cache cools; SQLite spend ledger + per-request routing `trace` |
| **[proxitor](https://www.npmjs.com/package/proxitor/v/0.17.0)** | Node.js · Prompt-cache shaping proxy | Fixes 0% cache hit rates on non-Anthropic providers via `normalizeVolatileSystem` (strips Claude Code's volatile `cch`/`cc_version` hashes); classifies traffic `[main]`/`[side]` and logs `HIT/PARTIAL/MISS/COLD` |
| **[claude-code-hub](https://github.com/ding113/claude-code-hub)** | Next.js + Hono + Redis + PG · Team platform | 5-minute Redis session stickiness, multi-tenant quota enforcement, decision-chain auditing and dashboard |
| **[OmniCache](https://pypi.org/project/omnicache-proxy/2.6.2/)** | Python · Local acceleration sidecar | Git-tree-hashed local tool replay cache (`<1ms`) + L1 exact / L2 semantic cache (aggressive; requires careful invalidation) |
| **Bifrost / LiteLLM** | Go / Python · General enterprise gateways | Sub-100µs overhead (Bifrost) or 100+ provider coverage (LiteLLM), though less tailored to single-user Claude Code cache nuances |

### 2.2 Five Core Industry Findings

1. **Cache-blind routing costs ~2.00x more than sticky routing**
   - `tokenbiryani` benchmark (24 concurrent conversations × 8 turns × 4 accounts):
     - `sticky_headroom`: **79.6%** cache hit rate, **0** cache breaks, **$0.4774**
     - `round_robin` / `least_loaded` / `headroom`: **47.8%** cache hit rate, **144** cache breaks, **$0.9535 (2.00x)**
   - NVIDIA Dynamo ([Full-Stack Optimizations for Agentic Inference](https://docs.dynamo.nvidia.com/dynamo/zh-CN/v1.0.1/blog/agentic-inference)) measured **85%–97%** cache hit rates and **11.7x** read/write ratios in real Claude Code sessions.

2. **Per-request mid-conversation model/provider switching loses money**
   - [Control the Harness, Control the Cost (ArXiv:2609.28919)](https://export.arxiv.org/pdf/2609.28919) demonstrates that switching models/providers mid-session destroys the warm cache and requires **8 to 291 subsequent requests** just to break even on the cold rebuild.
   - The only profitable routing decision points are:
     1. **Session start**
     2. **Side lanes** (background / summary / lightweight tasks)
     3. **Subagent launch**
   - Furthermore, **17%–27%** of real user turns occur after a pause longer than 5 minutes (exceeding typical 5-minute API cache TTLs). **Post-expiry turns are the ideal window to switch back to primary or prune context at near-zero cache penalty.**

3. **Do NOT dynamically change `effort` mid-session on a warm cache**
   - Per [Claude Code Prompt Caching Docs](https://code.claude.com/docs/zh-CN/prompt-caching), most models scope prompt caches per `effort` level. Modifying `effort` mid-conversation invalidates the entire cached prefix.
   - Effort/thinking reductions must only be applied to **independent side-lane / subagent requests** or **at session start**, never mid-turn on a warm main session.

4. **Preserve cache markers and watch for volatile system prefixes**
   - Gateways must forward `cache_control` markers and `anthropic-beta` headers verbatim.
   - On some non-Anthropic providers, Claude Code's volatile `cch` / `cc_version` hashes inside system prompts can churn the prefix every turn and drop cache reads to 0% (solvable via optional prefix normalization once verified by telemetry).

5. **Commit boundary for streaming failover must be the first valid SSE content frame**
   - Upstream gateways frequently return `HTTP 200 OK` (`text/event-stream`) and then immediately emit `event: error` or EOF.
   - Buffering until the first valid non-error SSE event (e.g., `message_start` / `content_block_delta`) allows silent failover even on "fake 200" failures.

---

## 3. Long-Session Governance (Why "One Session Forever" Hurts & How to Automate It)

### 3.1 Four Failure Modes of Never Clearing a Session

1. **Cold-cache tax after >5-minute pauses**: On a 300k-token session, sending a short message (`"continue"`) after a 6-minute break forces a full uncached 300k prefill — 15x–20x the cost of a fresh session.
2. **Linear cost & latency growth**: Even at a 10% cache-read rate, 500k cached tokens still cost 50k uncached-equivalent tokens on every single turn, while multi-MB JSON bodies increase upload and prefill time (triggering TTFB timeouts).
3. **Context rot**: Stale error logs, rejected plans, and unrelated tasks dilute model attention and increase regressions/hallucinations.
4. **Overly high auto-compact thresholds**: Defaulting `CLAUDE_CODE_AUTO_COMPACT_WINDOW` to `786432` (786k) delays compaction far too long; lowering it to `180000`–`250000` keeps sessions fast and accurate automatically.

### 3.2 Three-Layer Automation Strategy

| Layer | Mechanism | Cache Impact | Automation |
| :--- | :--- | :--- | :--- |
| **Layer 1: Native Compaction** | Lower `CLAUDE_CODE_AUTO_COMPACT_WINDOW` from `786432` to `200000` | Resets cleanly at 200k before severe bloat | 100% automatic (env config) |
| **Layer 2: Proxy Cold-Cache Pruning** | In `cc-proxy`, track per-session `lastSeenAt`. **Never touch active sessions (<5 min)**. Only when a session is idle **>5 min** (cache already expired) AND body exceeds threshold (e.g., `>100KB`), automatically prune oversized `tool_result` blocks and old `thinking` blocks from earlier turns while keeping the latest N turns (e.g., 6) intact | **Zero** cache break (only triggers after TTL expiry); cuts cold-rebuild cost by 50%–70% | 100% automatic (opt-in proxy rule) |
| **Layer 3: Side-Lane Quick Ask** | Route unrelated one-off questions via `/btw` or a lightweight CLI helper instead of dragging 300k session history along | Zero main-session pollution | Habit / helper command |

---

## 4. Planned Roadmap (`v1.1` – `v1.3`)

### `v1.1` — Cache Awareness, Observability & Zero-Parse Fast Path (Highest ROI)

1. **Session Sticky Routing + Hysteresis Recovery**
   - Derive stable session key from `x-claude-code-session-id` → `x-opencode-session` → `sha256(system + first_user_message)`.
   - Derive per-session `x-opencode-session` when missing (replacing a single global fallback session ID) so concurrent terminals never collide on upstream caches.
   - After failover to fallback upstream, keep the active session pinned while warm (`idle < sessionStickyTtlSec`, default `300s`). Only allow recovery back to primary for new sessions or after the session has cooled past TTL.
2. **Zero-Parse Passthrough Fast Path**
   - When the selected upstream has `passthroughUnknownModel: true` and no matching `modelMap` / body-rewrite rules, skip `gunzip` and `JSON.parse` entirely and forward the original compressed `rawBuffer` + `content-encoding: gzip` untouched (0 CPU, saves 1–3s upload time on multi-MB contexts).
   - When body rewrite *is* required (e.g., rewriting model ID for DeepSeek Official) and payload exceeds `32KB`, optionally re-gzip before sending upstream.
3. **Zero-Buffer SSE Usage & Cache Hit Rate Telemetry**
   - Pass-through `Transform` stream sniffs `message_start` and `message_delta` `usage` fields without buffering response text.
   - Surface in `cc-proxy status`:
     - Per-upstream **Prompt Cache Hit Rate (%)** (`cache_read / (input + cache_read + cache_creation)`)
     - Total `input` / `cache_read` / `cache_creation` / `output` / `thinking` tokens
     - Estimated daily spend per upstream + `cache_breaks` counter
4. **Opt-in Cold-Cache Auto-Pruning (`coldCachePrune`)**
   - Configurable policy:
     ```json
     "coldCachePrune": {
       "enabled": false,
       "idleThresholdSec": 300,
       "minBodyBytes": 102400,
       "keepRecentTurns": 6,
       "maxToolResultChars": 1500,
       "stripOldThinking": true
     }
     ```
   - Strictly guarded so active warm sessions (`idle < 300s`) are never modified.

### `v1.2` — Reliability & Cost Guardrails

1. **"Fake 200" First-Chunk SSE Validation**
   - Hold response commitment until the first valid non-error SSE frame arrives; if upstream returns `200` followed immediately by `event: error` or premature EOF, transparently retry the next upstream.
2. **Split Timeouts (Connect vs. TTFB)**
   - Separate `connectTimeoutMs` (default `8000ms`, fast-fail on dead proxy/network blackhole) from `ttfbTimeoutMs` (default `300000ms`, tolerant of long prefills and max-effort reasoning).
3. **Single-Flight Half-Open Probing**
   - When primary cooldown expires under concurrent requests (e.g., main agent + subagents), send only **one** probe request to primary while concurrent requests stay on the healthy fallback until the probe resolves.
4. **Daily Spend Alert / Soft Cap**
   - Optional `dailyBudgetUsd` on pay-as-you-go upstreams with macOS notification warning when crossed.

### `v1.3` — Smart Tiered Routing & Transport Tuning

1. **Side-Lane & Context-Length Routing**
   - Route Haiku / subagent requests (`ANTHROPIC_DEFAULT_HAIKU_MODEL` / `CLAUDE_CODE_SUBAGENT_MODEL`) to a dedicated low-cost pool without burning primary subscription quota.
   - Route oversized requests (e.g., exceeding primary context window) directly to 1M-context upstreams without paying a failed roundtrip first.
2. **Optional Volatile Prefix Normalization (`normalizeVolatileSystem`)**
   - Configurable per upstream if telemetry reveals 0% cache reads caused by volatile Claude Code system prompt hashes (`cch` / `cc_version`).
3. **Persistent HTTP/2 Connection Pooling**
   - Dedicated `undici` per-upstream `Agent` / `ProxyAgent` with tuned `keepAliveTimeout` and HTTP/2 multiplexing to shave 250–400ms TLS handshake overhead per turn.

---

## 5. Pricing Research (2026-12) & All-Flash Knapsack + 3-Window PID Model (Implemented in v2.0)

### 5.1 Verified Pricing & Peak / Off-Peak Windows (DeepSeek V4.1 Flash)

Sources verified live via official docs and `https://opencode.ai/inference/go/v1/models` (2026-12-10):

- **Peak hours (2x multiplier)**:
  - **DeepSeek Official**: Mon–Fri **09:00–12:00, 14:00–18:00 CST** (excluding Chinese statutory holidays).
  - **OpenCode Go**: Mon–Fri **UTC 01:00–04:00, 06:00–10:00** (= 09:00–12:00, 14:00–18:00 CST), `factor = 2` (does not exempt CN holidays).
- **Off-peak hours (1x / 50% off)**: All remaining hours — weekday lunch `12:00–14:00`, evenings/nights `18:00–09:00`, and all weekend (plus CN holidays on DeepSeek Official).

| Metric (per 1M tokens, DeepSeek V4.1 Flash) | DeepSeek Official (Off-Peak) | DeepSeek Official (Peak) | OpenCode Go Quota List Price (Off-Peak / Peak) | OpenCode Pay-as-you-go (Promo 60% off / List) |
| :--- | :--- | :--- | :--- | :--- |
| **Input (Cache Hit)** | **¥0.02** (~$0.0028) | ¥0.04 (~$0.0056) | $0.003 / $0.006 (~¥0.022 / ¥0.043) | $0.0024 (~¥0.018*) / $0.006 |
| **Input (Cache Miss)** | **¥1.00** (~$0.139) | ¥2.00 (~$0.278) | $0.15 / $0.30 (~¥1.08 / ¥2.16) | $0.12 (~¥0.90*) / $0.30 |
| **Output** | **¥4.00** (~$0.556) | ¥8.00 (~$1.111) | $0.60 / $1.20 (~¥4.32 / ¥8.64) | $0.48 (~¥3.62*) / $1.20 |
| **Effective Subscription Leverage** | Pay-as-you-go (no 5h/weekly cap; 2500 concurrency) | Same | **Go $10/mo -> $100 Flash quota (10% of list = 10x leverage)**; Go Plus $40/mo -> $200 | +4.6% + $0.31 credit top-up fee; promo may end |

*\*Includes OpenCode Console's 4.6% payment processing fee at 1 USD ≈ 7.2 CNY.*

### 5.2 Key Economic Findings

1. **Eliminate the 6.7x Low-Leverage Quota Leak (`claude-haiku-5-5` & `deepseek-v4-pro`)**:
   - All Go models draw from **one shared monthly percentage bar** (`usage / model_monthly_limit`).
   - `deepseek-v4.1-flash` has a **$100/mo** allowance (10% effective cost), whereas `claude-haiku-5-5` and `deepseek-v4-pro` only have **$15/mo** (67% effective cost).
   - Running Claude Code's default Haiku background/subagent tasks on `opencode-go/claude-haiku-5-5` burns **6.67x** as much shared Go percentage per dollar as Flash. Mapping all models to Flash immediately multiplies weekly Go token yield.
2. **Why Overnight Long-Horizon Tasks Belong on DeepSeek Official**:
   - DeepSeek Official achieves **97%–99% KV cache hit rates** on continuous autonomous sessions.
   - A 100-turn overnight session (10M input @ 98% hit + 150K output) costs only **¥1.00 (~$0.14)** off-peak on DeepSeek Official with zero 5h/weekly rate-limit risk.
   - Running the same overnight job on OpenCode Go risks slamming the 5h 20% cap ($20) mid-sleep, forcing a mid-session failover that breaks the 99% cache (one 200K cold prefill costs ¥0.20 = 50 warm turns).
3. **Why Not Default to OpenCode Pay-as-you-go (Extra Usage)?**
   - **Off-peak & overnight**: DeepSeek Official has near-identical unit price without the **4.6% + $0.31** top-up fee, direct domestic low-latency access, 97%–99% rock-solid KV cache, and zero promo-expiration surprise.
   - **Weekday peak arbitrage (optional 3rd tier)**: While OpenCode's temporary **60% off** flat-rate promo ($0.12/$0.48) is active, it is ~55% cheaper than DeepSeek Official's 2x peak price (¥2/¥8). Users can optionally add OpenCode Pay-as-you-go as a dedicated peak-only upstream, while keeping DeepSeek Official for off-peak/overnight and post-promo safety.

### 5.3 Online Knapsack + 3-Window PID Formulation

- **Value density** per `$1` of OpenCode Go quota consumed:
  $$\rho_i = \frac{\left(V_i^{\text{DS cash}} - P_{\text{break}}(i)\right) \cdot \gamma_{\text{continuity}}}{W_i^{\text{Go quota}}}$$
  where $\hat{h}_{ds}$ and $\hat{h}_{go}$ are live EWMA cache hit rates sniffed directly from SSE `usage` frames, and $P_{\text{break}}(i)$ penalizes large long-horizon sessions that risk overflowing the remaining 5h Go cap.
- **3-Window PID Shadow Price** $\theta(t)$ across `5h` ($20), `week` ($50, resets Mon 00:00 UTC / 08:00 CST), and `month` ($100):
  - Activity-weighted target progress (sleep hours weighted `0.25` vs daytime `1.0`).
  - Asymmetric proportional gain (`kp` strong on over-burn, gentler `kpNeg` on under-burn) + anti-windup integral + low-pass filtered derivative.
  - **Bottleneck fusion**: if *any* window over-burns, tighten immediately using the strictest window; if *all* windows are safely under target, follow the most urgent expiring window (`week`) so unused quota drains cleanly.
  - **Guardrails**: `98.5%` week/month (`95%` 5h) hard cap reserves remaining quota for already-warm Go sessions; `<12h` to reset with surplus triggers `expiry_drain` ($\theta \to 0$).
- **Fast / Slow Loop Coupling**:
  - **Fast loop**: warm sessions (`idle < 300s`) stay locked to their upstream — PID never breaks an active warm cache.
  - **Decision points**: session start, cold turn (`idle >= 300s`), or side-lane subagent spawn.

### 5.4 7-Day Simulation Results (`test/scheduler.test.mjs`)

Heavy developer workload exceeding Go's $50/week cap (75 daytime interactive sessions/day spanning peak & off-peak + 3 nightly 160-turn long-horizon autonomous sessions, DeepSeek 98.5% vs Go 88% overnight cache hit):

| Strategy | Total Weekly Cash Spend | vs. Naive | Go Weekly Util | Go High-Value Tokens Served | Hard 429s |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **2-Ch Naive** (`Go -> DS`) | ¥180.99 | baseline | 100.0% | 710.4M *(bloated w/ overnight)* | 4,546 |
| **2-Ch Smart** (`Go + DS`, Knapsack+PID) | ¥143.18 | **-20.9% (-¥37.81)** | 97.0% | 328.4M *(interactive)* | **0** |
| **3-Ch Smart** (`Go + PAYG 60% off + DS`, **v2.1**) | **¥114.62** | **-36.7% (-¥66.37)** | **98.5%** | **563.2M (+71.5% vs 2-Ch Smart)** | **0** |

**Why 3-Channel Smart beats 2-Channel Smart by another 19.9%**:
- During weekday peak (`09:00–12:00`, `14:00–18:00 CST`), Go deducts `2x` allowance while OpenCode Pay-as-you-go (60% off promo) stays flat `1x` (~¥3.62/M output vs DeepSeek Peak ¥8.00/M).
- The Knapsack objective $\rho_i = (C_{\text{cash}}^* - P_{\text{break}}) / W_i^{\text{Go}}$ automatically drops peak $\rho_i$ to `~¥3.01/$` (routing peak to PAYG) while lifting off-peak $\rho_i$ to `~¥6.04/$` (concentrating Go quota in `1x` off-peak hours), expanding Go's effective token yield by **+71.5%**!
- When the 60% off promo ends (`paygPromoFactor = 1.0`), `C_payg > C_ds` automatically disables PAYG routing with zero code changes.

---

## 6. References

- [Claude Code Prompt Caching Documentation](https://code.claude.com/docs/zh-CN/prompt-caching)
- [DeepSeek API Docs — Claude Code Integration](https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/claude_code/)
- [OpenCode Console — Harnesses](https://opencode.ai/v2/docs/console/harnesses/)
- [Control the Harness, Control the Cost: Routing and Governing AI Coding Agents in the Enterprise (ArXiv:2609.28919)](https://export.arxiv.org/pdf/2609.28919)
- [Full-Stack Optimizations for Agentic Inference with Dynamo — NVIDIA](https://docs.dynamo.nvidia.com/dynamo/zh-CN/v1.0.1/blog/agentic-inference)
- [tokenbiryani — Cache-aware pooling gateway for Claude accounts](https://github.com/Abhi-shekes/tokenbiryani)
- [Free-Claude-Gateway — Sticky prompt-cache failover proxy](https://github.com/Hungvip69/Free-Claude-Gateway)
- [Foreman — Self-hosted LLM gateway](https://pkg.go.dev/github.com/Northwood-Systems/foreman)
- [proxitor — Prompt-cache shaping proxy for AI CLIs](https://www.npmjs.com/package/proxitor/v/0.17.0)
- [Claude Code Hub](https://github.com/ding113/claude-code-hub)
- [OmniCache](https://pypi.org/project/omnicache-proxy/2.6.2/)
