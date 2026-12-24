// core/xlsx.js — writes a small .xlsx workbook with no library, for the
// Reports export (core/reports.js). Real Excel cells rather than CSV: dates
// and amounts are read correctly whatever the PC's regional settings are
// (a CSV needs the right separator and decimal mark), and Arabic text works.
// Platform-agnostic: takes plain data, returns bytes.

// Cell style ids, in the order of cellXfs in XLSX_STYLES.
const XLSX_STYLE = { text: 0, header: 1, date: 2, money: 3, time: 4 };

const XLSX_STYLES =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<fonts count="2"><font><sz val="11"/><name val="Calibri"/></font>' +
  '<font><b/><sz val="11"/><name val="Calibri"/></font></fonts>' +
  '<fills count="2"><fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill></fills>' +
  '<borders count="1"><border><left/><right/><top/><bottom/><diagonal/></border></borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="5">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' +
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' +
  '<xf numFmtId="14" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="4" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '<xf numFmtId="20" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' +
  '</cellXfs><cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles></styleSheet>';

function xlsxEscape(value) {
  return String(value)
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, "") // not allowed in XML
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// 0 -> A, 25 -> Z, 26 -> AA
function xlsxColumnName(index) {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) {
    name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  }
  return name;
}

// Excel stores a date as days since 1899-12-30 and a time as a fraction of a
// day, both without a time zone, so the local calendar values go in as-is.
function xlsxDateSerial(d) {
  return Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000 + 25569;
}

function xlsxTimeSerial(d) {
  return (d.getHours() * 60 + d.getMinutes()) / 1440;
}

function xlsxCell(ref, value, type) {
  if (value === null || value === undefined || value === "") return "";
  let v = value;
  if (v instanceof Date) {
    if (isNaN(v.getTime())) return "";
    v = type === "time" ? xlsxTimeSerial(v) : xlsxDateSerial(v);
  }
  if (typeof v === "number") {
    if (!Number.isFinite(v)) return "";
    return `<c r="${ref}" s="${XLSX_STYLE[type] || 0}"><v>${v}</v></c>`;
  }
  const style = type === "header" ? XLSX_STYLE.header : XLSX_STYLE.text;
  return `<c r="${ref}" s="${style}" t="inlineStr"><is><t xml:space="preserve">${xlsxEscape(v)}</t></is></c>`;
}

function xlsxSheetXml(sheet) {
  const cols = sheet.columns
    .map((c, i) => `<col min="${i + 1}" max="${i + 1}" width="${c.width || 12}" customWidth="1"/>`)
    .join("");
  const rowXml = (cells, r, typeOf) =>
    `<row r="${r}">${cells.map((v, i) => xlsxCell(xlsxColumnName(i) + r, v, typeOf(i))).join("")}</row>`;
  const rows = [
    rowXml(sheet.columns.map((c) => c.header), 1, () => "header"),
    ...sheet.rows.map((row, i) => rowXml(row, i + 2, (c) => sheet.columns[c].type)),
  ].join("");
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    `<sheetViews><sheetView ${sheet.rtl ? 'rightToLeft="1" ' : ""}workbookViewId="0">` +
    '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>' +
    `<cols>${cols}</cols><sheetData>${rows}</sheetData></worksheet>`
  );
}

function crc32(bytes) {
  let crc = -1;
  for (let i = 0; i < bytes.length; i++) {
    crc ^= bytes[i];
    for (let k = 0; k < 8; k++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ -1) >>> 0;
}

// A zip with stored (uncompressed) entries: all an .xlsx needs.
function zipStore(files) {
  const encoder = new TextEncoder();
  const chunks = [];
  const central = [];
  let offset = 0;
  const push = (list, bytes) => list.push(bytes);
  const record = (signature, fields) => {
    const size = 4 + fields.reduce((n, [bytes]) => n + bytes, 0);
    const view = new DataView(new ArrayBuffer(size));
    view.setUint32(0, signature, true);
    let at = 4;
    fields.forEach(([bytes, value]) => {
      if (bytes === 2) view.setUint16(at, value, true);
      else view.setUint32(at, value, true);
      at += bytes;
    });
    return new Uint8Array(view.buffer);
  };

  files.forEach(({ name, content }) => {
    const nameBytes = encoder.encode(name);
    const data = encoder.encode(content);
    // version, flags (UTF-8 names), method 0, time, date (1980-01-01),
    // crc, sizes, name length, extra length
    const common = [
      [2, 20], [2, 0x0800], [2, 0], [2, 0], [2, 0x21],
      [4, crc32(data)], [4, data.length], [4, data.length],
      [2, nameBytes.length], [2, 0],
    ];
    const local = record(0x04034b50, common);
    push(central, record(0x02014b50, [[2, 20], ...common, [2, 0], [2, 0], [2, 0], [4, 0], [4, offset]]));
    push(central, nameBytes);
    [local, nameBytes, data].forEach((b) => {
      push(chunks, b);
      offset += b.length;
    });
  });

  const centralSize = central.reduce((n, b) => n + b.length, 0);
  const end = record(0x06054b50, [
    [2, 0], [2, 0], [2, files.length], [2, files.length], [4, centralSize], [4, offset], [2, 0],
  ]);
  const all = [...chunks, ...central, end];
  const out = new Uint8Array(all.reduce((n, b) => n + b.length, 0));
  let at = 0;
  all.forEach((b) => {
    out.set(b, at);
    at += b.length;
  });
  return out;
}

/**
 * @param {Array<{name: string, columns: Array<{header: string, width?: number,
 *   type?: "text"|"date"|"time"|"money"}>, rows: Array<Array>}>} sheets
 * @returns {Uint8Array} the .xlsx file
 */
function buildXlsx(sheets) {
  const ns = "http://schemas.openxmlformats.org";
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
  const each = (fn) => sheets.map((s, i) => fn(s, i + 1)).join("");
  return zipStore([
    {
      name: "[Content_Types].xml",
      content:
        `${head}<Types xmlns="${ns}/package/2006/content-types">` +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
        '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
        each((s, n) => `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`) +
        "</Types>",
    },
    {
      name: "_rels/.rels",
      content:
        `${head}<Relationships xmlns="${ns}/package/2006/relationships">` +
        `<Relationship Id="rId1" Type="${ns}/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    },
    {
      name: "xl/workbook.xml",
      content:
        `${head}<workbook xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${ns}/officeDocument/2006/relationships"><sheets>` +
        each((s, n) => `<sheet name="${xlsxEscape(s.name)}" sheetId="${n}" r:id="rId${n}"/>`) +
        "</sheets></workbook>",
    },
    {
      name: "xl/_rels/workbook.xml.rels",
      content:
        `${head}<Relationships xmlns="${ns}/package/2006/relationships">` +
        each((s, n) => `<Relationship Id="rId${n}" Type="${ns}/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${n}.xml"/>`) +
        `<Relationship Id="rId${sheets.length + 1}" Type="${ns}/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    },
    { name: "xl/styles.xml", content: XLSX_STYLES },
    ...sheets.map((s, i) => ({ name: `xl/worksheets/sheet${i + 1}.xml`, content: xlsxSheetXml(s) })),
  ]);
}
