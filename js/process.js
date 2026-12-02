/* ============================================================
 * process.js —— 业务处理模块（1:1 移植三份脚本的核心算法）
 * 函数命名与原 Python 对应，便于核对
 * ============================================================ */

/** 从文件列表中按业务键分类 */
function scanFiles(files) {
  const scan = {};
  for (const k of Object.keys(FILE_PATTERNS)) scan[k] = [];
  for (const f of files) {
    const name = f.webkitRelativePath ? f.webkitRelativePath.split("/").pop() : f.name;
    for (const k of Object.keys(FILE_PATTERNS)) {
      if (FILE_PATTERNS[k](name)) { scan[k].push(f); break; }
    }
  }
  return scan;
}

/** 加载工参（4G/5G 通用） */
async function loadParam(scanFilesArr, log) {
  if (!scanFilesArr.length) throw new Error("未找到工参文件");
  const f = scanFilesArr[0];
  if (log) log(`  读取工参：${f.name}`);
  const t = await readDataFile(f, USECOLS_PARAM, log);
  const dedup = dropDupKeepLast(t, ["物理小区唯一标识"]);
  return dedup;
}

/** 工参关联到 PM 数据，生成 地市_工参/厂家_工参/频段类型_工参 等辅助列 */
function attachParam(pm, param, netType) {
  const fmap = netType === "4G" ? FREQ_TYPE_4G : FREQ_TYPE_5G;
  // 按 网元编号=物理小区唯一标识 关联工参（left join）
  const idx = new Map();
  for (const r of param.rows) idx.set(String(r["物理小区唯一标识"] ?? "").trim(), r);
  const outCols = pm.cols.slice();
  for (const c of ["地市_工参", "承建方_工参", "厂家_工参", "频段_工参"]) if (!outCols.includes(c)) outCols.push(c);
  if (!outCols.includes("频段类型_工参")) outCols.push("频段类型_工参");
  // 内存优化：pmRaw 在 attachParam 之后不再被引用，直接原地写入工参列，
  // 省掉一份 map(Object.assign) 的整表深拷贝（百万行时这是纯浪费，结果完全一致）。
  for (const r of pm.rows) {
    const p = idx.get(String(r["网元编号"] ?? "").trim());
    r["地市_工参"] = p ? p["地市id"] : "";
    r["承建方_工参"] = p ? p["承建运营商名称"] : "";
    r["厂家_工参"] = p ? p["厂家"] : "";
    r["频段_工参"] = p ? p["频段"] : "";
    const freq = String(r["频段_工参"] ?? "").trim();
    r["频段类型_工参"] = fmap[freq] || "";
  }
  return { cols: outCols, rows: pm.rows };
}

/** PM 数据读取 + 合并（带 usecols 裁剪） */
async function mergePM(files, netType, usecols, log, progress) {
  let done = 0;
  const tables = [];
  for (const f of files) {
    if (progress) progress(done, files.length);
    log(`  读取PM原始数据：${done + 1}/${files.length}-${f.name}`);
    const t = await readDataFile(f, usecols, log);
    tables.push(t);
    done++;
  }
  if (progress) progress(done, files.length);
  const merged = concatTables(tables);
  log(`  ${netType}-PM数据已在内存中合并完成，共 ${merged.rows.length} 行`);
  return merged;
}

/* ---------------- MR 干扰处理 ---------------- */
/** 4G MR：模3干扰率，阈值 35%，只统计 cuuser */
async function process4gMR(files, log, keepDetail = true) {
  const tables = [];
  let i = 0;
  for (const f of files) { log(`  读取MR原始数据：${++i}/${files.length}-${f.name}`); tables.push(await readDataFile(f, null, log)); }
  const df = concatTables(tables);
  log(`  4G-MR 数据读取完成：${df.rows.length} 行 × ${df.cols.length} 列`);
  if (!df.cols.length || !df.rows.length) {
    log(`  ⚠ 4G-MR 文件解析为空表（0行/0列），可能是编码不支持、文件损坏或 CSV 内容为空`);
  }
  const required = ["模三干扰采样点数-MDT", "模三干扰采样点数-非MDT", "总采样点", "地市id(EG:12001)", "厂家"];
  // 容错匹配表头：容忍空格/全角/模三↔模3/MOD3/词序/单位括号等差异。
  // 关键：字段匹配失败不再中断整个 MR 模块——原脚本是硬性 raise，但网页版即使缺列也要
  // 导出「MR全网小区级指标表-4G_福建汇总_已处理.csv」明细（对齐原脚本 df.to_csv 产物），
  // 只是干扰率相关列留空。否则用户拿不到 MR 汇总文件（历史 bug）。
  const C4 = {};
  const missing = [];
  for (const c of required) {
    const real = findCol(df.cols, c);
    if (real === null) { missing.push(c); continue; }
    C4[c] = real;
    if (real !== c) log(`    字段容错：「${c}」→ 实际列「${real}」`);
  }
  // 用户类型列：优先按列名匹配，其次按单元格值匹配（真实表常叫"用户类型"，值为 cuuser/ctuser）
  let cuCol = df.cols.find(c => /cuuser|ctuser|用户类型/i.test(c));
  if (!cuCol) {
    for (const c of df.cols) {
      if (df.rows.some(r => /^(cu|ct)user$/i.test(String(r[c] ?? "").trim()))) { cuCol = c; break; }
    }
  }

  if (missing.length) {
    log(`  ⚠ 4G-MR 缺少必要字段：${missing.join("、")}，干扰率列留空；仍导出原始明细 CSV`);
    log(`     实际表头：${df.cols.slice(0, 30).join(" | ")}`);
  }
  if (missing.length || !cuCol) {
    // 降级：极简版不保留明细；快速/全量版挂上原始明细，保证 MR 汇总 CSV 照常产出。
    const grouped = { cols: ["地市", "厂家", "干扰小区数", "考核小区数"], rows: [] };
    if (keepDetail) grouped.detail = { cols: df.cols, rows: df.rows };
    return grouped;
  }

  for (const r of df.rows) {
    const num = num0(r[C4["模三干扰采样点数-MDT"]]) + num0(r[C4["模三干扰采样点数-非MDT"]]);
    const den = num0(r[C4["总采样点"]]);
    const pct = den !== 0 ? num / den * 100 : 0;
    r["4G-MDO3干扰率_统计"] = pct.toFixed(2) + "%";
    r["是否4G-MDO3干扰_统计"] = Math.round(pct * 100) / 100 > 35 ? "是" : "否";
  }
  const cu = df.rows.filter(r => String(r[cuCol] ?? "").trim() === "cuuser").map(r => {
    const o = Object.assign({}, r);
    const v = String(o[C4["厂家"]] ?? "").trim();
    o["厂家"] = VENDOR_MAP_4G[v] || v || "";
    o["地市"] = cityMap(o[C4["地市id(EG:12001)"]]);
    return o;
  });
  const grouped = groupAgg(cu, ["地市", "厂家"], {
    "干扰小区数": ["是否4G-MDO3干扰_统计", "countyes"],
    "考核小区数": ["4G-MDO3干扰率_统计", "count"]
  });
  log(`  4G-MR聚合主表完成，共${grouped.rows.length}个组合`);
  // 保留完整小区级明细，供「MR全网小区级指标表-4G_福建汇总_已处理.csv」导出，对齐原脚本 df.to_csv。
  // df 本就在内存中（concatTables 结果），此处只补上统计列到 cols 并挂到聚合表上，不额外复制数据行。
  // 极简版传 keepDetail=false，避免为不需要的中间 CSV 长时间持有明细。
  if (keepDetail) {
    const dCols = df.cols.concat(["4G-MDO3干扰率_统计", "是否4G-MDO3干扰_统计"].filter(c => !df.cols.includes(c)));
    grouped.detail = { cols: dCols, rows: df.rows };
  }
  return grouped;
}

/** 5G MR：模30干扰率，阈值 10%，只统计 CU 用户 */
async function process5gMR(files, log, keepDetail = true) {
  const tables = [];
  let i = 0;
  for (const f of files) { log(`  读取MR原始数据：${++i}/${files.length}-${f.name}`); tables.push(await readDataFile(f, null, log)); }
  const df = concatTables(tables);
  log(`  5G-MR 数据读取完成：${df.rows.length} 行 × ${df.cols.length} 列`);
  if (!df.cols.length || !df.rows.length) {
    log(`  ⚠ 5G-MR 文件解析为空表（0行/0列），可能是编码不支持、文件损坏或 CSV 内容为空`);
  }
  const required = ["MRO-MOD30干扰采样点数", "rsrp_n_mro总采样点", "用户类型ctcu", "地市", "厂家"];
  // 与 4G 一致：字段匹配失败不中断，仍导出 MR 明细 CSV（干扰率列留空）。
  const C5 = {};
  const missing = [];
  for (const c of required) {
    const real = findCol(df.cols, c);
    if (real === null) { missing.push(c); continue; }
    C5[c] = real;
    if (real !== c) log(`    字段容错：「${c}」→ 实际列「${real}」`);
  }
  if (missing.length) {
    log(`  ⚠ 5G-MR 缺少必要字段：${missing.join("、")}，干扰率列留空；仍导出原始明细 CSV`);
    log(`     实际表头：${df.cols.slice(0, 30).join(" | ")}`);
  }
  if (missing.length) {
    const grouped = { cols: ["地市", "厂家", "干扰小区数", "考核小区数"], rows: [] };
    if (keepDetail) grouped.detail = { cols: df.cols, rows: df.rows };
    return grouped;
  }

  for (const r of df.rows) {
    const num = num0(r[C5["MRO-MOD30干扰采样点数"]]), den = num0(r[C5["rsrp_n_mro总采样点"]]);
    const pct = den !== 0 ? num / den * 100 : 0;
    r["5G-MDO30干扰率_统计"] = pct.toFixed(2) + "%";
    r["是否5G-MDO30干扰_统计"] = Math.round(pct * 100) / 100 > 10 ? "是" : "否";
  }
  const cu = df.rows.filter(r => String(r[C5["用户类型ctcu"]] ?? "").trim() === "CU").map(r => {
    const o = Object.assign({}, r);
    const v = String(o[C5["厂家"]] ?? "").trim();
    o["厂家"] = VENDOR_MAP_5G[v] || v || "";
    o["地市"] = cityMap(o[C5["地市"]]);
    return o;
  });
  const grouped = groupAgg(cu, ["地市", "厂家"], {
    "干扰小区数": ["是否5G-MDO30干扰_统计", "countyes"],
    "考核小区数": ["5G-MDO30干扰率_统计", "count"]
  });
  log(`  5G-MR聚合主表完成，共${grouped.rows.length}个组合`);
  // 保留完整小区级明细，供「MR全网小区级指标表-5G_福建汇总_已处理.csv」导出，对齐原脚本 df.to_csv。
  // 极简版不需要该中间 CSV，传 keepDetail=false 避免长时间持有明细造成内存压力。
  if (keepDetail) {
    const dCols = df.cols.concat(["5G-MDO30干扰率_统计", "是否5G-MDO30干扰_统计"].filter(c => !df.cols.includes(c)));
    grouped.detail = { cols: dCols, rows: df.rows };
  }
  return grouped;
}

/* ---------------- 超大 MR 文件流式处理（避免 659MB 一次性解码 OOM） ---------------- */
/**
 * 把 ZIP/CSV 文件里所有 CSV 的字节流依次取出。
 * 与 readDataFile 不同：不把整个文件解码成字符串，只给回每个 CSV 的 ArrayBuffer 供流式解析。
 * @returns ArrayBuffer[]（按文件名排序）
 */
async function mrCSVBuffers(files, log) {
  const out = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    log(`  读取MR原始数据：${i + 1}/${files.length}-${f.name}`);
    if (/\.zip$/i.test(f.name)) {
      const zip = await JSZip.loadAsync(f);
      const entries = Object.values(zip.files).filter(e => !e.dir && /\.csv$/i.test(e.name)).sort((a, b) => a.name.localeCompare(b.name));
      for (const ent of entries) out.push(await ent.async("arraybuffer"));
    } else {
      out.push(await f.arrayBuffer());
    }
  }
  return out;
}

/**
 * 遍历 MR 文件内所有 CSV，**边解压边解析**，逐行回调（不把解压结果整块放进内存）。
 * 这是 4G+5G 同时跑的关键优化：原先一份 MR 解压后 629MB 会全程驻留，
 * 两份叠加直接顶爆 Worker；现在内存只跟"解压窗口"有关（几 MB 级），与文件大小无关。
 * 浏览器不支持 DecompressionStream 时自动回退到 JSZip 整块解压，结果完全一致。
 * @param files MR 文件数组（zip 或裸 csv）
 * @param log 日志回调
 * @param onHeader (cols, rawLine) => void
 * @param onRow (fields, rawLine) => void
 */
async function forEachMRCSV(files, log, onHeader, onRow) {
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    log(`  读取MR原始数据：${i + 1}/${files.length}-${f.name}`);
    const isZip = /\.zip$/i.test(f.name);
    let streamed = false;
    if (isZip && supportsZipStream()) {
      let entries = null;
      try {
        entries = await listZipCSVEntries(f);
      } catch (e) {
        log(`  ⚠ 流式解压不可用（${e.message}），改用兼容模式`);
      }
      if (entries && entries.length) {
        for (const ent of entries) {
          // 每个 CSV 各自独立解析（表头由 onHeader 内部"只取首个"兜住）
          await streamCSVFromChunks(zipEntryChunks(f, ent), onHeader, onRow);
        }
        streamed = true;
      } else if (entries) {
        log("  ⚠ ZIP 内未找到 CSV 文件");
      }
    }
    if (streamed) continue;
    // 回退路径：整块解压（内存占用高，仅用于老浏览器或异常 ZIP）
    const bufs = isZip ? await mrCSVBuffers([f], () => {}) : [await f.arrayBuffer()];
    for (const ab of bufs) streamCSVBuffer(ab, onHeader, onRow);
    bufs.length = 0;
  }
}

/**
 * 流式生成明细 CSV 的 ArrayBuffer：把 outChunks（UTF-8 字节块）合并为单个 ArrayBuffer。
 * 注意：本函数会产生"块数组 + 合并结果"双份内存（约 2 倍文件体积）。
 * 大文件请改用 createCSVBlobSink —— 4G+5G 同时跑时正是这里把 Worker 内存顶爆的。
 */
function mergeCSVChunks(outChunks) {
  let total = 0;
  for (const b of outChunks) total += b.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of outChunks) { out.set(b, off); off += b.length; }
  return out.buffer;
}

/**
 * CSV 字节流 → Blob 的增量收集器（内存友好）。
 * 每累积约 flushBytes 就调用一次 new Blob(parts) 落成 Blob 片段并清空临时数组：
 * Blob 数据由浏览器托管（大块会溢写到磁盘），不占 JS 堆，因此不会像
 * mergeCSVChunks 那样出现"块数组 + 合并 buffer"双份共存。
 * 最终 finish() 返回的复合 Blob 可直接 URL.createObjectURL 下载，主线程也无需再复制。
 * @param {number} [flushBytes=24MB] 触发落盘的字节阈值
 */
function createCSVBlobSink(flushBytes) {
  const LIMIT = flushBytes || 24 * 1024 * 1024;
  const enc = new TextEncoder();
  const parts = [];        // 已落盘的 Blob 片段
  let pending = [];        // 尚未落盘的 Uint8Array 小块
  let pendingBytes = 0;
  let total = 0;
  const flush = () => {
    if (!pending.length) return;
    parts.push(new Blob(pending));
    pending = [];
    pendingBytes = 0;
  };
  return {
    /** 追加一行（或一段）文本 */
    push(str) {
      const b = enc.encode(str);
      pending.push(b);
      pendingBytes += b.length;
      total += b.length;
      if (pendingBytes >= LIMIT) flush();
    },
    /** 生成最终 Blob（CSV MIME + BOM 已由调用方写入首行） */
    finish() {
      flush();
      return new Blob(parts, { type: "text/csv;charset=utf-8" });
    },
    get size() { return total; },
  };
}

/**
 * 4G-MR 流式处理：对齐 process4gMR 的结果（聚合表 + 明细 CSV），但不落地对象数组。
 * 明细 CSV = 每行原始文本 + 追加「4G-MDO3干扰率_统计,是否4G-MDO3干扰_统计」两列，
 * 与原脚本 df.to_csv(完整明细+统计列) 语义一致；逐行透传原始文本，避免重新转义 173 列。
 * @param files MR 文件数组
 * @param log 日志回调
 * @param keepDetail 是否生成明细 CSV（极简版 false）
 */
async function process4gMRStream(files, log, keepDetail) {
  // 明细用 Blob 增量落盘：数据由浏览器托管（大块溢写磁盘），不进 JS 堆。
  // 这样 4G 明细（约 635MB）跑完留在内存里的只是 Blob 句柄，再跑 5G 不会叠加峰值。
  const sink = keepDetail ? createCSVBlobSink() : null;
  const agg = new Map(); // "地市|厂家" -> {q:干扰小区数, t:考核小区数}
  const required = ["模三干扰采样点数-MDT", "模三干扰采样点数-非MDT", "总采样点", "地市id(EG:12001)", "厂家"];
  const statCols = ["4G-MDO3干扰率_统计", "是否4G-MDO3干扰_统计"];
  let cols = null, C = {}, missing = [], cuIdx = -1, rowCount = 0;
  const esc = v => { const s = v === null || v === undefined ? "" : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

  const onHeader = (header) => {
    if (cols) return; // ZIP 内多 CSV 共用首个文件的列定义
    cols = header;
    // 流式行是字段数组，必须存列索引（findColIdx），不能用列名取值。
    for (const c of required) { const idx = findColIdx(cols, c); if (idx < 0) missing.push(c); else C[c] = idx; }
    // 用户类型列：优先精确匹配列名 cuuser/ctuser（真实表的列名），其次用户类型。
    // 不要匹配「运营商CU/CT」——那列值是 CT/CU，不是 cuuser，会导致聚合为 0。
    cuIdx = cols.findIndex(c => /^cuuser\s*\/\s*ctuser$/i.test(String(c).trim()));
    if (cuIdx < 0) cuIdx = cols.findIndex(c => /cuuser|ctuser|用户类型/i.test(c));
    if (missing.length) log(`  ⚠ 4G-MR 缺少必要字段：${missing.join("、")}，干扰率列留空；仍导出原始明细 CSV`);
    if (sink) sink.push("\ufeff" + header.join(",") + "," + statCols.join(",") + "\r\n");
  };
  const onRow = (fields, rawLine) => {
    rowCount++;
    let rate = "", yesno = "", isYes = false;
    if (!missing.length) {
      const num = num0(fields[C["模三干扰采样点数-MDT"]]) + num0(fields[C["模三干扰采样点数-非MDT"]]);
      const den = num0(fields[C["总采样点"]]);
      const pct = den !== 0 ? num / den * 100 : 0;
      rate = pct.toFixed(2) + "%";
      isYes = (Math.round(pct * 100) / 100 > 35);
      yesno = isYes ? "是" : "否";
      const cuVal = cuIdx >= 0 ? String(fields[cuIdx] ?? "").trim() : "";
      if (/^cuuser$/i.test(cuVal)) {
        const city = cityMap(fields[C["地市id(EG:12001)"]]);
        const vendor = VENDOR_MAP_4G[String(fields[C["厂家"]] ?? "").trim()] || String(fields[C["厂家"]] ?? "").trim() || "";
        const k = city + "|" + vendor;
        let a = agg.get(k); if (!a) { a = { q: 0, t: 0 }; agg.set(k, a); }
        if (isYes) a.q++;
        a.t++;
      }
    }
    if (sink) sink.push(rawLine.replace(/\r?\n$/, "") + "," + esc(rate) + "," + esc(yesno) + "\r\n");
  };
  // 边解压边解析：内存只跟解压窗口有关，不再把 629MB 解压结果整块驻留。
  await forEachMRCSV(files, log, onHeader, onRow);
  log(`  4G-MR 数据读取完成：${rowCount} 行 × ${cols ? cols.length : 0} 列（流式）`);
  const rows = [];
  for (const [k, a] of agg) { const [city, vendor] = k.split("|"); rows.push({ 地市: city, 厂家: vendor, 干扰小区数: a.q, 考核小区数: a.t }); }
  log(`  4G-MR聚合主表完成，共${rows.length}个组合`);
  const grouped = { cols: ["地市", "厂家", "干扰小区数", "考核小区数"], rows };
  if (sink) grouped.detailBlob = sink.finish();
  return grouped;
}

/**
 * 5G-MR 流式处理：对齐 process5gMR，阈值 10%，只统计 CU 用户。
 */
async function process5gMRStream(files, log, keepDetail) {
  // 同 4G：明细走 Blob 增量落盘，避免与 4G 明细叠加占满 Worker 堆。
  const sink = keepDetail ? createCSVBlobSink() : null;
  const agg = new Map();
  const required = ["MRO-MOD30干扰采样点数", "rsrp_n_mro总采样点", "用户类型ctcu", "地市", "厂家"];
  const statCols = ["5G-MDO30干扰率_统计", "是否5G-MDO30干扰_统计"];
  let cols = null, C = {}, missing = [], rowCount = 0;
  const esc = v => { const s = v === null || v === undefined ? "" : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };

  const onHeader = (header) => {
    if (cols) return;
    cols = header;
    // 流式行是字段数组，必须存列索引（findColIdx）。
    for (const c of required) { const idx = findColIdx(cols, c); if (idx < 0) missing.push(c); else C[c] = idx; }
    if (missing.length) log(`  ⚠ 5G-MR 缺少必要字段：${missing.join("、")}，干扰率列留空；仍导出原始明细 CSV`);
    if (sink) sink.push("\ufeff" + header.join(",") + "," + statCols.join(",") + "\r\n");
  };
  const onRow = (fields, rawLine) => {
    rowCount++;
    let rate = "", yesno = "", isYes = false;
    if (!missing.length) {
      const num = num0(fields[C["MRO-MOD30干扰采样点数"]]), den = num0(fields[C["rsrp_n_mro总采样点"]]);
      const pct = den !== 0 ? num / den * 100 : 0;
      rate = pct.toFixed(2) + "%";
      isYes = (Math.round(pct * 100) / 100 > 10);
      yesno = isYes ? "是" : "否";
      if (String(fields[C["用户类型ctcu"]] ?? "").trim() === "CU") {
        const city = cityMap(fields[C["地市"]]);
        const vendor = VENDOR_MAP_5G[String(fields[C["厂家"]] ?? "").trim()] || String(fields[C["厂家"]] ?? "").trim() || "";
        const k = city + "|" + vendor;
        let a = agg.get(k); if (!a) { a = { q: 0, t: 0 }; agg.set(k, a); }
        if (isYes) a.q++;
        a.t++;
      }
    }
    if (sink) sink.push(rawLine.replace(/\r?\n$/, "") + "," + esc(rate) + "," + esc(yesno) + "\r\n");
  };
  await forEachMRCSV(files, log, onHeader, onRow); // 同 4G：流式解压 + 流式解析
  log(`  5G-MR 数据读取完成：${rowCount} 行 × ${cols ? cols.length : 0} 列（流式）`);
  const rows = [];
  for (const [k, a] of agg) { const [city, vendor] = k.split("|"); rows.push({ 地市: city, 厂家: vendor, 干扰小区数: a.q, 考核小区数: a.t }); }
  log(`  5G-MR聚合主表完成，共${rows.length}个组合`);
  const grouped = { cols: ["地市", "厂家", "干扰小区数", "考核小区数"], rows };
  if (sink) grouped.detailBlob = sink.finish();
  return grouped;
}

/* ---------------- 数据业务良好体验率 ---------------- */
const AGG_COLS = {
  "短视频业务质差次数": "sum", "短视频业务总次数": "sum",
  "微信支付业务质差次数": "sum", "微信支付业务总次数": "sum",
  "投诉用户常用业务质优次数": "sum", "投诉用户常用业务总次数": "sum"
};
/** 计算良好体验率（在原行上写入 4 个率字段） */
function dataBizAddRates(rows) {
  for (const r of rows) {
    const sd_q = num0(r["短视频业务质差次数"]), sd_t = num0(r["短视频业务总次数"]);
    const wx_q = num0(r["微信支付业务质差次数"]), wx_t = num0(r["微信支付业务总次数"]);
    const cp_t = num0(r["投诉用户常用业务总次数"]), cp_y = num0(r["投诉用户常用业务质优次数"]);
    r["短视频业务良好体验率"] = sd_t === 0 ? 0 : 1 - sd_q / sd_t;
    r["支付业务良好体验率"] = wx_t === 0 ? 0 : 1 - wx_q / wx_t;
    r["投诉用户常用业务良好体验率"] = cp_t === 0 ? 0 : cp_y / cp_t;
    const n = sd_q * .3 + wx_q * .3 + (cp_t - cp_y) * .4;
    const d = sd_t * .3 + wx_t * .3 + cp_t * .4;
    r["数据业务良好体验率"] = d === 0 ? 0 : 1 - n / d;
  }
  return rows;
}
function bizGroup(df, groupKeys) {
  // AGG_COLS 的值是 'sum' 字符串，需转成 groupAgg 期望的 [源列, 模式] 格式
  const spec = {};
  for (const col of Object.keys(AGG_COLS)) spec[col] = [col, "sum"];
  const t = groupAgg(df.rows, groupKeys, spec);
  dataBizAddRates(t.rows);
  return t;
}
function renameCity(t) {
  const i = t.cols.indexOf("城市");
  if (i >= 0) t.cols[i] = "地市";
  for (const r of t.rows) if ("城市" in r) { r["地市"] = r["城市"]; delete r["城市"]; }
  return t;
}
/** 数据业务：读取+合并 */
async function dataBizFindAndMerge(files, log) {
  const tables = [];
  for (const f of files) { log(`【开始处理】数据业务，读取：${f.name}`); tables.push(await readDataFile(f, null, log)); }
  const merged = concatTables(tables);
  log(`  数据业务文件已合并完成，总行数: ${merged.rows.length}`);
  return merged;
}
/** 数据业务：生成所有透视表 + 4G/5G 汇总指标 */
function dataBizMakePivots(df) {
  const pivots = {}, bizMetricsForMain = {};
  // p1 分地市 + 合计 + 排名
  const p1 = renameCity(bizGroup(df, ["城市"]));
  sortByOrder(p1, "地市", DATA_CITY_ORDER);
  const ranked = p1.rows.map((r, i) => ({ r, rate: r["数据业务良好体验率"] }));
  ranked.sort((a, b) => b.rate - a.rate);
  const rankMap = new Map();
  ranked.forEach((x, i) => { if (!rankMap.has(x.r.rate)) rankMap.set(x.r.rate, i + 1); });
  p1.rows.forEach(r => { r["排名"] = rankMap.get(r["数据业务良好体验率"]); });
  const sumRow = {};
  for (const c of Object.keys(AGG_COLS)) sumRow[c] = p1.rows.reduce((s, r) => s + num0(r[c]), 0);
  dataBizAddRates([sumRow]);
  sumRow["地市"] = "合计"; sumRow["排名"] = "";
  p1.rows.push(sumRow);
  if (!p1.cols.includes("排名")) p1.cols.push("排名");
  pivots["分地市"] = p1;

  const p2 = renameCity(bizGroup(df, ["城市", "厂家"]));
  sortByOrder(sortByOrder(p2, "地市", DATA_CITY_ORDER), "厂家", DATA_VENDOR_ORDER);
  pivots["分地市厂家"] = p2;

  const p3 = renameCity(bizGroup(df, ["城市", "厂家", "网络制式45G标识"]));
  sortByOrder(sortByOrder(sortByOrder(p3, "地市", DATA_CITY_ORDER), "厂家", DATA_VENDOR_ORDER), "网络制式45G标识", DATA_NETWORK_ORDER);
  pivots["分地市厂家制式"] = p3;

  const p4 = bizGroup(df, ["厂家"]);
  sortByOrder(p4, "厂家", DATA_VENDOR_ORDER);
  pivots["分厂家"] = p4;

  // 按 4G/5G 拆分，生成分地市/分地市厂家/分厂家 的完整指标与仅体验率
  for (const net of ["4G", "5G"]) {
    const dfNet = { cols: df.cols, rows: df.rows.filter(r => String(r["网络制式45G标识"] ?? "").trim() === net) };
    if (!dfNet.rows.length) continue;
    for (const [label, keys] of [["分地市", ["城市"]], ["分地市厂家", ["城市", "厂家"]], ["分厂家", ["厂家"]]]) {
      // full
      const g = bizGroup(dfNet, keys);
      const newCols = [];
      for (const c of g.cols) if (!keys.includes(c)) newCols.push(c);
      renameCity(g);
      for (const r of g.rows) for (const c of newCols) {
        const nc = net + "_" + c; r[nc] = r[c]; delete r[c];
      }
      const gCols = keys.map(k => k === "城市" ? "地市" : k).concat(newCols.map(c => net + "_" + c));
      const sortKeys = keys.filter(k => k !== "城市").map(k => k === "城市" ? "地市" : k);
      for (const sk of sortKeys.reverse()) sortByOrder(g, sk, sk === "地市" ? DATA_CITY_ORDER : sk === "厂家" ? DATA_VENDOR_ORDER : DATA_NETWORK_ORDER);
      if (keys.length === 1 && keys[0] === "城市") {
        const sum = { "地市": "合计" };
        for (const c of g.cols) if (c.endsWith("_业务总次数") || c.endsWith("_质优次数") || c.endsWith("_质差次数")) sum[c] = g.rows.reduce((s, r) => s + num0(r[c]), 0);
        const temp = {};
        for (const c of Object.keys(AGG_COLS)) {
          const src = net + "_" + c; temp[c] = sum[src] ?? 0;
        }
        dataBizAddRates([temp]);
        for (const [k, v] of Object.entries(temp)) sum[net + "_" + k] = v;
        g.rows.push(sum);
      }
      g.cols = gCols;
      pivots[net + label] = g;
      // rate only
      const ro = bizGroup(dfNet, keys);
      const rateCols = keys.concat(["数据业务良好体验率"]);
      renameCity(ro);
      const roCols = keys.map(k => k === "城市" ? "地市" : k).concat([net + "数据业务良好体验率"]);
      for (const r of ro.rows) { r[net + "数据业务良好体验率"] = r["数据业务良好体验率"]; delete r["数据业务良好体验率"]; }
      if (keys.length === 1 && keys[0] === "城市") {
        const sum = {};
        for (const c of Object.keys(AGG_COLS)) sum[c] = dfNet.rows.reduce((s, r) => s + num0(r[c]), 0);
        dataBizAddRates([sum]);
        ro.rows.push({ "地市": "合计", [net + "数据业务良好体验率"]: sum["数据业务良好体验率"] });
      }
      ro.cols = roCols;
      bizMetricsForMain[net + label] = ro;
    }
  }
  return { pivots, bizMetrics: bizMetricsForMain };
}

/* ---------------- 质差小区比例 ---------------- */
/** 计算质差（4G/5G 各三个维度） */
async function computeQC(scan, log, progress, only) {
  const result = { "4g": {}, "5g": {}, raw_4g: null, raw_5g: null };
  const defs = [
    ["5g", "5g_qc", "是都质差小区", "5G", VENDOR_MAP_5G, [["地市", ["CITY_NAME"]], ["地市+厂家", ["CITY_NAME", "厂家"]], ["厂家", ["厂家"]]]],
    ["4g", "4g_qc", "是否质差小区", "4G", VENDOR_MAP_4G, [["地市", ["CITY_NAME"]], ["地市+厂家", ["CITY_NAME", "厂家"]], ["厂家", ["厂家"]]]]
  ];
  for (const [net, key, qcCol, netLabel, vmap, dims] of defs) {
    // 单边模式：跳过另一制式，避免强制要求两边文件都在
    if (only && net !== only) continue;
    const files = scan[key];
    if (!files.length) throw new Error(`未找到${netLabel}质差文件`);
    log(`  找到${netLabel}质差文件${files.length}个，开始合并...`);
    const tables = [];
    for (const f of files) tables.push(await readDataFile(f, null, log));
    const df = concatTables(tables);
    if (net === "5g") result.raw_5g = df; else result.raw_4g = df;
    for (const r of df.rows) r["_is_qc"] = String(r[qcCol] ?? "").trim() === "是" ? 1 : 0;
    if (progress) progress(net, 0);
    for (const [dim, cols] of dims) {
      const g = groupAgg(df.rows, cols, {
        "质差小区数": ["_is_qc", "sum"],
        "小区总数": ["_is_qc", "count"]
      });
      const ratioCol = `${netLabel}数据业务质差小区比例`;
      for (const r of g.rows) r[ratioCol] = safeDivPct(r["质差小区数"], r["小区总数"]);
      if (g.cols.includes("厂家")) mapCol(g, "厂家", vmap);
      if (!g.cols.includes(ratioCol)) g.cols.push(ratioCol);
      result[net][dim] = g;
    }
    if (progress) progress(net, 1);
  }
  return result;
}

/* ============================================================
 * 4G / 5G 多维透视表 —— build_sheet 算法
 * 完全按原脚本的 merge + 合计 + 达标值 + 排序逻辑移植
 * ============================================================ */
function safe_div(a, b) { return safeDivFloat(a, b); }

/** 生成 4G 单张 sheet 的数据（行对象数组 + 列顺序），customName 决定文件名 */
function build4GSheet(pm, mrAgg, groupKeys, sheetType, qcData, bizMetrics, bizFull) {
  // 内存优化：不再深拷贝整表（百万行拷贝一次就是数百 MB）。
  // 下面三处对行的写入都从"未被修改的源列"读取、且幂等——同一份 pm 被 3 个 sheet 复用，
  // 第 2/3 次重算结果与第 1 次完全相同，故原地修改安全且结果字节一致（已由回归测试验证）。
  // 地市/厂家映射
  for (const r of pm.rows) {
    r["地市"] = cityMap(r["地市_工参"]);
    const rawV = String(r["厂家_工参"] ?? "").trim();
    r["厂家"] = VENDOR_MAP_PM[rawV] || rawV || "";
  }
  const numeric = ["ENB间S1切换出成功次数(次)", "ENB间X2切换出成功次数(次)", "ENB内切换出成功次数(次)",
    "ENB间S1切换出请求次数(次)", "ENB间X2切换出请求次数(次)", "ENB内切换出请求次数(次)",
    "RRC连接重建请求次数(次)", "RRC建立成功次数(次)", "RRC连接重建成功次数(次)",
    "异频切换出成功次数(次)", "异频切换出请求次数(次)"].concat(Array.from({ length: 16 }, (_, i) => `CQI ${i}数量(个)`));
  for (const r of pm.rows) for (const c of numeric) r[c] = num0(r[c]);

  const dfMid = pm.rows.filter(r => r["频段类型_工参"] === "中频");
  const dfAll = pm.rows;

  // 主聚合（中频）
  const mainMid = groupAgg(dfMid, groupKeys, {
    "S1成功": ["ENB间S1切换出成功次数(次)", "sum"], "X2成功": ["ENB间X2切换出成功次数(次)", "sum"],
    "ENB内成功": ["ENB内切换出成功次数(次)", "sum"], "S1请求": ["ENB间S1切换出请求次数(次)", "sum"],
    "X2请求": ["ENB间X2切换出请求次数(次)", "sum"], "ENB内请求": ["ENB内切换出请求次数(次)", "sum"]
  });
  for (const r of mainMid.rows) {
    r["4G中频-4ENB间S1切换出成功次数"] = r["S1成功"]; r["4G中频-ENB间X2切换出成功次数"] = r["X2成功"]; r["4G中频-ENB内切换出成功次数"] = r["ENB内成功"];
    r["4G中频-ENB间S1切换出请求次数"] = r["S1请求"]; r["4G中频-ENB间X2切换出请求次数"] = r["X2请求"]; r["4G中频-ENB内切换出请求次数"] = r["ENB内请求"];
    r["4G中频-系统内切换成功率"] = safe_div(r["S1成功"] + r["X2成功"] + r["ENB内成功"], r["S1请求"] + r["X2请求"] + r["ENB内请求"]);
  }
  // 主聚合（全量）
  const mainAll = groupAgg(dfAll, groupKeys, {
    "S1成功": ["ENB间S1切换出成功次数(次)", "sum"], "X2成功": ["ENB间X2切换出成功次数(次)", "sum"],
    "ENB内成功": ["ENB内切换出成功次数(次)", "sum"], "S1请求": ["ENB间S1切换出请求次数(次)", "sum"],
    "X2请求": ["ENB间X2切换出请求次数(次)", "sum"], "ENB内请求": ["ENB内切换出请求次数(次)", "sum"]
  });
  for (const r of mainAll.rows) {
    r["4G-4ENB间S1切换出成功次数"] = r["S1成功"]; r["4G-ENB间X2切换出成功次数"] = r["X2成功"]; r["4G-ENB内切换出成功次数"] = r["ENB内成功"];
    r["4G-ENB间S1切换出请求次数"] = r["S1请求"]; r["4G-ENB间X2切换出请求次数"] = r["X2请求"]; r["4G-ENB内切换出请求次数"] = r["ENB内请求"];
    r["4G-系统内切换成功率"] = safe_div(r["S1成功"] + r["X2成功"] + r["ENB内成功"], r["S1请求"] + r["X2请求"] + r["ENB内请求"]);
  }
  // CQI/RRC（中频）
  const cqiAggSpec = { "RRC重建请求": ["RRC连接重建请求次数(次)", "sum"], "RRC建立成功": ["RRC建立成功次数(次)", "sum"], "RRC重建成功": ["RRC连接重建成功次数(次)", "sum"] };
  for (let i = 0; i < 16; i++) cqiAggSpec[`CQI${i}`] = [`CQI ${i}数量(个)`, "sum"];
  const cqi = groupAgg(dfMid, groupKeys, cqiAggSpec);
  for (const r of cqi.rows) {
    let c7 = 0, ct = 0;
    for (let i = 0; i < 16; i++) { const v = r[`CQI${i}`]; ct += v; if (i >= 7) c7 += v; }
    r["4G中频-CQI大于等于7的次数"] = c7; r["4G中频-CQI总次数"] = ct; r["4G中频-CQI优良率"] = safe_div(c7, ct);
    r["4G中频-RRC连接重建请求次数"] = r["RRC重建请求"]; r["4G中频-RRC建立成功次数"] = r["RRC建立成功"]; r["4G中频-RRC连接重建成功次数"] = r["RRC重建成功"];
    r["4G中频-RRC连接重建比例"] = safe_div(r["RRC重建请求"], r["RRC建立成功"] + r["RRC重建成功"]);
  }
  // 异频（全量）
  const inter = groupAgg(dfAll, groupKeys, { "异频成功": ["异频切换出成功次数(次)", "sum"], "异频请求": ["异频切换出请求次数(次)", "sum"] });
  for (const r of inter.rows) {
    r["4G-异频切换出成功次数"] = r["异频成功"]; r["4G-异频切换出请求次数"] = r["异频请求"];
    r["4G中频-异频切换出成功率"] = safe_div(r["异频成功"], r["异频请求"]);
  }

  // 合并所有指标（按 groupKeys 对齐）
  const merged = mergeMany([mainMid, mainAll, cqi, inter], groupKeys);

  // MR 干扰合并
  if (mrAgg) {
    let mrRows = mrAgg.rows.map(r => Object.assign({}, r));
    for (const r of mrRows) { r["4G模3干扰小区数量"] = r["干扰小区数"]; r["4G模3干扰考核小区数量"] = r["考核小区数"]; }
    const keys = sheetType === "分地市统计" ? ["地市"] : sheetType === "分地市厂家统计" ? ["地市", "厂家"] : ["厂家"];
    const mrT = { cols: keys.concat(["4G模3干扰小区数量", "4G模3干扰考核小区数量"]), rows: mrRows.map(r => {
      const o = {}; for (const k of keys) o[k] = r[k]; o["4G模3干扰小区数量"] = num0(r["4G模3干扰小区数量"]); o["4G模3干扰考核小区数量"] = num0(r["4G模3干扰考核小区数量"]); return o; }) };
    if (keys.length === 1) {
      const g = groupAgg(mrT.rows, keys, { "4G模3干扰小区数量": ["4G模3干扰小区数量", "sum"], "4G模3干扰考核小区数量": ["4G模3干扰考核小区数量", "sum"] });
      mergeInto(merged, g, keys);
    } else mergeInto(merged, mrT, keys);
    for (const r of merged.rows) { r["4G模3干扰小区数量"] = toInt(r["4G模3干扰小区数量"]); r["4G模3干扰考核小区数量"] = toInt(r["4G模3干扰考核小区数量"]); r["4G模3干扰小区占比"] = safe_div(r["4G模3干扰小区数量"], r["4G模3干扰考核小区数量"]); }
  } else {
    for (const r of merged.rows) { r["4G模3干扰小区数量"] = 0; r["4G模3干扰考核小区数量"] = 0; r["4G模3干扰小区占比"] = 0; }
  }

  // 质差合并
  const qcDimMap = { "分地市统计": "地市", "分地市厂家统计": "地市+厂家", "分厂家统计": "厂家" };
  if (qcData && qcData["4g"] && qcData["4g"][qcDimMap[sheetType]]) {
    const qg = qcData["4g"][qcDimMap[sheetType]];
    const src = qg.rows.map(r => {
      const o = {};
      if (qg.cols.includes("CITY_NAME")) o["地市"] = r["CITY_NAME"];
      if (qg.cols.includes("厂家")) o["厂家"] = r["厂家"];
      o["4G数据业务质差小区数"] = r["质差小区数"];
      o["4G数据业务质差考核小区总数"] = r["小区总数"];
      o["4G数据业务质差小区比例"] = pctToFloat(r["4G数据业务质差小区比例"]);
      return o;
    });
    const keys = groupKeys;
    mergeInto(merged, { cols: keys.concat(["4G数据业务质差小区数", "4G数据业务质差考核小区总数", "4G数据业务质差小区比例"]), rows: src }, keys);
    for (const r of merged.rows) { r["4G数据业务质差小区数"] = toInt(r["4G数据业务质差小区数"]); r["4G数据业务质差考核小区总数"] = toInt(r["4G数据业务质差考核小区总数"]); r["4G数据业务质差小区比例"] = pctToFloat(r["4G数据业务质差小区比例"]); }
  }

  // 数据业务良好体验率（4G）
  const bizMap = { "分地市统计": "4G分地市", "分地市厂家统计": "4G分地市厂家", "分厂家统计": "4G分厂家" };
  if (bizMetrics && bizMetrics[bizMap[sheetType]]) {
    const bg = bizMetrics[bizMap[sheetType]];
    mergeInto(merged, bg, groupKeys, { [netRateName("4G")]: netRateName("4G") });
  } else for (const r of merged.rows) r["4G数据业务良好体验率"] = 0;
  // 数据业务明细列（biz_full）
  if (bizFull && bizFull[bizMap[sheetType]]) {
    const bf = bizFull[bizMap[sheetType]];
    const colMap = {};
    for (const nc of NEW_BIZ_COLS_4G) colMap["4G_" + nc.slice(3)] = nc;
    const srcRows = bf.rows.map(r => { const o = {}; for (const k of groupKeys) o[k] = r[k] ?? r["地市"] ?? ""; for (const [s, d] of Object.entries(colMap)) if (s in r) o[d] = r[s]; return o; });
    mergeInto(merged, { cols: groupKeys.concat(Object.values(colMap)), rows: srcRows }, groupKeys);
  }
  for (const r of merged.rows) for (const c of NEW_BIZ_COLS_4G) {
    if (r[c] === undefined) r[c] = c.includes("率") ? 0 : 0;
    else r[c] = c.includes("率") ? num0(r[c]) : toInt(r[c]);
  }

  // 规整列：维度 + FULL_ORDER
  const outCols = groupKeys.concat(FULL_ORDER_4G);
  for (const r of merged.rows) for (const c of outCols) if (r[c] === undefined) r[c] = c.includes("率") || c.includes("比例") || c.includes("占比") ? 0 : 0;

  // 合计行（分地市统计）
  const totalRows = merged.rows.filter(r => String(r["地市"] ?? "").trim() === "合计");
  if (sheetType === "分地市统计" && totalRows.length) {
    const t = totalRows[0];
    // 各次数/数量列求和（排除合计行本身）
    const dataRows = merged.rows.filter(r => r !== t);
    for (const c of outCols) {
      if (groupKeys.includes(c)) continue;
      if (RATE_LIKE(c)) continue;
      t[c] = dataRows.reduce((s, r) => s + num0(r[c]), 0);
    }
    t["4G模3干扰小区占比"] = safe_div(t["4G模3干扰小区数量"], t["4G模3干扰考核小区数量"]);
    t["4G-系统内切换成功率"] = safe_div(t["4G-4ENB间S1切换出成功次数"] + t["4G-ENB间X2切换出成功次数"] + t["4G-ENB内切换出成功次数"], t["4G-ENB间S1切换出请求次数"] + t["4G-ENB间X2切换出请求次数"] + t["4G-ENB内切换出请求次数"]);
    t["4G中频-CQI优良率"] = safe_div(t["4G中频-CQI大于等于7的次数"], t["4G中频-CQI总次数"]);
    t["4G中频-RRC连接重建比例"] = safe_div(t["4G中频-RRC连接重建请求次数"], t["4G中频-RRC建立成功次数"] + t["4G中频-RRC连接重建成功次数"]);
    t["4G中频-异频切换出成功率"] = safe_div(t["4G-异频切换出成功次数"], t["4G-异频切换出请求次数"]);
    t["4G中频-系统内切换成功率"] = safe_div(t["4G中频-4ENB间S1切换出成功次数"] + t["4G中频-ENB间X2切换出成功次数"] + t["4G中频-ENB内切换出成功次数"], t["4G中频-ENB间S1切换出请求次数"] + t["4G中频-ENB间X2切换出请求次数"] + t["4G中频-ENB内切换出请求次数"]);
    if (bizFull && bizFull["4G分地市"]) {
      const bcity = bizFull["4G分地市"];
      const trow = bcity.rows.find(r => String(r["地市"] ?? "").trim() === "合计");
      if (trow) {
        t["4G数据业务良好体验率"] = num0(trow["4G_数据业务良好体验率"] ?? trow["数据业务良好体验率"] ?? trow["4G数据业务良好体验率"]);
        for (const nc of NEW_BIZ_COLS_4G) { const sc = "4G_" + nc.slice(3); if (sc in trow) t[nc] = num0(trow[sc]); }
      }
    }
  }

  // 排序 + 数值化
  merged.rows.sort((a, b) => customCompare(a, b, groupKeys));
  for (const r of merged.rows) for (const c of outCols) {
    if (groupKeys.includes(c)) continue;
    if (c.includes("次数") || c.includes("数量") || c.includes("总数")) r[c] = toInt(r[c]);
    if (RATE_LIKE(c)) r[c] = pctToFloat(r[c]);
  }
  return { cols: outCols, rows: merged.rows };
}
function netRateName(net) { return `${net}数据业务良好体验率`; }
function RATE_LIKE(c) { return c.includes("率") || c.includes("比例") || c.includes("占比"); }

/** 生成 5G 单张 sheet */
function build5GSheet(pm, mrAgg, groupKeys, sheetType, qcData, bizMetrics, bizFull) {
  // 内存优化：同 build4GSheet，去掉整表深拷贝；下面的写入均从源列读取且幂等，结果字节一致。
  for (const r of pm.rows) {
    r["地市"] = cityMap(r["地市_工参"]);
    const rawV = String(r["厂家_工参"] ?? "").trim();
    r["厂家"] = VENDOR_MAP_PM[rawV] || rawV || "";
  }
  const numeric = ["GNB站内切换成功次数", "NG接口站间切换成功次数", "XN接口站间切换成功次数", "GNB站内切换请求次数", "NG接口站间切换请求次数", "XN接口站间切换请求次数",
    "4BITCQITABLE表下UE上报的CQI大于等于10的次数", "4BITCQITABLE2表下UE上报的CQI大于等于7的次数", "CQI总数", "RRC重建请求次数", "RRC连接建立成功次数", "RRC重建完成次数", "异频切换成功次数", "异频切换请求次数", "NR切换LTE成功次数", "NR切换LTE请求次数"];
  for (const r of pm.rows) for (const c of numeric) r[c] = num0(r[c]);
  const dfMid = pm.rows.filter(r => r["频段类型_工参"] === "中频");
  const dfAll = pm.rows;

  const mainMid = groupAgg(dfMid, groupKeys, {
    "GNB站内成功": ["GNB站内切换成功次数", "sum"], "NG成功": ["NG接口站间切换成功次数", "sum"], "XN成功": ["XN接口站间切换成功次数", "sum"],
    "GNB站内请求": ["GNB站内切换请求次数", "sum"], "NG请求": ["NG接口站间切换请求次数", "sum"], "XN请求": ["XN接口站间切换请求次数", "sum"]
  });
  for (const r of mainMid.rows) {
    r["5G中频-GNB站内切换成功次数"] = r["GNB站内成功"]; r["5G中频-NG接口站间切换成功次数"] = r["NG成功"]; r["5G中频-XN接口站间切换成功次数"] = r["XN成功"];
    r["5G中频-GNB站内切换请求次数"] = r["GNB站内请求"]; r["5G中频-NG接口站间切换请求次数"] = r["NG请求"]; r["5G中频-XN接口站间切换请求次数"] = r["XN请求"];
    r["5G中频-系统内切换成功率"] = safe_div(r["GNB站内成功"] + r["NG成功"] + r["XN成功"], r["GNB站内请求"] + r["NG请求"] + r["XN请求"]);
  }
  const mainAll = groupAgg(dfAll, groupKeys, {
    "全GNB成功": ["GNB站内切换成功次数", "sum"], "全NG成功": ["NG接口站间切换成功次数", "sum"], "全XN成功": ["XN接口站间切换成功次数", "sum"],
    "全GNB请求": ["GNB站内切换请求次数", "sum"], "全NG请求": ["NG接口站间切换请求次数", "sum"], "全XN请求": ["XN接口站间切换请求次数", "sum"]
  });
  for (const r of mainAll.rows) {
    r["5G-GNB站内切换成功次数"] = r["全GNB成功"]; r["5G-NG接口站间切换成功次数"] = r["全NG成功"]; r["5G-XN接口站间切换成功次数"] = r["全XN成功"];
    r["5G-GNB站内切换请求次数"] = r["全GNB请求"]; r["5G-NG接口站间切换请求次数"] = r["全NG请求"]; r["5G-XN接口站间切换请求次数"] = r["全XN请求"];
    r["5G-系统内切换成功率"] = safe_div(r["全GNB成功"] + r["全NG成功"] + r["全XN成功"], r["全GNB请求"] + r["全NG请求"] + r["全XN请求"]);
  }
  const cqi = groupAgg(dfMid, groupKeys, {
    "CQI10": ["4BITCQITABLE表下UE上报的CQI大于等于10的次数", "sum"], "CQI7": ["4BITCQITABLE2表下UE上报的CQI大于等于7的次数", "sum"], "CQI总数": ["CQI总数", "sum"],
    "RRC重建请求": ["RRC重建请求次数", "sum"], "RRC建立成功": ["RRC连接建立成功次数", "sum"], "RRC重建完成": ["RRC重建完成次数", "sum"]
  });
  for (const r of cqi.rows) {
    r["5G中频-4BITCQITABLE表下UE上报的CQI大于等于10的次数"] = r["CQI10"]; r["5G中频-4BITCQITABLE2表下UE上报的CQI大于等于7的次数"] = r["CQI7"];
    r["5G中频-CQI总数"] = r["CQI总数"]; r["5G中频-CQI优良率"] = safe_div(r["CQI10"] + r["CQI7"], r["CQI总数"]);
    r["5G中频-RRC重建请求次数"] = r["RRC重建请求"]; r["5G中频-RRC连接建立成功次数"] = r["RRC建立成功"]; r["5G中频-RRC重建完成次数"] = r["RRC重建完成"];
    r["5G中频-RRC重建比例"] = safe_div(r["RRC重建请求"], r["RRC建立成功"] + r["RRC重建完成"]);
  }
  const interNr = groupAgg(dfAll, groupKeys, { "异频成功": ["异频切换成功次数", "sum"], "异频请求": ["异频切换请求次数", "sum"], "NR成功": ["NR切换LTE成功次数", "sum"], "NR请求": ["NR切换LTE请求次数", "sum"] });
  for (const r of interNr.rows) {
    r["5G-异频切换成功次数"] = r["异频成功"]; r["5G-异频切换请求次数"] = r["异频请求"]; r["5G-异频切换成功率"] = safe_div(r["异频成功"], r["异频请求"]);
    r["5G-NR切换LTE成功次数"] = r["NR成功"]; r["5G-NR切换LTE请求次数"] = r["NR请求"]; r["5G到4G异系统切换成功率"] = safe_div(r["NR成功"], r["NR请求"]);
  }
  const interMid = groupAgg(dfMid, groupKeys, { "中异频成功": ["异频切换成功次数", "sum"], "中异频请求": ["异频切换请求次数", "sum"] });
  for (const r of interMid.rows) {
    r["5G中频-异频切换成功次数"] = r["中异频成功"]; r["5G中频-异频切换请求次数"] = r["中异频请求"]; r["5G中频-异系统切换成功率"] = safe_div(r["中异频成功"], r["中异频请求"]);
  }
  const merged = mergeMany([mainMid, mainAll, cqi, interNr, interMid], groupKeys);

  if (mrAgg) {
    const keys = sheetType === "分地市统计" ? ["地市"] : sheetType === "分地市厂家统计" ? ["地市", "厂家"] : ["厂家"];
    const mrT = { cols: keys.concat(["5G模30干扰小区数量", "5G模30干扰考核小区数量"]), rows: mrAgg.rows.map(r => {
      const o = {}; for (const k of keys) o[k] = r[k]; o["5G模30干扰小区数量"] = num0(r["干扰小区数"]); o["5G模30干扰考核小区数量"] = num0(r["考核小区数"]); return o; }) };
    if (keys.length === 1) {
      const g = groupAgg(mrT.rows, keys, { "5G模30干扰小区数量": ["5G模30干扰小区数量", "sum"], "5G模30干扰考核小区数量": ["5G模30干扰考核小区数量", "sum"] });
      mergeInto(merged, g, keys);
    } else mergeInto(merged, mrT, keys);
    for (const r of merged.rows) r["5G模30干扰小区占比"] = safe_div(r["5G模30干扰小区数量"], r["5G模30干扰考核小区数量"]);
  } else for (const r of merged.rows) { r["5G模30干扰小区数量"] = 0; r["5G模30干扰考核小区数量"] = 0; r["5G模30干扰小区占比"] = 0; }

  const qcDimMap = { "分地市统计": "地市", "分地市厂家统计": "地市+厂家", "分厂家统计": "厂家" };
  if (qcData && qcData["5g"] && qcData["5g"][qcDimMap[sheetType]]) {
    const qg = qcData["5g"][qcDimMap[sheetType]];
    const src = qg.rows.map(r => {
      const o = {};
      if (qg.cols.includes("CITY_NAME")) o["地市"] = r["CITY_NAME"];
      if (qg.cols.includes("厂家")) o["厂家"] = r["厂家"];
      o["5G数据业务质差小区数"] = r["质差小区数"]; o["5G数据业务质差考核小区总数"] = r["小区总数"];
      o["5G数据业务质差小区比例"] = pctToFloat(r["5G数据业务质差小区比例"]); return o; });
    mergeInto(merged, { cols: groupKeys.concat(["5G数据业务质差小区数", "5G数据业务质差考核小区总数", "5G数据业务质差小区比例"]), rows: src }, groupKeys);
    for (const r of merged.rows) { r["5G数据业务质差小区数"] = toInt(r["5G数据业务质差小区数"]); r["5G数据业务质差考核小区总数"] = toInt(r["5G数据业务质差考核小区总数"]); r["5G数据业务质差小区比例"] = pctToFloat(r["5G数据业务质差小区比例"]); }
  }
  const bizMap = { "分地市统计": "5G分地市", "分地市厂家统计": "5G分地市厂家", "分厂家统计": "5G分厂家" };
  if (bizMetrics && bizMetrics[bizMap[sheetType]]) mergeInto(merged, bizMetrics[bizMap[sheetType]], groupKeys);
  else for (const r of merged.rows) r["5G数据业务良好体验率"] = 0;
  if (bizFull && bizFull[bizMap[sheetType]]) {
    const bf = bizFull[bizMap[sheetType]];
    const colMap = {}; for (const nc of NEW_BIZ_COLS_5G) colMap["5G_" + nc.slice(3)] = nc;
    const srcRows = bf.rows.map(r => { const o = {}; for (const k of groupKeys) o[k] = r[k] ?? r["地市"] ?? ""; for (const [s, d] of Object.entries(colMap)) if (s in r) o[d] = r[s]; return o; });
    mergeInto(merged, { cols: groupKeys.concat(Object.values(colMap)), rows: srcRows }, groupKeys);
  }
  for (const r of merged.rows) for (const c of NEW_BIZ_COLS_5G) r[c] = r[c] === undefined ? (c.includes("率") ? 0 : 0) : (c.includes("率") ? num0(r[c]) : toInt(r[c]));

  const outCols = groupKeys.concat(FINAL_ORDER_5G);
  for (const r of merged.rows) for (const c of outCols) if (r[c] === undefined) r[c] = RATE_LIKE(c) ? 0 : 0;

  const totalRows = merged.rows.filter(r => String(r["地市"] ?? "").trim() === "合计");
  if (sheetType === "分地市统计" && totalRows.length) {
    const t = totalRows[0], dataRows = merged.rows.filter(r => r !== t);
    for (const c of outCols) { if (groupKeys.includes(c) || RATE_LIKE(c)) continue; t[c] = dataRows.reduce((s, r) => s + num0(r[c]), 0); }
    t["5G中频-系统内切换成功率"] = safe_div(t["5G中频-GNB站内切换成功次数"] + t["5G中频-NG接口站间切换成功次数"] + t["5G中频-XN接口站间切换成功次数"], t["5G中频-GNB站内切换请求次数"] + t["5G中频-NG接口站间切换请求次数"] + t["5G中频-XN接口站间切换请求次数"]);
    t["5G-系统内切换成功率"] = safe_div(t["5G-GNB站内切换成功次数"] + t["5G-NG接口站间切换成功次数"] + t["5G-XN接口站间切换成功次数"], t["5G-GNB站内切换请求次数"] + t["5G-NG接口站间切换请求次数"] + t["5G-XN接口站间切换请求次数"]);
    t["5G到4G异系统切换成功率"] = safe_div(t["5G-NR切换LTE成功次数"], t["5G-NR切换LTE请求次数"]);
    t["5G中频-CQI优良率"] = safe_div(t["5G中频-4BITCQITABLE表下UE上报的CQI大于等于10的次数"] + t["5G中频-4BITCQITABLE2表下UE上报的CQI大于等于7的次数"], t["5G中频-CQI总数"]);
    t["5G中频-RRC重建比例"] = safe_div(t["5G中频-RRC重建请求次数"], t["5G中频-RRC连接建立成功次数"] + t["5G中频-RRC重建完成次数"]);
    t["5G-异频切换成功率"] = safe_div(t["5G-异频切换成功次数"], t["5G-异频切换请求次数"]);
    t["5G中频-异系统切换成功率"] = safe_div(t["5G中频-异频切换成功次数"], t["5G中频-异频切换请求次数"]);
    t["5G模30干扰小区占比"] = safe_div(t["5G模30干扰小区数量"], t["5G模30干扰考核小区数量"]);
    if (bizFull && bizFull["5G分地市"]) {
      const trow = bizFull["5G分地市"].rows.find(r => String(r["地市"] ?? "").trim() === "合计");
      if (trow) { t["5G数据业务良好体验率"] = num0(trow["5G_数据业务良好体验率"] ?? trow["数据业务良好体验率"] ?? trow["5G数据业务良好体验率"]); for (const nc of NEW_BIZ_COLS_5G) { const sc = "5G_" + nc.slice(3); if (sc in trow) t[nc] = num0(trow[sc]); } }
    }
  }
  merged.rows.sort((a, b) => customCompare(a, b, groupKeys));
  for (const r of merged.rows) for (const c of outCols) { if (groupKeys.includes(c)) continue; if (c.includes("次数") || c.includes("数量") || c.includes("总数")) r[c] = toInt(r[c]); if (RATE_LIKE(c)) r[c] = pctToFloat(r[c]); }
  return { cols: outCols, rows: merged.rows };
}

/** 多表按 keys 外连接合并（以第一张表为基准，逐表补齐行与列） */
function mergeMany(tables, keys) {
  const base = { cols: tables[0].cols.slice(), rows: tables[0].rows.map(r => Object.assign({}, r)) };
  for (let i = 1; i < tables.length; i++) mergeInto(base, tables[i], keys);
  return base;
}
/** 把 src 表的非 key 列按 keys 合入 target（左连接语义，缺失行也补进 target） */
function mergeInto(target, src, keys, rename) {
  const ren = rename || {};
  const idx = new Map();
  for (const r of src.rows) idx.set(keyOf(keys.map(k => String(r[k] ?? "").trim())), r);
  // 派生指标列很多是后加到行对象上的（未同步进 cols），这里用行的实际键 + cols 取并集
  const seenKeys = new Set();
  const srcNonKeys = [];
  const collect = c => { if (!keys.includes(c) && !seenKeys.has(c)) { seenKeys.add(c); srcNonKeys.push(c); } };
  for (const r of src.rows) for (const c of Object.keys(r)) collect(c);
  for (const c of src.cols) collect(c);
  for (const c of srcNonKeys) {
    const name = ren[c] || c;
    if (!target.cols.includes(name)) target.cols.push(name);
  }
  for (const r of target.rows) {
    const s = idx.get(keyOf(keys.map(k => String(r[k] ?? "").trim())));
    if (s) for (const c of srcNonKeys) r[ren[c] || c] = s[c];
  }
  // src 中有、target 没有的键：补新行
  const tKeys = new Set(target.rows.map(r => keyOf(keys.map(k => String(r[k] ?? "").trim()))));
  for (const r of src.rows) {
    const kk = keyOf(keys.map(k => String(r[k] ?? "").trim()));
    if (!tKeys.has(kk)) {
      const nr = {};
      for (const k of keys) nr[k] = r[k];
      for (const c of srcNonKeys) nr[ren[c] || c] = r[c];
      target.rows.push(nr); tKeys.add(kk);
    }
  }
  return target;
}
