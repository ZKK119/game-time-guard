// 存储封装：所有 chrome.storage 读写都从这里走，方便统一迁移与校验
(() => {
  const SG = (globalThis.SG = globalThis.SG || {});
  const S = SG.SCHEMA.STORAGE;

  async function read(keys) {
    return chrome.storage.local.get(keys);
  }

  async function write(obj) {
    return chrome.storage.local.set(obj);
  }

  async function ensureDefaults() {
    const data = await read([S.rules, S.state, S.auth, S.admin]);
    const patch = {};
    if (!data[S.rules]) patch[S.rules] = SG.SCHEMA.defaultRules();
    if (!data[S.state]) patch[S.state] = SG.SCHEMA.createState(Date.now());
    if (!data[S.admin]) patch[S.admin] = SG.AUTH.resetFailures();
    if (Object.keys(patch).length) await write(patch);
  }

  /** 读规则并归一化（存储里的脏数据不会让判断失效） */
  async function getRules() {
    const data = await read([S.rules]);
    return SG.RULES.validateRules(data[S.rules] || SG.SCHEMA.defaultRules()).rules;
  }

  /** 保存规则；非法项返回 errors，但不写入坏值 */
  async function saveRules(input) {
    const result = SG.RULES.validateRules(input);
    await write({ [S.rules]: result.rules });
    return result;
  }

  async function getState() {
    const data = await read([S.state]);
    return data[S.state] || null;
  }

  async function saveState(state) {
    await write({ [S.state]: state });
  }

  async function getAuth() {
    const data = await read([S.auth]);
    return data[S.auth] || null;
  }

  async function saveAuth(record) {
    await write({ [S.auth]: record });
  }

  async function getAdmin() {
    const data = await read([S.admin]);
    return data[S.admin] || SG.AUTH.resetFailures();
  }

  async function saveAdmin(admin) {
    await write({ [S.admin]: admin });
  }

  async function getRecords() {
    const data = await read([S.records]);
    return data[S.records] || {};
  }

  async function saveRecords(records) {
    await write({ [S.records]: records });
  }

  SG.STORE = {
    read, write, ensureDefaults,
    getRules, saveRules,
    getState, saveState,
    getAuth, saveAuth,
    getAdmin, saveAdmin,
    getRecords, saveRecords,
  };
})();
