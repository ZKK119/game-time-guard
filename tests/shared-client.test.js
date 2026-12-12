const assert = require("assert");
const client = require("../extension/lib/shared-client.js");

const snapshot = {
  schemaVersion: 2,
  revision: 7,
  mode: "daily",
  quotaMinutes: 60,
  usedMs: 1200,
  remainingMs: 3588000,
  windows: { mon: null, sat: { start: 540, end: 1260 } },
  overrides: { "2026-12-12": { start: 600, end: 1200 } },
  timerMode: "foreground",
  emergencyLocked: false,
  temporaryAllowUntilUtc: null,
  extensionEnabled: true,
};

assert.strictEqual(typeof client.validateSnapshot, "function", "must expose validateSnapshot");
assert.strictEqual(typeof client.mapClientError, "function", "must expose mapClientError");

const result = client.validateSnapshot(snapshot);
assert.strictEqual(result.ok, true, "valid V2 snapshot should be accepted");
assert.strictEqual(result.snapshot.schemaVersion, 2);
assert.strictEqual(result.snapshot.revision, 7, "revision is independent of schemaVersion");
for (const field of [
  "mode", "quotaMinutes", "usedMs", "remainingMs", "windows", "overrides",
  "timerMode", "emergencyLocked", "temporaryAllowUntilUtc", "extensionEnabled",
]) {
  assert.ok(Object.prototype.hasOwnProperty.call(result.snapshot, field), `missing ${field}`);
}

const missingVersion = client.validateSnapshot({ ...snapshot, schemaVersion: undefined });
assert.strictEqual(missingVersion.ok, false, "missing schemaVersion is incompatible");
assert.strictEqual(missingVersion.error, "unsupported-version");
const unknownVersion = client.validateSnapshot({ ...snapshot, schemaVersion: 3 });
assert.strictEqual(unknownVersion.ok, false, "unknown schemaVersion is incompatible");
assert.strictEqual(unknownVersion.error, "unsupported-version");
const missingField = { ...snapshot };
delete missingField.extensionEnabled;
assert.strictEqual(client.validateSnapshot(missingField).error, "invalid-snapshot",
                   "missing required snapshot fields must be rejected");
assert.strictEqual(client.mapClientError({ status: 401 }), "bad-token");
assert.strictEqual(client.mapClientError({ error: "unsupported-version" }), "unsupported-version");
assert.strictEqual(client.mapClientError({ name: "TypeError", message: "Failed to fetch" }), "unavailable");
assert.strictEqual(client.mapClientError({ code: "DESKTOP_UNAVAILABLE" }), "unavailable");

for (const [name, patch] of [
  ["quotaMinutes must be an integer", { quotaMinutes: 60.5 }],
  ["timerMode must be supported", { timerMode: "sometimes" }],
  ["window values must be valid intervals", { windows: { sat: { start: "09:00", end: 1260 } } }],
  ["override keys must be valid dates", { overrides: { "2026-02-30": null } }],
]) {
  const malformed = client.validateSnapshot({ ...snapshot, ...patch });
  assert.strictEqual(malformed.ok, false, name);
  assert.strictEqual(malformed.error, "invalid-snapshot", name);
}

console.log("PASS shared client snapshot V2 contract");
