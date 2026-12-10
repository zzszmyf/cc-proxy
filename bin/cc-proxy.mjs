#!/usr/bin/env node
/**
 * cc-proxy CLI: control, install, and observe the local Claude Code failover proxy.
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawnSync, spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const SERVER_PATH = path.join(REPO_ROOT, "src", "server.mjs");
const EXAMPLE_CONFIG_PATH = path.join(REPO_ROOT, "config.example.json");

const HOME = os.homedir();
const CONFIG_DIR = path.join(HOME, ".config", "cc-proxy");
const CONFIG_PATH =
  process.env.CC_PROXY_CONFIG || path.join(CONFIG_DIR, "config.json");
const PLIST_DIR = path.join(HOME, "Library", "LaunchAgents");
const PLIST_PATH = path.join(PLIST_DIR, "com.local.cc-proxy.plist");
const LOG_DIR = path.join(HOME, "Library", "Logs", "cc-proxy");
const LOG_PATH = path.join(LOG_DIR, "proxy.log");
const ERR_LOG_PATH = path.join(LOG_DIR, "proxy.err.log");
const LABEL = "com.local.cc-proxy";

function readProxyEndpoint() {
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8"));
    return {
      host: cfg.host || "127.0.0.1",
      port: Number(cfg.port || 18789),
    };
  } catch {
    return { host: "127.0.0.1", port: 18789 };
  }
}

function localRequest(method, urlPath, bodyObj = null, extraHeaders = {}) {
  const { host, port } = readProxyEndpoint();
  return new Promise((resolve, reject) => {
    const payload = bodyObj ? JSON.stringify(bodyObj) : null;
    const req = http.request(
      {
        host,
        port,
        path: urlPath,
        method,
        headers: {
          ...(payload
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }
            : {}),
          ...extraHeaders,
        },
        timeout: 30_000,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({
              status: res.statusCode,
              data: JSON.parse(text),
              headers: res.headers,
            });
          } catch {
            resolve({
              status: res.statusCode,
              data: text,
              headers: res.headers,
            });
          }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("Request timed out"));
    });
    if (payload) req.write(payload);
    req.end();
  });
}

function formatDuration(sec) {
  if (!sec || sec <= 0) return "-";
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h${m}m`;
  if (m > 0) return `${m}m${s}s`;
  return `${s}s`;
}

function pad(str, width) {
  const s = String(str);
  return s.length >= width ? s : s + " ".repeat(width - s.length);
}

function xmlEscape(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function cmdInit() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  if (fs.existsSync(CONFIG_PATH)) {
    console.log(`Config already exists: ${CONFIG_PATH}`);
    return;
  }
  fs.copyFileSync(EXAMPLE_CONFIG_PATH, CONFIG_PATH);
  fs.chmodSync(CONFIG_PATH, 0o600);
  console.log(`Created config: ${CONFIG_PATH} (chmod 600)`);
  console.log("Edit it with your upstream credentials, then run: cc-proxy serve (or cc-proxy install-launchd on macOS)");
}

function cmdServe() {
  const child = spawn(process.execPath, ["--use-env-proxy", SERVER_PATH], {
    stdio: "inherit",
    env: process.env,
  });
  child.on("exit", (code) => process.exit(code ?? 0));
}

function cmdInstallLaunchd() {
  if (process.platform !== "darwin") {
    console.error("install-launchd is only supported on macOS. Use `cc-proxy serve` with systemd/pm2 on Linux.");
    process.exit(1);
  }
  fs.mkdirSync(PLIST_DIR, { recursive: true });
  fs.mkdirSync(LOG_DIR, { recursive: true });

  const envEntries = [
    ["HOME", HOME],
    ["PATH", `${path.dirname(process.execPath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`],
  ];
  if (process.env.HTTP_PROXY || process.env.http_proxy) {
    envEntries.push(["HTTP_PROXY", process.env.HTTP_PROXY || process.env.http_proxy]);
  }
  if (process.env.HTTPS_PROXY || process.env.https_proxy) {
    envEntries.push(["HTTPS_PROXY", process.env.HTTPS_PROXY || process.env.https_proxy]);
  }
  if (process.env.DEEPSEEK_API_KEY) {
    envEntries.push(["DEEPSEEK_API_KEY", process.env.DEEPSEEK_API_KEY]);
  }
  envEntries.push([
    "NO_PROXY",
    process.env.NO_PROXY || "127.0.0.1,localhost,::1,api.deepseek.com",
  ]);

  const envXml = envEntries
    .map(
      ([k, v]) =>
        `    <key>${xmlEscape(k)}</key>\n    <string>${xmlEscape(v)}</string>`
    )
    .join("\n");

  const plist = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xmlEscape(process.execPath)}</string>
    <string>--use-env-proxy</string>
    <string>${xmlEscape(SERVER_PATH)}</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${envXml}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${xmlEscape(LOG_PATH)}</string>
  <key>StandardErrorPath</key>
  <string>${xmlEscape(ERR_LOG_PATH)}</string>
</dict>
</plist>
`;

  fs.writeFileSync(PLIST_PATH, plist, { mode: 0o600 });
  console.log(`Wrote LaunchAgent plist: ${PLIST_PATH}`);
  cmdStart();
}

function formatTokens(n) {
  const num = Number(n || 0);
  if (num >= 1_000_000) return `${(num / 1_000_000).toFixed(2)}M`;
  if (num >= 1_000) return `${(num / 1_000).toFixed(1)}K`;
  return String(num);
}

async function cmdStatus(asJson = false) {
  try {
    const { data } = await localRequest("GET", "/_cc_proxy/status");
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const { host, port } = readProxyEndpoint();
    const sched = data.scheduler;
    const modeLabel =
      data.mode === "pinned"
        ? `PINNED -> ${data.pinnedUpstreamId}`
        : data.mode === "smart"
          ? "SMART (Knapsack + 3-Window PID)"
          : data.mode === "sleep"
            ? `SLEEP -> DeepSeek Official${sched?.sleepUntilMs ? ` (until ${new Date(sched.sleepUntilMs + 8 * 3600_000).toISOString().slice(11, 16)} CST)` : ""}`
            : "AUTO FAILOVER";

    console.log(
      `cc-proxy: RUNNING (http://${host}:${port}, pid=${data.pid}, uptime=${formatDuration(data.uptimeSec)})`
    );
    console.log(`Mode:     ${modeLabel}`);
    console.log(`Config:   ${data.configPath}`);

    if (sched?.ledger?.time) {
      const t = sched.ledger.time;
      const dsTag = t.isDsPeak ? "PEAK 2x" : "OFF-PEAK 0.5x";
      const goTag = t.isGoPeak ? "PEAK 2x" : "OFF-PEAK 1x";
      const hh = String(t.cstHour).padStart(2, "0");
      const mm = String(t.cstMinute).padStart(2, "0");
      console.log(
        `Pricing:  ${t.cstDateStr} ${hh}:${mm} CST | DeepSeek: ${dsTag} | OpenCode Go: ${goTag} | Warm sessions: ${sched.activeWarmSessions}`
      );
    }

    if (sched?.pid) {
      const w = sched.pid.windows;
      console.log("");
      console.log(
        `[OpenCode Go Quotas & PID] theta=${sched.pid.effectiveTheta} CNY/$ | guardrail=${sched.pid.guardrail}`
      );
      console.log(
        `  5h:    ${pad(`${w.fiveHour.usedPct}%`, 6)} / target ${pad(`${w.fiveHour.targetPct}%`, 6)} (err=${w.fiveHour.errorPct >= 0 ? "+" : ""}${w.fiveHour.errorPct}%, rem=$${w.fiveHour.remainingUsd}, theta=${w.fiveHour.theta})`
      );
      console.log(
        `  Week:  ${pad(`${w.week.usedPct}%`, 6)} / target ${pad(`${w.week.targetPct}%`, 6)} (err=${w.week.errorPct >= 0 ? "+" : ""}${w.week.errorPct}%, rem=$${w.week.remainingUsd}, theta=${w.week.theta})`
      );
      console.log(
        `  Month: ${pad(`${w.month.usedPct}%`, 6)} / target ${pad(`${w.month.targetPct}%`, 6)} (err=${w.month.errorPct >= 0 ? "+" : ""}${w.month.errorPct}%, rem=$${w.month.remainingUsd}, theta=${w.month.theta})`
      );
    }

    if (sched?.ledger?.today) {
      const td = sched.ledger.today;
      const paygStr =
        td.paygCashUsd > 0 || data.upstreams.some((u) => u.id === "opencode-payg" && u.state !== "disabled")
          ? ` | PAYG=$${(td.paygCashUsd || 0).toFixed(4)}(¥${(td.paygCashCny || 0).toFixed(4)})`
          : "";
      console.log(
        `[Today ${sched.ledger.todayDate}] Go quota=$${td.goQuotaUsd.toFixed(4)}${paygStr} | DeepSeek=¥${td.dsCashCny.toFixed(4)} | reqs=${td.requests} | cache_breaks=${td.cacheBreaks}`
      );
    }

    console.log("");
    console.log(
      `${pad("ID", 18)} ${pad("STATE", 10)} ${pad("COOL", 8)} ${pad("CACHE_HIT", 10)} ${pad("HIT/MISS/OUT", 22)} ${pad("REQ/OK/429/SW", 14)} LAST`
    );
    console.log("-".repeat(98));
    for (const u of data.upstreams) {
      const counts = `${u.requests}/${u.successes}/${u.rateLimits}/${u.failoversFrom}`;
      const tel = u.telemetry;
      const cacheStr = tel
        ? `${tel.ewmaCacheHitRate}%${tel.hitRateSamples === 0 ? "*" : ""}`
        : "-";
      const tokStr = tel
        ? `${formatTokens(tel.totalInputHit)}/${formatTokens(tel.totalInputMiss)}/${formatTokens(tel.totalOutput)}`
        : "-";
      const last = u.lastError
        ? `${u.lastStatus || "ERR"}: ${u.lastError.slice(0, 24)}`
        : u.lastStatus
          ? `HTTP ${u.lastStatus}`
          : "-";
      console.log(
        `${pad(u.id, 18)} ${pad(u.state.toUpperCase(), 10)} ${pad(formatDuration(u.cooldownRemainingSec), 8)} ${pad(cacheStr, 10)} ${pad(tokStr, 22)} ${pad(counts, 14)} ${last}`
      );
    }

    if (sched?.lastDecision) {
      console.log(
        `\nLast route: ${sched.lastDecision.chosen} (${sched.lastDecision.reason})`
      );
    }

    if (data.recentEvents && data.recentEvents.length > 0) {
      console.log("\nRecent events:");
      for (const e of data.recentEvents.slice(-5)) {
        const ts = e.time.slice(11, 19);
        const detail = Object.entries(e)
          .filter(([k]) => k !== "time" && k !== "type")
          .map(([k, v]) => `${k}=${v}`)
          .join(" ");
        console.log(`  [${ts}] ${e.type} ${detail}`);
      }
    }
  } catch (err) {
    console.error(`cc-proxy is NOT running (${err.message})`);
    console.error("Run: cc-proxy serve   (or on macOS: cc-proxy start)");
    process.exit(1);
  }
}

async function cmdMode(mode, extraArgs = []) {
  if (!mode || !["smart", "sleep", "auto"].includes(mode)) {
    console.error("Usage: cc-proxy mode <smart|sleep|auto> [--until HH:MM]");
    process.exit(1);
  }
  let until = null;
  const untilIdx = extraArgs.indexOf("--until");
  if (untilIdx !== -1 && extraArgs[untilIdx + 1]) {
    until = extraArgs[untilIdx + 1];
  }
  const { status, data } = await localRequest("POST", "/_cc_proxy/mode", {
    mode,
    ...(until ? { until } : {}),
  });
  if (status >= 400) {
    console.error(data.error || JSON.stringify(data));
    process.exit(1);
  }
  if (mode === "sleep") {
    console.log(
      `Switched to SLEEP mode (new/cold sessions -> DeepSeek Official)${until ? ` until ${until} CST` : ""}.`
    );
  } else if (mode === "smart") {
    console.log("Switched to SMART mode (Knapsack + 3-Window PID + Warm-Cache Sticky).");
  } else {
    console.log("Switched to AUTO FAILOVER mode (strict priority order).");
  }
}

async function cmdQuota(args = []) {
  if (args[0] !== "set") {
    console.error(
      "Usage: cc-proxy quota set [--5h <0-100>] [--week <0-100>] [--month <0-100>]"
    );
    process.exit(1);
  }
  const payload = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--5h" && args[i + 1] !== undefined) {
      payload.fiveHourPct = Number(args[++i]);
    } else if (args[i] === "--week" && args[i + 1] !== undefined) {
      payload.weekPct = Number(args[++i]);
    } else if (args[i] === "--month" && args[i + 1] !== undefined) {
      payload.monthPct = Number(args[++i]);
    }
  }
  if (Object.keys(payload).length === 0) {
    console.error("Provide at least one of --5h, --week, or --month.");
    process.exit(1);
  }
  const { status, data } = await localRequest("POST", "/_cc_proxy/quota", payload);
  if (status >= 400) {
    console.error(data.error || JSON.stringify(data));
    process.exit(1);
  }
  const w = data.pid.windows;
  console.log(
    `Updated OpenCode Go quotas: 5h=${w.fiveHour.usedPct}% | week=${w.week.usedPct}% | month=${w.month.usedPct}% -> theta=${data.pid.effectiveTheta}`
  );
}

async function cmdPin(id) {
  if (!id) {
    console.error("Usage: cc-proxy pin <upstream-id|auto>");
    process.exit(1);
  }
  const { status, data } = await localRequest("POST", "/_cc_proxy/pin", { id });
  if (status >= 400) {
    console.error(data.error || JSON.stringify(data));
    if (data.available) console.error("Available:", data.available.join(", "));
    process.exit(1);
  }
  if (data.mode === "auto") {
    console.log("Mode switched to AUTO FAILOVER.");
  } else {
    console.log(`Pinned active upstream to: ${data.pinnedUpstreamId}`);
  }
}

async function cmdReset(id) {
  const { data } = await localRequest(
    "POST",
    "/_cc_proxy/reset",
    id ? { id } : {}
  );
  console.log(`Reset cooldown & token cache for: ${data.reset}`);
}

async function cmdReload() {
  const { status, data } = await localRequest("POST", "/_cc_proxy/reload", {});
  if (status >= 400) {
    console.error("Reload failed:", data.error || data);
    process.exit(1);
  }
  console.log("Reloaded config.json successfully.");
}

function runLaunchctl(args) {
  return spawnSync("launchctl", args, { encoding: "utf8" });
}

function cmdStart() {
  const uid = process.getuid();
  if (!fs.existsSync(PLIST_PATH)) {
    console.error(`LaunchAgent plist not found at ${PLIST_PATH}`);
    console.error("Run: cc-proxy install-launchd");
    process.exit(1);
  }
  runLaunchctl(["bootout", `gui/${uid}`, PLIST_PATH]);
  const res = runLaunchctl(["bootstrap", `gui/${uid}`, PLIST_PATH]);
  if (res.status !== 0) {
    console.error("Failed to start launchd agent:", res.stderr || res.stdout);
    process.exit(1);
  }
  console.log(`Started ${LABEL} via launchd.`);
}

function cmdStop() {
  const uid = process.getuid();
  const res = runLaunchctl(["bootout", `gui/${uid}`, PLIST_PATH]);
  if (
    res.status !== 0 &&
    !String(res.stderr).includes("Could not find service")
  ) {
    console.error("Failed to stop launchd agent:", res.stderr || res.stdout);
    process.exit(1);
  }
  console.log(`Stopped ${LABEL}.`);
}

function cmdRestart() {
  cmdStop();
  cmdStart();
}

function cmdLogs(follow) {
  if (!fs.existsSync(LOG_PATH)) {
    console.log(`No log file yet at ${LOG_PATH}`);
    return;
  }
  const args = follow
    ? ["-n", "40", "-f", LOG_PATH, ERR_LOG_PATH]
    : ["-n", "60", LOG_PATH];
  const child = spawn("tail", args, { stdio: "inherit" });
  child.on("exit", (code) => process.exit(code ?? 0));
}

async function cmdTestUpstream(targetId) {
  const { data: statusData } = await localRequest("GET", "/_cc_proxy/status");
  const prevPin = statusData.pinnedUpstreamId;
  const prevMode = statusData.scheduler?.mode || "smart";
  const targets = targetId
    ? statusData.upstreams.filter((u) => u.id === targetId)
    : statusData.upstreams;

  if (targets.length === 0) {
    console.error(`Upstream "${targetId}" not found.`);
    process.exit(1);
  }

  try {
    for (const u of targets) {
      await localRequest("POST", "/_cc_proxy/pin", { id: u.id });
      const started = Date.now();
      const res = await localRequest(
        "POST",
        "/v1/messages",
        {
          model: "opencode-go/deepseek-v4.1-flash",
          max_tokens: 16,
          messages: [{ role: "user", content: "Reply with just: OK" }],
        },
        {
          "anthropic-version": "2023-06-01",
          "user-agent": "claude-cli/2.1.337",
          "x-opencode-session": "ses_cc_proxy_probe",
        }
      );
      const ms = Date.now() - started;
      const usedUpstream = res.headers["x-cc-proxy-upstream"] || u.id;
      const usedModel = res.headers["x-cc-proxy-model"] || "-";
      if (res.status === 200) {
        const text =
          res.data?.content?.find((b) => b.type === "text")?.text?.trim() ||
          "(ok)";
        console.log(
          `[PASS] ${usedUpstream} (model=${usedModel}, ${ms}ms) -> ${JSON.stringify(text)}`
        );
      } else {
        const msg =
          res.data?.error?.message ||
          (typeof res.data === "string"
            ? res.data.slice(0, 120)
            : JSON.stringify(res.data).slice(0, 120));
        console.log(
          `[FAIL] ${usedUpstream} (HTTP ${res.status}, ${ms}ms) -> ${msg}`
        );
      }
    }
  } finally {
    if (prevPin) {
      await localRequest("POST", "/_cc_proxy/pin", { id: prevPin });
    } else {
      await localRequest("POST", "/_cc_proxy/mode", { mode: prevMode });
    }
  }
}

function printHelp() {
  console.log(`cc-proxy — Zero-dependency smart Knapsack+PID failover proxy for Claude Code

Usage:
  cc-proxy init                         Create ~/.config/cc-proxy/config.json from template
  cc-proxy serve                        Run the proxy in the foreground
  cc-proxy install-launchd              Install & start macOS launchd background service
  cc-proxy status [--json]              Show quotas, PID theta, cache hit rates & spend
  cc-proxy mode <smart|sleep|auto> [--until HH:MM]
                                        Switch scheduler mode (live, no Claude restart)
  cc-proxy sleep [--until HH:MM]        Shortcut for overnight DeepSeek Official mode
  cc-proxy smart                        Shortcut for Knapsack + 3-Window PID smart mode
  cc-proxy quota set [--5h N] [--week N] [--month N]
                                        Calibrate current OpenCode Go quota usage (%)
  cc-proxy pin <id>                     Force all requests to a specific upstream
  cc-proxy auto                         Resume priority-order automatic failover
  cc-proxy reset [id]                   Clear cooldown state and token cache
  cc-proxy reload                       Reload ~/.config/cc-proxy/config.json without restarting
  cc-proxy test [id]                    Send a minimal probe to verify upstream connectivity
  cc-proxy logs [-f]                    Show proxy logs (-f to follow)
  cc-proxy start|stop|restart           Manage the macOS launchd background service`);
}

const [, , cmd = "status", arg1, ...restArgs] = process.argv;

switch (cmd) {
  case "init":
    cmdInit();
    break;
  case "serve":
    cmdServe();
    break;
  case "install-launchd":
    cmdInstallLaunchd();
    break;
  case "status":
  case "st":
    await cmdStatus(arg1 === "--json");
    break;
  case "mode":
    await cmdMode(arg1, restArgs);
    break;
  case "smart":
    await cmdMode("smart");
    break;
  case "sleep":
    await cmdMode("sleep", arg1 ? [arg1, ...restArgs] : []);
    break;
  case "quota":
    await cmdQuota(arg1 ? [arg1, ...restArgs] : []);
    break;
  case "pin":
  case "use":
    await cmdPin(arg1);
    break;
  case "auto":
    await cmdMode("auto");
    break;
  case "reset":
    await cmdReset(arg1);
    break;
  case "reload":
    await cmdReload();
    break;
  case "test":
  case "probe":
    await cmdTestUpstream(arg1);
    break;
  case "logs":
    cmdLogs(arg1 === "-f" || arg1 === "--follow");
    break;
  case "start":
    cmdStart();
    break;
  case "stop":
    cmdStop();
    break;
  case "restart":
    cmdRestart();
    break;
  case "-h":
  case "--help":
  case "help":
    printHelp();
    break;
  default:
    console.error(`Unknown command: ${cmd}\n`);
    printHelp();
    process.exit(1);
}
