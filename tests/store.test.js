// 存储封装用例：用内存版 chrome.storage 真实执行 lib/store.js
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const assert = require("assert");

const root = path.join(__dirname, "..", "extension", "lib");

function makeCtx() {
  const store = {};
  const chrome = {
    storage: {
      local: {
        get: async (keys) => {
          const out = {};
          for (const k of keys) if (k in store) out[k] = JSON.parse(JSON.stringify(store[k]));
          return out;
        },
        set: async (obj) => {
          for (const [k, v] of Object.entries(obj)) store[k] = JSON.parse(JSON.stringify(v));
        },
      },
    },
  };
  const ctx = { console, chrome, URL, JSON, Math, Date, Number, Object, Array, String };
  ctx.globalThis = ctx;
  vm.createContext(ctx);
  for (const f of ["schema.js", "rules.js", "auth.js", "store.js"]) {
    vm.runInContext(fs.readFileSync(path.join(root, f), "utf8"), ctx, { filename: f });
  }
  return { ctx, store };
}

const results = [];
async function it(name, fn) {
  try { await fn(); results.push([true, name]); }
  catch (e) { results.push([false, name, e.message]); }
}

(async () => {
  await it("ensureDefaults 写入规则/状态/失败计数", async () => {
    const { ctx, store } = makeCtx();
    await ctx.SG.STORE.ensureDefaults();
    assert.ok(store["sg.rules"] && store["sg.rules"].dailyMinutes === 60);
    assert.ok(store["sg.state"] && store["sg.state"].usedMs === 0);
    assert.ok(store["sg.admin"]);
  });

  await it("getRules 会归一化脏数据（坏时段→null，越界额度→夹紧）", async () => {
    const { ctx, store } = makeCtx();
    store["sg.rules"] = {
      windows: { fri: { start: 1260, end: 1080 } },
      dailyMinutes: 9999,
      gameDomains: ["https://WWW.Foo.com/x", "bad domain"],
    };
    const rules = await ctx.SG.STORE.getRules();
    assert.strictEqual(rules.windows.fri, null);
    assert.strictEqual(rules.dailyMinutes, 720);
    assert.strictEqual(JSON.stringify(rules.gameDomains), JSON.stringify(["www.foo.com"]));
  });

  await it("saveRules 拒绝非法值但保存修正后的结果", async () => {
    const { ctx } = makeCtx();
    await ctx.SG.STORE.ensureDefaults();
    const result = await ctx.SG.STORE.saveRules({ dailyMinutes: -5, threshold: 999 });
    assert.ok(result.errors.length >= 2);
    assert.strictEqual(result.rules.dailyMinutes, 0);
    assert.strictEqual(result.rules.threshold, 200);
  });

  await it("state 读写保持结构", async () => {
    const { ctx } = makeCtx();
    await ctx.SG.STORE.ensureDefaults();
    const st = await ctx.SG.STORE.getState();
    st.usedMs = 12345;
    await ctx.SG.STORE.saveState(st);
    assert.strictEqual((await ctx.SG.STORE.getState()).usedMs, 12345);
  });

  await it("auth 记录可存可取", async () => {
    const { ctx } = makeCtx();
    const rec = { password: { salt: "a", hash: "b" }, recovery: null };
    await ctx.SG.STORE.saveAuth(rec);
    const got = await ctx.SG.STORE.getAuth();
    assert.strictEqual(got.password.hash, "b");
  });

  let failed = 0;
  for (const [ok, name, msg] of results) {
    console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok ? "" : "  -> " + msg}`);
    if (!ok) failed += 1;
  }
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
