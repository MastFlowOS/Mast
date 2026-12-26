/**
 * src/lib/xlsxWriter.ts
 *
 * Pure TypeScript, zero-dependency ECMA-376 OOXML (.xlsx) workbook generator.
 * Works identically in browser and Node runtimes without external packages.
 *
 * Produces a genuine ZIP-based OOXML archive containing:
 *   - [Content_Types].xml
 *   - _rels/.rels
 *   - xl/workbook.xml
 *   - xl/_rels/workbook.xml.rels
 *   - xl/styles.xml
 *   - xl/worksheets/sheet1.xml
 *
 * Security & data fidelity guarantees:
 * - String cells use `t="inlineStr"` (never `<f>` formula elements) so untrusted
 *   business text can never generate Excel formulas.
 * - Explicit text number format (`@`, style index 2) preserves international
 *   E.164 phone numbers (`+14155550199`) and Google Maps Place IDs verbatim
 *   as text without numeric coercion or formula evaluation.
 * - Illegal XML 1.0 control characters are stripped and XML entities escaped.
 */

export type XlsxCell =
  | { type: "string"; value: string; style?: "header" | "text" | "general" }
  | { type: "number"; value: number; format?: "integer" | "decimal" }
  | { type: "boolean"; value: boolean }
  | { type: "empty" };

const textEncoder = new TextEncoder();

// Standard IEEE 802.3 CRC-32 lookup table for PKZIP headers
const CRC32_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

export function computeCrc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    crc = CRC32_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Escapes XML special characters and strips control characters disallowed in XML 1.0
 * (keeping \t 0x09, \n 0x0A, \r 0x0D).
 */
export function escapeXml(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, "");
  return cleaned
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Converts 0-based column index to Excel column letters (0 -> A, 25 -> Z, 26 -> AA). */
export function columnIndexToLetters(colIndex: number): string {
  let n = colIndex + 1;
  let letters = "";
  while (n > 0) {
    const rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

function sanitizeSheetName(raw: string): string {
  const cleaned = raw
    .replace(/[\\/*?:[\]]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const truncated = cleaned.slice(0, 31).trim();
  return truncated || "Leads";
}

function buildContentTypesXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">',
    '  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>',
    '  <Default Extension="xml" ContentType="application/xml"/>',
    '  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>',
    '  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>',
    '  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>',
    "</Types>",
  ].join("\n");
}

function buildRootRelsXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>',
    "</Relationships>",
  ].join("\n");
}

function buildWorkbookXml(sheetName: string): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">',
    "  <sheets>",
    `    <sheet name="${escapeXml(sanitizeSheetName(sheetName))}" sheetId="1" r:id="rId1"/>`,
    "  </sheets>",
    "</workbook>",
  ].join("\n");
}

function buildWorkbookRelsXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">',
    '  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>',
    '  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>',
    "</Relationships>",
  ].join("\n");
}

/**
 * Style indices (`s="..."` on `<c>`):
 *   0 = General
 *   1 = Header (bold)
 *   2 = Explicit Text (`@`, numFmtId=49) — preserves E.164 phones, Place IDs, ISO dates, text verbatim
 *   3 = Integer (`0`, numFmtId=1)
 *   4 = Decimal (`0.0`, numFmtId=164)
 */
function buildStylesXml(): string {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '  <numFmts count="1">',
    '    <numFmt numFmtId="164" formatCode="0.0"/>',
    "  </numFmts>",
    '  <fonts count="2">',
    '    <font><sz val="11"/><name val="Calibri"/></font>',
    '    <font><b/><sz val="11"/><name val="Calibri"/></font>',
    "  </fonts>",
    '  <fills count="2">',
    '    <fill><patternFill patternType="none"/></fill>',
    '    <fill><patternFill patternType="gray125"/></fill>',
    "  </fills>",
    '  <borders count="1">',
    "    <border><left/><right/><top/><bottom/><diagonal/></border>",
    "  </borders>",
    '  <cellStyleXfs count="1">',
    '    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>',
    "  </cellStyleXfs>",
    '  <cellXfs count="5">',
    '    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    '    <xf numFmtId="49" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyNumberFormat="1"/>',
    '    <xf numFmtId="49" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
    '    <xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
    '    <xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
    "  </cellXfs>",
    "</styleSheet>",
  ].join("\n");
}

function renderCellXml(cell: XlsxCell, ref: string): string {
  if (cell.type === "empty") return "";

  if (cell.type === "number") {
    if (!Number.isFinite(cell.value)) return "";
    const styleIdx = cell.format === "decimal" ? 4 : cell.format === "integer" ? 3 : 0;
    const styleAttr = styleIdx > 0 ? ` s="${styleIdx}"` : "";
    return `<c r="${ref}" t="n"${styleAttr}><v>${cell.value}</v></c>`;
  }

  if (cell.type === "boolean") {
    return `<c r="${ref}" t="b"><v>${cell.value ? 1 : 0}</v></c>`;
  }

  const text = cell.value;
  if (text === "") return "";
  const styleIdx = cell.style === "header" ? 1 : cell.style === "text" ? 2 : 0;
  const styleAttr = styleIdx > 0 ? ` s="${styleIdx}"` : "";
  return `<c r="${ref}" t="inlineStr"${styleAttr}><is><t xml:space="preserve">${escapeXml(text)}</t></is></c>`;
}

function buildWorksheetXml(headers: string[], rows: XlsxCell[][]): string {
  const colCount = Math.max(headers.length, ...rows.map((r) => r.length), 1);
  const totalRows = rows.length + 1;
  const lastCol = columnIndexToLetters(colCount - 1);
  const dimensionRef = `A1:${lastCol}${totalRows}`;

  const rowXmls: string[] = [];

  // Header row (row 1)
  const headerCells = headers
    .map((h, cIdx) =>
      renderCellXml(
        { type: "string", value: h, style: "header" },
        `${columnIndexToLetters(cIdx)}1`,
      ),
    )
    .filter(Boolean)
    .join("");
  rowXmls.push(`    <row r="1">${headerCells}</row>`);

  // Data rows (row 2..N+1)
  for (let rIdx = 0; rIdx < rows.length; rIdx += 1) {
    const rowNum = rIdx + 2;
    const cells = rows[rIdx];
    const parts: string[] = [];
    for (let cIdx = 0; cIdx < cells.length; cIdx += 1) {
      const rendered = renderCellXml(cells[cIdx], `${columnIndexToLetters(cIdx)}${rowNum}`);
      if (rendered) parts.push(rendered);
    }
    rowXmls.push(`    <row r="${rowNum}">${parts.join("")}</row>`);
  }

  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    `  <dimension ref="${dimensionRef}"/>`,
    "  <sheetViews>",
    '    <sheetView workbookViewId="0">',
    '      <pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>',
    "    </sheetView>",
    "  </sheetViews>",
    "  <sheetData>",
    ...rowXmls,
    "  </sheetData>",
    "</worksheet>",
  ].join("\n");
}

interface ZipEntry {
  name: string;
  data: Uint8Array;
}

/**
 * Encodes files into a spec-compliant PKZIP archive (method 0 STORED, CRC-32, UTF-8 flag).
 */
export function buildZipArchive(entries: ZipEntry[]): Uint8Array {
  const prepared = entries.map((entry) => {
    const nameBytes = textEncoder.encode(entry.name);
    const crc = computeCrc32(entry.data);
    return { nameBytes, data: entry.data, crc, offset: 0 };
  });

  // Compute local header offsets & total byte size
  let localSectionSize = 0;
  let centralSectionSize = 0;
  for (const item of prepared) {
    item.offset = localSectionSize;
    localSectionSize += 30 + item.nameBytes.length + item.data.length;
    centralSectionSize += 46 + item.nameBytes.length;
  }

  const eocdSize = 22;
  const totalSize = localSectionSize + centralSectionSize + eocdSize;
  const out = new Uint8Array(totalSize);
  const view = new DataView(out.buffer);

  // DOS timestamp: 2026-01-01 00:00:00 (deterministic, avoids timezone drift)
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const utf8Flag = 0x0800;

  let cursor = 0;

  // 1. Local file headers + file data
  for (const item of prepared) {
    view.setUint32(cursor, 0x04034b50, true); // Local file header signature
    view.setUint16(cursor + 4, 20, true); // Version needed to extract (2.0)
    view.setUint16(cursor + 6, utf8Flag, true); // General purpose bit flag (UTF-8)
    view.setUint16(cursor + 8, 0, true); // Compression method: 0 (STORED)
    view.setUint16(cursor + 10, dosTime, true);
    view.setUint16(cursor + 12, dosDate, true);
    view.setUint32(cursor + 14, item.crc, true);
    view.setUint32(cursor + 18, item.data.length, true); // Compressed size
    view.setUint32(cursor + 22, item.data.length, true); // Uncompressed size
    view.setUint16(cursor + 26, item.nameBytes.length, true);
    view.setUint16(cursor + 28, 0, true); // Extra field length
    cursor += 30;
    out.set(item.nameBytes, cursor);
    cursor += item.nameBytes.length;
    out.set(item.data, cursor);
    cursor += item.data.length;
  }

  // 2. Central directory headers
  const centralDirOffset = cursor;
  for (const item of prepared) {
    view.setUint32(cursor, 0x02014b50, true); // Central file header signature
    view.setUint16(cursor + 4, 20, true); // Version made by
    view.setUint16(cursor + 6, 20, true); // Version needed to extract
    view.setUint16(cursor + 8, utf8Flag, true);
    view.setUint16(cursor + 10, 0, true); // Compression method: 0 (STORED)
    view.setUint16(cursor + 12, dosTime, true);
    view.setUint16(cursor + 14, dosDate, true);
    view.setUint32(cursor + 16, item.crc, true);
    view.setUint32(cursor + 20, item.data.length, true);
    view.setUint32(cursor + 24, item.data.length, true);
    view.setUint16(cursor + 28, item.nameBytes.length, true);
    view.setUint16(cursor + 30, 0, true); // Extra length
    view.setUint16(cursor + 32, 0, true); // File comment length
    view.setUint16(cursor + 34, 0, true); // Disk number start
    view.setUint16(cursor + 36, 0, true); // Internal file attributes
    view.setUint32(cursor + 38, 0, true); // External file attributes
    view.setUint32(cursor + 42, item.offset, true); // Relative offset of local header
    cursor += 46;
    out.set(item.nameBytes, cursor);
    cursor += item.nameBytes.length;
  }

  // 3. End of central directory record (EOCD)
  view.setUint32(cursor, 0x06054b50, true); // EOCD signature
  view.setUint16(cursor + 4, 0, true); // Disk number
  view.setUint16(cursor + 6, 0, true); // Disk with central dir
  view.setUint16(cursor + 8, prepared.length, true); // Entries on this disk
  view.setUint16(cursor + 10, prepared.length, true); // Total entries
  view.setUint32(cursor + 12, centralSectionSize, true); // Size of central dir
  view.setUint32(cursor + 16, centralDirOffset, true); // Offset of central dir
  view.setUint16(cursor + 20, 0, true); // Comment length

  return out;
}

/**
 * Generates a genuine OOXML `.xlsx` binary workbook containing a single worksheet.
 */
export function buildXlsxWorkbook(
  sheetName: string,
  headers: string[],
  rows: XlsxCell[][],
): Uint8Array {
  const entries: ZipEntry[] = [
    { name: "[Content_Types].xml", data: textEncoder.encode(buildContentTypesXml()) },
    { name: "_rels/.rels", data: textEncoder.encode(buildRootRelsXml()) },
    { name: "xl/workbook.xml", data: textEncoder.encode(buildWorkbookXml(sheetName)) },
    { name: "xl/_rels/workbook.xml.rels", data: textEncoder.encode(buildWorkbookRelsXml()) },
    { name: "xl/styles.xml", data: textEncoder.encode(buildStylesXml()) },
    { name: "xl/worksheets/sheet1.xml", data: textEncoder.encode(buildWorksheetXml(headers, rows)) },
  ];

  return buildZipArchive(entries);
}
