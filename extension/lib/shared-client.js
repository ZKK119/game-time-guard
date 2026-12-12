// Shared desktop policy snapshot contract (no transport or endpoint behavior).
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});
  const SCHEMA_VERSION = 2;
  const REQUIRED_FIELDS = [
    "revision", "mode", "quotaMinutes", "usedMs", "remainingMs", "windows",
    "overrides", "timerMode", "emergencyLocked", "temporaryAllowUntilUtc",
    "extensionEnabled",
  ];

  function incompatible() {
    return { ok: false, error: "unsupported-version" };
  }

  function validWindow(value) {
    if (value === null) return true;
    if (!value || typeof value !== "object" || Array.isArray(value)) return false;
    const keys = Object.keys(value);
    return keys.length === 2 && keys.includes("start") && keys.includes("end") &&
      Number.isInteger(value.start) && value.start >= 0 && value.start <= 1439 &&
      Number.isInteger(value.end) && value.end >= 1 && value.end <= 1440 &&
      value.end > value.start;
  }

  function validDateKey(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
  }

  function validSchedule(windows, overrides) {
    const days = new Set(["mon", "tue", "wed", "thu", "fri", "sat", "sun"]);
    for (const [day, window] of Object.entries(windows)) {
      if (!days.has(day) || !validWindow(window)) return false;
    }
    for (const [date, window] of Object.entries(overrides)) {
      if (!validDateKey(date) || !validWindow(window)) return false;
    }
    return true;
  }

  function validateSnapshot(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      return { ok: false, error: "invalid-snapshot" };
    }
    if (input.schemaVersion !== SCHEMA_VERSION) return incompatible();
    for (const field of REQUIRED_FIELDS) {
      if (!Object.prototype.hasOwnProperty.call(input, field)) {
        return { ok: false, error: "invalid-snapshot" };
      }
    }
    if (!Number.isInteger(input.revision) || input.revision < 0 ||
        (input.mode !== "daily" && input.mode !== "weekly") ||
        !Number.isInteger(input.quotaMinutes) || input.quotaMinutes < 0 ||
        !Number.isFinite(input.usedMs) || input.usedMs < 0 ||
        !Number.isFinite(input.remainingMs) || input.remainingMs < 0 ||
        !input.windows || typeof input.windows !== "object" || Array.isArray(input.windows) ||
        !input.overrides || typeof input.overrides !== "object" || Array.isArray(input.overrides) ||
        !["foreground", "visible", "running"].includes(input.timerMode) ||
        !validSchedule(input.windows, input.overrides) ||
        typeof input.emergencyLocked !== "boolean" ||
        !(input.temporaryAllowUntilUtc === null || typeof input.temporaryAllowUntilUtc === "string") ||
        typeof input.extensionEnabled !== "boolean") {
      return { ok: false, error: "invalid-snapshot" };
    }
    const snapshot = { schemaVersion: SCHEMA_VERSION };
    for (const field of REQUIRED_FIELDS) snapshot[field] = input[field];
    return { ok: true, snapshot };
  }

  function mapClientError(error) {
    if (error && (error.status === 401 || error.statusCode === 401)) return "bad-token";
    if (error && (error.error === "unsupported-version" || error.code === "UNSUPPORTED_VERSION")) {
      return "unsupported-version";
    }
    return "unavailable";
  }

  SG.SHARED_CLIENT = { SCHEMA_VERSION, validateSnapshot, mapClientError };
  if (typeof module !== "undefined" && module.exports) module.exports = SG.SHARED_CLIENT;
})();
