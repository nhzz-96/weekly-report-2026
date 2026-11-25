/* ============================================================
 * worker.js —— Web Worker 入口
 * 数据全程留在本线程（=用户本机浏览器），不发起任何网络请求
 * ============================================================ */
// 缓存破坏：版本号变更可强制 Worker 重新拉取引擎脚本（Worker 缓存最顽固，
// 普通刷新常常清不掉，必须靠 URL 变化）。每次发布引擎改动时同步更新 BUILD_VER。
importScripts(
  "vendor/jszip.min.js?v=20260606f",
  "vendor/exceljs.min.js?v=20260606f",
  "constants.js?v=20260606f",
  "df.js?v=20260606f",
  "process.js?v=20260606f",
  "export.js?v=20260606f",
  "runner.js?v=20260606f"
);

self.onmessage = async function (e) {
  const cfg = e.data;
  // result 里含产物 buffer（其中 MR 明细可能高达数百 MB）。用 transfer list 转移所有权，
  // 避免结构化克隆再复制一份导致主线程+Worker 双份内存 OOM。转移后 Worker 侧这些 buffer 即失效，
  // 但结果已交付、不再使用，安全。
  const emit = (type, payload) => {
    if (type === "result" && Array.isArray(payload)) {
      const transfers = payload.filter(o => o && o.buffer && o.buffer instanceof ArrayBuffer).map(o => o.buffer);
      self.postMessage({ type, payload }, transfers);
    } else {
      self.postMessage({ type, payload });
    }
  };
  try {
    await runTask(cfg, emit);
  } catch (err) {
    emit("error", { message: err && err.message ? err.message : String(err) });
  }
};
