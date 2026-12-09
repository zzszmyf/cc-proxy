import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { CCProxy } from "../src/server.mjs";

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(addr.port);
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

function httpRequest(
  port,
  reqPath,
  { method = "POST", headers = {}, body = null } = {}
) {
  return new Promise((resolve, reject) => {
    const payload =
      body === null
        ? null
        : Buffer.isBuffer(body)
          ? body
          : typeof body === "string"
            ? Buffer.from(body, "utf8")
            : Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request(
      {
        host: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          ...(payload
            ? {
                "content-type": "application/json",
                "content-length": payload.length,
              }
            : {}),
          ...headers,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          resolve({
            status: res.statusCode,
            headers: res.headers,
            text: Buffer.concat(chunks).toString("utf8"),
          });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

test("429 failover -> SSE stream + model rewrite + gzip body + header stripping + cooldown recovery", async () => {
  let primaryMode = "ok"; // ok | 429 | 400
  const primarySeen = [];
  const fallbackSeen = [];

  const primary = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    primarySeen.push({ url: req.url, headers: req.headers, body });

    if (primaryMode === "429") {
      res.writeHead(429, {
        "content-type": "application/json",
        "retry-after": "1",
      });
      res.end(JSON.stringify({ error: { message: "5h rate limit exceeded" } }));
      return;
    }
    if (primaryMode === "400") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "prompt is too long" } }));
      return;
    }
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('event: message_start\ndata: {"from":"primary"}\n\n');
    res.end("event: message_stop\ndata: {}\n\n");
  });

  const fallback = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    fallbackSeen.push({ url: req.url, headers: req.headers, body });

    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('event: message_start\ndata: {"from":"fallback"}\n\n');
    res.end("event: message_stop\ndata: {}\n\n");
  });

  const pPort = await listen(primary);
  const fPort = await listen(fallback);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-proxy-test-"));
  const cfgPath = path.join(tmpDir, "config.json");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      host: "127.0.0.1",
      port: 0,
      notifyOnFailover: true,
      upstreams: [
        {
          id: "opencode-go",
          label: "OpenCode Go",
          priority: 1,
          baseUrl: `http://127.0.0.1:${pPort}`,
          auth: { type: "static", apiKey: "oc_primary_tok", header: "x-api-key" },
          passthroughUnknownModel: true,
          extraHeaders: { "x-opencode-plugin": "opencode-console/0.1.17" },
        },
        {
          id: "deepseek-official",
          label: "DeepSeek Official",
          priority: 2,
          baseUrl: `http://127.0.0.1:${fPort}`,
          auth: { type: "static", apiKey: "sk_ds_fallback", header: "bearer" },
          stripHeaderPrefixes: ["x-opencode-"],
          modelMap: {
            "opencode-go/deepseek-v4.1-flash": "deepseek-flash[1m]",
            "opencode-go/deepseek-v4-pro": "deepseek-v4-pro",
            "opencode-go/claude-haiku-5-5": "deepseek-flash",
          },
          fallbackModel: "deepseek-flash[1m]",
        },
      ],
    })
  );

  const notifications = [];
  const proxy = new CCProxy(cfgPath, {
    notifyFn: (title, msg) => notifications.push({ title, msg }),
  });
  const proxyServer = proxy.createServer();
  const proxyPort = await listen(proxyServer);

  try {
    // 1. Normal request hits primary with model untouched and x-api-key set
    const r1 = await httpRequest(proxyPort, "/v1/messages?beta=true", {
      headers: {
        "user-agent": "claude-cli/2.1.337",
        "x-api-key": "dummy-client-key",
        "x-opencode-plugin": "opencode-console/0.1.17",
      },
      body: { model: "opencode-go/deepseek-v4.1-flash", messages: [] },
    });
    assert.equal(r1.status, 200);
    assert.equal(r1.headers["x-cc-proxy-upstream"], "opencode-go");
    assert.match(r1.text, /"from":"primary"/);
    assert.equal(primarySeen[0].body.model, "opencode-go/deepseek-v4.1-flash");
    assert.equal(primarySeen[0].headers["x-api-key"], "oc_primary_tok");
    assert.equal(primarySeen[0].headers["user-agent"], "claude-cli/2.1.337");

    // 2. Primary returns 429 -> seamless failover to DeepSeek Official in same request
    primaryMode = "429";
    const r2 = await httpRequest(proxyPort, "/v1/messages?beta=true", {
      headers: {
        "user-agent": "claude-cli/2.1.337",
        "x-opencode-plugin": "opencode-console/0.1.17",
      },
      body: { model: "opencode-go/deepseek-v4.1-flash", messages: [] },
    });
    assert.equal(r2.status, 200);
    assert.equal(r2.headers["x-cc-proxy-upstream"], "deepseek-official");
    assert.equal(r2.headers["x-cc-proxy-model"], "deepseek-flash[1m]");
    assert.match(r2.text, /"from":"fallback"/);
    assert.equal(fallbackSeen[0].body.model, "deepseek-flash[1m]");
    assert.equal(fallbackSeen[0].headers["authorization"], "Bearer sk_ds_fallback");
    assert.equal(fallbackSeen[0].headers["x-opencode-plugin"], undefined);
    assert.equal(notifications.length, 1);

    // 3. During cooldown, gzip-compressed request skips primary and rewrites model
    const primaryCountBefore = primarySeen.length;
    const gzippedBody = zlib.gzipSync(
      Buffer.from(
        JSON.stringify({ model: "opencode-go/claude-haiku-5-5", messages: [] })
      )
    );
    const r3 = await httpRequest(proxyPort, "/v1/messages", {
      headers: { "content-encoding": "gzip" },
      body: gzippedBody,
    });
    assert.equal(r3.status, 200);
    assert.equal(primarySeen.length, primaryCountBefore);
    assert.equal(fallbackSeen[1].body.model, "deepseek-flash");
    assert.equal(fallbackSeen[1].headers["content-encoding"], undefined);

    // 4. After Retry-After expires -> auto-recovers back to primary
    primaryMode = "ok";
    await new Promise((r) => setTimeout(r, 1100));
    const r4 = await httpRequest(proxyPort, "/v1/messages", {
      body: { model: "opencode-go/deepseek-v4-pro", messages: [] },
    });
    assert.equal(r4.status, 200);
    assert.equal(r4.headers["x-cc-proxy-upstream"], "opencode-go");

    // 5. HTTP 400 prompt too long on primary does NOT trigger failover
    primaryMode = "400";
    const fallbackCountBefore = fallbackSeen.length;
    const r5 = await httpRequest(proxyPort, "/v1/messages", {
      body: { model: "opencode-go/deepseek-v4.1-flash", messages: [] },
    });
    assert.equal(r5.status, 400);
    assert.equal(fallbackSeen.length, fallbackCountBefore);

    // 6. Live pin/auto control endpoints
    primaryMode = "ok";
    const pinRes = await httpRequest(proxyPort, "/_cc_proxy/pin", {
      body: { id: "deepseek-official" },
    });
    assert.equal(pinRes.status, 200);
    const r6 = await httpRequest(proxyPort, "/v1/messages", {
      body: { model: "opencode-go/deepseek-v4.1-flash", messages: [] },
    });
    assert.equal(r6.headers["x-cc-proxy-upstream"], "deepseek-official");

    await httpRequest(proxyPort, "/_cc_proxy/pin", { body: { id: "auto" } });
    const r7 = await httpRequest(proxyPort, "/v1/messages", {
      body: { model: "opencode-go/deepseek-v4.1-flash", messages: [] },
    });
    assert.equal(r7.headers["x-cc-proxy-upstream"], "opencode-go");
  } finally {
    await close(proxyServer);
    await close(primary);
    await close(fallback);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
