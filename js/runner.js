/* ============================================================
 * runner.js —— 任务调度器
 * 编排三种版本(极简/快速/全量)与内部模式的处理流程，产出 Excel
 * 全部在浏览器内执行，通过 emit 回调把日志/进度送到主线程
 * ============================================================ */

function ts() {
  const d = new Date();
  const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** UTF-8 字符串 -> ArrayBuffer（用于 CSV 下载，TableEncoder 在 Worker 内可用） */
function strToBuffer(str) {
  const bytes = new TextEncoder().encode(str);
  return bytes.buffer;
}

/**
 * 主运行入口
 * @param cfg { version:'lite'|'fast'|'full', mode:'4g'|'5g'|'all'|'qc'|'data'|'all_full',
 *              advanced:{4g,5g,data,qc}|null, files: File[] }
 * @param emit (type, payload) => void  type: 'log'|'progress'|'result'|'done'|'error'
 */
async function runTask(cfg, emit) {
  const log = (msg) => emit("log", msg);
  const progress = (p, task) => emit("progress", { p, task });
  const stamp = ts();
  const files = cfg.files;
  const scan = scanFiles(files);

  log(`【任务开始】${new Date().toLocaleString("zh-CN")}`);
  // 引擎版本自报：一眼确认 Worker 实际加载的引擎版本，排查"改了不生效"的缓存问题
  log(`[引擎版本] 20260606f（MR流式处理）`);
  log(`[扫描] 共载入 ${files.length} 个文件`);
  // 扫描结果
  for (const key of Object.keys(FILE_PATTERNS)) {
    const arr = scan[key];
    log(`[识别] ${PATTERN_LABELS[key]}：${arr.length ? `发现 ${arr.length} 个文件` : "未找到"}`);
  }

  const outputs = []; // { name, buffer }
  const advanced = cfg.advanced || null;
  const skipReasons = []; // 记录被跳过的模块及原因，供日志/摘要展示
  // 版本差异化开关：
  // 极简版(lite) 只要 4G/5G 周报指标多维汇聚表——不跑数据业务/质差模块，也不落任何中间汇总 CSV。
  // 这既对齐原极简脚本"轻量出主表"的定位，又彻底移除超大明细 CSV 造成的内存峰值（OOM 元凶）。
  // 快速版(fast) 与全量版(full) 保留完整产物（多维表 + 数据业务表 + 质差表 + 汇总 CSV）。
  const isLite = cfg.version === "lite";

  // 计算需要执行哪些模块。
  // 关键改进：4G/5G 只要有 PM 就能出主表（工参/MR 缺失时降级处理，不再整段跳过）。
  // 旧逻辑要求 PM+工参+MR 三者齐全，缺任一个就整段跳过 4G，是"只出一个 5G"的根因。
  const has4gPM = scan["4g_pm"].length > 0;
  const has5gPM = scan["5g_pm"].length > 0;
  const hasData = scan["data_biz"].length > 0;
  const has4gQC = scan["4g_qc"].length > 0;
  const has5gQC = scan["5g_qc"].length > 0;

  const want = { "4g": has4gPM, "5g": has5gPM, "data": hasData, "qc": has4gQC || has5gQC };
  // 质差单边限制：'4g' | '5g' | null(双边)。lite/fast 的单制式模式只跑对应一边。
  let qcOnly = null;
  // 模块级开关（全量版高级选项 / 模式约束）
  if (advanced) {
    if (advanced["4g"] === false) want["4g"] = false;
    if (advanced["5g"] === false) want["5g"] = false;
    if (advanced["data"] === false) want["data"] = false;
    if (advanced["qc"] === false) want["qc"] = false;
  }

  // 模式语义（lite/fast）：4G=4G主表+4G质差；5G=5G主表+5G质差；all=全部（含数据业务+双边质差）
  let mode = cfg.mode;
  if (cfg.version !== "full") {
    if (mode === "4g") {
      want["5g"] = false; want["data"] = false;
      want["qc"] = has4gQC; qcOnly = "4g";
    } else if (mode === "5g") {
      want["4g"] = false; want["data"] = false;
      want["qc"] = has5gQC; qcOnly = "5g";
    } else if (mode === "all") {
      // 全部：保持 want 原样，双边质差
    } else if (mode === "qc") {
      want["4g"] = false; want["5g"] = false; want["data"] = false;
    } else if (mode === "data") {
      want["4g"] = false; want["5g"] = false; want["qc"] = false;
    }
    // all_full: 全部（旧值兼容）
  }

  // 极简版：只出 4G/5G 多维汇聚表，数据业务/质差模块一律不跑
  if (isLite) {
    want["data"] = false;
    want["qc"] = false;
    qcOnly = null;
    log("[版本] 极简版：仅生成 4G/5G 周报指标多维汇聚表，跳过数据业务/质差模块与中间汇总 CSV（如需完整产物请切换快速版）");
  }

  // all_full / full 时把数据业务、质差合并进主表
  const mergeIntoMain = (mode === "all_full" || cfg.version === "full");

  // 组装 CSV 下载项：把内存中的中间/明细表导出，对齐原脚本的"已处理汇总.csv"产物。
  // 采用流式编码 tableToCSVBuffer：分块转 UTF-8，避免"巨型字符串 + 巨型 buffer"双份共存，
  // 使快速版/全量版的百万行明细汇总 CSV 也能完整产出，不再因内存峰值而跳过。
  function pushCSV(name, table) {
    if (isLite) return; // 极简版：不产出中间汇总 CSV（版本差异化）
    if (!table || !table.rows || !table.rows.length) return;
    outputs.push({ name, buffer: tableToCSVBuffer(table) });
  }
  // 明细 CSV 与汇总 CSV 一视同仁：都走流式编码完整产出（对齐原脚本产物，不再跳过）。
  function pushDetailCSV(name, table) {
    pushCSV(name, table);
  }

  let mr4 = null, mr5 = null;
  let qcData = null, bizMetrics = null, bizFull = null;

  // 与原脚本一致：每个任务用 try/except 独立包裹，单个任务失败只记日志并继续下一个任务。
  // 原脚本 run() 中 for task: try{handler(ctx)} except{log失败} finally{_finish_task}，
  // 因此某模块缺字段不会中断整个流程，其余模块照常产出，最后仍输出"全部完成"。
  const failedTasks = [];
  async function safeTask(name, label, fn) {
    try {
      await fn();
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      failedTasks.push(label);
      log(`任务 [${name}] 执行失败：${msg}`);
      log(`   详情：${msg}`);
    }
  }

  try {
    // ---------- 数据业务 ----------
    if (want["data"]) {
      await safeTask("data_biz", "数据业务", async () => {
        progress(5, "data_biz");
        const df = await dataBizFindAndMerge(scan["data_biz"], log);
        const { pivots, bizMetrics: metrics } = dataBizMakePivots(df);
        bizFull = pivots; bizMetrics = metrics;
        const bizWb = buildBizWorkbook(pivots, ["分地市", "分地市厂家", "分地市厂家制式", "分厂家",
          "4G分地市", "4G分地市厂家", "4G分厂家", "5G分地市", "5G分地市厂家", "5G分厂家"]);
        outputs.push({ name: `45G数据业务良好体验率多维透视表_${stamp}.xlsx`, buffer: await workbookToBuffer(bizWb) });
        // 中间产物：已处理（含良好体验率）的数据业务明细汇总 CSV
        const detail = { cols: df.cols.slice(), rows: df.rows.map(r => Object.assign({}, r)) };
        dataBizAddRates(detail.rows);
        pushCSV(`45G数据业务良好体验率小区明细_福建汇总_已处理_${stamp}.csv`, detail);
        log(`【完成】数据业务多维表格已生成`);
        progress(30, "data_biz");
      });
    }

    // ---------- 质差 ----------
    if (want["qc"]) {
      await safeTask("qc", "质差小区", async () => {
        progress(35, "qc");
        qcData = await computeQC(scan, log, (stage, ratio) => progress(35 + ratio * 15, "qc"), qcOnly);
        const qcWb = buildQCWorkbook(qcData);
        const qcLabel = qcOnly ? qcOnly.toUpperCase() : "45G";
        outputs.push({ name: `${qcLabel}质差小区详情多维透视表_${stamp}.xlsx`, buffer: await workbookToBuffer(qcWb) });
        // 中间产物：4G/5G 质差明细汇总 CSV（原脚本 compute 阶段落盘的原始明细）
        if (qcData.raw_4g) pushCSV(`质差小区详情_4G_福建汇总_已处理_${stamp}.csv`, qcData.raw_4g);
        if (qcData.raw_5g) pushCSV(`质差小区详情_5G_福建汇总_已处理_${stamp}.csv`, qcData.raw_5g);
        log(`【完成】${qcLabel}质差小区比例表格已生成`);
        progress(50, "qc");
      });
    }

    // ---------- 4G ----------
    if (want["4g"]) {
      await safeTask("4g_base", "4G PM&MR", async () => {
        progress(52, "4g");
        const pmRaw = await mergePM(scan["4g_pm"], "4G", USECOLS_4G_PM, log, (d, t) => progress(52 + 8 * d / Math.max(t, 1), "4g"));
        // 工参缺失时降级为空表：地市/厂家会留空，但主表仍能产出
        let param;
        if (scan["4g_param"].length) param = await loadParam(scan["4g_param"], log);
        else { log("  ⚠ 未找到4G工参，地市/厂家列可能为空（主表仍生成）"); param = { cols: ["物理小区唯一标识"], rows: [] }; }
        const pm = attachParam(pmRaw, param, "4G");
        // 内存优化：明细 CSV 必须在 build4GSheet 之前导出——build 会原地归一化数值列，
        // 提前导出保证 CSV 内容与旧版（深拷贝）逐字节一致；超大明细由 pushDetailCSV 保护。
        pushDetailCSV(`PM全网小区级指标表-4G_福建汇总_已处理_${stamp}.csv`, pm);
        // MR 处理独立容错：缺失或字段不匹配都降级为 null，绝不拖垮 4G 主表
        // 统一走流式版本：分块解码 + 逐行处理，避免超大 MR（如 659MB/58万行）一次性解码 OOM。
        if (scan["4g_mr"].length) {
          try { mr4 = await process4gMRStream(scan["4g_mr"], log, !isLite); log("  4G-MR数据处理完成（流式）"); }
          catch (e) { mr4 = null; log(`  ⚠ 4G-MR处理失败（${e && e.message ? e.message : e}），干扰列留空，主表仍生成`); }
        } else { log("  ⚠ 未找到4G-MR，干扰相关列将为空（主表仍生成）"); mr4 = null; }
        // MR 明细 CSV：流式产出的是 detailBuffer（已编码的完整明细 CSV），直接落为一个产物；
        // 非流式（旧路径/测试 mock）仍从 mr4.detail 走 pushDetailCSV，保持兼容。
        if (mr4 && mr4.detailBuffer) {
          if (!isLite) outputs.push({ name: `MR全网小区级指标表-4G_福建汇总_已处理_${stamp}.csv`, buffer: mr4.detailBuffer });
        } else if (mr4) pushDetailCSV(`MR全网小区级指标表-4G_福建汇总_已处理_${stamp}.csv`, mr4.detail || mr4);
        const sheets = [["分地市统计", ["地市"]], ["分地市厂家统计", ["地市", "厂家"]], ["分厂家统计", ["厂家"]]].map(
          ([name, keys]) => ({ name, table: build4GSheet(pm, mr4, keys, name,
            mergeIntoMain ? qcData : null, mergeIntoMain ? bizMetrics : null, mergeIntoMain ? bizFull : null) }));
        const wb = buildPivotWorkbook("4G", sheets, `4G_${stamp}.xlsx`);
        outputs.push({ name: `4G周报指标多维汇聚表_${stamp}.xlsx`, buffer: await workbookToBuffer(wb) });
        log("【完成】4G 基础主表已生成");
        progress(70, "4g");
      });
    } else if (advanced && advanced["4g"] !== false && !has4gPM) {
      skipReasons.push("4G（未找到4G-PM原始数据）");
    }

    // ---------- 5G ----------
    if (want["5g"]) {
      await safeTask("5g_base", "5G PM&MR", async () => {
        progress(72, "5g");
        const pmRaw = await mergePM(scan["5g_pm"], "5G", USECOLS_5G_PM, log, (d, t) => progress(72 + 8 * d / Math.max(t, 1), "5g"));
        let param;
        if (scan["5g_param"].length) param = await loadParam(scan["5g_param"], log);
        else { log("  ⚠ 未找到5G工参，地市/厂家列可能为空（主表仍生成）"); param = { cols: ["物理小区唯一标识"], rows: [] }; }
        const pm = attachParam(pmRaw, param, "5G");
        // 同 4G：明细 CSV 在 build 前导出，保证内容一致；超大明细受保护跳过。
        pushDetailCSV(`PM全网小区级指标表-5G_福建汇总_已处理_${stamp}.csv`, pm);
        // MR 处理独立容错：缺失或字段不匹配都降级为 null，绝不拖垮 5G 主表
        // 统一走流式版本，避免超大 MR 文件一次性解码 OOM。
        if (scan["5g_mr"].length) {
          try { mr5 = await process5gMRStream(scan["5g_mr"], log, !isLite); log("  5G-MR数据处理完成（流式）"); }
          catch (e) { mr5 = null; log(`  ⚠ 5G-MR处理失败（${e && e.message ? e.message : e}），干扰列留空，主表仍生成`); }
        } else { log("  ⚠ 未找到5G-MR，干扰相关列将为空（主表仍生成）"); mr5 = null; }
        // MR 明细 CSV：流式 detailBuffer 直接落产物；兼容旧路径 mr5.detail。
        if (mr5 && mr5.detailBuffer) {
          if (!isLite) outputs.push({ name: `MR全网小区级指标表-5G_福建汇总_已处理_${stamp}.csv`, buffer: mr5.detailBuffer });
        } else if (mr5) pushDetailCSV(`MR全网小区级指标表-5G_福建汇总_已处理_${stamp}.csv`, mr5.detail || mr5);
        const sheets = [["分地市统计", ["地市"]], ["分地市厂家统计", ["地市", "厂家"]], ["分厂家统计", ["厂家"]]].map(
          ([name, keys]) => ({ name, table: build5GSheet(pm, mr5, keys, name,
            mergeIntoMain ? qcData : null, mergeIntoMain ? bizMetrics : null, mergeIntoMain ? bizFull : null) }));
        const wb = buildPivotWorkbook("5G", sheets, `5G_${stamp}.xlsx`);
        outputs.push({ name: `5G周报指标多维汇聚表_${stamp}.xlsx`, buffer: await workbookToBuffer(wb) });
        log("【完成】5G 基础主表已生成");
        progress(92, "5g");
      });
    } else if (advanced && advanced["5g"] !== false && !has5gPM) {
      skipReasons.push("5G（未找到5G-PM原始数据）");
    }

    // 无论中间任务是否失败，都走正常收尾（对齐原脚本 "全部完成" + 摘要）
    progress(100, "done");
    if (failedTasks.length) {
      log(`【摘要】${failedTasks.length} 个模块执行失败：${failedTasks.join("、")}（其余模块已正常产出）`);
      skipReasons.push(...failedTasks.map(n => `${n}（执行出错，详见上方日志）`));
    }
    if (skipReasons.length) {
      log(`【摘要】未产出/降级的模块：${skipReasons.join("；")}`);
    }
    if (outputs.length) {
      log(`🎉 全部完成，共生成 ${outputs.length} 个文件`);
      emit("result", outputs);
      emit("done", { count: outputs.length, stamp, failed: failedTasks, skipped: skipReasons });
    } else {
      // 连一个结果都没有，才视为整体失败
      const msg = failedTasks.length
        ? `所有模块均未产出结果：${failedTasks.join("、")}。请检查数据文件字段是否完整。`
        : "未识别到可处理模块，请检查导入的文件。";
      log(`❌ ${msg}`);
      emit("error", { message: msg });
    }
  } catch (e) {
    // 顶层兜底（如扫描阶段异常），仍尽量把已产出的结果交付
    const msg = e && e.message ? e.message : String(e);
    log(`❌ 错误：${msg}`);
    if (outputs.length) {
      emit("result", outputs);
      emit("done", { count: outputs.length, stamp, failed: failedTasks, skipped: skipReasons });
    } else {
      emit("error", { message: msg });
    }
  }
}
