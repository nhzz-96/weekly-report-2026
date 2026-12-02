/* ============================================================
 * df.js —— 轻量数据引擎（浏览器内替代 pandas 的核心）
 * 设计要点（针对原脚本"大数据慢"的根因做优化）：
 *  1) 编码只探测一次：UTF-8(fatal) 失败才回退 GB18030，读一遍字节即可
 *  2) 读取阶段按 usecols 裁剪列，避免整表进内存
 *  3) groupBy 用 Map 单遍聚合，不做多次 groupby/merge
 *  4) 全程内存计算，没有中间 CSV 落盘再读回
 * 表结构：{ cols: string[], rows: object[] }
 * ============================================================ */

/** 转数值：非法/空 -> NaN */
function toNum(v) {
  if (v === null || v === undefined || v === "") return NaN;
  if (typeof v === "number") return v;
  const s = String(v).trim().replace(/,/g, "");
  if (s === "") return NaN;
  const n = Number(s);
  return Number.isNaN(n) ? NaN : n;
}
/** 转数值并默认 0 */
function num0(v) { const n = toNum(v); return Number.isNaN(n) ? 0 : n; }
/** 安全除法（比率，0~1，保留6位） */
function safeDivFloat(a, b) {
  a = num0(a); b = num0(b);
  return b === 0 ? 0 : Math.round((a / b) * 1e6) / 1e6;
}
/** 安全除法（百分数字符串） */
function safeDivPct(a, b) {
  a = num0(a); b = num0(b);
  return b === 0 ? "0.00%" : (a / b * 100).toFixed(2) + "%";
}
/** 百分数字符串或数值 -> 0~1 浮点 */
function pctToFloat(x) {
  if (x === null || x === undefined || x === "") return 0;
  if (typeof x === "number") return x > 1 ? x / 100 : x;
  const s = String(x).trim();
  if (s.endsWith("%")) return num0(s.slice(0, -1)) / 100;
  const n = num0(s);
  return n > 1 ? n / 100 : n;
}
/** 转整数字符串形式（脚本里 many .astype(int)） */
function toInt(v) { const n = num0(v); return Number.isInteger(n) ? n : Math.trunc(n); }

/** 键：把数组拼成稳定的分组键 */
function keyOf(vals) { return vals.map(v => (v === null || v === undefined ? "" : String(v))).join("\u0001"); }

/**
 * 规范化列名：去所有空白、统一全角括号/破折号、中文数字与阿拉伯数字 3 互换。
 * 用于容忍源文件表头的细微差异（如 "模三干扰采样点数-MDT "、"模3干扰采样点数_MDT"）。
 */
function normCol(s) {
  return String(s ?? "")
    .replace(/^\uFEFF/, "")                                     // 去 BOM 头
    .replace(/[\s\u3000]/g, "")                                  // 去半角/全角空白
    .replace(/[（]/g, "(").replace(/[）]/g, ")")                // 全角括号 -> 半角
    .replace(/[—–－_]/g, "-")                                   // 各种横线 -> 连字符
    .replace(/模三/g, "模3")                                     // 模三 -> 模3
    .replace(/mod3(?!0)/gi, "模3")                              // MOD3(非MOD30) -> 模3，兼容英文写法表头
    .toLowerCase();
}
/**
 * 宽松归一化：在 normCol 基础上再去掉括号及其内容、去掉所有标点/横线。
 * 用于容忍 "模三干扰采样点数-MDT(个)"、"MDT 模3干扰采样点数" 等更大差异的表头。
 */
function normColLoose(s) {
  return normCol(s)
    .replace(/\([^)]*\)/g, "")                       // 去括号及内容：(个) (EG:12001) 等
    .replace(/[^0-9a-z\u4e00-\u9fff]/g, "");         // 去所有标点/横线/符号，只留字母数字汉字
}
/**
 * 在 df.cols 中容错查找目标列，按严格度递减四级匹配：
 *   1) 精确  2) normCol 相等  3) 宽松归一化相等  4) 双向子串包含（选长度差最小者）
 * 前两级保证零副作用；后两级仅在确实找不到时才启用，宁可猜一个也别直接失败。
 * @returns 实际列名；找不到返回 null
 */
function findCol(cols, target) {
  if (cols.includes(target)) return target;
  const nt = normCol(target);
  const exact = cols.find(c => normCol(c) === nt);
  if (exact) return exact;
  const lt = normColLoose(target);
  if (!lt) return null;
  const loose = cols.find(c => normColLoose(c) === lt);
  if (loose) return loose;
  // 双向包含：允许候选列带单位/前后缀（如 "模三干扰采样点数-MDT(个)"）
  // 选长度差最小的候选，降低误配概率
  let best = null, bestDiff = Infinity;
  for (const c of cols) {
    const lc = normColLoose(c);
    if (!lc) continue;
    if (lc.includes(lt) || lt.includes(lc)) {
      const diff = Math.abs(lc.length - lt.length);
      if (diff < bestDiff) { bestDiff = diff; best = c; }
    }
  }
  if (best) return best;
  // 五级：token 集合相等（容忍词序颠倒，如 "MDT模三干扰采样点数" vs "模三干扰采样点数-MDT"）
  // 中文连续串 + 字母数字串各自作为 token，排序后比较；仍严格区分 MDT / 非MDT 两个 token。
  const tokens = s => (normColLoose(s).match(/[\u4e00-\u9fff]+|[a-z0-9]+/g) || []).sort().join("\u0001");
  const tt = tokens(target);
  if (!tt) return null;
  return cols.find(c => tokens(c) === tt) || null;
}

/**
 * findCol 的索引版：返回目标列在 cols 中的下标，供"字段数组行"（而非对象行）按索引取值。
 * 流式 MR 处理里每行是 string[]，必须用索引访问，不能用列名。找不到返回 -1。
 */
function findColIdx(cols, target) {
  const real = findCol(cols, target);
  return real === null ? -1 : cols.indexOf(real);
}
/** 地市 id -> 名称 */
function cityMap(v) {
  const n = toNum(v);
  return CITY_MAP[n] || CITY_MAP[String(v).trim()] || "";
}
/** 自定义排序比较（地市/厂家/合计） */
function customCompare(a, b, keys) {
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const av = String(a[k] ?? "").trim(), bv = String(b[k] ?? "").trim();
    let rank;
    if (k === "地市") {
      const ci = x => x === "" ? 9998 : x === "合计" ? 9999 : (DATA_CITY_ORDER.indexOf(x) >= 0 ? DATA_CITY_ORDER.indexOf(x) : 9997);
      rank = ci(av) - ci(bv);
    } else if (k === "厂家") {
      const vi = x => x === "" ? 9998 : (DATA_VENDOR_ORDER.indexOf(x) >= 0 ? DATA_VENDOR_ORDER.indexOf(x) : 9997);
      rank = vi(av) - vi(bv);
    } else if (k === "网络制式45G标识") {
      const ni = x => DATA_NETWORK_ORDER.indexOf(x) >= 0 ? DATA_NETWORK_ORDER.indexOf(x) : 9997;
      rank = ni(av) - ni(bv);
    } else {
      rank = av < bv ? -1 : av > bv ? 1 : 0;
    }
    if (rank !== 0) return rank;
  }
  return 0;
}

/* ---------------- 编码探测 + 解码 ---------------- */
/** 把 ArrayBuffer 解码为文本：UTF-8 优先(fatal 严格)，失败回退 GB18030（含 GBK/GB2312） */
function decodeBuffer(buf) {
  const bytes = new Uint8Array(buf);
  // BOM: UTF-8
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) {
    return new TextDecoder("utf-8").decode(bytes.subarray(3));
  }
  // BOM: UTF-16LE / BE
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) {
    return new TextDecoder("utf-16le").decode(bytes.subarray(2));
  }
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) {
    return new TextDecoder("utf-16be").decode(bytes.subarray(2));
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch (e) {
    // GB18030 是 GBK/GB2312 超集，能正确解码全部中文；latin1 永不失败作为兜底
    try { return new TextDecoder("gb18030").decode(bytes); }
    catch (e2) { return new TextDecoder("latin1").decode(bytes); }
  }
}

/* ---------------- 流式 CSV 解析（超大文件专用，避免 OOM） ---------------- */
/**
 * 探测 CSV 字节流的编码与 BOM 偏移。
 * 先用 TextDecoder stream 模式对前 64KB 做严格 UTF-8 探测（不会因块边界误判），失败回退 GB18030。
 */
function detectCSVEnc(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xEF && bytes[1] === 0xBB && bytes[2] === 0xBF) return { enc: "utf-8", bom: 3 };
  if (bytes.length >= 2 && bytes[0] === 0xFF && bytes[1] === 0xFE) return { enc: "utf-16le", bom: 2 };
  if (bytes.length >= 2 && bytes[0] === 0xFE && bytes[1] === 0xFF) return { enc: "utf-16be", bom: 2 };
  const probe = new TextDecoder("utf-8", { fatal: true });
  try {
    const p = bytes.subarray(0, Math.min(bytes.length, 65536));
    for (let i = 0; i < p.length; i += 1024) probe.decode(p.subarray(i, Math.min(i + 1024, p.length)), { stream: true });
    probe.decode(); // flush：存在不完整/非法 UTF-8 序列时抛错
    return { enc: "utf-8", bom: 0 };
  } catch (e) {
    return { enc: "gb18030", bom: 0 };
  }
}

/**
 * 流式逐行解析 CSV ArrayBuffer：分块解码 + 跨块状态机，逐行回调，全程不落地"完整文本字符串"或"对象数组"。
 * @param buf ArrayBuffer CSV 字节
 * @param onHeader (cols:string[], rawLine:string)=>void 表头行（首行）回调；cols 已去 BOM/trim
 * @param onRow (fields:string[], rawLine:string)=>void 每个数据行回调；fields 为解析后的字段数组，rawLine 为原始行文本
 * @returns 数据行数
 * 说明：rawLine 保留原始字段文本（含引号/逗号），便于调用方"透传 + 追加统计列"生成明细 CSV，避免重复转义。
 */
/** 供 streamCSVBuffer / streamCSVFromChunks 共用的行状态机（跨块保持状态） */
function createCSVFeed(onHeader, onRow) {
  let field = "", row = [], inQuotes = false, first = true, rawBuf = "", rowCount = 0;
  const finish = () => {
    // 与 parseCSV 的 filter 一致：跳过完全空行
    if (!(row.length === 1 && String(row[0]).trim() === "")) {
      if (first) { onHeader(row.map(h => String(h).replace(/^\uFEFF/, "").trim()), rawBuf); }
      else { onRow(row, rawBuf); rowCount++; }
      first = false;
    }
    row = []; field = ""; rawBuf = "";
  };
  const feed = (text) => {
    const len = text.length;
    for (let i = 0; i < len; i++) {
      const ch = text[i];
      rawBuf += ch;
      if (inQuotes) {
        if (ch === '"') {
          if (text[i + 1] === '"') { field += '"'; rawBuf += text[i + 1]; i++; }
          else inQuotes = false;
        } else field += ch;
      } else {
        if (ch === '"') inQuotes = true;
        else if (ch === ",") { row.push(field); field = ""; }
        else if (ch === "\n") { row.push(field); finish(); }
        else if (ch === "\r") { /* 行尾回车不进字段，rawBuf 保留 */ }
        else field += ch;
      }
    }
  };
  return {
    feed,
    /** 收尾：flush 解码器残留 + 最后一行（无换行结尾时） */
    end() {
      if (field !== "" || row.length) { row.push(field); finish(); }
      return rowCount;
    },
    get rowCount() { return rowCount; },
  };
}

/**
 * 流式解析 CSV（ArrayBuffer 版本）——分块解码 + 跨块状态机，逐行回调。
 * @param buf ArrayBuffer CSV 字节
 * @param onHeader (cols:string[], rawLine:string)=>void 表头行回调；cols 已去 BOM/trim
 * @param onRow (fields:string[], rawLine:string)=>void 每个数据行回调
 * @returns 数据行数
 */
function streamCSVBuffer(buf, onHeader, onRow) {
  const bytes = new Uint8Array(buf);
  const { enc, bom } = detectCSVEnc(bytes);
  const decoder = new TextDecoder(enc);
  const CHUNK = 4 * 1024 * 1024;
  const feed = createCSVFeed(onHeader, onRow);
  for (let off = bom; off < bytes.length; off += CHUNK) {
    const end = Math.min(off + CHUNK, bytes.length);
    feed.feed(decoder.decode(bytes.subarray(off, end), { stream: end < bytes.length }));
  }
  feed.feed(decoder.decode());
  return feed.end();
}

/**
 * 流式解析 CSV（字节块流版本）——用于"边解压边解析"，避免把 GB 级解压结果整块驻留内存。
 * 与 streamCSVBuffer 完全同一套状态机，结果一致；区别只是输入是异步字节块而非完整 buffer。
 * 编码探测需要开头一段样本，因此会先预收至多 64KB 再决定解码器（BOM 也在此阶段处理）。
 * @param chunkIter AsyncIterable<Uint8Array> 解压后的字节块流
 * @param onHeader 同 streamCSVBuffer
 * @param onRow 同 streamCSVBuffer
 * @returns {Promise<number>} 数据行数
 */
async function streamCSVFromChunks(chunkIter, onHeader, onRow) {
  const feed = createCSVFeed(onHeader, onRow);
  const it = chunkIter[Symbol.asyncIterator]();
  // 1) 预收样本用于编码探测（最多 64KB）
  const probeBufs = [];
  let probeLen = 0;
  let done = false;
  while (probeLen < 65536) {
    const r = await it.next();
    if (r.done) { done = true; break; }
    const b = r.value;
    probeBufs.push(b); probeLen += b.length;
  }
  const probe = new Uint8Array(probeLen);
  let off = 0;
  for (const b of probeBufs) { probe.set(b, off); off += b.length; }
  probeBufs.length = 0;
  const { enc, bom } = detectCSVEnc(probe);
  const decoder = new TextDecoder(enc);
  // 2) 逐块解码喂入状态机（跳过 BOM 字节）
  if (bom && probeLen) feed.feed(decoder.decode(probe.subarray(bom), { stream: true }));
  else if (probeLen) feed.feed(decoder.decode(probe, { stream: true }));
  if (!done) {
    for (;;) {
      const r = await it.next();
      if (r.done) break;
      feed.feed(decoder.decode(r.value, { stream: true }));
    }
  }
  feed.feed(decoder.decode());
  return feed.end();
}

/* ---------------- CSV 解析 ---------------- */
/** 标准 CSV 解析（支持引号包裹、字段内逗号/换行、双引号转义） */
function parseCSV(text) {
  const rows = [];
  let field = "", row = [], inQuotes = false;
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else {
      if (ch === '"') inQuotes = true;
      else if (ch === ",") { row.push(field); field = ""; }
      else if (ch === "\n") { row.push(field); rows.push(row); row = []; field = ""; }
      else if (ch === "\r") { /* skip */ }
      else field += ch;
    }
  }
  if (field !== "" || row.length) { row.push(field); rows.push(row); }
  // 去掉完全空行
  return rows.filter(r => !(r.length === 1 && r[0].trim() === ""));
}

/**
 * 流式 CSV → 表：边解析边按 usecols 裁剪，直接产出 { cols, rows }。
 * 与 parseCSV + tableFromMatrix 的产出逐字段完全一致，但**不落地"全列二维数组"**这个最大中间态：
 * 峰值内存从 O(N × 全部列) 降为 O(N × 白名单列) + 单行临时缓冲，是百万行不崩的关键优化之一。
 * 注意：解析状态机（引号/逗号/换行/BOM/空行过滤）与 parseCSV 完全相同，保证结果一致。
 */
function parseCSVToTable(text, usecols) {
  const outRows = [];
  let field = "", row = [], inQuotes = false;
  let cols = null, keepIdx = null;
  const finishRow = () => {
    row.push(field); field = "";
    // 与 parseCSV 末尾 filter 一致：去掉完全空行（含表头前的空行）
    if (row.length === 1 && String(row[0]).trim() === "") { row = []; return; }
    if (cols === null) {
      // 表头：与 tableFromMatrix 的列裁剪逻辑完全一致
      const header = row.map(h => String(h).replace(/^\uFEFF/, "").trim());
      if (usecols && usecols.length) {
        const set = new Set(usecols);
        keepIdx = []; cols = [];
        header.forEach((h, i) => { if (set.has(h)) { keepIdx.push(i); cols.push(h); } });
      } else {
        keepIdx = header.map((_, i) => i);
        cols = header.slice();
      }
    } else {
      const obj = {};
      for (let k = 0; k < keepIdx.length; k++) {
        const idx = keepIdx[k];
        obj[cols[k]] = row[idx] !== undefined ? row[idx] : "";
      }
      outRows.push(obj);
    }
    row = [];
  };
  const len = text.length;
  for (let i = 0; i < len; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else field += ch;
    } else {
      if (ch === '"') inQuotes = true;
      else if (ch === ",") { row.push(field); field = ""; }
      else if (ch === "\n") finishRow();
      else if (ch === "\r") { /* skip */ }
      else field += ch;
    }
  }
  if (field !== "" || row.length) finishRow();
  return { cols: cols || [], rows: outRows };
}

/** 从二维数组构建表；usecols 提供时只保留指定列（列裁剪优化） */
function tableFromMatrix(matrix, usecols) {
  if (!matrix.length) return { cols: [], rows: [] };
  const header = matrix[0].map(h => String(h).replace(/^\uFEFF/, "").trim());
  let keepIdx;
  const colNames = [];
  if (usecols && usecols.length) {
    const set = new Set(usecols);
    keepIdx = [];
    header.forEach((h, i) => { if (set.has(h)) { keepIdx.push(i); colNames.push(h); } });
  } else {
    keepIdx = header.map((_, i) => i);
    colNames.push(...header);
  }
  const rows = [];
  for (let r = 1; r < matrix.length; r++) {
    const src = matrix[r];
    const obj = {};
    for (let k = 0; k < keepIdx.length; k++) {
      const idx = keepIdx[k];
      obj[colNames[k]] = src[idx] !== undefined ? src[idx] : "";
    }
    rows.push(obj);
  }
  return { cols: colNames, rows };
}

/** 表 -> CSV 文本（用于中间结果，如需导出明细） */
function tableToCSV(t, cols) {
  const cs = cols || t.cols;
  const esc = v => { const s = v === null || v === undefined ? "" : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const lines = [cs.map(esc).join(",")];
  for (const r of t.rows) lines.push(cs.map(c => esc(r[c])).join(","));
  return "\ufeff" + lines.join("\r\n");
}

/**
 * 流式把 Table 编码为 CSV ArrayBuffer（内存友好版）。
 * 与 tableToCSV + TextEncoder 两步法相比，关键区别是：不构造"整表巨型 JS 字符串"。
 * 每 CHUNK_ROWS 行拼一个小字符串并立即编码为 UTF-8 字节块，只保留字节块数组；
 * 全程峰值≈最终文件体积(字节)，不会出现"UTF-16 巨型字符串 + UTF-8 巨型 buffer"双份共存。
 * 这样百万行明细汇总 CSV 也能安全产出，无需跳过。
 * @param {object} t Table {cols, rows}
 * @param {string[]} [cols] 可选列顺序
 * @returns {ArrayBuffer} 带 BOM 的 UTF-8 CSV
 */
function tableToCSVBuffer(t, cols) {
  const cs = cols || t.cols || [];
  const enc = new TextEncoder();
  const esc = v => { const s = v === null || v === undefined ? "" : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const CHUNK_ROWS = 5000;                    // 每块行数：兼顾块数量与单块字符串大小
  const chunks = [];                          // Uint8Array[]，每块是一个 UTF-8 片段
  let total = 0;
  const push = str => { const b = enc.encode(str); chunks.push(b); total += b.length; };
  // 与旧版 tableToCSV 的 lines.join("\r\n") 完全等价：每行前加 \r\n（首行除外），末行无尾随换行。
  push("\ufeff" + cs.map(esc).join(","));     // BOM + 表头（作为第一行）
  let buf = [], inBuf = 0;
  for (let i = 0; i < t.rows.length; i++) {
    buf.push("\r\n" + cs.map(c => esc(t.rows[i][c])).join(","));
    if (++inBuf >= CHUNK_ROWS) { push(buf.join("")); buf = []; inBuf = 0; }
  }
  if (buf.length) push(buf.join(""));
  // 合并所有字节块到单个 ArrayBuffer
  const out = new Uint8Array(total);
  let off = 0;
  for (const b of chunks) { out.set(b, off); off += b.length; }
  return out.buffer;
}

/**
 * 流式把 Table 编码为 CSV Blob（内存最友好版）。
 * 与 tableToCSVBuffer 的差别：不把全部字节块合并成一个巨型 ArrayBuffer，
 * 而是分批 new Blob(...) 落盘（浏览器会把大 Blob 溢写到磁盘，不占 JS 堆）。
 * 产物内容与 tableToCSVBuffer 逐字节一致（同样带 BOM、\r\n 分隔、末行无尾随换行）。
 * @param {object} t Table {cols, rows}
 * @param {string[]} [cols] 可选列顺序
 * @returns {Blob} text/csv;charset=utf-8
 */
function tableToCSVBlob(t, cols) {
  const cs = cols || t.cols || [];
  const enc = new TextEncoder();
  const esc = v => { const s = v === null || v === undefined ? "" : String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
  const CHUNK_ROWS = 5000;
  const FLUSH_BYTES = 24 * 1024 * 1024;
  const parts = [];
  let pending = [], pendingBytes = 0;
  const flush = () => { if (!pending.length) return; parts.push(new Blob(pending)); pending = []; pendingBytes = 0; };
  const push = str => {
    const b = enc.encode(str);
    pending.push(b); pendingBytes += b.length;
    if (pendingBytes >= FLUSH_BYTES) flush();
  };
  push("\ufeff" + cs.map(esc).join(","));
  let buf = [], inBuf = 0;
  for (let i = 0; i < t.rows.length; i++) {
    buf.push("\r\n" + cs.map(c => esc(t.rows[i][c])).join(","));
    if (++inBuf >= CHUNK_ROWS) { push(buf.join("")); buf = []; inBuf = 0; }
  }
  if (buf.length) push(buf.join(""));
  flush();
  return new Blob(parts, { type: "text/csv;charset=utf-8" });
}

/* ---------------- ZIP 流式解压（避免整块解压驻留内存） ---------------- */

/**
 * 浏览器是否支持"流式解压"链路。
 * 依赖 DecompressionStream + Blob.stream()：Chrome 80+/Edge 80+、Firefox 113+、Safari 16.4+。
 * 不支持时调用方回退到 JSZip 整块解压（结果一致，仅内存占用高）。
 */
function supportsZipStream() {
  return typeof DecompressionStream === "function"
    && typeof Blob === "function"
    && typeof Blob.prototype.stream === "function";
}

/**
 * 读取 ZIP 中央目录，列出其中的 CSV 条目（按名称排序，与 JSZip 路径顺序一致）。
 * @param blob File/Blob 形式的 zip
 * @returns {Promise<Array<{name:string, method:number, compSize:number, localOff:number}>>}
 * @throws 非 ZIP / ZIP64 / 目录损坏
 */
async function listZipCSVEntries(blob) {
  // EOCD 位于文件尾部，注释最长 64KB，因此最多回看 64KB+22
  const tailLen = Math.min(blob.size, 65558 + 1024);
  if (tailLen < 22) throw new Error("文件过小，不是有效的 ZIP");
  const tail = new Uint8Array(await blob.slice(blob.size - tailLen).arrayBuffer());
  const tv = new DataView(tail.buffer, tail.byteOffset, tail.byteLength);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("找不到 ZIP 中央目录（文件可能已损坏）");
  const cdSize = tv.getUint32(eocd + 12, true);
  const cdOff = tv.getUint32(eocd + 16, true);
  if (cdOff === 0xffffffff || cdSize === 0xffffffff) throw new Error("暂不支持 ZIP64");

  const cd = new Uint8Array(await blob.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const dv = new DataView(cd.buffer, cd.byteOffset, cd.byteLength);
  const nameDec = new TextDecoder("utf-8");
  const out = [];
  let p = 0;
  while (p + 46 <= cd.length) {
    if (dv.getUint32(p, true) !== 0x02014b50) break; // 中央目录条目签名
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const cmtLen = dv.getUint16(p + 32, true);
    const localOff = dv.getUint32(p + 42, true);
    const name = nameDec.decode(cd.subarray(p + 46, p + 46 + nameLen));
    p += 46 + nameLen + extraLen + cmtLen;
    if (compSize === 0xffffffff || localOff === 0xffffffff) throw new Error("暂不支持 ZIP64");
    if (name.endsWith("/") || !/\.csv$/i.test(name)) continue;
    out.push({ name, method, compSize, localOff });
  }
  out.sort((a, b) => a.name.localeCompare(b.name));
  return out;
}

/**
 * 单个 ZIP 条目的解压字节流（边解压边产出，峰值仅解压窗口大小）。
 * @param blob zip 文件
 * @param ent listZipCSVEntries 返回的条目
 * @returns {ReadableStream<Uint8Array>}
 */
async function zipEntryStream(blob, ent) {
  // 本地文件头长度可变（文件名 + extra），需读出真实数据起点
  const lh = new Uint8Array(await blob.slice(ent.localOff, ent.localOff + 30).arrayBuffer());
  if (lh.length < 30) throw new Error("ZIP 本地文件头损坏");
  const v = new DataView(lh.buffer, lh.byteOffset, lh.byteLength);
  const start = ent.localOff + 30 + v.getUint16(26, true) + v.getUint16(28, true);
  const raw = blob.slice(start, start + ent.compSize);
  if (ent.method === 0) return raw.stream();                 // 存储（未压缩）
  if (ent.method === 8) return raw.stream().pipeThrough(new DecompressionStream("deflate-raw"));
  throw new Error("不支持的 ZIP 压缩方式：" + ent.method);
}

/**
 * 异步产出单个 ZIP 条目解压后的字节块。
 * @param blob zip 文件
 * @param ent 条目
 * @returns {AsyncGenerator<Uint8Array>}
 */
async function* zipEntryChunks(blob, ent) {
  const reader = (await zipEntryStream(blob, ent)).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      if (value && value.length) yield value;
    }
  } finally {
    try { reader.releaseLock(); } catch (e) { /* 已自动释放 */ }
  }
}

/* ---------------- 文件读取（本地 File 对象） ---------------- */
/** 读取单个 CSV/XLSX 文件为表 */
async function readOneFile(file, usecols, log) {
  const name = file.name.toLowerCase();
  let buf = await file.arrayBuffer();
  if (name.endsWith(".csv") || name.endsWith(".txt")) {
    if (log) log(`      解析 CSV: ${file.name}`);
    const text = decodeBuffer(buf);
    buf = null; // 尽早释放二进制缓冲引用（解码后不再需要）
    return parseCSVToTable(text, usecols);
  }
  if (name.endsWith(".xlsx") || name.endsWith(".xlsm")) {
    if (log) log(`      解析 XLSX: ${file.name}`);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    const ws = wb.worksheets[0];
    const matrix = [];
    ws.eachRow({ includeEmpty: false }, (row) => {
      matrix.push(row.values.slice(1).map(v => {
        if (v && typeof v === "object" && v.text !== undefined) return v.text;
        if (v instanceof Date) return v.toISOString();
        return v === null || v === undefined ? "" : v;
      }));
    });
    return tableFromMatrix(matrix, usecols);
  }
  if (name.endsWith(".xls")) {
    throw new Error(`不支持旧版 .xls：${file.name}，请另存为 .xlsx 或 .csv`);
  }
  return { cols: [], rows: [] };
}

/** 读取 ZIP（内含多个 csv/xlsx），全部合并为一张表 */
async function readZipFile(file, usecols, log) {
  if (log) log(`      解压 ZIP: ${file.name}`);
  const zip = await JSZip.loadAsync(file);
  const entries = Object.values(zip.files).filter(f => !f.dir && /\.(csv|xlsx|xlsm)$/i.test(f.name)).sort((a, b) => a.name.localeCompare(b.name));
  if (!entries.length) throw new Error(`ZIP 内未找到 .csv/.xlsx：${file.name}`);
  const tables = [];
  for (const ent of entries) {
    if (log) log(`        └ ${ent.name}`);
    let buf = await ent.async("arraybuffer");
    let t;
    if (/\.csv$/i.test(ent.name)) { const text = decodeBuffer(buf); buf = null; t = parseCSVToTable(text, usecols); }
    else {
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(buf);
      const ws = wb.worksheets[0];
      const matrix = [];
      ws.eachRow({ includeEmpty: false }, row => matrix.push(row.values.slice(1).map(v =>
        (v && typeof v === "object" && v.text !== undefined) ? v.text : (v instanceof Date ? v.toISOString() : (v ?? "")))));
      t = tableFromMatrix(matrix, usecols);
    }
    tables.push(t);
  }
  return concatTables(tables);
}

/** 读取一个文件（csv/zip/xlsx 自适应） */
async function readDataFile(file, usecols, log) {
  if (/\.zip$/i.test(file.name)) return readZipFile(file, usecols, log);
  return readOneFile(file, usecols, log);
}

/** 多表纵向合并 */
function concatTables(tables) {
  const valid = tables.filter(t => t && t.rows);
  if (!valid.length) return { cols: [], rows: [] };
  if (valid.length === 1) return valid[0];
  const cols = [];
  const seen = new Set();
  for (const t of valid) for (const c of t.cols) if (!seen.has(c)) { seen.add(c); cols.push(c); }
  const rows = [];
  for (const t of valid) for (const r of t.rows) rows.push(r);
  return { cols, rows };
}

/* ---------------- 分组聚合（核心优化：单遍 Map） ---------------- */
/**
 * 单遍分组聚合。
 * @param rows 数据行数组
 * @param keys 分组键列名数组
 * @param spec 聚合定义: { 输出列名: [源列名, 'sum'|'count'|'countif'|fn] }
 *   - 'sum'   : 求和(num0)
 *   - 'count' : 计数(非空)
 *   - 'countyes' : 值为"是"的计数
 *   - fn(a, v): 自定义，a 为累加器初值 0
 * @returns 新表 { cols:[...keys, ...输出列], rows }
 */
function groupAgg(rows, keys, spec) {
  const outNames = Object.keys(spec);
  const specArr = outNames.map(n => [spec[n][0], spec[n][1]]); // 预解析，避免每行 Object.keys/解构
  const nk = keys.length, ns = specArr.length;
  const map = new Map();
  // 预编译聚合模式，避免每行字符串比较的分支开销
  const modes = specArr.map(s => s[1]);
  const srcs = specArr.map(s => s[0]);
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    // 内联 key 生成：与 keyOf(keys.map(k => String(r[k] ?? "").trim())) 完全等价，
    // 但不分配中间数组、不重复 String() 转换（百万行 × 多列时这是主要 GC 压力来源）
    const kv = new Array(nk);
    let kk = "";
    for (let a = 0; a < nk; a++) {
      const v = r[keys[a]];
      const s = (v === null || v === undefined ? "" : String(v)).trim();
      kv[a] = s;
      kk += (a ? "\u0001" : "") + s;
    }
    let acc = map.get(kk);
    if (!acc) {
      const vals = new Array(ns).fill(0);
      acc = { keys: kv, vals };
      map.set(kk, acc);
    }
    const vals = acc.vals;
    for (let j = 0; j < ns; j++) {
      const v = r[srcs[j]];
      const mode = modes[j];
      if (mode === "sum") vals[j] += num0(v);
      else if (mode === "count") { if (v !== "" && v !== null && v !== undefined) vals[j] += 1; }
      else if (mode === "countyes") { if (String(v ?? "").trim() === "是") vals[j] += 1; }
      else if (typeof mode === "function") vals[j] = mode(vals[j], v);
    }
  }
  const outRows = [];
  for (const acc of map.values()) {
    const o = {};
    for (let i = 0; i < nk; i++) o[keys[i]] = acc.keys[i];
    for (let j = 0; j < ns; j++) o[outNames[j]] = acc.vals[j];
    outRows.push(o);
  }
  return { cols: keys.concat(outNames), rows: outRows };
}

/** 只按 keys 去重，保留最后一条（工参 drop_duplicates keep=last） */
function dropDupKeepLast(t, keys) {
  const map = new Map();
  for (const r of t.rows) map.set(keyOf(keys.map(k => String(r[k] ?? "").trim())), r);
  return { cols: t.cols.slice(), rows: Array.from(map.values()) };
}

/** 左连接：left 每行按 onKeys 找 right 的匹配行，把 rightCols 写进来；无匹配填空 */
function leftJoin(left, right, onKeys, rightCols, rename) {
  const idx = new Map();
  const rCols = rightCols || right.cols.filter(c => !onKeys.includes(c));
  const ren = rename || {};
  for (const r of right.rows) idx.set(keyOf(onKeys.map(k => String(r[k] ?? "").trim())), r);
  const outCols = left.cols.slice();
  for (const c of rCols) { const name = ren[c] || c; if (!outCols.includes(name)) outCols.push(name); }
  const rows = [];
  for (const l of left.rows) {
    const o = Object.assign({}, l);
    const r = idx.get(keyOf(onKeys.map(k => String(l[k] ?? "").trim())));
    for (const c of rCols) {
      const name = ren[c] || c;
      o[name] = r && r[c] !== undefined ? r[c] : "";
    }
    rows.push(o);
  }
  return { cols: outCols, rows };
}

/** 对表的某一列做 map（字典映射，未命中回退原值或 fill） */
function mapCol(t, col, map, fill) {
  for (const r of t.rows) {
    const key = String(r[col] ?? "").trim();
    if (Object.prototype.hasOwnProperty.call(map, key)) r[col] = map[key];
    else if (fill !== undefined) r[col] = fill;
  }
  return t;
}

/** 分类排序（仿 pandas CategoricalDtype + sort_values） */
function sortByOrder(t, key, order) {
  const idx = x => { const i = order.indexOf(String(x ?? "").trim()); return i < 0 ? 9997 : i; };
  t.rows.sort((a, b) => idx(a[key]) - idx(b[key]));
  return t;
}
