import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  UsageLedger,
  getTimePricingContext,
  computeFlashCost,
  parseOpenCodeLimitError,
} from "../src/ledger.mjs";
import { SmartScheduler } from "../src/scheduler.mjs";
import { CCProxy } from "../src/server.mjs";

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function httpPost(port, reqPath, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method: "POST",
        headers: {
          "content-type": "application/json",
          "content-length": payload.length,
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          })
        );
      }
    );
    req.on("error", reject);
    req.write(payload);
    req.end();
  });
}

test("Peak/off-peak & CN holiday pricing multipliers + 429 error parser", () => {
  // Monday 2026-12-07 10:30 CST (= 02:30 UTC) -> both peak (2x)
  const monPeak = Date.UTC(2026, 11, 7, 2, 30, 0);
  const p1 = getTimePricingContext(monPeak);
  assert.equal(p1.isDsPeak, true);
  assert.equal(p1.isGoPeak, true);
  assert.equal(p1.dsFactor, 2);
  assert.equal(p1.goFactor, 2);

  // Same Monday if declared CN statutory holiday -> DeepSeek off-peak (1x), Go still peak (2x)
  const pHol = getTimePricingContext(monPeak, ["2026-12-07"]);
  assert.equal(pHol.isDsPeak, false);
  assert.equal(pHol.isGoPeak, true);
  assert.equal(pHol.dsFactor, 1);
  assert.equal(pHol.goFactor, 2);

  // Monday 2026-12-07 23:00 CST (= 15:00 UTC) -> both off-peak (1x)
  const monNight = Date.UTC(2026, 11, 7, 15, 0, 0);
  const pNight = getTimePricingContext(monNight);
  assert.equal(pNight.isDsPeak, false);
  assert.equal(pNight.isGoPeak, false);

  // Overnight 100-turn cost sanity check: 10M input (98% hit) + 150K output off-peak = ¥1.00
  const overnight = computeFlashCost(
    {
      cache_read_input_tokens: 9_800_000,
      input_tokens: 200_000,
      output_tokens: 150_000,
    },
    monNight
  );
  assert.ok(Math.abs(overnight.dsCashCny - 0.996) < 0.005);

  // Parse OpenCode Go 429 error string
  const parsed = parseOpenCodeLimitError(
    "OpenCode Go usage limit reached (weekly, resets in 4d 10h)."
  );
  assert.equal(parsed.scope, "week");
  assert.equal(parsed.resetMs, (4 * 86400 + 10 * 3600) * 1000);
});

test("Knapsack + 3-Window PID: overnight routing, warm-cache lock, 92% guard, expiry drain", () => {
  // Start Tuesday 2026-12-08 10:00 CST (= 02:00 UTC)
  let now = Date.UTC(2026, 11, 8, 2, 0, 0);
  const ledger = new UsageLedger({
    statePath: null,
    nowFn: () => now,
    monthlyQuotaUsd: 100,
  });
  const sched = new SmartScheduler(ledger, { nowFn: () => now });

  const upstreams = [
    { id: "opencode-go", priority: 1, enabled: true },
    { id: "deepseek-official", priority: 2, enabled: true },
  ];

  // 1. Daytime short interactive session -> admitted to OpenCode Go
  const d1 = sched.decide({
    readyUpstreams: upstreams,
    coolingUpstreams: [],
    sessionKey: "ses_day_short",
    bodyBytes: 8_000,
    incomingModel: "opencode-go/deepseek-v4.1-flash",
    nowMs: now,
  });
  assert.equal(d1.ordered[0].id, "opencode-go");
  sched.recordServed("ses_day_short", "opencode-go", 8_000, now);

  // 2. Overnight 01:00 CST heavy long-horizon session (under normal weekly pacing) -> routed straight to DeepSeek Official
  now = Date.UTC(2026, 11, 8, 17, 0, 0); // 01:00 CST next day
  ledger.setQuotaPercentages({ weekPct: 25, fiveHourPct: 20, monthPct: 12.5 }, now);
  const dNight = sched.decide({
    readyUpstreams: upstreams,
    coolingUpstreams: [],
    sessionKey: "ses_overnight_goal",
    bodyBytes: 180_000,
    incomingModel: "opencode-go/deepseek-v4.1-flash",
    nowMs: now,
  });
  assert.equal(dNight.ordered[0].id, "deepseek-official");
  sched.recordServed("ses_overnight_goal", "deepseek-official", 180_000, now);

  // 3. Even if Go quota suddenly becomes empty or time shifts, warm session (<5min) STAYS locked!
  now += 60_000; // +1 min
  const dWarm = sched.decide({
    readyUpstreams: upstreams,
    coolingUpstreams: [],
    sessionKey: "ses_overnight_goal",
    bodyBytes: 185_000,
    incomingModel: "opencode-go/deepseek-v4.1-flash",
    nowMs: now,
  });
  assert.equal(dWarm.ordered[0].id, "deepseek-official");
  assert.match(dWarm.reason, /sticky_warm_cache/);

  // 4. Hard cap 98.5% guard: new sessions go to DeepSeek Official, protecting warm Go sessions
  ledger.setQuotaPercentages({ weekPct: 99, fiveHourPct: 20, monthPct: 49.5 }, now);
  const dCapped = sched.decide({
    readyUpstreams: upstreams,
    coolingUpstreams: [],
    sessionKey: "ses_new_after_cap",
    bodyBytes: 4_000,
    incomingModel: "opencode-go/deepseek-v4.1-flash",
    nowMs: now,
  });
  assert.equal(dCapped.ordered[0].id, "deepseek-official");
  assert.equal(dCapped.pid.guardrail, "hard_cap_protect_warm");

  // 5. Expiry drain: Sunday 22:00 CST (10h before Monday 08:00 CST reset) with 40% week used -> theta=0, admit even heavy session to Go
  now = Date.UTC(2026, 11, 13, 14, 0, 0); // Sunday 22:00 CST (reset Mon 00:00 UTC = 10h left)
  ledger.setQuotaPercentages({ weekPct: 40, fiveHourPct: 10, monthPct: 20 }, now);
  const dDrain = sched.decide({
    readyUpstreams: upstreams,
    coolingUpstreams: [],
    sessionKey: "ses_sunday_drain",
    bodyBytes: 160_000,
    incomingModel: "opencode-go/deepseek-v4.1-flash",
    nowMs: now,
  });
  assert.equal(dDrain.ordered[0].id, "opencode-go");
  assert.equal(dDrain.pid.guardrail, "expiry_drain");
  assert.equal(dDrain.pid.effectiveTheta, 0);
});

test("Fake 200 SSE failover + zero-buffer SSE usage telemetry + all-Flash Haiku rewrite", async () => {
  let primaryFake200 = true;
  const primaryModels = [];

  const primary = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    primaryModels.push(body.model);

    if (primaryFake200) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"upstream overloaded"}}\n\n'
      );
      return;
    }

    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":500,"cache_read_input_tokens":4500,"output_tokens":0}}}\n\n'
    );
    res.write(
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":200}}\n\n'
    );
    res.end("event: message_stop\ndata: {}\n\n");
  });

  const fallback = http.createServer(async (req, res) => {
    for await (const _ of req) {
      // drain
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m2","usage":{"input_tokens":200,"cache_read_input_tokens":9800,"output_tokens":0}}}\n\n'
    );
    res.write(
      'event: message_delta\ndata: {"type":"message_delta","usage":{"output_tokens":300}}\n\n'
    );
    res.end("event: message_stop\ndata: {}\n\n");
  });

  const pPort = await listen(primary);
  const fPort = await listen(fallback);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-proxy-sched-"));
  const cfgPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      host: "127.0.0.1",
      port: 0,
      notifyOnFailover: false,
      scheduler: { mode: "smart" },
      upstreams: [
        {
          id: "opencode-go",
          priority: 1,
          baseUrl: `http://127.0.0.1:${pPort}`,
          auth: { type: "static", apiKey: "oc_tok", header: "x-api-key" },
          modelMap: {
            "opencode-go/claude-haiku-5-5": "opencode-go/deepseek-v4.1-flash",
          },
          fallbackModel: "opencode-go/deepseek-v4.1-flash",
        },
        {
          id: "deepseek-official",
          priority: 2,
          baseUrl: `http://127.0.0.1:${fPort}`,
          auth: { type: "static", apiKey: "ds_tok", header: "bearer" },
          modelMap: {
            "opencode-go/claude-haiku-5-5": "deepseek-flash",
            "opencode-go/deepseek-v4.1-flash": "deepseek-flash[1m]",
          },
          fallbackModel: "deepseek-flash[1m]",
        },
      ],
    })
  );

  const proxy = new CCProxy(cfgPath, {
    ledgerStatePath: null,
    nowFn: () => Date.UTC(2026, 11, 8, 2, 0, 0), // Tue 10:00 CST
  });
  const server = proxy.createServer();
  const proxyPort = await listen(server);

  try {
    // 1. Primary returns Fake 200 SSE error -> seamlessly fails over to fallback & records 98% hit rate!
    const r1 = await httpPost(
      proxyPort,
      "/v1/messages",
      { model: "opencode-go/claude-haiku-5-5", stream: true, messages: [] },
      { "x-claude-code-session-id": "ses_fake200" }
    );
    assert.equal(r1.status, 200);
    assert.equal(r1.headers["x-cc-proxy-upstream"], "deepseek-official");
    assert.equal(primaryModels[0], "opencode-go/deepseek-v4.1-flash"); // Haiku mapped to Flash!

    const snap1 = proxy.getStatusSnapshot();
    const dsTel = snap1.scheduler.ledger.upstreams["deepseek-official"];
    assert.equal(dsTel.totalInputHit, 9800);
    assert.equal(dsTel.totalInputMiss, 200);
    assert.equal(dsTel.totalOutput, 300);

    // 2. Reset cooldown, primary now healthy -> new short session hits primary & tracks Go quota
    primaryFake200 = false;
    await httpPost(proxyPort, "/_cc_proxy/reset", {});
    const r2 = await httpPost(
      proxyPort,
      "/v1/messages",
      { model: "opencode-go/claude-haiku-5-5", stream: true, messages: [] },
      { "x-claude-code-session-id": "ses_go_ok" }
    );
    assert.equal(r2.status, 200);
    assert.equal(r2.headers["x-cc-proxy-upstream"], "opencode-go");
    const snap2 = proxy.getStatusSnapshot();
    assert.ok(snap2.scheduler.ledger.upstreams["opencode-go"].totalQuotaUsd > 0);
  } finally {
    await close(server);
    await close(primary);
    await close(fallback);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("7-Day Simulation: Knapsack+PID vs Naive Priority Failover (heavy over-quota week + light week)", () => {
  const weekStartMs = Date.UTC(2026, 11, 7, 0, 0, 0); // Mon 08:00 CST

  function buildWorkload({ daytimeSessionsPerDay, overnightSessionsPerNight }) {
    const events = [];
    for (let day = 0; day < 7; day++) {
      const dayBase = weekStartMs + day * DAY_MS;
      for (let s = 0; s < daytimeSessionsPerDay; s++) {
        const sesStart = dayBase + (1.5 + (s / daytimeSessionsPerDay) * 11.5) * HOUR_MS;
        const sessionKey = `day${day}_int_${s}`;
        for (let t = 0; t < 12; t++) {
          const isFirst = t === 0;
          events.push({
            ts: sesStart + t * 30_000,
            sessionKey,
            kind: "interactive",
            bodyBytes: isFirst ? 14_000 : 75_000,
            totalInput: 55_000,
            output: 6_500,
            hitRateGo: isFirst ? 0.1 : 0.75,
            hitRateDs: isFirst ? 0.1 : 0.78,
          });
        }
      }
      for (let n = 0; n < overnightSessionsPerNight; n++) {
        const nightStart = dayBase + (16 + n * 0.1) * HOUR_MS; // 00:00 CST
        const nightKey = `day${day}_overnight_${n}`;
        for (let t = 0; t < 160; t++) {
          const isFirst = t === 0;
          events.push({
            ts: nightStart + t * 80_000, // every 80s (<5min sticky TTL)
            sessionKey: nightKey,
            kind: "overnight",
            bodyBytes: isFirst ? 160_000 : 650_000,
            totalInput: 320_000,
            output: 3_000,
            hitRateGo: isFirst ? 0.1 : 0.88,
            hitRateDs: isFirst ? 0.1 : 0.985,
          });
        }
      }
    }
    events.sort((a, b) => a.ts - b.ts);
    return events;
  }

  function runSim(events, mode) {
    let now = weekStartMs;
    const ledger = new UsageLedger({
      statePath: null,
      nowFn: () => now,
      monthlyQuotaUsd: 100,
    });
    const sched = new SmartScheduler(ledger, {
      nowFn: () => now,
      defaultMode: mode,
    });
    const upstreams = [
      { id: "opencode-go", priority: 1, enabled: true },
      { id: "deepseek-official", priority: 2, enabled: true },
    ];

    let goHard429s = 0;
    let totalDsCashCny = 0;
    let cacheBreakColdCostCny = 0;
    const lastProviderBySession = new Map();

    for (const ev of events) {
      now = ev.ts;
      const q = ledger.getGoQuotaSnapshot(now);
      const goExhausted = q.fiveHour.remainingUsd <= 0.001 || q.week.remainingUsd <= 0.001;

      const ready = goExhausted ? [upstreams[1]] : upstreams;
      const cooling = goExhausted ? [upstreams[0]] : [];

      const dec = sched.decide({
        readyUpstreams: ready,
        coolingUpstreams: cooling,
        sessionKey: ev.sessionKey,
        bodyBytes: ev.bodyBytes,
        incomingModel: "opencode-go/deepseek-v4.1-flash",
        nowMs: now,
      });

      let chosen = dec.ordered[0].id;

      if (chosen === "opencode-go") {
        const probeHit = Math.round(ev.totalInput * ev.hitRateGo);
        const estCost = computeFlashCost(
          {
            cache_read_input_tokens: probeHit,
            input_tokens: ev.totalInput - probeHit,
            output_tokens: ev.output,
          },
          now
        );
        if (
          estCost.goQuotaUsd > q.fiveHour.remainingUsd ||
          estCost.goQuotaUsd > q.week.remainingUsd
        ) {
          goHard429s += 1;
          chosen = "deepseek-official";
        }
      }

      const prevProv = lastProviderBySession.get(ev.sessionKey);
      const brokeCache = Boolean(prevProv && prevProv !== chosen);
      lastProviderBySession.set(ev.sessionKey, chosen);

      const effectiveHitRate = brokeCache
        ? 0
        : chosen === "opencode-go"
          ? ev.hitRateGo
          : ev.hitRateDs;
      const hitTokens = Math.round(ev.totalInput * effectiveHitRate);
      const missTokens = ev.totalInput - hitTokens;

      const cost = ledger.recordUsage(
        chosen,
        {
          cache_read_input_tokens: hitTokens,
          input_tokens: missTokens,
          output_tokens: ev.output,
        },
        now
      );
      sched.recordServed(ev.sessionKey, chosen, ev.bodyBytes, now);

      if (chosen === "deepseek-official") {
        totalDsCashCny += cost.dsCashCny;
        if (brokeCache) {
          cacheBreakColdCostCny += cost.dsCashCny;
        }
      }
    }

    const finalQ = ledger.getGoQuotaSnapshot(weekStartMs + 7 * DAY_MS - 1000);
    return {
      mode,
      totalDsCashCny: Number(totalDsCashCny.toFixed(2)),
      goWeekUsedUsd: Number(finalQ.week.usedUsd.toFixed(2)),
      goWeekUtilPct: Number((finalQ.week.ratio * 100).toFixed(1)),
      goHard429s,
      cacheBreakColdCostCny: Number(cacheBreakColdCostCny.toFixed(2)),
    };
  }

  // Heavy over-quota week (~$85 demand > $50 weekly Go cap)
  const heavyEvents = buildWorkload({ daytimeSessionsPerDay: 55, overnightSessionsPerNight: 3 });
  const naiveHeavy = runSim(heavyEvents, "auto");
  const smartHeavy = runSim(heavyEvents, "smart");

  console.log("\n=== 7-Day Heavy Week Simulation (All-Flash, demand > $50 cap) ===");
  console.log("Naive (priority failover):", naiveHeavy);
  console.log("Smart (Knapsack + PID):   ", smartHeavy);
  const savedCny = naiveHeavy.totalDsCashCny - smartHeavy.totalDsCashCny;
  const savedPct =
    naiveHeavy.totalDsCashCny > 0
      ? ((savedCny / naiveHeavy.totalDsCashCny) * 100).toFixed(1)
      : "0.0";
  console.log(
    `Cash saved vs Naive: ¥${savedCny.toFixed(2)} (${savedPct}%), Go util: ${smartHeavy.goWeekUtilPct}%, 429s: ${naiveHeavy.goHard429s} -> ${smartHeavy.goHard429s}\n`
  );

  assert.ok(
    smartHeavy.totalDsCashCny < naiveHeavy.totalDsCashCny,
    `Expected Smart cash (¥${smartHeavy.totalDsCashCny}) < Naive cash (¥${naiveHeavy.totalDsCashCny})`
  );
  assert.ok(
    smartHeavy.goHard429s <= naiveHeavy.goHard429s,
    `Expected Smart 429s (${smartHeavy.goHard429s}) <= Naive 429s (${naiveHeavy.goHard429s})`
  );
  assert.ok(
    smartHeavy.goWeekUtilPct >= 85,
    `Expected Smart Go weekly quota utilization >= 85%, got ${smartHeavy.goWeekUtilPct}%`
  );
});

test("3-Channel Arbitrage (OpenCode Go + OpenCode PAYG 60% off + DeepSeek Official): peak->PAYG, off-peak->Go, sleep->DS + 7-day sim", () => {
  // 1. Unit check: Weekday peak (Tue 10:30 CST) -> Go is 2x, PAYG is 1x -> automatically routes to opencode-payg!
  const tuePeak = Date.UTC(2026, 11, 8, 2, 30, 0);
  const ledger = new UsageLedger({
    statePath: null,
    nowFn: () => tuePeak,
    monthlyQuotaUsd: 100,
    paygPromoFactor: 0.4,
  });
  ledger.setQuotaPercentages({ weekPct: 20, fiveHourPct: 10, monthPct: 10 }, tuePeak);
  const sched = new SmartScheduler(ledger, { nowFn: () => tuePeak, paygPromoFactor: 0.4 });
  const pool3 = [
    { id: "opencode-go", priority: 1, enabled: true },
    { id: "opencode-payg", priority: 2, enabled: true },
    { id: "deepseek-official", priority: 3, enabled: true },
  ];

  const decPeak = sched.decide({
    readyUpstreams: pool3,
    coolingUpstreams: [],
    sessionKey: "ses_peak_arb",
    bodyBytes: 25_000,
    incomingModel: "opencode-go/deepseek-v4.1-flash",
    nowMs: tuePeak,
  });
  assert.equal(decPeak.ordered[0].id, "opencode-payg");
  assert.ok(decPeak.knapsack.rho < decPeak.pid.effectiveTheta);

  // 2. Unit check: Weekday evening off-peak (Tue 20:00 CST) -> Go is 1x -> automatically packs into opencode-go!
  const tueEvening = Date.UTC(2026, 11, 8, 12, 0, 0);
  const decOffPeak = sched.decide({
    readyUpstreams: pool3,
    coolingUpstreams: [],
    sessionKey: "ses_evening_go",
    bodyBytes: 25_000,
    incomingModel: "opencode-go/deepseek-v4.1-flash",
    nowMs: tueEvening,
  });
  assert.equal(decOffPeak.ordered[0].id, "opencode-go");

  // 3. Unit check: Promo ends (paygPromoFactor = 1.0) -> PAYG is now more expensive than DS Peak -> stops routing to PAYG!
  const schedNoPromo = new SmartScheduler(ledger, {
    nowFn: () => tuePeak,
    paygPromoFactor: 1.0,
  });
  const decNoPromo = schedNoPromo.decide({
    readyUpstreams: pool3,
    coolingUpstreams: [],
    sessionKey: "ses_no_promo",
    bodyBytes: 25_000,
    incomingModel: "opencode-go/deepseek-v4.1-flash",
    nowMs: tuePeak,
  });
  assert.notEqual(decNoPromo.ordered[0].id, "opencode-payg");

  // 4. 7-Day Simulation with $10/week Go quota + live-measured cache hit rates
  //    (DeepSeek Official 99.5%, OpenCode PAYG 92.8%, OpenCode Go 90.0%)
  const weekStartMs = Date.UTC(2026, 11, 7, 0, 0, 0); // Mon 08:00 CST
  const events = [];
  for (let day = 0; day < 7; day++) {
    const dayBase = weekStartMs + day * DAY_MS;
    // Daytime interactive sessions (30/day spanning 09:30..21:00 CST, mix of peak & off-peak)
    for (let s = 0; s < 30; s++) {
      const sesStart = dayBase + (1.5 + (s / 30) * 11.5) * HOUR_MS;
      const sessionKey = `d${day}_int_${s}`;
      for (let t = 0; t < 10; t++) {
        const isFirst = t === 0;
        events.push({
          ts: sesStart + t * 30_000,
          sessionKey,
          bodyBytes: isFirst ? 14_000 : 75_000,
          totalInput: 40_000,
          output: 4_500,
          hitRateGo: isFirst ? 0.1 : 0.85,
          hitRatePayg: isFirst ? 0.1 : 0.9,
          hitRateDs: isFirst ? 0.1 : 0.96,
        });
      }
    }
    // Overnight long-horizon autonomous sessions (2/night, 140 turns x 260K input, DS 99.5% vs PAYG 92.8% vs Go 90%)
    for (let n = 0; n < 2; n++) {
      const nightStart = dayBase + (16 + n * 0.1) * HOUR_MS; // 00:00 CST
      const nightKey = `d${day}_night_${n}`;
      for (let t = 0; t < 140; t++) {
        const isFirst = t === 0;
        events.push({
          ts: nightStart + t * 80_000,
          sessionKey: nightKey,
          bodyBytes: isFirst ? 160_000 : 650_000,
          totalInput: 260_000,
          output: 2_500,
          hitRateGo: isFirst ? 0.1 : 0.9,
          hitRatePayg: isFirst ? 0.1 : 0.928,
          hitRateDs: isFirst ? 0.1 : 0.995,
        });
      }
    }
  }
  events.sort((a, b) => a.ts - b.ts);

  function runPoolSim(mode, enablePayg) {
    let now = weekStartMs;
    const simLedger = new UsageLedger({
      statePath: null,
      nowFn: () => now,
      monthlyQuotaUsd: 20,
      weekQuotaUsd: 10,
      fiveHourQuotaUsd: 4,
      paygPromoFactor: 0.4,
    });
    const simSched = new SmartScheduler(simLedger, {
      nowFn: () => now,
      defaultMode: mode,
      paygPromoFactor: 0.4,
    });
    const activePool = enablePayg
      ? pool3
      : [pool3[0], pool3[2]];

    let totalCashCny = 0;
    let paygCashCny = 0;
    let dsCashCny = 0;
    let goHard429s = 0;
    let goTokensServed = 0;
    const lastProv = new Map();

    for (const ev of events) {
      now = ev.ts;
      const q = simLedger.getGoQuotaSnapshot(now);
      const goExhausted = q.fiveHour.remainingUsd <= 0.001 || q.week.remainingUsd <= 0.001;
      const ready = goExhausted ? activePool.filter((u) => u.id !== "opencode-go") : activePool;
      const cooling = goExhausted ? [pool3[0]] : [];

      const dec = simSched.decide({
        readyUpstreams: ready,
        coolingUpstreams: cooling,
        sessionKey: ev.sessionKey,
        bodyBytes: ev.bodyBytes,
        incomingModel: "opencode-go/deepseek-v4.1-flash",
        nowMs: now,
      });

      let chosen = dec.ordered[0].id;
      if (chosen === "opencode-go") {
        const probeHit = Math.round(ev.totalInput * ev.hitRateGo);
        const est = computeFlashCost(
          {
            cache_read_input_tokens: probeHit,
            input_tokens: ev.totalInput - probeHit,
            output_tokens: ev.output,
          },
          now
        );
        if (est.goQuotaUsd > q.fiveHour.remainingUsd || est.goQuotaUsd > q.week.remainingUsd) {
          goHard429s += 1;
          chosen = dec.ordered.find((u) => u.id !== "opencode-go").id;
        }
      }

      const broke = Boolean(lastProv.get(ev.sessionKey) && lastProv.get(ev.sessionKey) !== chosen);
      lastProv.set(ev.sessionKey, chosen);

      const hr = broke
        ? 0
        : chosen === "opencode-go"
          ? ev.hitRateGo
          : chosen === "opencode-payg"
            ? ev.hitRatePayg
            : ev.hitRateDs;
      const hitTokens = Math.round(ev.totalInput * hr);
      const missTokens = ev.totalInput - hitTokens;

      const c = simLedger.recordUsage(
        chosen,
        { cache_read_input_tokens: hitTokens, input_tokens: missTokens, output_tokens: ev.output },
        now
      );
      simSched.recordServed(ev.sessionKey, chosen, ev.bodyBytes, now);

      if (chosen === "opencode-go") {
        goTokensServed += ev.totalInput + ev.output;
      } else if (chosen === "opencode-payg") {
        paygCashCny += c.paygCashCny;
        totalCashCny += c.paygCashCny;
      } else {
        dsCashCny += c.dsCashCny;
        totalCashCny += c.dsCashCny;
      }
    }

    const finalQ = simLedger.getGoQuotaSnapshot(weekStartMs + 7 * DAY_MS - 1000);
    return {
      totalCashCny: Number(totalCashCny.toFixed(2)),
      paygCashCny: Number(paygCashCny.toFixed(2)),
      dsCashCny: Number(dsCashCny.toFixed(2)),
      goWeekUsedUsd: Number(finalQ.week.usedUsd.toFixed(2)),
      goWeekUtilPct: Number((finalQ.week.ratio * 100).toFixed(1)),
      goTokensM: Number((goTokensServed / 1_000_000).toFixed(1)),
      goHard429s,
    };
  }

  const twoNaive = runPoolSim("auto", false);
  const twoSmart = runPoolSim("smart", false);
  const threeSmart = runPoolSim("smart", true);

  console.log("\n=== 7-Day $10/Week Simulation (Go $10/wk + PAYG 60% off [92.8% hit] + DS Official [99.5% hit]) ===");
  console.log("2-Ch Naive (Go -> DS):        ", twoNaive);
  console.log("2-Ch Smart (Go + DS):         ", twoSmart);
  console.log("3-Ch Smart (Go + PAYG + DS):  ", threeSmart);
  const pctVsNaive = (((twoNaive.totalCashCny - threeSmart.totalCashCny) / twoNaive.totalCashCny) * 100).toFixed(1);
  const pctVsTwo = (((twoSmart.totalCashCny - threeSmart.totalCashCny) / twoSmart.totalCashCny) * 100).toFixed(1);
  console.log(
    `3-Ch Smart saves ¥${(twoNaive.totalCashCny - threeSmart.totalCashCny).toFixed(2)} (${pctVsNaive}%) vs Naive, and ¥${(twoSmart.totalCashCny - threeSmart.totalCashCny).toFixed(2)} (${pctVsTwo}%) vs 2-Ch Smart; Go tokens served: ${twoSmart.goTokensM}M -> ${threeSmart.goTokensM}M\n`
  );

  assert.ok(
    threeSmart.totalCashCny < twoSmart.totalCashCny,
    `Expected 3-Ch cash (¥${threeSmart.totalCashCny}) < 2-Ch Smart cash (¥${twoSmart.totalCashCny})`
  );
  assert.ok(
    threeSmart.goTokensM > twoSmart.goTokensM * 1.2,
    `Expected 3-Ch Go tokens served (${threeSmart.goTokensM}M) > 2-Ch Smart (${twoSmart.goTokensM}M)`
  );
  assert.equal(threeSmart.goHard429s, 0);
});
