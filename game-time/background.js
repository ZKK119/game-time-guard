// Phase 1 骨架：只加载核心模块并初始化存储，识别/计时接线在后续阶段接入
importScripts("lib/schema.js", "lib/policy-engine.js", "lib/game-timer.js");

const { SCHEMA } = self.SG;

chrome.runtime.onInstalled.addListener(async () => {
  const store = await chrome.storage.local.get([SCHEMA.STORAGE.rules]);
  if (!store[SCHEMA.STORAGE.rules]) {
    await chrome.storage.local.set({ [SCHEMA.STORAGE.rules]: SCHEMA.defaultRules() });
  }
  console.log("[SG] installed, core", SCHEMA.version);
});
