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

async function cmdStatus(asJson = false) {
  try {
    const { data } = await localRequest("GET", "/_cc_proxy/status");
    if (asJson) {
      console.log(JSON.stringify(data, null, 2));
      return;
    }
    const { host, port } = readProxyEndpoint();
    console.log(
      `cc-proxy: RUNNING (http://${host}:${port}, pid=${data.pid}, uptime=${formatDuration(data.uptimeSec)})`
    );
    console.log(
      `Mode:     ${data.mode === "pinned" ? `PINNED -> ${data.pinnedUpstreamId}` : "AUTO FAILOVER"}`
    );
    console.log(`Config:   ${data.configPath}`);
    console.log("");
    console.log(
      `${pad("ID", 20)} ${pad("PRI", 4)} ${pad("STATE", 10)} ${pad("COOLDOWN", 9)} ${pad("REQ/OK/429/SW", 15)} LAST`
    );
    console.log("-".repeat(82));
    for (const u of data.upstreams) {
      const counts = `${u.requests}/${u.successes}/${u.rateLimits}/${u.failoversFrom}`;
      const last = u.lastError
        ? `${u.lastStatus || "ERR"}: ${u.lastError.slice(0, 32)}`
        : u.lastStatus
          ? `HTTP ${u.lastStatus}`
          : "-";
      console.log(
        `${pad(u.id, 20)} ${pad(u.priority, 4)} ${pad(u.state.toUpperCase(), 10)} ${pad(formatDuration(u.cooldownRemainingSec), 9)} ${pad(counts, 15)} ${last}`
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
    await localRequest("POST", "/_cc_proxy/pin", { id: prevPin || "auto" });
  }
}

function printHelp() {
  console.log(`cc-proxy — Zero-dependency local failover proxy for Claude Code

Usage:
  cc-proxy init                Create ~/.config/cc-proxy/config.json from template
  cc-proxy serve               Run the proxy in the foreground
  cc-proxy install-launchd     Install & start macOS launchd background service
  cc-proxy status [--json]     Show proxy status, cooldowns, and request counts
  cc-proxy pin <id>            Force all requests to a specific upstream (live, no Claude restart)
  cc-proxy auto                Resume automatic rate-limit failover
  cc-proxy reset [id]          Clear cooldown state and token cache
  cc-proxy reload              Reload ~/.config/cc-proxy/config.json without restarting
  cc-proxy test [id]           Send a minimal probe to verify upstream connectivity
  cc-proxy logs [-f]           Show proxy logs (-f to follow)
  cc-proxy start|stop|restart  Manage the macOS launchd background service`);
}

const [, , cmd = "status", arg1] = process.argv;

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
  case "pin":
  case "use":
    await cmdPin(arg1);
    break;
  case "auto":
    await cmdPin("auto");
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
