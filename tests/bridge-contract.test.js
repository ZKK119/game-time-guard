// Real HTTP contract test: compiles Guard.cs with an isolated host and talks to BridgeServer.
const assert = require("assert");
const { spawn, execFileSync } = require("child_process");
const fs = require("fs");
const net = require("net");
const os = require("os");
const path = require("path");
const sharedClient = require("../extension/lib/shared-client.js");

const ROOT = path.join(__dirname, "..");
const DESKTOP = path.join(ROOT, "desktop");
const CSC = path.join(process.env.WINDIR || "C:\\Windows", "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe");
const TOKEN = "TESTTOKEN";

function freePort() {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => {
      const { port } = listener.address();
      listener.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

function startHost(exe, port, usagePath) {
  const child = spawn(exe, [String(port), usagePath], { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
  let output = "";
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Host did not start: ${output}`)), 10000);
    child.stdout.on("data", (data) => {
      output += data.toString();
      if (output.includes(`READY ${port}`)) { clearTimeout(timeout); resolve(child); }
    });
    child.stderr.on("data", (data) => { output += data.toString(); });
    child.once("exit", (code) => { clearTimeout(timeout); reject(new Error(`Host exited (${code}): ${output}`)); });
  });
}

async function rawRequest(port, bytes) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection({ port, host: "127.0.0.1" });
    let response = "";
    const timeout = setTimeout(() => { socket.destroy(); reject(new Error("raw request timeout")); }, 5000);
    socket.on("connect", () => socket.write(bytes));
    socket.on("data", (data) => { response += data.toString("latin1"); });
    socket.on("error", (error) => {
      clearTimeout(timeout);
      resolve(response);
    });
    socket.on("close", () => { clearTimeout(timeout); resolve(response); });
  });
}

async function request(port, method, route, body, token = TOKEN, headers = {}) {
  const response = await fetch(`http://127.0.0.1:${port}${route}`, {
    method,
    headers: { ...(token === null ? {} : { "x-sg-token": token }), ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
    body,
  });
  const text = await response.text();
  let json;
  try { json = text ? JSON.parse(text) : null; } catch { json = null; }
  return { status: response.status, headers: response.headers, text, json };
}

(async () => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "sg-bridge-contract-"));
  const exe = path.join(temp, "BridgeContractHost.exe");
  const usagePath = path.join(temp, "usage.json");
  let child;
  try {
    execFileSync(CSC, ["/nologo", "/target:exe", `/out:${exe}`, "/main:BridgeContractHost",
      "/r:System.dll", "/r:System.Core.dll", "/r:System.Windows.Forms.dll", "/r:System.Drawing.dll",
      "/r:System.Management.dll", "/r:System.Web.Extensions.dll", path.join(DESKTOP, "Guard.cs"),
      path.join(__dirname, "BridgeContractHost.cs")], { cwd: DESKTOP, stdio: "inherit" });
    const port = await freePort();
    child = await startHost(exe, port, usagePath);

    const policy = await request(port, "GET", "/sg/v2/policy");
    assert.strictEqual(policy.status, 200, `policy endpoint missing (HTTP ${policy.status})`);
    assert.strictEqual(policy.json.schemaVersion, 2);
    assert.strictEqual(policy.json.revision, 17, "isolated host config revision is stable");
    assert.strictEqual(policy.json.mode, "weekly", "policy mode should reflect desktop config");
    assert.strictEqual(policy.json.quotaMinutes, 300, "weekly quota should be reported in minutes/week");
    assert.strictEqual(policy.json.emergencyLocked, true, "policy must reflect the test config's emergency lock state");
    assert.strictEqual(policy.json.temporaryAllowUntilUtc, null, "bridge policy must retain the explicit no-temporary-allow state");
    assert.strictEqual(sharedClient.validateSnapshot(policy.json).ok, true, "desktop policy must satisfy shared client validator");
    for (const value of Object.values(policy.json.windows)) {
      assert.ok(value === null || (Object.keys(value).length === 2 && "start" in value && "end" in value), "window must be null or strict {start,end}");
    }
    for (const value of Object.values(policy.json.overrides)) {
      assert.ok(value === null || (Object.keys(value).length === 2 && "start" in value && "end" in value), "override must be null or strict {start,end}");
    }
    assert.strictEqual(policy.json.windows.mon, null, "disabled days must map to null");
    assert.strictEqual(policy.json.windows.sat.start, 540);
    assert.strictEqual(policy.json.overrides["2026-12-12"], null);
    const policyFields = ["revision", "mode", "quotaMinutes", "usedMs", "remainingMs", "windows", "overrides", "timerMode", "emergencyLocked", "temporaryAllowUntilUtc", "extensionEnabled"];
    for (const field of policyFields) assert.ok(Object.hasOwn(policy.json, field), `missing policy field ${field}`);
    const repeatedPolicy = await request(port, "GET", "/sg/v2/policy");
    assert.strictEqual(repeatedPolicy.json.revision, policy.json.revision, "read must not change revision");
    assert.strictEqual(repeatedPolicy.json.usedMs, policy.json.usedMs, "read must not mutate the usage ledger");

    const intervalStart = "2030-01-01T00:01:00.000Z";
    const intervalEnd = "2030-01-01T00:01:10.000Z";
    const event = { eventId: "contract-event-1", sessionId: "contract-session-1", startUtc: intervalStart, endUtc: intervalEnd, source: "browser", target: "example.test" };
    const first = await request(port, "POST", "/sg/v2/intervals", JSON.stringify(event));
    assert.strictEqual(first.status, 200, first.text);
    assert.strictEqual(first.json.ok, true);
    const afterInterval = await request(port, "GET", "/sg/v2/policy");
    assert.strictEqual(afterInterval.json.usedMs, policy.json.usedMs + 10000, "interval callback must commit to isolated UsagePersistence: " + JSON.stringify({ first: first.json, before: policy.json, after: afterInterval.json, persisted: JSON.parse(fs.readFileSync(usagePath, "utf8")) }));
    const persistedUsage = JSON.parse(fs.readFileSync(usagePath, "utf8"));
    assert.ok(persistedUsage.Sessions.some((session) => session.Target === "example.test"), "V2 target must be persisted on a Usage session");
    assert.ok(persistedUsage.Sessions.some((session) => session.SessionId === "contract-session-1"), "V2 sessionId must persist in Usage");
    const overlapping = { ...event, eventId: "contract-event-2", sessionId: "contract-session-2", target: "second.test" };
    const secondSource = await request(port, "POST", "/sg/v2/intervals", JSON.stringify(overlapping));
    assert.strictEqual(secondSource.status, 200);
    const afterOverlap = await request(port, "GET", "/sg/v2/policy");
    assert.strictEqual(afterOverlap.json.usedMs, policy.json.usedMs + 10000, "overlapping distinct events must be unioned only once");
    const attributedUsage = JSON.parse(fs.readFileSync(usagePath, "utf8"));
    assert.ok(attributedUsage.Sessions.some((session) => session.SessionId === "contract-session-1" && session.Target === "example.test"));
    assert.ok(attributedUsage.Sessions.some((session) => session.SessionId === "contract-session-2" && session.Target === "second.test"));
    const partialBeforeCutover = { eventId: "cutover-partial", sessionId: "cutover-session-partial", startUtc: "2029-12-31T23:59:55.000Z", endUtc: "2030-01-01T00:00:05.000Z", source: "browser", target: "partial.test" };
    const partialResult = await request(port, "POST", "/sg/v2/intervals", JSON.stringify(partialBeforeCutover));
    assert.strictEqual(partialResult.status, 200);
    assert.strictEqual(partialResult.json.added, 5000, "only post-cutover duration is confirmed");
    const whollyBeforeCutover = { eventId: "cutover-old", sessionId: "cutover-session-old", startUtc: "2029-12-31T23:59:40.000Z", endUtc: "2029-12-31T23:59:50.000Z", source: "browser", target: "old.test" };
    const oldResult = await request(port, "POST", "/sg/v2/intervals", JSON.stringify(whollyBeforeCutover));
    assert.strictEqual(oldResult.status, 200);
    assert.strictEqual(oldResult.json.added, 0, "wholly pre-cutover interval must confirm zero");
    const usedBeforeReplay = (await request(port, "GET", "/sg/v2/policy")).json.usedMs;
    const replay = await request(port, "POST", "/sg/v2/intervals", JSON.stringify(event));
    assert.strictEqual(replay.status, 200);
    assert.deepStrictEqual(replay.json, first.json, "same event ID must return its original confirmation");
    assert.strictEqual((await request(port, "GET", "/sg/v2/policy")).json.usedMs, usedBeforeReplay, "replay must not add usage twice");
    const conflict = await request(port, "POST", "/sg/v2/intervals", JSON.stringify({ ...event, target: "other.test" }));
    assert.strictEqual(conflict.status, 409, "same event ID with a different payload must be rejected");

    assert.strictEqual((await request(port, "GET", "/sg/v2/policy", undefined, "WRONG")).status, 401);
    assert.strictEqual((await request(port, "POST", "/sg/v2/intervals", "{bad-json")).status, 400);
    assert.strictEqual((await request(port, "POST", "/sg/v2/intervals", JSON.stringify({ ...event, extra: true }))).status, 400, "unknown interval fields must be rejected");
    assert.strictEqual((await request(port, "POST", "/sg/v2/intervals", JSON.stringify({ ...event, startUtc: "2026-12-12T10:00:00+05:00" }))).status, 400, "non-UTC offset must be rejected");
    assert.strictEqual((await request(port, "POST", "/sg/v2/intervals", JSON.stringify({ ...event, startUtc: "2026-12-12T10:00:00-05:00" }))).status, 400, "non-UTC offset must be rejected");
    const oversizedBodyResponse = await rawRequest(port,
      `POST /sg/v2/intervals HTTP/1.1\r\nHost: 127.0.0.1\r\nX-SG-Token: ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 65537\r\nConnection: close\r\n\r\n`);
    assert.match(oversizedBodyResponse, /400 Bad Request/, "oversized declared body length must be rejected before allocation");
    const missingLength = await rawRequest(port, `POST /sg/v2/intervals HTTP/1.1\r\nHost: 127.0.0.1\r\nX-SG-Token: ${TOKEN}\r\nContent-Type: application/json\r\nConnection: close\r\n\r\n{}`);
    assert.match(missingLength, /400 Bad Request/, "missing Content-Length must be rejected");
    const incomplete = await rawRequest(port, `POST /sg/v2/intervals HTTP/1.1\r\nHost: 127.0.0.1\r\nX-SG-Token: ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: 20\r\nConnection: close\r\n\r\n{}`);
    assert.match(incomplete, /400 Bad Request/, "incomplete body must be rejected");
    const oversizedHeader = "GET /sg/v2/policy HTTP/1.1\r\nHost: 127.0.0.1\r\nX-SG-Token: " + TOKEN + "\r\nX-Fill: " + "x".repeat(65540) + "\r\n\r\n";
    const oversizedHeaderResponse = await rawRequest(port, oversizedHeader);
    assert.strictEqual(oversizedHeaderResponse, "", "oversized request headers must be closed without response");
    const preflight = await request(port, "OPTIONS", "/sg/v2/intervals", undefined, null, { origin: "chrome-extension://test", "access-control-request-method": "POST" });
    assert.strictEqual(preflight.status, 204);
    assert.strictEqual(preflight.headers.get("content-length"), "0", "204 response must advertise no body");
    assert.ok(preflight.headers.get("access-control-allow-origin"));
    const usedBeforePersistenceFailure = (await request(port, "GET", "/sg/v2/policy")).json.usedMs;
    fs.writeFileSync(`${usagePath}.fail-next-save`, "once");
    const failedEvent = { ...event, eventId: "contract-event-fail-save", sessionId: "contract-session-fail-save" };
    const persistenceFailure = await request(port, "POST", "/sg/v2/intervals", JSON.stringify(failedEvent));
    assert.ok(persistenceFailure.status < 200 || persistenceFailure.status >= 300, "persistence failure must not be acknowledged as success");
    assert.strictEqual(persistenceFailure.json.error, "persistence-failed");
    assert.strictEqual((await request(port, "GET", "/sg/v2/policy")).json.usedMs, usedBeforePersistenceFailure, "failed persistence must not increase usedMs");
    assert.strictEqual((await request(port, "OPTIONS", "/sg/v2/unknown", undefined, null)).status, 404, "OPTIONS must only allow supported paths");
    assert.strictEqual((await request(port, "OPTIONS", "/sg/v2/policy", undefined, null, { "access-control-request-method": "POST" })).status, 404, "OPTIONS must reject unsupported method/path combinations");
    assert.strictEqual((await request(port, "GET", "/sg/status")).status, 200);
    assert.strictEqual((await request(port, "GET", "/sg/ping")).status, 200);
    assert.strictEqual((await request(port, "POST", "/sg/add", JSON.stringify({ ms: 1000, source: "legacy-test" }))).status, 200);
    const legacyUsed = (await request(port, "GET", "/sg/v2/policy")).json.usedMs;
    const oversizedLegacy = Buffer.alloc(65537, 0x20);
    const oversizedLegacyResponse = await rawRequest(port,
      `POST /sg/add HTTP/1.1\r\nHost: 127.0.0.1\r\nX-SG-Token: ${TOKEN}\r\nContent-Type: application/json\r\nContent-Length: ${oversizedLegacy.length}\r\nConnection: close\r\n\r\n` + oversizedLegacy.toString("latin1"));
    assert.match(oversizedLegacyResponse, /400 Bad Request/, "oversized legacy body must be rejected");
    const missingLegacyLength = await rawRequest(port, `POST /sg/add HTTP/1.1\r\nHost: 127.0.0.1\r\nX-SG-Token: ${TOKEN}\r\nConnection: close\r\n\r\n{}`);
    assert.match(missingLegacyLength, /400 Bad Request/, "legacy request without Content-Length must be rejected");
    const incompleteLegacy = await rawRequest(port, `POST /sg/add HTTP/1.1\r\nHost: 127.0.0.1\r\nX-SG-Token: ${TOKEN}\r\nContent-Length: 20\r\nConnection: close\r\n\r\n{}`);
    assert.match(incompleteLegacy, /400 Bad Request/, "incomplete legacy request must be rejected");
    assert.strictEqual((await request(port, "GET", "/sg/v2/policy")).json.usedMs, legacyUsed, "invalid legacy requests must not call add callback");
    assert.strictEqual((await request(port, "GET", "/sg/v2/policy", undefined, null)).status, 401);
    console.log("PASS bridge contract: real BridgeServer HTTP endpoints");
  } finally {
    if (child) {
      child.kill();
      await new Promise((resolve) => child.once("exit", resolve));
    }
    fs.rmSync(temp, { recursive: true, force: true });
  }
})().catch((error) => { console.error(error); process.exitCode = 1; });
