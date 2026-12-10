/**
 * scheduler.mjs: All-Flash Online Knapsack + 3-Window PID Shadow-Price Controller
 * with Warm-Cache Session Stickiness for cc-proxy.
 *
 * Core insight:
 * - Fast loop (per-request): lock warm sessions (idle < stickyTtlSec) to their current
 *   upstream so DeepSeek's 97%-99% KV cache is NEVER broken mid-conversation.
 * - Decision points (session start / post-idle cold turn >5min / side-lane):
 *   1) Evaluate the item's Knapsack value density rho_i = (DS cash saved - break penalty) / Go quota weight
 *   2) Compare against the 3-window PID shadow-price threshold theta(t) = max(theta_5h, theta_week, theta_month)
 *   3) Admit to OpenCode Go iff rho_i >= theta(t) and below hard safety cap; otherwise route to DeepSeek Official.
 */

import crypto from "node:crypto";
import { FLASH_PRICING, getTimePricingContext } from "./ledger.mjs";

const HOUR_MS = 3600_000;

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function parseClockMinutes(hhmm) {
  const m = String(hhmm || "").match(/^(\d{1,2}):(\d{2})$/);
  if (!m) return null;
  return Number(m[1]) * 60 + Number(m[2]);
}

export function isInClockWindow(cstHour, cstMinute, startStr, endStr) {
  const start = parseClockMinutes(startStr);
  const end = parseClockMinutes(endStr);
  if (start === null || end === null) return false;
  const cur = cstHour * 60 + cstMinute;
  if (start <= end) {
    return cur >= start && cur < end;
  }
  // Crosses midnight (e.g. 23:30 -> 08:30)
  return cur >= start || cur < end;
}

/**
 * Compute activity-weighted elapsed progress in [0, 1] between startMs and endMs.
 * - Sleep hours get lower weight (0.15-0.25) so PID does not mistake sleeping for under-burn.
 * - When OpenCode PAYG promo is active (3-channel mode), Go's 2x peak hours also get low weight
 *   (0.2) because peak traffic should route to flat-rate PAYG while Go quota concentrates in 1x off-peak.
 */
export function computeWeightedTimeProgress(
  startMs,
  endMs,
  nowMs,
  sleepStart = "23:30",
  sleepEnd = "08:30",
  { sleepWeight = 0.25, peakWeight = 1.0 } = {}
) {
  if (nowMs <= startMs) return 0;
  if (nowMs >= endMs) return 1;

  const totalHours = Math.max(1, Math.ceil((endMs - startMs) / HOUR_MS));
  let totalWeight = 0;
  let elapsedWeight = 0;
  for (let i = 0; i < totalHours; i++) {
    const slotStart = startMs + i * HOUR_MS;
    const slotEnd = Math.min(endMs, slotStart + HOUR_MS);
    const mid = (slotStart + slotEnd) / 2;
    const cst = new Date(mid + 8 * HOUR_MS);
    const cstDay = cst.getUTCDay();
    const cstHour = cst.getUTCHours();
    const cstMin = cst.getUTCMinutes();
    const inSleep = isInClockWindow(cstHour, cstMin, sleepStart, sleepEnd);
    const isGoPeak =
      cstDay >= 1 &&
      cstDay <= 5 &&
      ((cstHour >= 9 && cstHour < 12) || (cstHour >= 14 && cstHour < 18));

    let slotW = 1.0;
    if (inSleep) slotW = sleepWeight;
    else if (isGoPeak) slotW = peakWeight;

    const w = ((slotEnd - slotStart) / HOUR_MS) * slotW;
    totalWeight += w;
    if (nowMs >= slotEnd) {
      elapsedWeight += w;
    } else if (nowMs > slotStart) {
      elapsedWeight += w * ((nowMs - slotStart) / (slotEnd - slotStart));
    }
  }
  return totalWeight > 0 ? clamp(elapsedWeight / totalWeight, 0, 1) : 0;
}

/**
 * Single-window PID controller with anti-windup and low-pass filtered derivative.
 */
class WindowPID {
  constructor(name, gains = {}, saved = null) {
    this.name = name;
    this.kp = gains.kp ?? 12.0;
    this.kpNeg = gains.kpNeg ?? this.kp * 0.45;
    this.ki = gains.ki ?? 1.5;
    this.kd = gains.kd ?? 3.0;
    this.integralClamp = gains.integralClamp ?? 0.8;
    this.dAlpha = gains.dAlpha ?? 0.3;

    this.integral = saved?.integral ?? 0;
    this.lastError = saved?.lastError ?? 0;
    this.lastUpdateMs = saved?.lastUpdateMs ?? 0;
    this.filteredDerivative = saved?.filteredDerivative ?? 0;
  }

  exportState() {
    return {
      integral: this.integral,
      lastError: this.lastError,
      lastUpdateMs: this.lastUpdateMs,
      filteredDerivative: this.filteredDerivative,
    };
  }

  reset() {
    this.integral = 0;
    this.lastError = 0;
    this.lastUpdateMs = 0;
    this.filteredDerivative = 0;
  }

  /**
   * Compute signed PID control effort (delta around baseThreshold, in CNY/$).
   * Positive error (over-burning) -> strong positive delta (raises threshold).
   * Negative error (under-burning) -> negative delta (lowers threshold so quota isn't wasted).
   */
  update(error, baseThreshold, nowMs, { minTheta = 0, maxTheta = 12, commit = true } = {}) {
    const dtHours =
      this.lastUpdateMs > 0
        ? clamp((nowMs - this.lastUpdateMs) / HOUR_MS, 0.002, 0.5)
        : 0;

    let rawDeriv = 0;
    if (dtHours > 0) {
      rawDeriv = (error - this.lastError) / dtHours;
    }
    const deriv =
      dtHours > 0
        ? this.dAlpha * rawDeriv + (1 - this.dAlpha) * this.filteredDerivative
        : this.filteredDerivative;

    const candidateIntegral = clamp(
      this.integral + error * dtHours,
      -this.integralClamp,
      this.integralClamp
    );

    const pTerm = (error >= 0 ? this.kp : this.kpNeg) * error;
    const iTerm = this.ki * candidateIntegral;
    const dTerm = this.kd * deriv;
    const delta = pTerm + iTerm + dTerm;
    const rawTheta = baseThreshold + delta;
    const theta = clamp(rawTheta, minTheta, maxTheta);

    if (commit) {
      const saturatedHigh = rawTheta > maxTheta && error > 0;
      const saturatedLow = rawTheta < minTheta && error < 0;
      if (!saturatedHigh && !saturatedLow) {
        this.integral = candidateIntegral;
      }
      this.filteredDerivative = deriv;
      this.lastError = error;
      this.lastUpdateMs = nowMs;
    }

    return {
      error,
      pTerm,
      iTerm,
      dTerm,
      delta,
      theta,
    };
  }
}

export class SmartScheduler {
  constructor(ledger, options = {}) {
    this.ledger = ledger;
    this.nowFn = options.nowFn || (() => Date.now());
    this.primaryId = options.primaryId || "opencode-go";
    this.paygId = options.paygId || "opencode-payg";
    this.fallbackId = options.fallbackId || "deepseek-official";

    this.config = {
      defaultMode: options.defaultMode || "smart", // smart | sleep | auto
      stickyTtlSec: Number(options.stickyTtlSec ?? 300),
      baseThresholdCnyPerUsd: Number(options.baseThresholdCnyPerUsd ?? 4.8),
      hardAdmitRatio: Number(options.hardAdmitRatio ?? 0.985),
      fiveHourHardAdmitRatio: Number(options.fiveHourHardAdmitRatio ?? 0.95),
      expiryDrainHours: Number(options.expiryDrainHours ?? 12),
      expiryDrainRatio: Number(options.expiryDrainRatio ?? 0.92),
      targetCapRatio: Number(options.targetCapRatio ?? 0.99),
      fiveHourTargetRatio: Number(options.fiveHourTargetRatio ?? 0.72),
      sleepWindowStart: options.sleepWindowStart || "23:30",
      sleepWindowEnd: options.sleepWindowEnd || "08:30",
      longSessionBytesThreshold: Number(
        options.longSessionBytesThreshold ?? 120_000
      ),
      longSessionTurnsThreshold: Number(
        options.longSessionTurnsThreshold ?? 8
      ),
      dailyBudgetCny:
        options.dailyBudgetCny !== undefined
          ? Number(options.dailyBudgetCny)
          : null,
      cnHolidays: options.cnHolidays || [],
      paygPromoFactor: Number(
        options.paygPromoFactor ??
          ledger?.paygPromoFactor ??
          FLASH_PRICING.opencodePayg.defaultPromoFactor
      ),
      paygFeeMultiplier: Number(
        options.paygFeeMultiplier ??
          ledger?.paygFeeMultiplier ??
          FLASH_PRICING.opencodePayg.defaultFeeMultiplier
      ),
      usdToCny: Number(
        options.usdToCny ?? ledger?.usdToCny ?? FLASH_PRICING.usdToCny
      ),
    };

    this.mode = this.config.defaultMode; // smart | sleep | auto
    this.sleepUntilMs = null;

    // Session stickiness table: sessionKey -> { upstreamId, lastSeenAt, turns, lastBodyBytes }
    this.sessions = new Map();

    // 3-Window PID controllers
    const savedPid = this.ledger?.state?.pidState || {};
    this.pids = {
      fiveHour: new WindowPID(
        "5h",
        options.pid5h || { kp: 9.0, ki: 2.0, kd: 4.0 },
        savedPid.fiveHour
      ),
      week: new WindowPID(
        "week",
        options.pidWeek || { kp: 10.0, ki: 3.0, kd: 2.5 },
        savedPid.week
      ),
      month: new WindowPID(
        "month",
        options.pidMonth || { kp: 7.0, ki: 2.0, kd: 1.5 },
        savedPid.month
      ),
    };

    this.lastPidSnapshot = null;
    this.lastDecision = null;
  }

  setMode(mode, { untilMs = null } = {}) {
    if (!["smart", "sleep", "auto"].includes(mode)) {
      throw new Error(`Invalid scheduler mode: ${mode}`);
    }
    this.mode = mode;
    this.sleepUntilMs = mode === "sleep" ? untilMs : null;
  }

  getEffectiveMode(nowMs = this.nowFn()) {
    if (this.mode === "sleep" && this.sleepUntilMs && nowMs >= this.sleepUntilMs) {
      this.mode = "smart";
      this.sleepUntilMs = null;
    }
    return this.mode;
  }

  /**
   * Derive a stable session key from headers or first conversation turn.
   */
  extractSessionKey(reqHeaders = {}, parsedJson = null) {
    const hdrSession =
      reqHeaders["x-claude-code-session-id"] ||
      reqHeaders["x-opencode-session"] ||
      reqHeaders["x-session-id"];
    if (hdrSession && typeof hdrSession === "string" && hdrSession.trim()) {
      return `hdr:${hdrSession.trim()}`;
    }

    if (parsedJson && typeof parsedJson === "object") {
      const sysStr =
        typeof parsedJson.system === "string"
          ? parsedJson.system.slice(0, 512)
          : Array.isArray(parsedJson.system)
            ? JSON.stringify(parsedJson.system).slice(0, 512)
            : "";
      const firstUser = Array.isArray(parsedJson.messages)
        ? parsedJson.messages.find((m) => m?.role === "user")
        : null;
      const firstUserStr = firstUser
        ? JSON.stringify(firstUser.content).slice(0, 512)
        : "";
      if (sysStr || firstUserStr) {
        const hash = crypto
          .createHash("sha256")
          .update(`${sysStr}\n---\n${firstUserStr}`)
          .digest("hex")
          .slice(0, 20);
        return `fp:${hash}`;
      }
    }

    return "fp:ephemeral";
  }

  /**
   * Build a per-session x-opencode-session header so concurrent Claude Code
   * terminals do not collide on upstream prompt cache routing.
   */
  deriveOpenCodeSessionId(sessionKey) {
    const hash = crypto
      .createHash("sha256")
      .update(String(sessionKey || "default"))
      .digest("hex")
      .slice(0, 24);
    return `ses_cc_${hash}`;
  }

  /**
   * Evaluate the 3-window PID controller to obtain the live shadow-price threshold theta(t).
   */
  evaluatePID(nowMs = this.nowFn(), { commit = false, paygArbitrage = false } = {}) {
    const quotas = this.ledger.getGoQuotaSnapshot(nowMs);
    const {
      sleepWindowStart,
      sleepWindowEnd,
      targetCapRatio,
      fiveHourTargetRatio,
      baseThresholdCnyPerUsd,
      hardAdmitRatio,
      expiryDrainHours,
      expiryDrainRatio,
    } = this.config;

    // Keep target curve smooth across daytime peak (0.7) and off-peak active (1.0) so theta
    // never dips lower at midnight than during daytime peak (which would invert Tier-2 vs Tier-3).
    const weightOpts = paygArbitrage
      ? { sleepWeight: 0.12, peakWeight: 0.7 }
      : { sleepWeight: 0.25, peakWeight: 1.0 };

    const effectiveBaseTheta = paygArbitrage
      ? Math.min(baseThresholdCnyPerUsd, 3.8)
      : baseThresholdCnyPerUsd;

    const weekTimeProg = computeWeightedTimeProgress(
      quotas.week.startMs,
      quotas.week.resetAtMs,
      nowMs,
      sleepWindowStart,
      sleepWindowEnd,
      weightOpts
    );
    const monthTimeProg = computeWeightedTimeProgress(
      quotas.month.startMs,
      quotas.month.resetAtMs,
      nowMs,
      sleepWindowStart,
      sleepWindowEnd,
      weightOpts
    );

    const target5h = fiveHourTargetRatio;
    const targetWeek = Math.min(targetCapRatio, weekTimeProg + 0.05);
    const targetMonth = Math.min(targetCapRatio, monthTimeProg + 0.05);

    const err5h = quotas.fiveHour.ratio - target5h;
    const errWeek = quotas.week.ratio - targetWeek;
    const errMonth = quotas.month.ratio - targetMonth;

    const out5h = this.pids.fiveHour.update(err5h, effectiveBaseTheta, nowMs, { commit });
    const outWeek = this.pids.week.update(errWeek, effectiveBaseTheta, nowMs, { commit });
    const outMonth = this.pids.month.update(errMonth, effectiveBaseTheta, nowMs, { commit });

    // Bottleneck fusion:
    // - If ANY window is over-burning (positive control delta), tighten immediately using the strictest window.
    // - If ALL windows are safely under target, follow the most urgent expiring window (week) so unused
    //   weekly quota smoothly drains instead of being blocked by a slower monthly window.
    const maxPositiveDelta = Math.max(0, out5h.delta, outWeek.delta, outMonth.delta);
    let effectiveTheta =
      maxPositiveDelta > 0
        ? clamp(effectiveBaseTheta + maxPositiveDelta, 0, 12)
        : outWeek.theta;
    let guardrail = "normal";

    const maxRatio = Math.max(
      quotas.fiveHour.ratio,
      quotas.week.ratio,
      quotas.month.ratio
    );

    // Expiry drain: if week or month resets within expiryDrainHours and significant quota remains
    const hoursToWeekReset = (quotas.week.resetAtMs - nowMs) / HOUR_MS;
    const hoursToMonthReset = (quotas.month.resetAtMs - nowMs) / HOUR_MS;
    const weekExpiringWithSurplus =
      hoursToWeekReset > 0 &&
      hoursToWeekReset <= expiryDrainHours &&
      quotas.week.ratio < expiryDrainRatio &&
      quotas.fiveHour.ratio < 0.85;
    const monthExpiringWithSurplus =
      hoursToMonthReset > 0 &&
      hoursToMonthReset <= expiryDrainHours &&
      quotas.month.ratio < expiryDrainRatio &&
      quotas.week.ratio < 0.9 &&
      quotas.fiveHour.ratio < 0.85;

    const hitHardCap =
      quotas.fiveHour.ratio >= this.config.fiveHourHardAdmitRatio ||
      quotas.week.ratio >= hardAdmitRatio ||
      quotas.month.ratio >= hardAdmitRatio;

    if (hitHardCap) {
      effectiveTheta = 999;
      guardrail = "hard_cap_protect_warm";
    } else if (weekExpiringWithSurplus || monthExpiringWithSurplus) {
      effectiveTheta = 0;
      guardrail = "expiry_drain";
    }

    if (commit && this.ledger?.state) {
      this.ledger.state.pidState = {
        fiveHour: this.pids.fiveHour.exportState(),
        week: this.pids.week.exportState(),
        month: this.pids.month.exportState(),
      };
    }

    const snap = {
      nowMs,
      guardrail,
      effectiveTheta: Number(effectiveTheta.toFixed(3)),
      windows: {
        fiveHour: {
          usedPct: Number((quotas.fiveHour.ratio * 100).toFixed(1)),
          targetPct: Number((target5h * 100).toFixed(1)),
          errorPct: Number((err5h * 100).toFixed(1)),
          theta: Number(out5h.theta.toFixed(3)),
          remainingUsd: Number(quotas.fiveHour.remainingUsd.toFixed(2)),
        },
        week: {
          usedPct: Number((quotas.week.ratio * 100).toFixed(1)),
          targetPct: Number((targetWeek * 100).toFixed(1)),
          errorPct: Number((errWeek * 100).toFixed(1)),
          theta: Number(outWeek.theta.toFixed(3)),
          remainingUsd: Number(quotas.week.remainingUsd.toFixed(2)),
          resetAtMs: quotas.week.resetAtMs,
        },
        month: {
          usedPct: Number((quotas.month.ratio * 100).toFixed(1)),
          targetPct: Number((targetMonth * 100).toFixed(1)),
          errorPct: Number((errMonth * 100).toFixed(1)),
          theta: Number(outMonth.theta.toFixed(3)),
          remainingUsd: Number(quotas.month.remainingUsd.toFixed(2)),
          resetAtMs: quotas.month.resetAtMs,
        },
      },
    };
    this.lastPidSnapshot = snap;
    return snap;
  }

  /**
   * Evaluate Knapsack value density rho_i (CNY saved vs best cash overflow pool per $1 OpenCode Go quota).
   *
   * With 3 channels (Go + PAYG + DeepSeek Official):
   * - Best cash overflow C_cash* = min(C_payg, C_ds):
   *   - Weekday peak (Go 2x, DS 2x, PAYG 1x 60% off): C_cash* = C_payg (~¥3.62/M) -> rho_i drops to ~¥3.0/$
   *     so Go automatically yields peak traffic to PAYG, doubling Go's effective monthly token capacity!
   *   - Off-peak interactive (Go 1x): rho_i rises to ~¥6.0-6.7/$ -> packs into Go at 1x rate!
   *   - Overnight long-horizon (97%-99% KV cache): C_cash* = C_ds with domestic stability & zero 5h cap.
   */
  evaluateKnapsackDensity(features, nowMs = this.nowFn(), { paygAvailable = false } = {}) {
    const timeCtx = getTimePricingContext(nowMs, this.config.cnHolidays);
    const quotas = this.ledger.getGoQuotaSnapshot(nowMs);
    const hDs = clamp(this.ledger.getCacheHitRate(this.fallbackId), 0.5, 0.995);
    const hGo = clamp(this.ledger.getCacheHitRate(this.primaryId), 0.3, 0.995);
    const hPayg = clamp(this.ledger.getCacheHitRate(this.paygId), 0.3, 0.995);

    const bodyBytes = Math.max(100, Number(features.bodyBytes || 4000));
    const estInputTokens = Math.max(
      1000,
      Number(features.estimatedInputTokens || Math.round(bodyBytes / 3.5))
    );
    const estOutputTokens = Number(features.estimatedOutputTokens || 1500);
    const turns = Number(features.sessionTurns || 0);
    const isSideLane = Boolean(features.isSideLane);

    const inSleepWindow = isInClockWindow(
      timeCtx.cstHour,
      timeCtx.cstMinute,
      this.config.sleepWindowStart,
      this.config.sleepWindowEnd
    );
    const isLongHorizon =
      !isSideLane &&
      (bodyBytes >= this.config.longSessionBytesThreshold ||
        turns >= this.config.longSessionTurnsThreshold ||
        (inSleepWindow && estInputTokens >= 30_000));

    let expectedDsHit;
    let expectedGoHit;
    let expectedPaygHit;
    let horizonTurns;

    if (isSideLane || estInputTokens < 12_000) {
      expectedDsHit = 0.25;
      expectedGoHit = 0.25;
      expectedPaygHit = 0.25;
      horizonTurns = 1;
    } else if (isLongHorizon) {
      expectedDsHit = hDs;
      expectedGoHit = Math.min(hGo, hDs);
      expectedPaygHit = Math.min(hPayg, hDs);
      horizonTurns = inSleepWindow ? 40 : 18;
    } else {
      expectedDsHit = Math.min(0.85, hDs);
      expectedGoHit = Math.min(0.82, hGo);
      expectedPaygHit = Math.min(0.84, hPayg);
      horizonTurns = 6;
    }

    const dsMiss = estInputTokens * (1 - expectedDsHit);
    const dsHit = estInputTokens * expectedDsHit;
    const goMiss = estInputTokens * (1 - expectedGoHit);
    const goHit = estInputTokens * expectedGoHit;
    const paygMiss = estInputTokens * (1 - expectedPaygHit);
    const paygHit = estInputTokens * expectedPaygHit;

    // 1. DeepSeek Official cash cost (CNY)
    const dsTurnCny =
      (timeCtx.dsFactor *
        (dsMiss * FLASH_PRICING.deepseek.inputMissCny +
          dsHit * FLASH_PRICING.deepseek.inputHitCny +
          estOutputTokens * FLASH_PRICING.deepseek.outputCny)) /
      1_000_000;

    // 2. OpenCode Pay-as-you-go cash cost (CNY, flat 24/7 + 4.6% fee)
    const paygTurnCny = paygAvailable
      ? (this.config.paygPromoFactor *
          this.config.paygFeeMultiplier *
          this.config.usdToCny *
          (paygMiss * FLASH_PRICING.opencodePayg.inputMissUsd +
            paygHit * FLASH_PRICING.opencodePayg.inputHitUsd +
            estOutputTokens * FLASH_PRICING.opencodePayg.outputUsd)) /
        1_000_000
      : Infinity;

    // Pick best cash overflow pool (for overnight long-horizon, DeepSeek gets a 0.90 domestic-stability edge)
    const dsEffectiveForCompare =
      inSleepWindow && isLongHorizon ? dsTurnCny * 0.9 : dsTurnCny;
    const usePaygAsBestCash =
      paygAvailable && paygTurnCny < dsEffectiveForCompare;
    const bestCashId = usePaygAsBestCash ? this.paygId : this.fallbackId;
    const bestCashCny = usePaygAsBestCash ? paygTurnCny : dsTurnCny;

    // 3. OpenCode Go quota weight (USD)
    const goTurnUsd =
      (timeCtx.goFactor *
        (goMiss * FLASH_PRICING.opencodeGo.inputMissUsd +
          goHit * FLASH_PRICING.opencodeGo.inputHitUsd +
          estOutputTokens * FLASH_PRICING.opencodeGo.outputUsd)) /
      1_000_000;

    // Cache-break risk penalty if a long-horizon session risks blowing the 5h Go cap mid-run
    const estHorizonGoUsd = goTurnUsd * horizonTurns;
    const rem5h = Math.max(0.5, quotas.fiveHour.remainingUsd);
    const overflowRisk = isLongHorizon
      ? clamp(estHorizonGoUsd / rem5h, 0, 1)
      : clamp((estHorizonGoUsd / rem5h) * 0.25, 0, 0.5);

    const coldRebuildCny =
      (timeCtx.dsFactor * estInputTokens * FLASH_PRICING.deepseek.inputMissCny) /
      1_000_000;
    const breakPenaltyPerTurnCny =
      (overflowRisk * coldRebuildCny) / Math.max(1, Math.min(horizonTurns, 10));

    const continuityDiscount =
      inSleepWindow && isLongHorizon ? 0.65 : isLongHorizon ? 0.85 : 1.0;

    const netValueCny = Math.max(
      0,
      (bestCashCny - breakPenaltyPerTurnCny) * continuityDiscount
    );
    const rho = goTurnUsd > 0 ? netValueCny / goTurnUsd : 0;

    return {
      rho: Number(rho.toFixed(3)),
      bestCashId,
      bestCashCny: Number(bestCashCny.toFixed(5)),
      dsTurnCny: Number(dsTurnCny.toFixed(5)),
      paygTurnCny: paygAvailable ? Number(paygTurnCny.toFixed(5)) : null,
      goTurnUsd: Number(goTurnUsd.toFixed(5)),
      isLongHorizon,
      inSleepWindow,
      isSideLane,
      expectedDsHit: Number((expectedDsHit * 100).toFixed(1)),
      expectedGoHit: Number((expectedGoHit * 100).toFixed(1)),
      goFactor: timeCtx.goFactor,
      dsFactor: timeCtx.dsFactor,
      isCnHoliday: timeCtx.isCnHoliday,
    };
  }

  /**
   * Decide ordered candidate upstreams for a request.
   *
   * @param {object} ctx
   * @param {Array} ctx.readyUpstreams - currently non-cooldown enabled upstreams (sorted by priority)
   * @param {Array} ctx.coolingUpstreams - currently cooling enabled upstreams (sorted by soonest expiry)
   * @param {string} ctx.sessionKey
   * @param {number} ctx.bodyBytes
   * @param {string|null} ctx.incomingModel
   * @param {number} [ctx.nowMs]
   */
  decide({
    readyUpstreams,
    coolingUpstreams,
    sessionKey,
    bodyBytes = 0,
    incomingModel = null,
    nowMs = this.nowFn(),
  }) {
    const mode = this.getEffectiveMode(nowMs);
    const readyMap = new Map(readyUpstreams.map((u) => [u.id, u]));

    // If only 0 or 1 ready upstream exists, no choice to make (keep PID telemetry fresh)
    if (readyUpstreams.length === 0) {
      return {
        ordered: coolingUpstreams,
        reason: "all_cooling_fallback",
        mode,
        sessionKey,
      };
    }

    if (mode === "auto" || readyUpstreams.length === 1) {
      const chosen = readyUpstreams[0];
      const pid = this.evaluatePID(nowMs, { commit: false });
      const res = {
        ordered: readyUpstreams,
        reason:
          readyUpstreams.length === 1
            ? `single_ready:${chosen.id}`
            : "auto_priority",
        mode,
        sessionKey,
        pid,
      };
      this.lastDecision = { time: nowMs, chosen: chosen.id, reason: res.reason };
      return res;
    }

    const primary = readyMap.get(this.primaryId);
    const payg = readyMap.get(this.paygId);
    const fallback = readyMap.get(this.fallbackId);
    const paygAvailable = Boolean(payg);
    const paygArbitrage =
      paygAvailable && this.config.paygPromoFactor <= 0.6;

    if (!primary && !payg) {
      return {
        ordered: readyUpstreams,
        reason: "non_standard_pool_priority",
        mode,
        sessionKey,
      };
    }

    this._pruneOldSessions(nowMs);
    const existing = this.sessions.get(sessionKey);
    const stickyTtlMs = this.config.stickyTtlSec * 1000;

    // 1. FAST LOOP: Warm-cache stickiness (never switch mid-warm-cache!)
    if (existing && nowMs - existing.lastSeenAt < stickyTtlMs) {
      const locked = readyMap.get(existing.upstreamId);
      if (locked) {
        const others = readyUpstreams.filter((u) => u.id !== locked.id);
        const res = {
          ordered: [locked, ...others],
          reason: `sticky_warm_cache:${locked.id}`,
          mode,
          sessionKey,
        };
        this.lastDecision = {
          time: nowMs,
          chosen: locked.id,
          reason: res.reason,
        };
        return res;
      }
    }

    // 2. EXPLICIT SLEEP MODE: route new/cold sessions straight to DeepSeek Official
    if (mode === "sleep" && fallback) {
      const others = readyUpstreams.filter((u) => u.id !== fallback.id);
      const res = {
        ordered: [fallback, ...others],
        reason: "sleep_mode_deepseek_official",
        mode,
        sessionKey,
      };
      this.lastDecision = {
        time: nowMs,
        chosen: fallback.id,
        reason: res.reason,
      };
      return res;
    }

    // 3. SMART MODE (3-Channel Cash Arbitrage + Online Knapsack + 3-Window PID)
    const isSideLane = Boolean(
      incomingModel && /haiku|mini|small|fast|subagent/i.test(incomingModel)
    );
    const knapsack = this.evaluateKnapsackDensity(
      {
        bodyBytes,
        isSideLane,
        sessionTurns: existing?.turns || 0,
      },
      nowMs,
      { paygAvailable }
    );

    const bestCash = readyMap.get(knapsack.bestCashId) || fallback || payg;

    // If Go is cooling/unavailable, still pick the cheapest cash channel (PAYG in peak vs DS off-peak!)
    if (!primary) {
      const others = readyUpstreams.filter((u) => u.id !== bestCash.id);
      const pid = this.evaluatePID(nowMs, { commit: false, paygArbitrage });
      const reason = `go_cooling_best_cash:${bestCash.id}(ds=${knapsack.dsTurnCny},payg=${knapsack.paygTurnCny})`;
      const res = {
        ordered: [bestCash, ...others],
        reason,
        mode,
        sessionKey,
        knapsack,
        pid,
      };
      this.lastDecision = { time: nowMs, chosen: bestCash.id, reason };
      return res;
    }

    const pid = this.evaluatePID(nowMs, { commit: true, paygArbitrage });
    const admitGo = knapsack.rho >= pid.effectiveTheta;

    let ordered;
    let chosen;
    if (admitGo) {
      chosen = primary;
      const tail = readyUpstreams.filter(
        (u) => u.id !== primary.id && u.id !== bestCash?.id
      );
      ordered = bestCash ? [primary, bestCash, ...tail] : [primary, ...tail];
    } else {
      chosen = bestCash || primary;
      const tail = readyUpstreams.filter(
        (u) => u.id !== chosen.id && u.id !== primary.id
      );
      ordered = chosen.id === primary.id ? [primary, ...tail] : [chosen, ...tail, primary];
    }

    const reason = admitGo
      ? `knapsack_admit_go(rho=${knapsack.rho}>=theta=${pid.effectiveTheta},bestCash=${knapsack.bestCashId},${pid.guardrail})`
      : `knapsack_route_${chosen.id}(rho=${knapsack.rho}<theta=${pid.effectiveTheta},${pid.guardrail})`;

    const res = {
      ordered,
      reason,
      mode,
      sessionKey,
      knapsack,
      pid,
    };
    this.lastDecision = {
      time: nowMs,
      chosen: chosen.id,
      reason,
      rho: knapsack.rho,
      theta: pid.effectiveTheta,
    };
    return res;
  }

  /**
   * Commit the actually served upstream into the session stickiness table.
   * Detects cache breaks when a warm session was forced onto a different upstream.
   */
  recordServed(sessionKey, upstreamId, bodyBytes = 0, nowMs = this.nowFn()) {
    const existing = this.sessions.get(sessionKey);
    const stickyTtlMs = this.config.stickyTtlSec * 1000;
    let cacheBreak = false;

    if (
      existing &&
      existing.upstreamId !== upstreamId &&
      nowMs - existing.lastSeenAt < stickyTtlMs
    ) {
      cacheBreak = true;
      this.ledger.recordCacheBreak(nowMs);
    }

    this.sessions.set(sessionKey, {
      upstreamId,
      lastSeenAt: nowMs,
      turns: (existing?.turns || 0) + 1,
      lastBodyBytes: bodyBytes,
    });

    return { cacheBreak };
  }

  _pruneOldSessions(nowMs) {
    if (this.sessions.size < 200) return;
    const maxAgeMs = 6 * HOUR_MS;
    for (const [k, v] of this.sessions.entries()) {
      if (nowMs - v.lastSeenAt > maxAgeMs) {
        this.sessions.delete(k);
      }
    }
  }

  getSnapshot(nowMs = this.nowFn()) {
    const mode = this.getEffectiveMode(nowMs);
    const pid = this.evaluatePID(nowMs, { commit: false });
    const ledger = this.ledger.getSummary(nowMs);
    const activeWarmSessions = [...this.sessions.values()].filter(
      (s) => nowMs - s.lastSeenAt < this.config.stickyTtlSec * 1000
    ).length;

    return {
      mode,
      sleepUntilMs: this.sleepUntilMs,
      sleepWindow: `${this.config.sleepWindowStart}-${this.config.sleepWindowEnd}`,
      stickyTtlSec: this.config.stickyTtlSec,
      activeWarmSessions,
      pid,
      lastDecision: this.lastDecision,
      ledger,
    };
  }
}
