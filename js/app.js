/* ============================================================
 * app.js —— 工作台前端逻辑
 * 负责：文件选择(文件夹/多文件)、Worker 通信、日志进度、结果下载
 * 数据通过结构化克隆传入 Worker，全程不发网络请求
 * ============================================================ */
// 免安装 exe 模式：本机页面存活期间定期上报心跳，关闭页面后本地服务自动退出。
// 只在 127.0.0.1/localhost 下启用，线上访问不产生任何请求。
if (/^(127\.0\.0\.1|localhost)$/.test(location.hostname)) {
  setInterval(function () {
    fetch("/__ping", { cache: "no-store" }).catch(function () {});
  }, 2000);
}

(function () {
  const params = new URLSearchParams(location.search);
  const version = (params.get("v") || "lite").toLowerCase();
  const VERSION_INFO = {
    lite: {
      title: "极简版工作台",
      desc: "只生成 4G/5G 周报指标多维汇聚表，速度快、产物精简。",
      label: "极简版 V5.0 · 仅多维汇聚表",
      modes: [
        { val: "4g", text: "4G（4G多维表）" },
        { val: "5g", text: "5G（5G多维表）" },
        { val: "all", text: "4G+5G（全部）" }
      ],
      defaultMode: "all",
      advanced: false
    },
    fast: {
      title: "快速版工作台",
      desc: "完整产物：多维汇聚表 + 数据业务/质差表 + 已处理汇总 CSV。",
      label: "快速版 V5.0 · 含汇总表格",
      modes: [
        { val: "4g", text: "4G（含4G质差）" },
        { val: "5g", text: "5G（含5G质差）" },
        { val: "all", text: "4G+5G（全部）" }
      ],
      defaultMode: "all",
      advanced: false
    },
    full: {
      title: "全量版工作台",
      desc: "自动识别数据源，缺什么跳什么；可手动勾选模块；数据业务与质差合并进最终主表。",
      label: "全量版 V6.0 · 自动识别",
      modes: [
        { val: "auto", text: "自动（按识别结果，推荐）" },
        { val: "all_full", text: "全部模块强制跑" }
      ],
      defaultMode: "auto",
      advanced: true
    }
  };
  const info = VERSION_INFO[version] || VERSION_INFO.lite;

  // DOM
  const $ = id => document.getElementById(id);
  const versionLabel = $("versionLabel"), wbTitle = $("wbTitle");
  const dropzone = $("dropzone"), fileInput = $("fileInput"), fileInputPlain = $("fileInputPlain");
  const fileSummary = $("fileSummary"), fileTags = $("fileTags");
  const modeGrid = $("modeGrid"), advBox = $("advBox");
  const startBtn = $("startBtn"), clearBtn = $("clearBtn");
  const logPanel = $("logPanel"), resultPanel = $("resultPanel"), resultList = $("resultList");
  const downloadAllBtn = $("downloadAllBtn"), elapsedTime = $("elapsedTime");

  // 实时计时器：处理开始→结束，计时直接显示在"开始处理"按钮上
  let timerId = null, startTime = 0;
  function fmtElapsed(ms) {
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    const pad = n => String(n).padStart(2, "0");
    return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
  }
  function startTimer() {
    startTime = Date.now();
    elapsedTime.textContent = fmtElapsed(0);
    elapsedTime.classList.add("show");
    if (timerId) clearInterval(timerId);
    timerId = setInterval(() => { elapsedTime.textContent = fmtElapsed(Date.now() - startTime); }, 1000);
  }
  function stopTimer() {
    if (timerId) { clearInterval(timerId); timerId = null; }
    if (startTime) elapsedTime.textContent = fmtElapsed(Date.now() - startTime);
  }

  versionLabel.textContent = info.label;
  wbTitle.textContent = info.title;

  // 模式选项
  let selectedMode = info.defaultMode;
  info.modes.forEach((m, i) => {
    const el = document.createElement("div");
    el.className = "mode-option" + (m.val === selectedMode ? " selected" : "");
    el.textContent = m.text;
    el.onclick = () => {
      selectedMode = m.val;
      [...modeGrid.children].forEach(c => c.classList.remove("selected"));
      el.classList.add("selected");
    };
    modeGrid.appendChild(el);
  });
  if (info.advanced) advBox.style.display = "block";

  // 文件选择
  let files = [];
  function handleFiles(fileList) {
    files = Array.from(fileList).filter(f => /\.(csv|zip|xlsx|xlsm)$/i.test(f.name));
    renderScan();
    startBtn.disabled = files.length === 0;
    if (files.length) addLog(`已选择 ${files.length} 个数据文件`, "sys");
  }
  function renderScan() {
    fileTags.innerHTML = "";
    // 数据源区常驻：无文件时不隐藏，仍渲染"未找到"标签
    const keys = ["4g_pm", "4g_param", "4g_mr", "5g_pm", "5g_param", "5g_mr", "4g_qc", "5g_qc", "data_biz"];
    const names = { "4g_pm":"4G-PM","4g_param":"4G工参","4g_mr":"4G-MR","5g_pm":"5G-PM","5g_param":"5G工参","5g_mr":"5G-MR","4g_qc":"4G质差","5g_qc":"5G质差","data_biz":"数据业务" };
    // 用与主引擎一致的规则识别
    const pat = {
      "4g_pm": /^PM全网小区级指标表-4G_福建_.*\.(csv|zip|xlsx)$/i,
      "4g_param": /^基础工参-4G_福建.*\.(csv|zip|xlsx)$/i,
      "4g_mr": /^MR全网小区级指标表-4G_.*\.(csv|zip|xlsx)$/i,
      "5g_pm": /^PM全网小区级指标表-5G_福建_.*\.(csv|zip|xlsx)$/i,
      "5g_param": /^基础工参-5G_福建.*\.(csv|zip|xlsx)$/i,
      "5g_mr": /^MR全网小区级指标表-5G_.*\.(csv|zip|xlsx)$/i,
      "4g_qc": /^4g质差小区详情-周.*\.(zip|csv|xlsx)$/i,
      "5g_qc": /^5g质差小区详情-周.*\.(zip|csv|xlsx)$/i,
      "data_biz": null
    };
    const PREFIX = "数据业务良好体验率小区明细_福建_";
    keys.forEach(k => {
      const n = files.filter(f => {
        const name = f.name;
        if (k === "data_biz") return name.startsWith(PREFIX) && /\.(csv|zip|xlsx)$/i.test(name);
        return pat[k].test(name);
      }).length;
      const tag = document.createElement("span");
      tag.className = "ftag " + (n ? "ok" : "missing");
      tag.textContent = `${names[k]} ${n ? n + "个" : "未找到"}`;
      fileTags.appendChild(tag);
    });
  }

  // 点击拖放区 = 选多个文件（能直接看到 CSV/ZIP）
  dropzone.onclick = () => fileInputPlain.click();
  fileInput.onchange = e => handleFiles(e.target.files);
  fileInputPlain.onchange = e => handleFiles(e.target.files);
  ["dragenter", "dragover"].forEach(ev => dropzone.addEventListener(ev, e => { e.preventDefault(); dropzone.classList.add("dragover"); }));
  ["dragleave", "drop"].forEach(ev => dropzone.addEventListener(ev, e => { e.preventDefault(); dropzone.classList.remove("dragover"); }));
  dropzone.addEventListener("drop", e => {
    let list = [];
    if (e.dataTransfer.items) {
      for (const item of e.dataTransfer.items) {
        if (item.kind === "file") {
          const f = item.getAsFile();
          if (f) list.push(f);
        }
      }
    } else list = Array.from(e.dataTransfer.files);
    // 处理拖入文件夹（webkitGetAsEntry 递归）
    if (e.dataTransfer.items && e.dataTransfer.items.length && e.dataTransfer.items[0].webkitGetAsEntry) {
      const entries = [];
      for (const item of e.dataTransfer.items) { const en = item.webkitGetAsEntry(); if (en) entries.push(en); }
      collectEntries(entries).then(all => handleFiles(all.length ? all : list));
    } else handleFiles(list);
  });
  function collectEntries(entries) {
    return new Promise(resolve => {
      const out = [];
      let pending = entries.length;
      if (!pending) return resolve(out);
      const walk = (entry, cb) => {
        if (entry.isFile) entry.file(f => { out.push(f); cb(); });
        else if (entry.isDirectory) {
          const reader = entry.createReader();
          const readBatch = () => reader.readEntries(sub => {
            if (!sub.length) return cb();
            let p = sub.length;
            sub.forEach(se => walk(se, () => { if (--p === 0) readBatch(); }));
          });
          readBatch();
        } else cb();
      };
      entries.forEach(en => walk(en, () => { if (--pending === 0) resolve(out); }));
    });
  }

  // 日志
  function addLog(msg, cls) {
    const line = document.createElement("div");
    line.className = "log-line" + (cls ? " " + cls : "");
    const m = String(msg);
    if (/^\[\d{2}:\d{2}:\d{2}\]/.test(m)) {
      const idx = m.indexOf("]") + 1;
      line.innerHTML = `<span class="time">${m.slice(0, idx)}</span>${escapeHtml(m.slice(idx))}`;
    } else line.textContent = m;
    logPanel.appendChild(line);
    logPanel.scrollTop = logPanel.scrollHeight;
  }
  function escapeHtml(s) { return s.replace(/[&<>]/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;" }[c])); }
  function classify(msg) {
    if (/❌|错误|失败/.test(msg)) return "err";
    if (/完成|🎉|已保存|已生成/.test(msg)) return "ok";
    if (/^\[SYSTEM\]|【|\[扫描\]|\[识别\]/.test(msg)) return "sys";
    return "";
  }
  // 下载日志：把当前日志文本保存为 .txt 文件到本地
  clearBtn.onclick = () => {
    const text = logPanel.innerText || logPanel.textContent || "";
    const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    a.href = url; a.download = `处理日志_${stamp}.txt`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  // 初始化：常驻渲染数据源识别标签（无文件时全部显示"未找到"）
  renderScan();

  // 运行
  let worker = null;
  let lastOutputs = [];
  startBtn.onclick = () => {
    if (!files.length) return;
    resultList.innerHTML = '<div class="result-empty" id="resultEmpty">处理中，请稍候…</div>';
    lastOutputs = [];
    startBtn.disabled = true;
    startBtn.classList.add("running");
    startTimer();
    addLog("[SYSTEM] 已在本地启动处理引擎", "sys");

    if (worker) worker.terminate();
    // 缓存破坏：版本号变化强制重新拉取 Worker 及其 importScripts 引擎（?v=20260606g）
    worker = new Worker("js/worker.js?v=20260606g");
    worker.onmessage = e => {
      const { type, payload } = e.data;
      if (type === "log") addLog(payload, classify(payload));
      else if (type === "result") {
        lastOutputs = payload;
        renderResults(payload);
      } else if (type === "done") {
        stopTimer();
        startBtn.disabled = false;
        startBtn.classList.remove("running");
        addLog(`[SYSTEM] 完成，生成 ${payload.count} 个文件（用时 ${fmtElapsed(Date.now() - startTime)}）`, "sys");
        if (payload.skipped && payload.skipped.length) {
          addLog(`[SYSTEM] 未产出模块：${payload.skipped.join("；")}`, "warn");
        }
      } else if (type === "error") {
        stopTimer();
        startBtn.disabled = false;
        startBtn.classList.remove("running");
        addLog("❌ " + payload.message, "err");
      }
    };
    worker.onerror = e => {
      stopTimer();
      startBtn.disabled = false;
      startBtn.classList.remove("running");
      addLog("❌ 引擎错误：" + e.message, "err");
    };

    const advanced = info.advanced ? {
      "4g": $("adv4g").checked, "5g": $("adv5g").checked,
      "data": $("advdata").checked, "qc": $("advqc").checked
    } : null;
    worker.postMessage({ version, mode: selectedMode, advanced, files });
  };
  const TASK_NAMES = { data_biz: "数据业务", qc: "质差小区", "4g": "4G PM&MR", "5g": "5G PM&MR", done: "完成" };

  function fmtSize(bytes) {
    if (!bytes && bytes !== 0) return "";
    if (bytes < 1024) return bytes + " B";
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
    return (bytes / 1024 / 1024).toFixed(2) + " MB";
  }
  function renderResults(outputs) {
    resultList.innerHTML = "";
    $("resultCount").textContent = `${outputs.length} 个文件`;
    outputs.forEach((o, i) => {
      const item = document.createElement("div");
      item.className = "result-item";
      // 产物有两种载体：blob（大 CSV，浏览器托管）与 buffer（xlsx，ArrayBuffer）
      const size = o.blob ? fmtSize(o.blob.size)
        : (o.buffer && o.buffer.byteLength ? fmtSize(o.buffer.byteLength) : "");
      const ext = (o.name.split(".").pop() || "").toUpperCase();
      const isCsv = ext === "CSV";
      const badgeCls = isCsv ? "ext-badge csv" : "ext-badge";
      const iconCls = isCsv ? "result-icon csv" : "result-icon";
      const iconSvg = isCsv
        ? '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>'
        : '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/></svg>';
      item.innerHTML = `
        <div class="${iconCls}">${iconSvg}</div>
        <div class="result-info">
          <div class="result-name" title="${escapeHtml(o.name)}">${escapeHtml(o.name)}</div>
          <div class="result-sub"><span class="${badgeCls}">${escapeHtml(ext)}</span>${size ? " · " + size : ""}</div>
        </div>
        <button class="dl-btn" data-i="${i}" title="下载到本地">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
          下载
        </button>`;
      resultList.appendChild(item);
    });
    resultList.querySelectorAll(".dl-btn").forEach(btn => {
      btn.onclick = () => downloadOutput(lastOutputs[Number(btn.dataset.i)]);
    });
  }
  function downloadOutput(o) {
    const ext = (o.name.split(".").pop() || "").toLowerCase();
    const mime = ext === "csv" ? "text/csv;charset=utf-8"
      : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    // blob 直接取用（不复制）；buffer 需要包一层 Blob
    const blob = o.blob || new Blob([o.buffer], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = o.name;
    document.body.appendChild(a); a.click(); a.remove();
    // 大文件给足释放时间，避免下载未完成就 revoke
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  }
  downloadAllBtn.onclick = () => lastOutputs.forEach((o, i) => setTimeout(() => downloadOutput(o), i * 300));
})();
