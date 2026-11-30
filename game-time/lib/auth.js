// 家长认证：PBKDF2（WebCrypto）+ 失败锁定 + 管理会话。不含任何明文密码。
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});

  const ITERATIONS = 210000;
  const HASH_BITS = 256;
  const MAX_FAILS = 5;
  const BASE_LOCK_MS = 5 * 60000;
  const MAX_LOCK_MS = 60 * 60000;
  const SESSION_MS = 10 * 60000;
  const ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";   // 去掉 0 O 1 I L

  function b64(bytes) {
    let s = "";
    const arr = new Uint8Array(bytes);
    for (let i = 0; i < arr.length; i += 1) s += String.fromCharCode(arr[i]);
    return btoa(s);
  }

  function unb64(text) {
    const s = atob(String(text || ""));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i += 1) out[i] = s.charCodeAt(i);
    return out;
  }

  function randomBytes(n) {
    const buf = new Uint8Array(n);
    crypto.getRandomValues(buf);
    return buf;
  }

  async function derive(password, salt, iterations = ITERATIONS) {
    const key = await crypto.subtle.importKey(
      "raw", new TextEncoder().encode(String(password)), "PBKDF2", false, ["deriveBits"]);
    const bits = await crypto.subtle.deriveBits(
      { name: "PBKDF2", salt, iterations, hash: "SHA-256" }, key, HASH_BITS);
    return new Uint8Array(bits);
  }

  function constantTimeEqual(a, b) {
    if (a.length !== b.length) return false;
    let diff = 0;
    for (let i = 0; i < a.length; i += 1) diff |= a[i] ^ b[i];
    return diff === 0;
  }

  /** @returns {{algo,iterations,salt,hash}} 可直接存 storage */
  async function createRecord(secret) {
    const salt = randomBytes(16);
    const hash = await derive(secret, salt, ITERATIONS);
    return { algo: "pbkdf2-sha256", iterations: ITERATIONS, salt: b64(salt), hash: b64(hash) };
  }

  async function verify(secret, record) {
    if (!record || !record.salt || !record.hash) return false;
    try {
      const got = await derive(secret, unb64(record.salt),
                               Number(record.iterations) || ITERATIONS);
      return constantTimeEqual(got, unb64(record.hash));
    } catch (_) {
      return false;
    }
  }

  function generateRecoveryCode() {
    const chars = [];
    for (let i = 0; i < 16; i += 1) {
      chars.push(ALPHABET[Math.floor(Math.random() * ALPHABET.length)]);
    }
    return [0, 4, 8, 12].map((i) => chars.slice(i, i + 4).join("")).join("-");
  }

  function normalizeRecovery(text) {
    return String(text || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  }

  // ---------- 失败锁定（持久化在 sg.admin） ----------
  function isLocked(admin, now) {
    return Boolean(admin && admin.lockedUntil && now < admin.lockedUntil);
  }

  function lockRemaining(admin, now) {
    if (!isLocked(admin, now)) return 0;
    return admin.lockedUntil - now;
  }

  /** 失败一次；满 5 次锁 5 分钟，之后每再触发一轮翻倍，上限 60 分钟 */
  function registerFailure(admin, now) {
    const out = {
      failCount: Number((admin && admin.failCount) || 0) + 1,
      lockCount: Number((admin && admin.lockCount) || 0),
      lockedUntil: (admin && admin.lockedUntil) || 0,
    };
    if (out.failCount >= MAX_FAILS) {
      out.lockCount += 1;
      const ms = Math.min(MAX_LOCK_MS, BASE_LOCK_MS * 2 ** (out.lockCount - 1));
      out.lockedUntil = now + ms;
      out.failCount = 0;
    }
    return out;
  }

  function resetFailures() {
    return { failCount: 0, lockCount: 0, lockedUntil: 0 };
  }

  // ---------- 管理会话 ----------
  function openSession(now) {
    return { exp: now + SESSION_MS, openedAt: now };
  }

  function sessionValid(session, now) {
    return Boolean(session && session.exp && now < session.exp);
  }

  SG.AUTH = {
    ITERATIONS, MAX_FAILS, BASE_LOCK_MS, MAX_LOCK_MS, SESSION_MS, ALPHABET,
    createRecord, verify, generateRecoveryCode, normalizeRecovery,
    isLocked, lockRemaining, registerFailure, resetFailures,
    openSession, sessionValid,
  };
})();
