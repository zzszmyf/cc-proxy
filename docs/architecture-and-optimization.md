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
| **Input (Cache Hit)** | **¥0.02** (~`$0.0028`) | ¥0.04 (~`$0.0056`) | `$0.003` / `$0.006` (~¥0.022 / ¥0.043) | `$0.0024` (~¥0.018\*) / `$0.006` |
| **Input (Cache Miss)** | **¥1.00** (~`$0.139`) | ¥2.00 (~`$0.278`) | `$0.15` / `$0.30` (~¥1.08 / ¥2.16) | `$0.12` (~¥0.90\*) / `$0.30` |
| **Output** | **¥4.00** (~`$0.556`) | ¥8.00 (~`$1.111`) | `$0.60` / `$1.20` (~¥4.32 / ¥8.64) | `$0.48` (~¥3.62\*) / `$1.20` |
| **Effective Subscription Leverage** | Pay-as-you-go (no 5h/weekly cap; 2500 concurrency) | Same | **Go `$10/mo` → `$100` Flash quota (10% of list = 10x leverage)**; Go Plus `$40/mo` → `$200` | +4.6% + `$0.31` credit top-up fee; promo may end |

*\*Includes OpenCode Console's 4.6% payment processing fee at 1 USD ≈ 7.2 CNY.*

### 5.2 Key Economic Findings

1. **Eliminate the 6.7x Low-Leverage Quota Leak (`claude-haiku-5-5` & `deepseek-v4-pro`)**:
   - All Go models draw from **one shared monthly percentage bar** (`usage / model_monthly_limit`).
   - `deepseek-v4.1-flash` has a **`$100/mo`** allowance (10% effective cost), whereas `claude-haiku-5-5` and `deepseek-v4-pro` only have **`$15/mo`** (67% effective cost).
   - Running Claude Code's default Haiku background/subagent tasks on `opencode-go/claude-haiku-5-5` burns **6.67x** as much shared Go percentage per dollar as Flash. Mapping all models to Flash immediately multiplies weekly Go token yield.
2. **Why Overnight Long-Horizon Tasks Belong on DeepSeek Official**:
   - DeepSeek Official achieves **97%–99% KV cache hit rates** on continuous autonomous sessions.
   - A 100-turn overnight session (10M input @ 98% hit + 150K output) costs only **¥1.00 (~`$0.14`)** off-peak on DeepSeek Official with zero 5h/weekly rate-limit risk.
   - Running the same overnight job on OpenCode Go risks slamming the 5h 20% cap (`$20`) mid-sleep, forcing a mid-session failover that breaks the 99% cache (one 200K cold prefill costs ¥0.20 = 50 warm turns).
3. **Why Not Default to OpenCode Pay-as-you-go (Extra Usage)?**
   - **Off-peak & overnight**: DeepSeek Official has near-identical unit price without the **4.6% + `$0.31`** top-up fee, direct domestic low-latency access, 97%–99% rock-solid KV cache, and zero promo-expiration surprise.
   - **Weekday peak arbitrage (optional 3rd tier)**: While OpenCode's temporary **60% off** flat-rate promo (`$0.12` / `$0.48`) is active, it is ~55% cheaper than DeepSeek Official's 2x peak price (¥2 / ¥8). Users can optionally add OpenCode Pay-as-you-go as a dedicated peak-only upstream, while keeping DeepSeek Official for off-peak/overnight and post-promo safety.

### 5.3 Complete v2.1 Algorithm Specification: 3-Channel Online Knapsack + 3-Window PID

Implementation lives in [`src/ledger.mjs`](../src/ledger.mjs) and [`src/scheduler.mjs`](../src/scheduler.mjs).

#### Step 1 — Fast Loop: Warm-Cache Session Lock (Zero Cache Breaks)

- Derive `sessionKey` from `x-claude-code-session-id` → `x-opencode-session` → `sha256(system + first_user_msg)`.
- If `now - session.lastSeenAt < stickyTtlSec` (default `300s`) and the locked upstream is not cooling, **immediately reuse the locked upstream** without running Knapsack/PID. This guarantees DeepSeek's 97%–99.7% KV cache is never broken mid-conversation.
- Routing decisions only run at **zero-break points**: new session start, post-idle cold turn (`idle >= 300s`), side-lane/subagent spawn, or hard failover (`429` / `5xx` / fake-200 SSE).

#### Step 2 — Best Cash Overflow Selection ($`C_{\text{cash}}^*`$)

For any decision point, compute the single-turn expected cash cost (CNY) of both pay-as-you-go pools using their **live EWMA measured KV cache hit rates** ($`\hat{h}_{ds}`$, $`\hat{h}_{payg}`$) sniffed from SSE `usage` frames:

```math
C_{ds}(i, t) = m_{ds}(t) \cdot \frac{\hat{I}_{miss}^{(ds)} \cdot 1.00 + \hat{I}_{hit}^{(ds)} \cdot 0.02 + \hat{O} \cdot 4.00}{10^6}
```

```math
C_{payg}(i, t) = \text{promo} \cdot (1 + \text{fee}) \cdot \text{fx} \cdot \frac{\hat{I}_{miss}^{(payg)} \cdot 0.30 + \hat{I}_{hit}^{(payg)} \cdot 0.006 + \hat{O} \cdot 1.20}{10^6}
```

where `promo = 0.4` (60% off), `fee = 0.046` (4.6% credit top-up fee), `fx = 7.2` CNY/USD, and `payg` has **no peak multiplier** (`1x` 24/7).

- Pick the optimal cash overflow channel $`u_{\text{cash}}^* = \arg\min(C_{payg}, C_{ds}^{\text{eff}})`$ (with a `0.90` domestic-stability factor on $`C_{ds}`$ during overnight long-horizon runs):
  - **Weekday peak (`09–12 / 14–18 CST`)**: `opencode-payg` wins (~51%–55% cheaper than DeepSeek 2x peak).
  - **Overnight / long-horizon**: `deepseek-official` wins (off-peak 0.5x + 99%+ KV cache + direct domestic latency).
  - **When Go is cooling**: the scheduler still routes to $`u_{\text{cash}}^*`$ (PAYG during peak, DeepSeek off-peak) instead of blindly falling back to one provider.
  - **When 60% off ends (`promo = 1.0`)**: $`C_{payg} > C_{ds}`$ everywhere, automatically disabling PAYG routing with zero code changes.

#### Step 3 — Online Knapsack Value Density ($`\rho_i`$)

Compute how many CNY of optimal cash spend are saved per `$1` of OpenCode Go quota consumed:

```math
\rho_i = \frac{\max\left(0,\; C_{\text{cash}}^*(i, t) - P_{\text{break}}(i)\right) \cdot \gamma_{\text{continuity}}}{W_i^{\text{Go}}(t)}
```

- $`W_i^{\text{Go}}(t) = m_{go}(t) \cdot (\hat{I}_{miss}^{(go)} \cdot 0.15 + \hat{I}_{hit}^{(go)} \cdot 0.003 + \hat{O} \cdot 0.60) / 10^6`$
- $`P_{\text{break}}(i)`$: expected cold-cache rebuild penalty if a long-horizon session risks overflowing the remaining `5h` Go cap.
- $`\gamma_{\text{continuity}} \in \{1.0\text{ (interactive)},\; 0.85\text{ (long daytime)},\; 0.65\text{ (overnight sleep)}\}`$.

This naturally establishes a **strict 3-tier value density ordering** (no brittle if/else rules):

1. **Tier 1 — Off-peak interactive (`Go 1x`)**: $`\rho`$ ≈ **¥6.04–6.67 per `$1` Go** → *packed into Go first*.
2. **Tier 2 — Weekday peak interactive (`Go 2x` vs `PAYG 1x`)**: $`\rho`$ ≈ **¥3.01 per `$1` Go** → *overflows to PAYG when Go is tight; enters Go only if Tier 1 cannot fill the weekly cap*.
3. **Tier 3 — Overnight long-horizon (`DS 99.5%` cache vs `Go 90%`)**: $`\rho`$ ≈ **¥2.3–2.6 per `$1` Go** → *stays on DeepSeek Official unless Go is about to expire unused*.

#### Step 4 — 3-Window Asymmetric Discrete PID Shadow Price ($`\theta(t)`$)

Maintain independent PID controllers across `5h`, `week` (resets Mon 00:00 UTC / 08:00 CST), and `month`:

```math
e_k(t) = u_k(t) - \text{target}_k(t), \qquad \Delta\theta_k(t) = K_{p,\pm}\, e_k(t) + K_i\, I_k(t) + K_d\, D_k(t)
```

- **Activity-weighted target curve**: sleep hours weighted `0.12` (or `0.25` in 2-channel mode), weekday peak weighted `0.70`, off-peak active weighted `1.0`. Keeping peak weight `0.70` (not `0.20`) prevents midnight $`\theta`$ from dipping below daytime peak $`\theta`$, which would otherwise invert Tier 2 and Tier 3.
- **Asymmetric proportional gain**: strong $`K_p`$ (`9`–`12`) on over-burn ($`e_k > 0`$) to prevent 429 cache breaks; gentler $`K_{p,\text{neg}} = 0.45 K_p`$ on under-burn ($`e_k < 0`$).
- **Discrete anti-windup & step clamp**: per-event $`\Delta t \le 0.5\text{h}`$ (prevents overnight idle gaps from slamming integral windup), $`|I_k| \le 0.8`$, low-pass filtered derivative ($`\alpha = 0.3`$).
- **Bottleneck fusion**:

```math
\theta(t) = \begin{cases}
\text{clamp}\left(\theta_{\text{base}} + \max(0, \Delta\theta_{5h}, \Delta\theta_{\text{week}}, \Delta\theta_{\text{month}}),\; 0,\; 12\right), & \text{if any } \Delta\theta_k > 0 \\
\theta_{\text{week}}(t), & \text{otherwise (drain expiring window)}
\end{cases}
```

- **Dual guardrails**:
  - **Warm-session protection cap**: if `week/month >= 98.5%` or `5h >= 95%`, set $`\theta = 999`$ (new sessions go to $`u_{\text{cash}}^*`$, reserving the last 1.5%–5% for already-warm Go sessions to finish cleanly).
  - **Expiry drain**: if `< 12h` remain before weekly/monthly reset and `ratio < 92%` (`5h < 85%`), set $`\theta = 0`$ to consume expiring free quota completely.
- **Admission rule**: Admit to `opencode-go` iff $`\rho_i \ge \theta(t)`$; otherwise route to $`u_{\text{cash}}^*`$ (with the remaining pools as ordered failover chain).
- **Automatic 429 calibration**: parsing OpenCode Go 429 messages (`weekly, resets in 3d 20h`) immediately syncs window usage to `100%` and locks the exact reset timestamp.

### 5.4 7-Day Simulation & Live Benchmarks (`test/scheduler.test.mjs`)

#### A. `$10/Week` Go Quota + Live-Measured Cache Hit Rates (All-In Cost Including Subscription)

Workload: 30 daytime interactive sessions/day + 2 nightly 140-turn long-horizon sessions (~590M tokens/week; DeepSeek Official `99.5%` hit, OpenCode PAYG `92.8%` hit, OpenCode Go `90%` hit; OpenCode Go `$10/mo` amortized at `¥16.63/week`):

| Strategy | Pay-as-you-go Cash (PAYG + DS) | Go Sub Amortized | **All-In Weekly Total** | Savings vs. Pure DS Official | Go Util & Tokens | Hard 429s |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Pure DeepSeek Official** | ¥106.50 *(Day ¥71.01 + Night ¥35.48)* | ¥0 | **¥106.50** | baseline | — | 0 |
| **2-Ch Naive** (`Go -> DS`) | ¥61.14 *(¥0 + ¥61.14)* | ¥16.63 | **¥77.77** | -27.0% (-¥28.73) | 100.0% (206.5M) | 277 |
| **2-Ch Smart** (`Go + DS`) | ¥50.12 *(¥0 + ¥50.12)* | ¥16.63 | **¥66.75** | -37.3% (-¥39.75) | 98.4% (74.8M) | **0** |
| **3-Ch Smart** (`Go + PAYG + DS`, **v2.1**) | **¥45.44** *(¥20.10 + ¥25.34)* | ¥16.63 | **¥62.07** | **-41.7% (-¥44.43/wk ≈ ¥192/mo)** | **98.6% (202.2M, +170% vs 2-Ch)** | **0** |

#### B. Live Production Telemetry Verification (Weekday Peak 11:30–11:39 CST, 2026-12-10)

Measured back-to-back on identical Claude Code workloads during weekday peak (`2x` on DeepSeek Official):

| Upstream | Requests | Measured KV Cache Hit | Tokens (Hit / Miss / Output) | Actual Peak Spend |
| :--- | :--- | :--- | :--- | :--- |
| `deepseek-official` | 32/32 OK | **99.7%** | `6.62M / 163.6K / 21.9K` | **¥0.7675** |
| `opencode-payg` (60% off) | 40/40 OK | **99.5%** | `6.75M / 199.3K / 20.8K` | **¥0.3773 (-50.8%)** |

---

## 6. Theoretical Lineage & References

### 6.1 Algorithm-to-Paper Mapping

| cc-proxy v2.1 Component | Core Theoretical Papers | How It Maps to Our Design |
| :--- | :--- | :--- |
| **Step 1: Fast-Loop Warm-Cache Lock** (`idle < 300s`) | [ArXiv:2609.28919](https://export.arxiv.org/pdf/2609.28919) (2026)<br>[NVIDIA Dynamo](https://docs.dynamo.nvidia.com/dynamo/zh-CN/v1.0.1/blog/agentic-inference) (2025/2026) | Proves mid-session switching breaks warm KV caches (requiring 8–291 turns to break even) and 17%–27% of real turns occur after >5-minute pauses — justifying locking warm sessions and only routing at session start, cold turns, or side-lanes. |
| **Step 2 & 3: Best Cash Pool $`C_{\text{cash}}^*`$ & Knapsack Density $`\rho_i`$** | [Chakrabarty, Zhou & Lukose (WWW 2008)](http://deeparnab.github.io/PUBS/CZL-conf.pdf)<br>[Qin et al. (ArXiv:2611.05835, 2026)](https://export.arxiv.org/pdf/2611.05835)<br>[Balseiro, Lu & Mirrokni (ICML 2023)](http://proceedings.mlr.press/v202/balseiro23a/balseiro23a.pdf) | Establishes threshold admission ($`\rho_i \ge \theta(t)`$) as optimal for online knapsack; formalizes budgeted LLM routing as Pathwise Bandits with Knapsacks with tail-cost protection (mapping to our $`P_{\text{break}}`$ penalty and warm-session reserve cap) and multi-constraint dual shadow pricing. |
| **Step 4: 3-Window Asymmetric Discrete PID $`\theta(t)`$** | [Budget Pacing Guide (ArXiv:2503.06942, 2025)](https://arxiv.org/html/2503.06942v2)<br>[Fikioris, Sivan & Tardos (ArXiv:2604.08517, 2026)](https://export.arxiv.org/pdf/2604.08517)<br>Agarwal et al. (KDD 2014) · Conitzer et al. (OR 2022) | Formalizes PID budget pacing convergence and robustness, weighted time-bucket target curves, normalized tracking error, and anti-windup engineering for smooth quota consumption without early depletion. |

### 6.2 Full Reference List

- [Claude Code Prompt Caching Documentation](https://code.claude.com/docs/zh-CN/prompt-caching)
- [DeepSeek API Docs — Claude Code Integration](https://api-docs.deepseek.com/zh-cn/quick_start/agent_integrations/claude_code/)
- [OpenCode Console — Harnesses](https://opencode.ai/v2/docs/console/harnesses/)
- [Control the Harness, Control the Cost: Routing and Governing AI Coding Agents in the Enterprise (ArXiv:2609.28919)](https://export.arxiv.org/pdf/2609.28919)
- [Pathwise-Budgeted LLM Routing: Online Allocation with K-Bit Tail-Cost Learning (Qin, Yu, Zhang & Zhang, ArXiv:2611.05835)](https://export.arxiv.org/pdf/2611.05835)
- [Budget Constrained Bidding in Keyword Auctions and Online Knapsack Problems (Chakrabarty, Zhou & Lukose, WWW 2008)](http://deeparnab.github.io/PUBS/CZL-conf.pdf)
- [A Practical Guide to Budget Pacing Algorithms in Digital Advertising (ArXiv:2503.06942)](https://arxiv.org/html/2503.06942v2)
- [Learning vs. Optimizing Bidders in Budgeted Auctions (Fikioris, Sivan & Tardos, ArXiv:2604.08517)](https://export.arxiv.org/pdf/2604.08517)
- [Online Resource Allocation / Dual Mirror Descent (Balseiro, Lu & Mirrokni, ICML 2023)](http://proceedings.mlr.press/v202/balseiro23a/balseiro23a.pdf)
- Agarwal, Ghosh, Wei & You (KDD 2014) — *Budget Pacing for Targeted Online Advertisements at LinkedIn*
- Conitzer, Kroer, Sodomka & Stier-Moses (Operations Research 2022) — *Multiplicative Pacing Equilibria in Auction Markets*
- [Full-Stack Optimizations for Agentic Inference with Dynamo — NVIDIA](https://docs.dynamo.nvidia.com/dynamo/zh-CN/v1.0.1/blog/agentic-inference)
- [tokenbiryani — Cache-aware pooling gateway for Claude accounts](https://github.com/Abhi-shekes/tokenbiryani)
- [Free-Claude-Gateway — Sticky prompt-cache failover proxy](https://github.com/Hungvip69/Free-Claude-Gateway)
- [Foreman — Self-hosted LLM gateway](https://pkg.go.dev/github.com/Northwood-Systems/foreman)
- [proxitor — Prompt-cache shaping proxy for AI CLIs](https://www.npmjs.com/package/proxitor/v/0.17.0)
- [Claude Code Hub](https://github.com/ding113/claude-code-hub)
- [OmniCache](https://pypi.org/project/omnicache-proxy/2.6.2/)
