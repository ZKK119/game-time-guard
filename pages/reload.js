(() => {
  const el = document.getElementById("s");
  try {
    chrome.runtime.reload();
    el.textContent = "已请求重载，稍后本页可能失效。";
  } catch (e) {
    el.textContent = "重载失败：" + (e && e.message);
  }
})();
