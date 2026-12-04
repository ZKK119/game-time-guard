const stateEl = document.getElementById("state");
const passEl = document.getElementById("pass");
const errEl = document.getElementById("err");
const playEl = document.getElementById("play");

chrome.storage.local.get(["studySeconds", "studyGoalMinutes", "quotaMet"],
  (data) => {
    const sec = Math.round(data.studySeconds || 0);
    const goal = Math.round(data.studyGoalMinutes || 0);
    const done = `${Math.floor(sec / 60)} 分钟`;
    studyEl.textContent = goal
      ? `${done} / ${goal} 分钟${data.quotaMet ? "（已达标）" : ""}`
      : done;
  });

let port = null;
try {
  port = chrome.runtime.connectNative("com.studyguard.host");
} catch (_) {
  stateEl.textContent = "守护未运行";
}

if (port) {
  port.postMessage({ type: "status" });
  port.onMessage.addListener((msg) => {
    if (msg.type === "status") {
      stateEl.textContent = msg.state;
      const sec = Math.max(0, Math.round(msg.passRemaining || 0));
      passEl.textContent = `${Math.floor(sec / 60)} 分 ${sec % 60} 秒`;
    }
  });
  port.onDisconnect.addListener(() => {
    stateEl.textContent = "守护未运行";
    chrome.storage.local.get(["lastError"], (data) => {
      if (data.lastError) errEl.textContent = data.lastError;
    });
  });
}

const adminBtn = document.getElementById("admin");
if (adminBtn) {
  adminBtn.addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("admin.html") });
    window.close();
  });
}
