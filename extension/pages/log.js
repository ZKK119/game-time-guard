(() => {
  const REASON = {
    allow: "白名单",
    "blocked-rule": "家长禁止名单",
    domain: "游戏域名名单",
    title: "标题关键词",
    score: "特征打分达标",
    "below-threshold": "特征分不够",
    "no-signal": "没有任何特征",
  };

  function fmtTime(ms) {
    const d = new Date(ms);
    const p = (n) => String(n).padStart(2, "0");
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  const tbody = document.getElementById("rows");
  const empty = document.getElementById("empty");

  (async () => {
    try {
      await render();
    } catch (err) {
      empty.hidden = false;
      empty.textContent = "渲染失败：" + (err && err.message ? err.message : String(err));
    }
  })();

  async function render() {
    const data = await chrome.storage.local.get(["sg.judgeLog"]);
    const list = (data["sg.judgeLog"] || []).slice().reverse();
    if (!list.length) { empty.hidden = false; return; }

    for (const item of list) {
      const tr = document.createElement("tr");

      const t = document.createElement("td");
      t.className = "mono";
      t.textContent = fmtTime(item.at);

      const host = document.createElement("td");
      host.className = "mono";
      host.textContent = item.host || "—";

      const verdict = document.createElement("td");
      verdict.className = item.game ? "no" : "ok";
      verdict.textContent = item.game ? "游戏" : "非游戏";

      const basis = document.createElement("td");
      const label = document.createElement("div");
      label.textContent = REASON[item.reason] || item.reason || "—";
      basis.appendChild(label);
      if (item.feat) {
        const f = item.feat;
        const detail = document.createElement("div");
        detail.style.cssText = "color:#8b98a8;font-size:11.5px;margin-top:2px";
        detail.textContent = "frames " + f.frames + " · iframes " + f.iframes
          + " · canvas " + f.canvas + " · fps " + f.fps
          + (f.engines ? " · " + f.engines : "")
          + (f.rtc ? " · rtc " + f.rtc + "kbps" : "");
        basis.appendChild(detail);
        for (const line of f.frames_detail || []) {
          const row = document.createElement("div");
          row.style.cssText = "color:#a3b0c2;font-size:11px;padding-left:10px";
          row.textContent = "#" + line.id + " canvas " + line.canvases + " ratio " + line.ratio
            + " · " + String(line.href || "").replace(/^https?:\/\//, "").slice(0, 46);
          basis.appendChild(row);
        }
      }
      for (const hit of item.hits || []) {
        const span = document.createElement("span");
        span.className = "tag";
        span.textContent = hit;
        basis.appendChild(span);
      }

      const score = document.createElement("td");
      score.className = "mono";
      score.textContent = item.score > 900 ? "—" : String(item.score);

      const action = document.createElement("td");
      action.className = item.action === "BLOCK" || item.action === "PAUSE" ? "no" : "ok";
      action.textContent = item.action || "—";

      tr.append(t, host, verdict, basis, score, action);
      tbody.appendChild(tr);
    }
  }
})();
