/* ============================================================
 * export.js —— Excel 生成（ExcelJS），复刻原脚本样式
 * 表头蓝底、备注/达标值合并行、合计行黄底、不达标红字、隐藏列
 * ============================================================ */

const STYLE = {
  headerFill: "BDD7EE", noteFill: "F2F2F2", totalFill: "FFF2CC",
  red: "FF0000", thin: "thin"
};
function thinBorder() {
  const s = { style: "thin" };
  return { top: s, left: s, bottom: s, right: s };
}
function center() { return { horizontal: "center", vertical: "center", wrapText: false }; }
function centerWrap() { return { horizontal: "center", vertical: "center", wrapText: true }; }

/** 写一列普通数据表（数据业务 / 质差 透视表）—— 仿 data_biz_write_excel */
function writeSimpleSheet(wb, sheetName, table, opts) {
  opts = opts || {};
  const ws = wb.addWorksheet(sheetName);
  const cols = table.cols;
  // 表头
  const hr = ws.addRow(cols);
  hr.height = 22;
  hr.eachCell(c => {
    c.font = { bold: true, size: 12 };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + STYLE.headerFill } };
    c.alignment = centerWrap(); c.border = thinBorder();
  });
  // 数据行
  for (const r of table.rows) {
    const row = ws.addRow(cols.map(c => r[c] ?? ""));
    row.eachCell((cell, ci) => {
      cell.alignment = center(); cell.border = thinBorder();
      const colName = String(cols[ci - 1]);
      if (colName.includes("良好体验率") && typeof cell.value === "number") cell.numFmt = "0.00%";
    });
  }
  // 达标值 / 合计 / 排名 / 红色阈值
  const rateColIdx = [];
  cols.forEach((c, i) => { if (String(c).endsWith("数据业务良好体验率")) rateColIdx.push(i + 1); });
  for (let ri = 2; ri <= ws.rowCount; ri++) {
    const row = ws.getRow(ri);
    // 合计行加粗
    if (String(row.getCell(1).value) === "合计") {
      row.eachCell(c => { c.font = { bold: true }; });
    }
    // 良好体验率 < 0.96 标红
    for (const ci of rateColIdx) {
      const cell = row.getCell(ci);
      let v = cell.value;
      if (typeof v === "string" && v.endsWith("%")) v = parseFloat(v) / 100;
      if (typeof v === "number" && v < 0.96) cell.font = { color: { argb: "FF" + STYLE.red }, bold: true };
    }
  }
  // 分地市 排名前三高亮
  if (sheetName === "分地市" && cols.includes("排名")) {
    const rci = cols.indexOf("排名") + 1;
    const vals = [];
    for (let ri = 2; ri <= ws.rowCount; ri++) {
      const v = ws.getRow(ri).getCell(rci).value;
      if (v !== null && v !== "" && v !== undefined) vals.push(Number(v));
    }
    const uniq = [...new Set(vals)].sort((a, b) => a - b);
    const bottom3 = uniq.slice(-3);
    for (let ri = 2; ri <= ws.rowCount; ri++) {
      if (bottom3.includes(Number(ws.getRow(ri).getCell(rci).value))) {
        for (let ci = 1; ci <= cols.length; ci++) ws.getRow(ri).getCell(ci).fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFFFCC" } };
      }
    }
  }
  ws.getColumn(1).width = 12;
  for (let ci = 2; ci <= cols.length; ci++) ws.getColumn(ci).width = 16;
  return ws;
}

/** 写 4G/5G 多维透视表（带备注/达标值合并行、隐藏列、条件标红、合计行）—— 仿 generate_*_pivot */
function writePivotSheet(wb, sheetName, table, net) {
  const ws = wb.addWorksheet(sheetName);
  const cols = table.cols;
  const is4G = net === "4G";
  const newBizCols = is4G ? NEW_BIZ_COLS_4G : NEW_BIZ_COLS_5G;
  const hideCols = is4G ? HIDE_COLUMNS_4G : HIDE_COLUMNS_5G;
  const groups = is4G ? GROUPS_4G : GROUPS_5G;
  const cond = is4G ? COND_4G : COND_5G;
  const dimLen = cols.filter(c => c === "地市" || c === "厂家").length;

  // 第1行：表头
  const hr = ws.addRow(cols);
  hr.height = 30;
  hr.eachCell(c => {
    c.font = { bold: true, size: 11 };
    c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + STYLE.headerFill } };
    c.alignment = centerWrap(); c.border = thinBorder();
  });
  // 第2、3行：备注、达标值
  const noteRow = ws.addRow([]);   // row2
  const targetRow = ws.addRow([]); // row3
  ws.mergeCells(2, 1, 2, Math.max(1, dimLen));
  ws.mergeCells(3, 1, 3, Math.max(1, dimLen));
  ws.getCell(2, 1).value = "备注"; ws.getCell(2, 1).alignment = center();
  ws.getCell(3, 1).value = "达标值"; ws.getCell(3, 1).alignment = center();
  const startIdx = dimLen + 1; // 1-based 第一个指标列
  for (const [s0, e0, note, target] of groups) {
    const sc = startIdx + s0, ec = startIdx + e0;
    if (sc <= cols.length && ec <= cols.length) {
      if (ec > sc) { ws.mergeCells(2, sc, 2, ec); ws.mergeCells(3, sc, 3, ec); }
      ws.getCell(2, sc).value = note; ws.getCell(2, sc).alignment = center();
      ws.getCell(3, sc).value = target; ws.getCell(3, sc).alignment = center();
    }
  }
  // 数据业务列合并（备注 "-"，达标值 "＞96.0%"）
  const bizSet = new Set(newBizCols.concat([net + "数据业务良好体验率"]));
  const bizIdx = cols.map((c, i) => bizSet.has(c) ? i + 1 : 0).filter(Boolean);
  if (bizIdx.length) {
    const bf = Math.min(...bizIdx), bl = Math.max(...bizIdx);
    if (bl > bf) { ws.mergeCells(2, bf, 2, bl); ws.mergeCells(3, bf, 3, bl); }
    ws.getCell(2, bf).value = "-"; ws.getCell(2, bf).alignment = center();
    ws.getCell(3, bf).value = "＞96.0%"; ws.getCell(3, bf).alignment = center();
  }
  // 第2、3行统一样式
  for (const ri of [2, 3]) {
    for (let ci = 1; ci <= cols.length; ci++) {
      const c = ws.getRow(ri).getCell(ci);
      c.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + STYLE.noteFill } };
      c.font = { bold: true }; c.alignment = center(); c.border = thinBorder();
    }
  }

  // 数据行（从第4行开始）
  for (const r of table.rows) {
    const row = ws.addRow(cols.map(c => r[c] ?? ""));
    const isTotal = String(r[cols[0]] ?? "").trim() === "合计";
    row.eachCell((cell, ci) => {
      cell.alignment = center(); cell.border = thinBorder();
      const colName = String(cols[ci - 1]);
      if (typeof cell.value === "number") cell.numFmt = RATE_LIKE(colName) ? "0.00%" : "0";
      if (isTotal) {
        cell.font = { bold: true };
        cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF" + STYLE.totalFill } };
      }
    });
  }

  // 条件标红：不达标单元格红字（数值按百分数比较，cell.value 是 0~1）
  const lastRow = ws.rowCount;
  cols.forEach((colName, i) => {
    if (!cond[colName]) return;
    const ci = i + 1;
    for (let ri = 4; ri <= lastRow; ri++) {
      let v = ws.getRow(ri).getCell(ci).value;
      if (typeof v !== "number") continue;
      if (!cond[colName](v * 100)) ws.getRow(ri).getCell(ci).font = { color: { argb: "FF" + STYLE.red } };
    }
  });

  // 隐藏列
  cols.forEach((c, i) => { if (hideCols.includes(c)) ws.getColumn(i + 1).hidden = true; });

  // 列宽
  for (let ci = 1; ci <= cols.length; ci++) ws.getColumn(ci).width = 15;
  return ws;
}

/** 生成 4G/5G 多维汇聚工作簿（三个 sheet） */
function buildPivotWorkbook(net, sheets, filename) {
  const wb = new ExcelJS.Workbook();
  wb.creator = "周报指标汇总统计工具-网页版";
  wb.created = new Date();
  for (const sh of sheets) writePivotSheet(wb, sh.name, sh.table, net);
  return wb;
}

/** 生成数据业务工作簿 */
function buildBizWorkbook(pivots, order) {
  const wb = new ExcelJS.Workbook();
  for (const name of order) if (pivots[name]) writeSimpleSheet(wb, name, pivots[name]);
  return wb;
}

/** 生成质差工作簿（三维度 × 4G/5G） */
function buildQCWorkbook(qc) {
  const wb = new ExcelJS.Workbook();
  for (const net of ["4g", "5g"]) {
    for (const [dim, label] of [["地市", "分地市"], ["地市+厂家", "分地市厂家"], ["厂家", "分厂家"]]) {
      const t = qc[net] && qc[net][dim];
      if (t && t.rows.length) writeSimpleSheet(wb, `${net.toUpperCase()}${label}`, t);
    }
  }
  if (wb.worksheets.length === 0) wb.addWorksheet("无数据");
  return wb;
}

/** 把 workbook 转成 ArrayBuffer 供下载 */
async function workbookToBuffer(wb) {
  return await wb.xlsx.writeBuffer();
}
