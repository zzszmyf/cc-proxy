#!/usr/bin/env node
/**
 * cc-proxy: Zero-dependency Anthropic Messages failover proxy for Claude Code.
 * Primary: OpenCode Go (via opencode-console dynamic token or static key)
 * Fallback: DeepSeek Official Anthropic-compatible API (or any ordered pool)
 */

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFile, spawn } from "node:child_process";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import zlib from "node:zlib";

const execFileAsync = promisify(execFile);

const HOME = os.homedir();
const DEFAULT_CONFIG_PATH =
  process.env.CC_PROXY_CONFIG ||
  path.join(HOME, ".config", "cc-proxy", "config.json");

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  "accept-encoding",
]);

const DEFAULT_COOLDOWN_429_SEC = [120, 300, 900, 1800];
const DEFAULT_COOLDOWN_5XX_SEC = [30, 60, 180];
const DEFAULT_COOLDOWN_402_SEC = 3600;
const DEFAULT_COOLDOWN_401_SEC = 600;
const DEFAULT_TTFB_TIMEOUT_MS = 300_000;

function nowIso() {
  return new Date().toISOString();
}

function logInfo(msg, meta) {
  const suffix = meta ? " " + JSON.stringify(meta) : "";
  console.log(`[${nowIso()}] [INFO] ${msg}${suffix}`);
}

function logWarn(msg, meta) {
  const suffix = meta ? " " + JSON.stringify(meta) : "";
  console.warn(`[${nowIso()}] [WARN] ${msg}${suffix}`);
}

function logError(msg, meta) {
  const suffix = meta ? " " + JSON.stringify(meta) : "";
  console.error(`[${nowIso()}] [ERROR] ${msg}${suffix}`);
}

function parseDotEnvFile(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  const out = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const cleaned = trimmed.startsWith("export ")
      ? trimmed.slice(7).trim()
      : trimmed;
    const eqIdx = cleaned.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = cleaned.slice(0, eqIdx).trim();
    let val = cleaned.slice(eqIdx + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function parseRetryAfterSeconds(headers) {
  const raw =
    headers.get("retry-after") ||
    headers.get("x-ratelimit-reset-requests") ||
    headers.get("x-ratelimit-reset-tokens");
  if (!raw) return null;
  const num = Number(raw);
  if (Number.isFinite(num) && num > 0) {
    return Math.min(Math.ceil(num), 7200);
  }
  const dateMs = Date.parse(raw);
  if (Number.isFinite(dateMs)) {
    const diffSec = Math.ceil((dateMs - Date.now()) / 1000);
    if (diffSec > 0) return Math.min(diffSec, 7200);
  }
  return null;
}

function maskKey(k) {
  if (!k || k.length < 8) return k ? "***" : "(empty)";
  return `${k.slice(0, 6)}...${k.slice(-4)}`;
}

function looksLikeQuotaOrRateError(text) {
  if (!text) return false;
  return /(rate.?limit|quota|allowance|insufficient|balance|budget|limit.?exceeded|too many requests|overloaded)/i.test(
    text
  );
}

function looksLikeUnsupportedToolOrModel(text) {
  if (!text) return false;
  return /(web_search|unsupported tool|unknown model|model.*not found|not supported)/i.test(
    text
  );
}

function sendMacNotification(title, message) {
  if (process.platform !== "darwin") return;
  const safeTitle = String(title).replace(/["\\]/g, " ");
  const safeMsg = String(message).replace(/["\\]/g, " ");
  const script = `display notification "${safeMsg}" with title "${safeTitle}"`;
  const child = spawn("osascript", ["-e", script], {
    stdio: "ignore",
    detached: true,
  });
  child.on("error", () => {});
  child.unref();
}

export class CCProxy {
  constructor(configPath = DEFAULT_CONFIG_PATH, options = {}) {
    this.configPath = configPath;
    this.notifyFn = options.notifyFn || sendMacNotification;
    this.config = null;
    this.states = new Map();
    this.tokenCache = new Map();
    this.envFileCache = new Map();
    this.pinnedUpstreamId = null;
    this.lastActiveUpstreamId = null;
    this.lastNotifyAt = 0;
    this.recentEvents = [];
    this.startedAt = Date.now();
    this.loadConfig();
  }

  loadConfig() {
    const raw = fs.readFileSync(this.configPath, "utf8");
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.upstreams) || parsed.upstreams.length === 0) {
      throw new Error("config.json must contain a non-empty upstreams array");
    }
    const sorted = [...parsed.upstreams].sort(
      (a, b) => (a.priority ?? 100) - (b.priority ?? 100)
    );
    this.config = {
      host: parsed.host || "127.0.0.1",
      port: Number(parsed.port || 18789),
      notifyOnFailover: parsed.notifyOnFailover !== false,
      ttfbTimeoutMs: Number(parsed.ttfbTimeoutMs || DEFAULT_TTFB_TIMEOUT_MS),
      cooldown429Sec: parsed.cooldown429Sec || DEFAULT_COOLDOWN_429_SEC,
      cooldown5xxSec: parsed.cooldown5xxSec || DEFAULT_COOLDOWN_5XX_SEC,
      upstreams: sorted.map((u) => ({
        ...u,
        enabled: u.enabled !== false,
        baseUrl: String(u.baseUrl || "").replace(/\/+$/, ""),
      })),
    };

    const validIds = new Set(this.config.upstreams.map((u) => u.id));
    for (const u of this.config.upstreams) {
      if (!this.states.has(u.id)) {
        this.states.set(u.id, {
          id: u.id,
          consecutiveFailures: 0,
          cooldownUntil: 0,
          lastError: null,
          lastStatus: null,
          lastSuccessAt: 0,
          lastFailureAt: 0,
          requests: 0,
          successes: 0,
          rateLimits: 0,
          failures: 0,
          failoversFrom: 0,
        });
      }
    }
    for (const id of [...this.states.keys()]) {
      if (!validIds.has(id)) this.states.delete(id);
    }
    if (this.pinnedUpstreamId && !validIds.has(this.pinnedUpstreamId)) {
      this.pinnedUpstreamId = null;
    }
  }

  recordEvent(evt) {
    this.recentEvents.push({ time: nowIso(), ...evt });
    if (this.recentEvents.length > 100) {
      this.recentEvents.shift();
    }
  }

  maybeNotify(title, message, force = false) {
    if (!this.config.notifyOnFailover) return;
    const now = Date.now();
    if (!force && now - this.lastNotifyAt < 30_000) return;
    this.lastNotifyAt = now;
    try {
      this.notifyFn(title, message);
    } catch {
      // ignore notification errors
    }
  }

  async resolveAuthToken(upstream, forceRefresh = false) {
    const auth = upstream.auth || {};
    const type = auth.type || (upstream.apiKey ? "static" : "env");

    if (type === "static") {
      return auth.apiKey || upstream.apiKey || "";
    }

    if (type === "env") {
      const keyName = auth.envVar || "DEEPSEEK_API_KEY";
      return process.env[keyName] || "";
    }

    if (type === "envFile") {
      const filePath = auth.path.replace(/^~\//, `${HOME}/`);
      const stat = fs.statSync(filePath);
      let cached = this.envFileCache.get(filePath);
      if (!cached || cached.mtimeMs !== stat.mtimeMs || forceRefresh) {
        cached = { mtimeMs: stat.mtimeMs, vars: parseDotEnvFile(filePath) };
        this.envFileCache.set(filePath, cached);
      }
      return cached.vars[auth.key] || "";
    }

    if (type === "command") {
      const cached = this.tokenCache.get(upstream.id);
      if (
        !forceRefresh &&
        cached &&
        cached.token &&
        Date.now() < cached.expiresAt - 60_000
      ) {
        return cached.token;
      }
      const cmd = auth.command.replace(/^~\//, `${HOME}/`);
      const args = Array.isArray(auth.args) ? auth.args : [];
      const { stdout } = await execFileAsync(cmd, args, {
        encoding: "utf8",
        timeout: 15_000,
        env: { ...process.env, ...(auth.env || {}) },
      });
      const trimmed = stdout.trim();
      let token = trimmed;
      let ttlMs = 15 * 60_000;
      if (trimmed.startsWith("{")) {
        const parsed = JSON.parse(trimmed);
        token = parsed.access_token || parsed.token || "";
        if (Number.isFinite(Number(parsed.expires_in))) {
          ttlMs = Math.max(60_000, Number(parsed.expires_in) * 1000);
        }
      }
      if (!token) {
        throw new Error(`auth command for ${upstream.id} returned empty token`);
      }
      this.tokenCache.set(upstream.id, {
        token,
        expiresAt: Date.now() + ttlMs,
      });
      return token;
    }

    throw new Error(`Unsupported auth type "${type}" for ${upstream.id}`);
  }

  mapModel(upstream, incomingModel) {
    if (!incomingModel || typeof incomingModel !== "string") {
      return incomingModel;
    }
    if (
      upstream.modelMap &&
      Object.prototype.hasOwnProperty.call(upstream.modelMap, incomingModel)
    ) {
      return upstream.modelMap[incomingModel];
    }
    if (upstream.passthroughUnknownModel) {
      return incomingModel;
    }
    if (upstream.fallbackModel) {
      return upstream.fallbackModel;
    }
    return incomingModel;
  }

  getOrderedCandidates() {
    const enabled = this.config.upstreams.filter((u) => u.enabled);
    if (this.pinnedUpstreamId) {
      const pinned = enabled.find((u) => u.id === this.pinnedUpstreamId);
      if (pinned) return [pinned];
    }

    const now = Date.now();
    const ready = [];
    const cooling = [];
    for (const u of enabled) {
      const st = this.states.get(u.id);
      if (!st || st.cooldownUntil <= now) {
        ready.push(u);
      } else {
        cooling.push({ u, cooldownUntil: st.cooldownUntil });
      }
    }

    if (ready.length > 0) {
      return ready;
    }

    cooling.sort((a, b) => a.cooldownUntil - b.cooldownUntil);
    return cooling.map((x) => x.u);
  }

  markCooldown(upstream, status, reason, retryAfterSec = null) {
    const st = this.states.get(upstream.id);
    if (!st) return;
    st.consecutiveFailures += 1;
    st.lastFailureAt = Date.now();
    st.lastStatus = status;
    st.lastError = reason;
    st.failures += 1;
    if (status === 429) st.rateLimits += 1;

    let cooldownSec;
    if (retryAfterSec && retryAfterSec > 0) {
      cooldownSec = retryAfterSec;
    } else if (status === 429) {
      const ladder = this.config.cooldown429Sec;
      cooldownSec =
        ladder[Math.min(st.consecutiveFailures - 1, ladder.length - 1)];
    } else if (status === 402) {
      cooldownSec = DEFAULT_COOLDOWN_402_SEC;
    } else if (status === 401) {
      cooldownSec = DEFAULT_COOLDOWN_401_SEC;
    } else if (status === 403) {
      cooldownSec = 900;
    } else {
      const ladder = this.config.cooldown5xxSec;
      cooldownSec =
        ladder[Math.min(st.consecutiveFailures - 1, ladder.length - 1)];
    }

    st.cooldownUntil = Date.now() + cooldownSec * 1000;
    logWarn(`Upstream ${upstream.id} entering cooldown`, {
      status,
      cooldownSec,
      reason,
    });
  }

  markSuccess(upstream) {
    const st = this.states.get(upstream.id);
    if (!st) return;
    const wasRecovered = st.consecutiveFailures > 0 || st.cooldownUntil > 0;
    st.consecutiveFailures = 0;
    st.cooldownUntil = 0;
    st.lastStatus = 200;
    st.lastError = null;
    st.lastSuccessAt = Date.now();
    st.successes += 1;

    const prev = this.lastActiveUpstreamId;
    this.lastActiveUpstreamId = upstream.id;

    if (prev && prev !== upstream.id) {
      const primaryId = this.config.upstreams[0]?.id;
      if (upstream.id === primaryId) {
        logInfo(`Recovered back to primary upstream: ${upstream.id}`);
        this.recordEvent({ type: "recovered", from: prev, to: upstream.id });
        this.maybeNotify(
          "cc-proxy recovered",
          `Switched back to ${upstream.label || upstream.id}`
        );
      } else {
        logWarn(`Switched active upstream: ${prev} -> ${upstream.id}`);
        this.recordEvent({ type: "switched", from: prev, to: upstream.id });
        this.maybeNotify(
          "cc-proxy failover",
          `${prev} rate-limited/unavailable, now using ${upstream.label || upstream.id}`
        );
      }
    } else if (wasRecovered) {
      this.recordEvent({ type: "half_open_recovered", upstream: upstream.id });
    }
  }

  buildForwardHeaders(
    reqHeaders,
    upstream,
    token,
    stripContentEncoding = false
  ) {
    const out = new Headers();
    const stripPrefixes = (upstream.stripHeaderPrefixes || []).map((p) =>
      p.toLowerCase()
    );

    for (const [k, v] of Object.entries(reqHeaders)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (HOP_BY_HOP_HEADERS.has(lower)) continue;
      if (stripContentEncoding && lower === "content-encoding") continue;
      if (lower === "authorization" || lower === "x-api-key") continue;
      if (stripPrefixes.some((p) => lower.startsWith(p))) continue;
      if (Array.isArray(v)) {
        for (const item of v) out.append(k, item);
      } else {
        out.set(k, v);
      }
    }

    if (upstream.extraHeaders) {
      for (const [k, v] of Object.entries(upstream.extraHeaders)) {
        out.set(k, String(v));
      }
    }

    if (
      upstream.ensureSessionHeader &&
      !out.has("x-opencode-session") &&
      !out.has("x-claude-code-session-id")
    ) {
      out.set("x-opencode-session", "ses_cc_proxy_default");
    }

    const authHeader = (upstream.auth?.header || "bearer").toLowerCase();
    if (token) {
      if (authHeader === "x-api-key") {
        out.set("x-api-key", token);
      } else if (authHeader === "both") {
        out.set("authorization", `Bearer ${token}`);
        out.set("x-api-key", token);
      } else {
        out.set("authorization", `Bearer ${token}`);
      }
    }

    return out;
  }

  decodeRequestBuffer(rawBuffer, contentEncoding) {
    if (!rawBuffer || rawBuffer.length === 0 || !contentEncoding) {
      return { buf: rawBuffer, decoded: false };
    }
    const enc = String(contentEncoding).toLowerCase().trim();
    try {
      if (enc === "gzip") {
        return { buf: zlib.gunzipSync(rawBuffer), decoded: true };
      }
      if (enc === "deflate") {
        return { buf: zlib.inflateSync(rawBuffer), decoded: true };
      }
      if (enc === "br") {
        return { buf: zlib.brotliDecompressSync(rawBuffer), decoded: true };
      }
    } catch {
      return { buf: rawBuffer, decoded: false };
    }
    return { buf: rawBuffer, decoded: false };
  }

  rewriteBodyForUpstream(rawBuffer, contentType, contentEncoding, upstream) {
    if (!rawBuffer || rawBuffer.length === 0) {
      return {
        body: undefined,
        incomingModel: null,
        mappedModel: null,
        stripContentEncoding: false,
      };
    }
    if (
      !contentType ||
      !contentType.toLowerCase().includes("application/json")
    ) {
      return {
        body: rawBuffer,
        incomingModel: null,
        mappedModel: null,
        stripContentEncoding: false,
      };
    }
    const { buf, decoded } = this.decodeRequestBuffer(
      rawBuffer,
      contentEncoding
    );
    try {
      const json = JSON.parse(buf.toString("utf8"));
      const incomingModel = typeof json.model === "string" ? json.model : null;
      const mappedModel = this.mapModel(upstream, incomingModel);
      if (incomingModel && mappedModel && mappedModel !== incomingModel) {
        json.model = mappedModel;
        return {
          body: Buffer.from(JSON.stringify(json), "utf8"),
          incomingModel,
          mappedModel,
          stripContentEncoding: decoded,
        };
      }
      return {
        body: decoded ? buf : rawBuffer,
        incomingModel,
        mappedModel: incomingModel,
        stripContentEncoding: decoded,
      };
    } catch {
      return {
        body: rawBuffer,
        incomingModel: null,
        mappedModel: null,
        stripContentEncoding: false,
      };
    }
  }

  shouldFailoverStatus(status, bodySnippet, reqPath, upstream) {
    if (status === 429 || status === 402 || status === 401) return true;
    if (
      status === 500 ||
      status === 502 ||
      status === 503 ||
      status === 504 ||
      status === 529
    ) {
      return true;
    }
    if (status === 403 && looksLikeQuotaOrRateError(bodySnippet)) {
      return true;
    }
    if (
      status === 400 &&
      upstream.failoverOnUnsupported &&
      looksLikeUnsupportedToolOrModel(bodySnippet)
    ) {
      return true;
    }
    if (status === 404 && reqPath.includes("count_tokens")) {
      return false;
    }
    return false;
  }

  async attemptUpstream(
    upstream,
    req,
    rawBuffer,
    clientSignal,
    authRetried = false
  ) {
    const st = this.states.get(upstream.id);
    if (st) st.requests += 1;

    let token;
    try {
      token = await this.resolveAuthToken(upstream, authRetried);
    } catch (err) {
      return {
        ok: false,
        failover: true,
        status: 401,
        reason: `auth_resolve_error: ${err.message}`,
      };
    }

    if (!token) {
      return {
        ok: false,
        failover: true,
        status: 401,
        reason: "empty_auth_token",
      };
    }

    const targetUrl = `${upstream.baseUrl}${req.url}`;
    const { body, incomingModel, mappedModel, stripContentEncoding } =
      this.rewriteBodyForUpstream(
        rawBuffer,
        req.headers["content-type"],
        req.headers["content-encoding"],
        upstream
      );
    const headers = this.buildForwardHeaders(
      req.headers,
      upstream,
      token,
      stripContentEncoding
    );

    const controller = new AbortController();
    let timedOut = false;
    const onClientAbort = () => controller.abort();
    if (clientSignal) {
      if (clientSignal.aborted) {
        controller.abort();
      } else {
        clientSignal.addEventListener("abort", onClientAbort, { once: true });
      }
    }

    const timeoutMs = Number(
      upstream.ttfbTimeoutMs || this.config.ttfbTimeoutMs
    );
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const res = await fetch(targetUrl, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        signal: controller.signal,
        redirect: "manual",
      });

      clearTimeout(timer);

      if (res.ok) {
        return {
          ok: true,
          res,
          upstream,
          incomingModel,
          mappedModel,
          cleanup: () => {
            if (clientSignal) {
              clientSignal.removeEventListener("abort", onClientAbort);
            }
          },
        };
      }

      const errBuf = Buffer.from(await res.arrayBuffer());
      const snippet = errBuf.toString("utf8").slice(0, 500);

      if (
        res.status === 401 &&
        !authRetried &&
        upstream.auth?.type === "command"
      ) {
        if (clientSignal) {
          clientSignal.removeEventListener("abort", onClientAbort);
        }
        logWarn(`Got 401 from ${upstream.id}, refreshing command token once`);
        return this.attemptUpstream(upstream, req, rawBuffer, clientSignal, true);
      }

      const retryAfterSec = parseRetryAfterSeconds(res.headers);
      const failover = this.shouldFailoverStatus(
        res.status,
        snippet,
        req.url || "",
        upstream
      );

      if (clientSignal) {
        clientSignal.removeEventListener("abort", onClientAbort);
      }

      return {
        ok: false,
        failover,
        status: res.status,
        headers: res.headers,
        body: errBuf,
        reason: snippet || `HTTP ${res.status}`,
        retryAfterSec,
        upstream,
        incomingModel,
        mappedModel,
      };
    } catch (err) {
      clearTimeout(timer);
      if (clientSignal) {
        clientSignal.removeEventListener("abort", onClientAbort);
      }
      if (clientSignal?.aborted && !timedOut) {
        return { ok: false, abortedByClient: true };
      }
      return {
        ok: false,
        failover: true,
        status: timedOut ? 504 : 502,
        reason: timedOut
          ? `ttfb_timeout_${timeoutMs}ms`
          : `network_error: ${err.message}`,
        upstream,
      };
    }
  }

  async handleProxyRequest(req, res) {
    const startedAt = Date.now();
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBuffer = Buffer.concat(chunks);

    const clientController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        clientController.abort();
      }
    });

    const candidates = this.getOrderedCandidates();
    if (candidates.length === 0) {
      res.writeHead(503, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          type: "error",
          error: { type: "api_error", message: "cc-proxy: no enabled upstreams" },
        })
      );
      return;
    }

    let lastFailure = null;
    for (let i = 0; i < candidates.length; i++) {
      const upstream = candidates[i];
      const hasNext = i < candidates.length - 1;
      const attempt = await this.attemptUpstream(
        upstream,
        req,
        rawBuffer,
        clientController.signal
      );

      if (attempt.abortedByClient) {
        return;
      }

      if (attempt.ok) {
        this.markSuccess(upstream);
        const respHeaders = {};
        for (const [k, v] of attempt.res.headers.entries()) {
          const lower = k.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(lower) || lower === "content-encoding") {
            continue;
          }
          respHeaders[k] = v;
        }
        respHeaders["x-cc-proxy-upstream"] = upstream.id;
        if (attempt.mappedModel) {
          respHeaders["x-cc-proxy-model"] = attempt.mappedModel;
        }
        res.writeHead(attempt.res.status, respHeaders);

        if (attempt.res.body) {
          const nodeStream = Readable.fromWeb(attempt.res.body);
          nodeStream.on("error", (err) => {
            logWarn(`Stream interrupted on ${upstream.id}`, {
              error: err.message,
            });
            if (!res.writableEnded) res.end();
          });
          nodeStream.on("end", () => {
            attempt.cleanup?.();
          });
          nodeStream.pipe(res);
        } else {
          attempt.cleanup?.();
          res.end();
        }

        logInfo(`Served via ${upstream.id}`, {
          path: req.url,
          incomingModel: attempt.incomingModel,
          mappedModel: attempt.mappedModel,
          bodyBytes: rawBuffer.length,
          encoding: req.headers["content-encoding"] || "plain",
          ttfbMs: Date.now() - startedAt,
          failover: i > 0,
        });
        return;
      }

      lastFailure = attempt;

      if (attempt.failover) {
        const isLastHealthyTimeout =
          !hasNext &&
          candidates.length === 1 &&
          (attempt.status === 504 || attempt.status === 502);
        if (!isLastHealthyTimeout) {
          this.markCooldown(
            upstream,
            attempt.status,
            attempt.reason,
            attempt.retryAfterSec
          );
        } else {
          logWarn(
            `Single available upstream ${upstream.id} timed out; keeping ready`,
            {
              status: attempt.status,
              reason: attempt.reason,
              bodyBytes: rawBuffer.length,
            }
          );
        }
        const st = this.states.get(upstream.id);
        if (st && hasNext) st.failoversFrom += 1;

        this.recordEvent({
          type: "failover_attempt",
          from: upstream.id,
          to: hasNext ? candidates[i + 1].id : null,
          status: attempt.status,
          reason: String(attempt.reason || "").slice(0, 180),
        });

        if (hasNext) {
          logWarn(
            `Failover ${upstream.id} (${attempt.status}) -> ${candidates[i + 1].id}`,
            { path: req.url }
          );
          continue;
        }
      } else {
        break;
      }
    }

    if (lastFailure?.body) {
      const respHeaders = {};
      if (lastFailure.headers) {
        for (const [k, v] of lastFailure.headers.entries()) {
          const lower = k.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(lower) || lower === "content-encoding") {
            continue;
          }
          respHeaders[k] = v;
        }
      }
      respHeaders["x-cc-proxy-upstream"] = lastFailure.upstream?.id || "none";
      res.writeHead(lastFailure.status || 502, respHeaders);
      res.end(lastFailure.body);
      return;
    }

    res.writeHead(lastFailure?.status || 502, {
      "content-type": "application/json",
    });
    res.end(
      JSON.stringify({
        type: "error",
        error: {
          type: "api_error",
          message: `cc-proxy: all upstreams failed (${lastFailure?.reason || "unknown"})`,
        },
      })
    );
  }

  getStatusSnapshot() {
    const now = Date.now();
    return {
      ok: true,
      pid: process.pid,
      uptimeSec: Math.floor((now - this.startedAt) / 1000),
      configPath: this.configPath,
      mode: this.pinnedUpstreamId ? "pinned" : "auto",
      pinnedUpstreamId: this.pinnedUpstreamId,
      lastActiveUpstreamId: this.lastActiveUpstreamId,
      upstreams: this.config.upstreams.map((u) => {
        const st = this.states.get(u.id);
        const cooldownRemainingSec =
          st && st.cooldownUntil > now
            ? Math.ceil((st.cooldownUntil - now) / 1000)
            : 0;
        let state = "ready";
        if (!u.enabled) state = "disabled";
        else if (this.pinnedUpstreamId && this.pinnedUpstreamId !== u.id) {
          state = "standby";
        } else if (cooldownRemainingSec > 0) {
          state = "cooldown";
        } else if (this.lastActiveUpstreamId === u.id) {
          state = "active";
        }
        return {
          id: u.id,
          label: u.label || u.id,
          priority: u.priority ?? 100,
          baseUrl: u.baseUrl,
          authType: u.auth?.type || "static",
          state,
          cooldownRemainingSec,
          consecutiveFailures: st?.consecutiveFailures || 0,
          requests: st?.requests || 0,
          successes: st?.successes || 0,
          rateLimits: st?.rateLimits || 0,
          failures: st?.failures || 0,
          failoversFrom: st?.failoversFrom || 0,
          lastStatus: st?.lastStatus || null,
          lastError: st?.lastError ? String(st.lastError).slice(0, 160) : null,
        };
      }),
      recentEvents: this.recentEvents.slice(-15),
    };
  }

  async handleControlRequest(req, res) {
    const url = new URL(
      req.url,
      `http://${this.config.host}:${this.config.port}`
    );
    const sendJson = (code, obj) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(obj, null, 2));
    };

    if (req.method === "GET" && url.pathname === "/_cc_proxy/health") {
      return sendJson(200, {
        ok: true,
        mode: this.pinnedUpstreamId ? "pinned" : "auto",
        pinnedUpstreamId: this.pinnedUpstreamId,
        lastActiveUpstreamId: this.lastActiveUpstreamId,
      });
    }

    if (req.method === "GET" && url.pathname === "/_cc_proxy/status") {
      return sendJson(200, this.getStatusSnapshot());
    }

    if (req.method === "POST") {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body = {};
      if (chunks.length > 0) {
        try {
          body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        } catch {
          return sendJson(400, { ok: false, error: "Invalid JSON body" });
        }
      }

      if (url.pathname === "/_cc_proxy/pin") {
        const id = body.id;
        if (!id || id === "auto") {
          this.pinnedUpstreamId = null;
          this.recordEvent({ type: "mode_auto" });
          logInfo("Switched mode to auto failover");
          return sendJson(200, {
            ok: true,
            mode: "auto",
            pinnedUpstreamId: null,
          });
        }
        const exists = this.config.upstreams.some(
          (u) => u.id === id && u.enabled
        );
        if (!exists) {
          return sendJson(404, {
            ok: false,
            error: `Upstream "${id}" not found or disabled`,
            available: this.config.upstreams.map((u) => u.id),
          });
        }
        this.pinnedUpstreamId = id;
        const st = this.states.get(id);
        if (st) {
          st.cooldownUntil = 0;
          st.consecutiveFailures = 0;
        }
        this.recordEvent({ type: "mode_pin", id });
        logInfo(`Pinned active upstream to ${id}`);
        return sendJson(200, { ok: true, mode: "pinned", pinnedUpstreamId: id });
      }

      if (url.pathname === "/_cc_proxy/reset") {
        const targetId = body.id;
        for (const [id, st] of this.states.entries()) {
          if (!targetId || targetId === id) {
            st.cooldownUntil = 0;
            st.consecutiveFailures = 0;
            st.lastError = null;
            this.tokenCache.delete(id);
          }
        }
        this.recordEvent({ type: "reset", target: targetId || "all" });
        logInfo(`Reset cooldown state for ${targetId || "all"}`);
        return sendJson(200, { ok: true, reset: targetId || "all" });
      }

      if (url.pathname === "/_cc_proxy/reload") {
        try {
          this.loadConfig();
          this.tokenCache.clear();
          this.envFileCache.clear();
          this.recordEvent({ type: "reload" });
          logInfo("Reloaded config.json");
          return sendJson(200, { ok: true, status: this.getStatusSnapshot() });
        } catch (err) {
          return sendJson(500, { ok: false, error: err.message });
        }
      }
    }

    return sendJson(404, { ok: false, error: "Not found" });
  }

  createServer() {
    return http.createServer((req, res) => {
      if ((req.url || "").startsWith("/_cc_proxy/")) {
        this.handleControlRequest(req, res).catch((err) => {
          logError("Control request error", { error: err.message });
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ ok: false, error: err.message }));
          }
        });
        return;
      }

      this.handleProxyRequest(req, res).catch((err) => {
        logError("Unhandled proxy error", { error: err.message });
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              type: "error",
              error: { type: "api_error", message: err.message },
            })
          );
        } else if (!res.writableEnded) {
          res.end();
        }
      });
    });
  }
}

export async function startServer(configPath = DEFAULT_CONFIG_PATH) {
  const proxy = new CCProxy(configPath);
  const server = proxy.createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(proxy.config.port, proxy.config.host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  logInfo(
    `cc-proxy listening on http://${proxy.config.host}:${proxy.config.port}`,
    {
      configPath: proxy.configPath,
      upstreams: proxy.config.upstreams.map((u) => ({
        id: u.id,
        priority: u.priority,
        baseUrl: u.baseUrl,
        authType: u.auth?.type || "static",
      })),
    }
  );

  for (const u of proxy.config.upstreams) {
    if (!u.enabled) continue;
    try {
      const tok = await proxy.resolveAuthToken(u);
      logInfo(`Auth ready for ${u.id}`, { token: maskKey(tok) });
    } catch (err) {
      logWarn(`Auth check failed on startup for ${u.id}`, {
        error: err.message,
      });
    }
  }

  return { proxy, server };
}

const isMain =
  process.argv[1] &&
  fs.realpathSync(process.argv[1]) ===
    fs.realpathSync(new URL(import.meta.url).pathname);

if (isMain) {
  startServer().catch((err) => {
    logError("Failed to start cc-proxy", { error: err.message });
    process.exit(1);
  });
}
