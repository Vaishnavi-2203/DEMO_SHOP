/**
 * office.ts — just enough of the Office/OpenDocument zip formats for
 * /design-tests: read the text out of .docx / .pptx / .odt / .odp, and write
 * an .xlsx workbook of plain strings.
 *
 * Zero dependencies (node:zlib does deflate and CRC). Not a CLI: imported by
 * doc-extract.ts and design-verify.ts. parse-sheet.ts keeps its own reader so
 * the explore and script-gen path does not depend on this file.
 */
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

export function readZip(buf: Buffer): Map<string, Buffer> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0)
    throw new Error(
      "not a zip-based document (no end-of-central-directory record)",
    );
  const count = buf.readUInt16LE(eocd + 10);
  let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, Buffer>();
  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50)
      throw new Error("zip: bad central directory entry");
    const method = buf.readUInt16LE(p + 10);
    const compSize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const local = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    const start =
      local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
    const data = buf.subarray(start, start + compSize);
    if (method === 8) out.set(name, inflateRawSync(data));
    else if (method === 0) out.set(name, Buffer.from(data));
    p += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

const DOS_DATE_1980_01_01 = 0x21;

export function writeZip(files: [string, Buffer][]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const [name, content] of files) {
    const nameBuf = Buffer.from(name, "utf8");
    const comp = deflateRawSync(content);
    const crc = crc32(content) >>> 0;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(DOS_DATE_1980_01_01, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(comp.length, 18);
    lh.writeUInt32LE(content.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(DOS_DATE_1980_01_01, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(comp.length, 20);
    ch.writeUInt32LE(content.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    parts.push(lh, nameBuf, comp);
    central.push(ch, nameBuf);
    offset += 30 + nameBuf.length + comp.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, cd, end]);
}

const ENTITY: Record<string, string> = {
  lt: "<",
  gt: ">",
  amp: "&",
  quot: '"',
  apos: "'",
};

export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-z]+);/g, (whole, e: string) => {
    if (e.startsWith("#x"))
      return String.fromCodePoint(parseInt(e.slice(2), 16));
    if (e.startsWith("#"))
      return String.fromCodePoint(parseInt(e.slice(1), 10));
    return ENTITY[e] ?? whole;
  });
}

function escapeXml(s: string): string {
  return s
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Text of a run-based XML fragment: every <w:t>/<a:t> run, tabs and breaks kept. */
function runs(xml: string, tag: "w" | "a"): string {
  let out = "";
  const re = new RegExp(
    `<${tag}:t(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}:t>|<${tag}:tab\\s*/>|<${tag}:br\\s*/>`,
    "g",
  );
  for (const m of xml.matchAll(re))
    out +=
      m[1] !== undefined ? decodeXml(m[1]) : m[0].includes("tab") ? "\t" : "\n";
  return out;
}

/**
 * Word: paragraphs in document order, headings as markdown `#`, list items as
 * `-`, table rows as `| a | b |`. Headers, footers and comments are skipped:
 * they repeat on every page and carry no requirements.
 */
export function docxText(buf: Buffer): string {
  const xml = readZip(buf).get("word/document.xml")?.toString("utf8");
  if (!xml) throw new Error("not a Word document (no word/document.xml)");
  const body = xml
    .replace(/^[\s\S]*?<w:body>/, "")
    .replace(/<\/w:body>[\s\S]*$/, "");
  const lines: string[] = [];
  const para = (p: string): string => {
    const style = p.match(/<w:pStyle w:val="([^"]+)"/)?.[1] ?? "";
    const text = runs(p, "w").trim();
    if (!text) return "";
    const h = style.match(/^(?:Heading|heading|Titre|Title)\s*(\d)?$/);
    if (h) return `${"#".repeat(Math.min(6, Number(h[1] ?? 1)))} ${text}`;
    if (/<w:numPr>/.test(p) || /List/i.test(style)) return `- ${text}`;
    return text;
  };
  for (const m of body.matchAll(
    /<w:tbl>[\s\S]*?<\/w:tbl>|<w:p[ >][\s\S]*?<\/w:p>/g,
  )) {
    const block = m[0];
    if (block.startsWith("<w:tbl>")) {
      for (const row of block.matchAll(/<w:tr[ >][\s\S]*?<\/w:tr>/g)) {
        const cells = [...row[0].matchAll(/<w:tc>[\s\S]*?<\/w:tc>/g)].map((c) =>
          [...c[0].matchAll(/<w:p[ >][\s\S]*?<\/w:p>/g)]
            .map((p) => runs(p[0], "w").trim())
            .filter(Boolean)
            .join(" / "),
        );
        lines.push(`| ${cells.join(" | ")} |`);
      }
      lines.push("");
    } else {
      const t = para(block);
      if (t) lines.push(t);
    }
  }
  return lines
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** PowerPoint: one section per slide, in slide order, speaker notes included. */
export function pptxText(buf: Buffer): string {
  const zip = readZip(buf);
  const slides = [...zip.keys()]
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/.test(k))
    .sort((a, b) => Number(a.match(/\d+/)![0]) - Number(b.match(/\d+/)![0]));
  if (!slides.length) throw new Error("not a PowerPoint deck (no ppt/slides)");
  return slides
    .map((k, i) => {
      const xml = zip.get(k)!.toString("utf8");
      const paras = [...xml.matchAll(/<a:p>[\s\S]*?<\/a:p>/g)]
        .map((p) => runs(p[0], "a").trim())
        .filter(Boolean);
      const n = k.match(/\d+/)![0];
      const notes = zip
        .get(`ppt/notesSlides/notesSlide${n}.xml`)
        ?.toString("utf8");
      const noteText = notes
        ? [...notes.matchAll(/<a:p>[\s\S]*?<\/a:p>/g)]
            .map((p) => runs(p[0], "a").trim())
            .filter((t) => t && !/^\d+$/.test(t))
        : [];
      return [
        `## Slide ${i + 1}`,
        ...paras,
        ...(noteText.length ? ["Notes:", ...noteText] : []),
      ].join("\n");
    })
    .join("\n\n");
}

/** OpenDocument text or presentation (.odt / .odp): headings and paragraphs from content.xml. */
export function odfText(buf: Buffer): string {
  const xml = readZip(buf).get("content.xml")?.toString("utf8");
  if (!xml) throw new Error("not an OpenDocument file (no content.xml)");
  const lines: string[] = [];
  for (const m of xml.matchAll(/<text:(h|p)\b([^>]*)>([\s\S]*?)<\/text:\1>/g)) {
    const text = decodeXml(
      m[3]!
        .replace(/<text:tab\/>/g, "\t")
        .replace(/<text:line-break\/>/g, "\n")
        .replace(/<[^>]+>/g, ""),
    ).trim();
    if (!text) continue;
    const level =
      m[1] === "h" ? Number(m[2]!.match(/outline-level="(\d)"/)?.[1] ?? 1) : 0;
    lines.push(level ? `${"#".repeat(level)} ${text}` : text);
  }
  return lines.join("\n");
}

export interface Tab {
  name: string;
  rows: string[][];
}

function colName(i: number): string {
  let s = "";
  for (let n = i + 1; n > 0; n = Math.floor((n - 1) / 26))
    s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

/** A workbook of inline strings, one sheet per tab, header row frozen and bold. */
export function writeWorkbook(tabs: Tab[]): Buffer {
  const ns =
    'xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
  const rel =
    "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
  const head = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const files: [string, Buffer][] = [];
  const overrides = tabs
    .map(
      (_, i) =>
        `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
    .join("");
  files.push([
    "[Content_Types].xml",
    Buffer.from(
      `${head}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>${overrides}</Types>`,
    ),
  ]);
  files.push([
    "_rels/.rels",
    Buffer.from(
      `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
    ),
  ]);
  const sheets = tabs
    .map(
      (t, i) =>
        `<sheet name="${escapeXml(t.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
    )
    .join("");
  files.push([
    "xl/workbook.xml",
    Buffer.from(
      `${head}<workbook ${ns} xmlns:r="${rel}"><sheets>${sheets}</sheets></workbook>`,
    ),
  ]);
  const wbRels =
    tabs
      .map(
        (_, i) =>
          `<Relationship Id="rId${i + 1}" Type="${rel}/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
      )
      .join("") +
    `<Relationship Id="rId${tabs.length + 1}" Type="${rel}/styles" Target="styles.xml"/>`;
  files.push([
    "xl/_rels/workbook.xml.rels",
    Buffer.from(
      `${head}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${wbRels}</Relationships>`,
    ),
  ]);
  files.push([
    "xl/styles.xml",
    Buffer.from(
      `${head}<styleSheet ${ns}><fonts count="2"><font><sz val="11"/><name val="Calibri"/></font><font><b/><sz val="11"/><name val="Calibri"/></font></fonts><fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="gray125"/></fill></fills><borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs><cellXfs count="3"><xf/><xf fontId="1" applyFont="1"/><xf applyAlignment="1"><alignment wrapText="1" vertical="top"/></xf></cellXfs></styleSheet>`,
    ),
  ]);
  tabs.forEach((t, i) => {
    const widths = (t.rows[0] ?? []).map((_, c) => {
      const longest = Math.max(
        ...t.rows.map((r) =>
          Math.max(...(r[c] ?? "").split("\n").map((l) => l.length)),
        ),
      );
      return Math.min(60, Math.max(10, longest + 2));
    });
    const cols = widths.length
      ? `<cols>${widths.map((w, c) => `<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`).join("")}</cols>`
      : "";
    const rows = t.rows
      .map((cells, ri) => {
        const style = ri === 0 ? ' s="1"' : ' s="2"';
        const cs = cells
          .map((v, ci) =>
            v === ""
              ? ""
              : `<c r="${colName(ci)}${ri + 1}" t="inlineStr"${style}><is><t xml:space="preserve">${escapeXml(v)}</t></is></c>`,
          )
          .join("");
        return `<row r="${ri + 1}">${cs}</row>`;
      })
      .join("");
    const freeze =
      '<sheetViews><sheetView workbookViewId="0"><pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/></sheetView></sheetViews>';
    files.push([
      `xl/worksheets/sheet${i + 1}.xml`,
      Buffer.from(
        `${head}<worksheet ${ns}>${freeze}${cols}<sheetData>${rows}</sheetData></worksheet>`,
      ),
    ]);
  });
  return writeZip(files);
}
