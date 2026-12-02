/* ============================================================
 * worker.js —— Web Worker 入口
 * 数据全程留在本线程（=用户本机浏览器），不发起任何网络请求
 * ============================================================ */
// 缓存破坏：版本号变更可强制 Worker 重新拉取引擎脚本（Worker 缓存最顽固，
// 普通刷新常常清不掉，必须靠 URL 变化）。每次发布引擎改动时同步更新 BUILD_VER。
importScripts(
  "vendor/jszip.min.js?v=20260606g",
  "vendor/exceljs.min.js?v=20260606g",
  "constants.js?v=20260606g",
  "df.js?v=20260606g",
  "process.js?v=20260606g",
  "export.js?v=20260606g",
  "runner.js?v=20260606g"
);

self.onmessage = async function (e) {
  const cfg = e.data;
  // 产物可能是 ArrayBuffer（xlsx）或 Blob（大 CSV）。
  // - ArrayBuffer 用 transfer list 转移所有权，避免结构化克隆再复制一份；
  // - Blob 本身是浏览器托管的句柄（大块数据可能已在磁盘），结构化克隆只复制引用，
  //   开销极小，且不能放进 transfer list（会抛异常）。
  const emit = (type, payload) => {
    if (type === "result" && Array.isArray(payload)) {
      const transfers = payload
        .filter(o => o && o.buffer && o.buffer instanceof ArrayBuffer)
        .map(o => o.buffer);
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
