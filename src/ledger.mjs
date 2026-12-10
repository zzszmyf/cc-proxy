/**
 * ledger.mjs: Quota tracking, peak/off-peak Flash pricing, EWMA cache hit-rate
 * telemetry, and persistent state for cc-proxy's Knapsack + PID scheduler.
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const HOME = os.homedir();
const DEFAULT_STATE_PATH = path.join(
  HOME,
  ".local",
  "state",
  "cc-proxy",
  "ledger.json"
);

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
const WEEK_MS = 7 * DAY_MS;
const FIVE_HOURS_MS = 5 * HOUR_MS;

// Base off-peak Flash pricing (per 1M tokens)
// Source: DeepSeek API Docs, OpenCode Go /v1/models & OpenCode Console Models (2026-12)
export const FLASH_PRICING = {
  // DeepSeek Official API (CNY per 1M tokens, off-peak; peak = 2x)
  deepseek: {
    inputHitCny: 0.02,
    inputMissCny: 1.0,
    outputCny: 4.0,
  },
  // OpenCode Go allowance valuation (USD per 1M tokens, off-peak; peak = 2x)
  opencodeGo: {
    inputHitUsd: 0.003,
    inputMissUsd: 0.15,
    outputUsd: 0.6,
  },
  // OpenCode Pay-as-you-go list price (USD per 1M tokens, flat 24/7 — no peak 2x!)
  // Promo 60% off => promoFactor = 0.4 ($0.0024 / $0.12 / $0.48), plus 4.6% top-up fee
  opencodePayg: {
    inputHitUsd: 0.006,
    inputMissUsd: 0.3,
    outputUsd: 1.2,
    defaultPromoFactor: 0.4,
    defaultFeeMultiplier: 1.046,
  },
  usdToCny: 7.2,
};

/**
 * Determine current CST (UTC+8) and UTC peak/off-peak multipliers.
 * - DeepSeek Official Peak: Mon-Fri (excluding CN statutory holidays) 09:00-12:00, 14:00-18:00 CST (2x)
 * - OpenCode Go Peak: Mon-Fri UTC 01:00-04:00, 06:00-10:00 (= 09:00-12:00, 14:00-18:00 CST) (2x)
 */
export function getTimePricingContext(nowMs = Date.now(), cnHolidays = []) {
  const utcDate = new Date(nowMs);
  const utcDay = utcDate.getUTCDay(); // 0=Sun..6=Sat
  const utcHour = utcDate.getUTCHours();
  const isUtcWeekday = utcDay >= 1 && utcDay <= 5;
  const isGoPeak =
    isUtcWeekday &&
    ((utcHour >= 1 && utcHour < 4) || (utcHour >= 6 && utcHour < 10));

  const cstDate = new Date(nowMs + 8 * HOUR_MS);
  const cstDay = cstDate.getUTCDay();
  const cstHour = cstDate.getUTCHours();
  const cstMinute = cstDate.getUTCMinutes();
  const yyyy = cstDate.getUTCFullYear();
  const mm = String(cstDate.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(cstDate.getUTCDate()).padStart(2, "0");
  const cstDateStr = `${yyyy}-${mm}-${dd}`;

  const holidaySet =
    cnHolidays instanceof Set ? cnHolidays : new Set(cnHolidays || []);
  const isCnHoliday = holidaySet.has(cstDateStr);
  const isCstWeekday = cstDay >= 1 && cstDay <= 5;
  const isDsPeak =
    isCstWeekday &&
    !isCnHoliday &&
    ((cstHour >= 9 && cstHour < 12) || (cstHour >= 14 && cstHour < 18));

  return {
    nowMs,
    cstDateStr,
    cstDay,
    cstHour,
    cstMinute,
    isCnHoliday,
    isGoPeak,
    isDsPeak,
    goFactor: isGoPeak ? 2 : 1,
    dsFactor: isDsPeak ? 2 : 1,
  };
}

/**
 * Compute Flash cost in both DeepSeek cash (CNY) and OpenCode Go allowance (USD)
 * for a given token usage object at timestamp nowMs.
 */
export function computeFlashCost(
  usage,
  nowMs = Date.now(),
  cnHolidays = [],
  paygOptions = {}
) {
  const inputHit = Math.max(0, Number(usage?.cache_read_input_tokens || 0));
  const inputMiss = Math.max(
    0,
    Number(usage?.input_tokens || 0) +
      Number(usage?.cache_creation_input_tokens || 0)
  );
  const output = Math.max(0, Number(usage?.output_tokens || 0));
  const ctx = getTimePricingContext(nowMs, cnHolidays);

  const dsCashCny =
    (ctx.dsFactor *
      (inputHit * FLASH_PRICING.deepseek.inputHitCny +
        inputMiss * FLASH_PRICING.deepseek.inputMissCny +
        output * FLASH_PRICING.deepseek.outputCny)) /
    1_000_000;

  const goQuotaUsd =
    (ctx.goFactor *
      (inputHit * FLASH_PRICING.opencodeGo.inputHitUsd +
        inputMiss * FLASH_PRICING.opencodeGo.inputMissUsd +
        output * FLASH_PRICING.opencodeGo.outputUsd)) /
    1_000_000;

  const promoFactor = Number(
    paygOptions.paygPromoFactor ?? FLASH_PRICING.opencodePayg.defaultPromoFactor
  );
  const feeMult = Number(
    paygOptions.paygFeeMultiplier ??
      FLASH_PRICING.opencodePayg.defaultFeeMultiplier
  );
  const usdToCny = Number(paygOptions.usdToCny ?? FLASH_PRICING.usdToCny);

  // OpenCode Pay-as-you-go is flat 24/7 (no peak multiplier)
  const paygCashUsd =
    (promoFactor *
      feeMult *
      (inputHit * FLASH_PRICING.opencodePayg.inputHitUsd +
        inputMiss * FLASH_PRICING.opencodePayg.inputMissUsd +
        output * FLASH_PRICING.opencodePayg.outputUsd)) /
    1_000_000;
  const paygCashCny = paygCashUsd * usdToCny;

  return {
    inputHit,
    inputMiss,
    output,
    totalInput: inputHit + inputMiss,
    dsCashCny,
    goQuotaUsd,
    paygCashUsd,
    paygCashCny,
    goFactor: ctx.goFactor,
    dsFactor: ctx.dsFactor,
  };
}

/**
 * Compute Monday 00:00 UTC (= Monday 08:00 CST) boundaries containing nowMs.
 */
export function getWeekBoundsUtc(nowMs) {
  const d = new Date(nowMs);
  const day = d.getUTCDay(); // 0=Sun, 1=Mon..6=Sat
  const daysSinceMonday = (day + 6) % 7;
  const start = Date.UTC(
    d.getUTCFullYear(),
    d.getUTCMonth(),
    d.getUTCDate() - daysSinceMonday,
    0,
    0,
    0,
    0
  );
  return { startMs: start, endMs: start + WEEK_MS };
}

/**
 * Compute monthly billing cycle boundaries given billingDay (1..28, UTC).
 */
export function getMonthBoundsUtc(nowMs, billingDay = 1) {
  const day = Math.max(1, Math.min(28, Number(billingDay) || 1));
  const d = new Date(nowMs);
  let y = d.getUTCFullYear();
  let m = d.getUTCMonth();
  let start = Date.UTC(y, m, day, 0, 0, 0, 0);
  if (nowMs < start) {
    m -= 1;
    if (m < 0) {
      m = 11;
      y -= 1;
    }
    start = Date.UTC(y, m, day, 0, 0, 0, 0);
  }
  let nextY = y;
  let nextM = m + 1;
  if (nextM > 11) {
    nextM = 0;
    nextY += 1;
  }
  const end = Date.UTC(nextY, nextM, day, 0, 0, 0, 0);
  return { startMs: start, endMs: end };
}

/**
 * Parse OpenCode Go 429 error text like:
 * "OpenCode Go usage limit reached (weekly, resets in 4d 10h)"
 * "OpenCode Go usage limit reached (5-hour, resets in 2h 15m)"
 */
export function parseOpenCodeLimitError(text) {
  if (!text) return null;
  const scopeMatch = text.match(/\((5-?hour|5h|weekly|monthly)[^)]*\)/i);
  if (!scopeMatch) return null;
  const rawScope = scopeMatch[1].toLowerCase();
  const scope = rawScope.startsWith("5")
    ? "5h"
    : rawScope.startsWith("week")
      ? "week"
      : "month";

  let resetMs = null;
  const resetMatch = text.match(/resets?\s+in\s+([^).,;]+)/i);
  if (resetMatch) {
    const part = resetMatch[1];
    let totalSec = 0;
    const d = part.match(/(\d+)\s*d/i);
    const h = part.match(/(\d+)\s*h/i);
    const m = part.match(/(\d+)\s*m/i);
    const s = part.match(/(\d+)\s*s/i);
    if (d) totalSec += Number(d[1]) * 86400;
    if (h) totalSec += Number(h[1]) * 3600;
    if (m) totalSec += Number(m[1]) * 60;
    if (s) totalSec += Number(s[1]);
    if (totalSec > 0) resetMs = totalSec * 1000;
  }
  return { scope, resetMs };
}

export class UsageLedger {
  constructor(options = {}) {
    this.statePath =
      options.statePath === null
        ? null
        : options.statePath || DEFAULT_STATE_PATH;
    this.nowFn = options.nowFn || (() => Date.now());
    this.cnHolidays = new Set(options.cnHolidays || []);
    this.billingDay = Number(options.billingDay || 1);
    this.monthlyQuotaUsd = Number(options.monthlyQuotaUsd || 100);
    this.weekQuotaUsd = Number(
      options.weekQuotaUsd || this.monthlyQuotaUsd * 0.5
    );
    this.fiveHourQuotaUsd = Number(
      options.fiveHourQuotaUsd || this.monthlyQuotaUsd * 0.2
    );
    this.primaryId = options.primaryId || "opencode-go";
    this.paygId = options.paygId || "opencode-payg";
    this.fallbackId = options.fallbackId || "deepseek-official";
    this.paygPromoFactor = Number(
      options.paygPromoFactor ?? FLASH_PRICING.opencodePayg.defaultPromoFactor
    );
    this.paygFeeMultiplier = Number(
      options.paygFeeMultiplier ?? FLASH_PRICING.opencodePayg.defaultFeeMultiplier
    );
    this.usdToCny = Number(options.usdToCny ?? FLASH_PRICING.usdToCny);

    this._saveTimer = null;
    this.state = this._createInitialState(this.nowFn());
    if (this.statePath) {
      this._loadFromDisk();
    }
    this.rollWindows(this.nowFn());
  }

  _createInitialState(nowMs) {
    const wk = getWeekBoundsUtc(nowMs);
    const mo = getMonthBoundsUtc(nowMs, this.billingDay);
    const ctx = getTimePricingContext(nowMs, this.cnHolidays);
    return {
      version: 1,
      go: {
        // Rolling 5h samples: [{ ts, usd }]
        samples5h: [],
        // Optional calibration floor when synced from 429 or CLI
        floor5hUsd: 0,
        floor5hExpiresAt: 0,
        weekStartMs: wk.startMs,
        weekResetAtMs: wk.endMs,
        weekUsedUsd: 0,
        monthStartMs: mo.startMs,
        monthResetAtMs: mo.endMs,
        monthUsedUsd: 0,
      },
      todayDate: ctx.cstDateStr,
      today: {
        dsCashCny: 0,
        paygCashUsd: 0,
        paygCashCny: 0,
        goQuotaUsd: 0,
        requests: 0,
        cacheBreaks: 0,
      },
      upstreams: {
        [this.primaryId]: {
          ewmaCacheHitRate: 0.88,
          hitRateSamples: 0,
          totalInputHit: 0,
          totalInputMiss: 0,
          totalOutput: 0,
          totalQuotaUsd: 0,
          totalCashCny: 0,
        },
        [this.paygId]: {
          ewmaCacheHitRate: 0.9,
          hitRateSamples: 0,
          totalInputHit: 0,
          totalInputMiss: 0,
          totalOutput: 0,
          totalQuotaUsd: 0,
          totalCashCny: 0,
        },
        [this.fallbackId]: {
          ewmaCacheHitRate: 0.97,
          hitRateSamples: 0,
          totalInputHit: 0,
          totalInputMiss: 0,
          totalOutput: 0,
          totalQuotaUsd: 0,
          totalCashCny: 0,
        },
      },
      pidState: {},
    };
  }

  _ensureUpstreamStats(id) {
    if (!this.state.upstreams[id]) {
      this.state.upstreams[id] = {
        ewmaCacheHitRate: id === this.fallbackId ? 0.97 : 0.88,
        hitRateSamples: 0,
        totalInputHit: 0,
        totalInputMiss: 0,
        totalOutput: 0,
        totalQuotaUsd: 0,
        totalCashCny: 0,
      };
    }
    return this.state.upstreams[id];
  }

  _loadFromDisk() {
    try {
      if (!fs.existsSync(this.statePath)) return;
      const parsed = JSON.parse(fs.readFileSync(this.statePath, "utf8"));
      if (parsed && parsed.version === 1 && parsed.go && parsed.upstreams) {
        this.state = {
          ...this._createInitialState(this.nowFn()),
          ...parsed,
          go: {
            ...this._createInitialState(this.nowFn()).go,
            ...parsed.go,
          },
        };
      }
    } catch {
      // Ignore corrupt state file and start fresh
    }
  }

  saveNow() {
    if (!this.statePath) return;
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
      const tmp = `${this.statePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, this.statePath);
    } catch {
      // Non-fatal persistence error
    }
  }

  scheduleSave() {
    if (!this.statePath) return;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.saveNow();
    }, 5000);
    if (typeof this._saveTimer.unref === "function") {
      this._saveTimer.unref();
    }
  }

  rollWindows(nowMs = this.nowFn()) {
    const go = this.state.go;

    // 1. Prune expired 5h rolling samples
    const cutoff5h = nowMs - FIVE_HOURS_MS;
    if (go.samples5h.length > 0) {
      go.samples5h = go.samples5h.filter((s) => s.ts > cutoff5h);
    }
    if (go.floor5hExpiresAt && nowMs >= go.floor5hExpiresAt) {
      go.floor5hUsd = 0;
      go.floor5hExpiresAt = 0;
    }

    // 2. Roll week window if past reset
    if (nowMs >= go.weekResetAtMs) {
      const wk = getWeekBoundsUtc(nowMs);
      go.weekStartMs = wk.startMs;
      go.weekResetAtMs = wk.endMs;
      go.weekUsedUsd = 0;
    }

    // 3. Roll month window if past reset
    if (nowMs >= go.monthResetAtMs) {
      const mo = getMonthBoundsUtc(nowMs, this.billingDay);
      go.monthStartMs = mo.startMs;
      go.monthResetAtMs = mo.endMs;
      go.monthUsedUsd = 0;
    }

    // 4. Roll CST daily stats
    const ctx = getTimePricingContext(nowMs, this.cnHolidays);
    if (this.state.todayDate !== ctx.cstDateStr) {
      this.state.todayDate = ctx.cstDateStr;
      this.state.today = {
        dsCashCny: 0,
        paygCashUsd: 0,
        paygCashCny: 0,
        goQuotaUsd: 0,
        requests: 0,
        cacheBreaks: 0,
      };
    } else {
      if (this.state.today.paygCashUsd === undefined) this.state.today.paygCashUsd = 0;
      if (this.state.today.paygCashCny === undefined) this.state.today.paygCashCny = 0;
    }
  }

  recordUsage(upstreamId, usage, nowMs = this.nowFn(), explicitCostUsd = null) {
    this.rollWindows(nowMs);
    const cost = computeFlashCost(usage, nowMs, this.cnHolidays, {
      paygPromoFactor: this.paygPromoFactor,
      paygFeeMultiplier: this.paygFeeMultiplier,
      usdToCny: this.usdToCny,
    });
    const uStats = this._ensureUpstreamStats(upstreamId);

    uStats.totalInputHit += cost.inputHit;
    uStats.totalInputMiss += cost.inputMiss;
    uStats.totalOutput += cost.output;

    // Update EWMA cache hit rate only for meaningful context sizes (>= 2000 input tokens)
    if (cost.totalInput >= 2000) {
      const sampleRate = cost.inputHit / cost.totalInput;
      const alpha = uStats.hitRateSamples < 5 ? 0.35 : 0.15;
      uStats.ewmaCacheHitRate =
        uStats.ewmaCacheHitRate * (1 - alpha) + sampleRate * alpha;
      uStats.hitRateSamples += 1;
    }

    this.state.today.requests += 1;

    if (upstreamId === this.primaryId) {
      const goUsd =
        explicitCostUsd !== null &&
        Number.isFinite(Number(explicitCostUsd)) &&
        Number(explicitCostUsd) >= 0
          ? Number(explicitCostUsd)
          : cost.goQuotaUsd;

      if (goUsd > 0) {
        this.state.go.samples5h.push({ ts: nowMs, usd: goUsd });
        this.state.go.weekUsedUsd += goUsd;
        this.state.go.monthUsedUsd += goUsd;
        uStats.totalQuotaUsd += goUsd;
        this.state.today.goQuotaUsd += goUsd;
      }
    } else if (upstreamId === this.paygId) {
      const paygUsd =
        explicitCostUsd !== null &&
        Number.isFinite(Number(explicitCostUsd)) &&
        Number(explicitCostUsd) >= 0
          ? Number(explicitCostUsd) * this.paygFeeMultiplier
          : cost.paygCashUsd;
      const paygCny = paygUsd * this.usdToCny;
      uStats.totalCashCny += paygCny;
      this.state.today.paygCashUsd += paygUsd;
      this.state.today.paygCashCny += paygCny;
    } else {
      uStats.totalCashCny += cost.dsCashCny;
      this.state.today.dsCashCny += cost.dsCashCny;
    }

    this.scheduleSave();
    return cost;
  }

  recordCacheBreak(nowMs = this.nowFn()) {
    this.rollWindows(nowMs);
    this.state.today.cacheBreaks += 1;
    this.scheduleSave();
  }

  /**
   * Calibrate quota windows from an OpenCode Go 429 error body.
   */
  calibrateFromRateLimit(upstreamId, errorText, nowMs = this.nowFn()) {
    if (upstreamId !== this.primaryId) return null;
    this.rollWindows(nowMs);
    const parsed = parseOpenCodeLimitError(errorText);
    if (!parsed) return null;

    const go = this.state.go;
    if (parsed.scope === "5h") {
      go.floor5hUsd = this.fiveHourQuotaUsd;
      go.floor5hExpiresAt = nowMs + (parsed.resetMs || FIVE_HOURS_MS);
    } else if (parsed.scope === "week") {
      go.weekUsedUsd = Math.max(go.weekUsedUsd, this.weekQuotaUsd);
      if (parsed.resetMs) {
        go.weekResetAtMs = nowMs + parsed.resetMs;
        go.weekStartMs = go.weekResetAtMs - WEEK_MS;
      }
    } else if (parsed.scope === "month") {
      go.monthUsedUsd = Math.max(go.monthUsedUsd, this.monthlyQuotaUsd);
      if (parsed.resetMs) {
        go.monthResetAtMs = nowMs + parsed.resetMs;
      }
    }

    this.scheduleSave();
    return parsed;
  }

  /**
   * Manual quota calibration (percentages 0..100).
   */
  setQuotaPercentages({ fiveHourPct, weekPct, monthPct }, nowMs = this.nowFn()) {
    this.rollWindows(nowMs);
    const go = this.state.go;
    if (fiveHourPct !== undefined && fiveHourPct !== null) {
      const pct = Math.max(0, Math.min(100, Number(fiveHourPct)));
      go.samples5h = [];
      go.floor5hUsd = (pct / 100) * this.fiveHourQuotaUsd;
      go.floor5hExpiresAt = pct > 0 ? nowMs + FIVE_HOURS_MS : 0;
    }
    if (weekPct !== undefined && weekPct !== null) {
      const pct = Math.max(0, Math.min(100, Number(weekPct)));
      go.weekUsedUsd = (pct / 100) * this.weekQuotaUsd;
    }
    if (monthPct !== undefined && monthPct !== null) {
      const pct = Math.max(0, Math.min(100, Number(monthPct)));
      go.monthUsedUsd = (pct / 100) * this.monthlyQuotaUsd;
    }
    this.saveNow();
  }

  getGoQuotaSnapshot(nowMs = this.nowFn()) {
    this.rollWindows(nowMs);
    const go = this.state.go;
    const sum5h = go.samples5h.reduce((acc, s) => acc + s.usd, 0);
    const used5hUsd = Math.max(sum5h, go.floor5hUsd || 0);
    const usedWeekUsd = go.weekUsedUsd;
    const usedMonthUsd = go.monthUsedUsd;

    const oldest5hTs =
      go.samples5h.length > 0 ? go.samples5h[0].ts : nowMs;
    const reset5hMs =
      go.floor5hExpiresAt > nowMs
        ? go.floor5hExpiresAt
        : oldest5hTs + FIVE_HOURS_MS;

    return {
      fiveHour: {
        usedUsd: used5hUsd,
        limitUsd: this.fiveHourQuotaUsd,
        ratio: Math.min(1.5, used5hUsd / this.fiveHourQuotaUsd),
        remainingUsd: Math.max(0, this.fiveHourQuotaUsd - used5hUsd),
        startMs: oldest5hTs,
        resetAtMs: reset5hMs,
      },
      week: {
        usedUsd: usedWeekUsd,
        limitUsd: this.weekQuotaUsd,
        ratio: Math.min(1.5, usedWeekUsd / this.weekQuotaUsd),
        remainingUsd: Math.max(0, this.weekQuotaUsd - usedWeekUsd),
        startMs: go.weekStartMs,
        resetAtMs: go.weekResetAtMs,
      },
      month: {
        usedUsd: usedMonthUsd,
        limitUsd: this.monthlyQuotaUsd,
        ratio: Math.min(1.5, usedMonthUsd / this.monthlyQuotaUsd),
        remainingUsd: Math.max(0, this.monthlyQuotaUsd - usedMonthUsd),
        startMs: go.monthStartMs,
        resetAtMs: go.monthResetAtMs,
      },
    };
  }

  getCacheHitRate(upstreamId) {
    return this._ensureUpstreamStats(upstreamId).ewmaCacheHitRate;
  }

  getSummary(nowMs = this.nowFn()) {
    this.rollWindows(nowMs);
    const quotas = this.getGoQuotaSnapshot(nowMs);
    const timeCtx = getTimePricingContext(nowMs, this.cnHolidays);
    return {
      todayDate: this.state.todayDate,
      time: timeCtx,
      quotas,
      today: { ...this.state.today },
      upstreams: Object.fromEntries(
        Object.entries(this.state.upstreams).map(([id, st]) => [
          id,
          {
            ewmaCacheHitRate: Number((st.ewmaCacheHitRate * 100).toFixed(1)),
            hitRateSamples: st.hitRateSamples,
            totalInputHit: st.totalInputHit,
            totalInputMiss: st.totalInputMiss,
            totalOutput: st.totalOutput,
            totalQuotaUsd: Number(st.totalQuotaUsd.toFixed(4)),
            totalCashCny: Number(st.totalCashCny.toFixed(4)),
          },
        ])
      ),
    };
  }
}
