import { buildDocModel, fileBaseName, groupByType, type DocBlock, type ExportInput, type ListNode, type Run } from '@/lib/document-model';
import { HELVETICA, HELVETICA_BOLD } from '@/lib/pdf-fonts';

// Fabrique un PDF au format A4 directement (polices standard Helvetica, sans dépendance).
// Le texte est codé en WinAnsi : accents français, guillemets, tirets et « œ » sont pris en charge.

const PAGE_W = 595.28;
const PAGE_H = 841.89;
const MARGIN_X = 54;
const MARGIN_TOP = 56;
const MARGIN_BOTTOM = 62;
const CONTENT_W = PAGE_W - 2 * MARGIN_X;

type Color = [number, number, number];
const INK: Color = [0.12, 0.13, 0.14];
const ACCENT: Color = [0.54, 0.29, 0.18];
const MUTED: Color = [0.42, 0.45, 0.5];
const RULE: Color = [0.85, 0.8, 0.75];

const SPECIAL: Record<string, number> = {
  '€': 0x80, '‚': 0x82, 'ƒ': 0x83, '„': 0x84, '…': 0x85, '†': 0x86, '‡': 0x87, 'ˆ': 0x88, '‰': 0x89, 'Š': 0x8a, '‹': 0x8b, 'Œ': 0x8c, 'Ž': 0x8e,
  '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '•': 0x95, '–': 0x96, '—': 0x97, '˜': 0x98, '™': 0x99, 'š': 0x9a, '›': 0x9b, 'œ': 0x9c, 'ž': 0x9e, 'Ÿ': 0x9f,
};

function toWinAnsi(char: string): number | null {
  const code = char.codePointAt(0) ?? 0;
  if (code >= 32 && code < 127) return code;
  if (code >= 0xa0 && code <= 0xff) return code;
  if (SPECIAL[char] !== undefined) return SPECIAL[char];
  if (/\s/.test(char)) return 32;
  if (char === '\u2011' || char === '\u2212') return 0x2d;
  // lettre accentuée hors WinAnsi : on garde la lettre de base
  const base = char.normalize('NFD')[0];
  const baseCode = base.codePointAt(0) ?? 0;
  if (baseCode >= 32 && baseCode < 127) return baseCode;
  // lettre d'un autre alphabet : « ? » ; symboles et émojis : ignorés
  return /\p{L}/u.test(char) ? 0x3f : null;
}

function encode(text: string): number[] {
  const codes: number[] = [];
  for (const char of Array.from(text)) {
    const code = toWinAnsi(char);
    if (code !== null) codes.push(code);
  }
  return codes;
}

// 0 = normal, 1 = gras, 2 = italique, 3 = gras italique
const fontOf = (bold?: boolean, italic?: boolean) => (bold ? 1 : 0) + (italic ? 2 : 0);

function measure(codes: number[], font: number, size: number): number {
  const table = font === 1 || font === 3 ? HELVETICA_BOLD : HELVETICA;
  let total = 0;
  for (const code of codes) total += table[code - 32] ?? table[0];
  return (total * size) / 1000;
}

type Token = { codes: number[]; font: number; space: boolean };

function tokenize(runs: Run[], forceBold = false): Token[] {
  const tokens: Token[] = [];
  for (const run of runs) {
    const font = fontOf(forceBold || run.bold, run.italic);
    for (const part of run.text.split(/(\s+)/)) {
      if (!part) continue;
      if (/^\s+$/.test(part)) tokens.push({ codes: [32], font, space: true });
      else tokens.push({ codes: encode(part), font, space: false });
    }
  }
  return tokens;
}

function wrap(tokens: Token[], size: number, width: number): Token[][] {
  const lines: Token[][] = [];
  let line: Token[] = [];
  let used = 0;
  const trim = () => {
    while (line.length && line[line.length - 1].space) line.pop();
  };
  for (const token of tokens) {
    const w = measure(token.codes, token.font, size);
    if (token.space) {
      if (line.length) {
        line.push(token);
        used += w;
      }
      continue;
    }
    if (used + w > width && line.length) {
      trim();
      lines.push(line);
      line = [];
      used = 0;
    }
    if (w > width) {
      // mot plus long qu'une ligne : coupé caractère par caractère
      let chunk: number[] = [];
      let chunkWidth = 0;
      for (const code of token.codes) {
        const cw = measure([code], token.font, size);
        if (chunkWidth + cw > width && chunk.length) {
          line.push({ codes: chunk, font: token.font, space: false });
          lines.push(line);
          line = [];
          chunk = [];
          chunkWidth = 0;
        }
        chunk.push(code);
        chunkWidth += cw;
      }
      if (chunk.length) {
        line.push({ codes: chunk, font: token.font, space: false });
        used = chunkWidth;
      }
      continue;
    }
    line.push(token);
    used += w;
  }
  trim();
  if (line.length) lines.push(line);
  return lines;
}

const num = (value: number) => (Math.round(value * 100) / 100).toString();
const rgb = (color: Color) => color.map(num).join(' ');

function pdfString(codes: number[]): string {
  let out = '';
  for (const code of codes) {
    if (code === 0x28 || code === 0x29 || code === 0x5c) out += `\\${String.fromCharCode(code)}`;
    else if (code >= 32 && code < 127) out += String.fromCharCode(code);
    else out += `\\${code.toString(8).padStart(3, '0')}`;
  }
  return `(${out})`;
}

class Layout {
  pages: string[][] = [];
  private ops: string[] = [];
  y = MARGIN_TOP;

  constructor() {
    this.newPage();
  }

  newPage() {
    this.ops = [];
    this.pages.push(this.ops);
    this.y = MARGIN_TOP;
  }

  ensure(height: number) {
    if (this.y + height > PAGE_H - MARGIN_BOTTOM && this.y > MARGIN_TOP) this.newPage();
  }

  get atTop() {
    return this.y <= MARGIN_TOP + 0.5;
  }

  // Écrit une ligne de texte dont le haut est à y (le curseur n'avance pas).
  drawLine(tokens: Token[], x: number, size: number, lineHeight: number, color: Color) {
    const baseline = PAGE_H - (this.y + lineHeight * 0.74);
    let cursor = x;
    const pieces: string[] = [`${rgb(color)} rg`, 'BT'];
    let index = 0;
    while (index < tokens.length) {
      const font = tokens[index].font;
      const codes: number[] = [];
      while (index < tokens.length && tokens[index].font === font) {
        codes.push(...tokens[index].codes);
        index += 1;
      }
      pieces.push(`/F${font + 1} ${num(size)} Tf 1 0 0 1 ${num(cursor)} ${num(baseline)} Tm ${pdfString(codes)} Tj`);
      cursor += measure(codes, font, size);
    }
    pieces.push('ET');
    this.ops.push(pieces.join('\n'));
  }

  rule(x1: number, x2: number, y: number, color: Color, width = 0.8) {
    this.ops.push(`${rgb(color)} RG ${num(width)} w ${num(x1)} ${num(PAGE_H - y)} m ${num(x2)} ${num(PAGE_H - y)} l S`);
  }

  box(x: number, y: number, size: number) {
    this.ops.push(`${rgb(MUTED)} RG 0.8 w ${num(x)} ${num(PAGE_H - y - size)} ${num(size)} ${num(size)} re S`);
  }

  raw(op: string) {
    this.ops.push(op);
  }
}

const BODY = 11;
const BODY_LH = 15.5;

// Paragraphe enroulé : renvoie la hauteur utilisée. `x` et `width` définissent la colonne de texte.
function paragraphLines(layout: Layout, runs: Run[], opts: { x: number; width: number; size: number; lineHeight: number; color: Color; bold?: boolean }) {
  const lines = wrap(tokenize(runs, opts.bold), opts.size, opts.width);
  for (const line of lines) {
    layout.ensure(opts.lineHeight);
    layout.drawLine(line, opts.x, opts.size, opts.lineHeight, opts.color);
    layout.y += opts.lineHeight;
  }
}

const BULLETS = [0x95, 0x96, 0xb7];

// Numéros comme dans Word : 1. puis a. puis i. selon le niveau.
function orderedLabel(index: number, depth: number): string {
  if (depth % 3 === 1) return `${String.fromCharCode(97 + (index % 26))}.`;
  if (depth % 3 === 2) return `${['i', 'ii', 'iii', 'iv', 'v', 'vi', 'vii', 'viii', 'ix', 'x'][index] ?? String(index + 1)}.`;
  return `${index + 1}.`;
}

function layoutList(layout: Layout, allItems: ListNode[], depth: number) {
  for (const items of groupByType(allItems)) layoutGroup(layout, items, depth);
}

function layoutGroup(layout: Layout, items: ListNode[], depth: number) {
  const ordered = items[0]?.ordered ?? false;
  items.forEach((item, index) => {
    const markerX = MARGIN_X + depth * 18 + 2;
    const label = ordered ? encode(orderedLabel(index, depth)) : [BULLETS[depth % 3]];
    const labelWidth = measure(label, 0, BODY);
    const textX = markerX + Math.max(14, labelWidth + 5);
    layout.ensure(item.children.length ? BODY_LH * 2 + 4 : BODY_LH + 2); // un élément n'est pas séparé de sa première sous-puce
    layout.drawLine([{ codes: label, font: 0, space: false }], markerX, BODY, BODY_LH, MUTED);
    paragraphLines(layout, item.runs, { x: textX, width: PAGE_W - MARGIN_X - textX, size: BODY, lineHeight: BODY_LH, color: INK });
    layout.y += 2;
    if (item.children.length) layoutList(layout, item.children, depth + 1);
  });
}

function layoutBlock(layout: Layout, block: DocBlock) {
  if (block.kind === 'title') {
    paragraphLines(layout, [{ text: block.text }], { x: MARGIN_X, width: CONTENT_W, size: 22, lineHeight: 28, color: INK, bold: true });
    layout.y += 2;
  } else if (block.kind === 'meta') {
    paragraphLines(layout, [{ text: block.text }], { x: MARGIN_X, width: CONTENT_W, size: 10, lineHeight: 14, color: MUTED });
    layout.y += 10;
  } else if (block.kind === 'heading') {
    const size = block.level === 2 ? 15 : block.level === 3 ? 12.5 : 11.5;
    const lineHeight = size + 6;
    const before = layout.atTop ? 0 : block.level === 2 ? 16 : block.level === 3 ? 11 : 7;
    layout.ensure(before + lineHeight + 40); // un titre n'est jamais seul en bas de page
    if (!layout.atTop) layout.y += before;
    paragraphLines(layout, block.runs, { x: MARGIN_X, width: CONTENT_W, size, lineHeight, color: block.level === 2 ? ACCENT : INK, bold: true });
    if (block.level === 2) {
      layout.rule(MARGIN_X, PAGE_W - MARGIN_X, layout.y + 1, RULE, 0.8);
      layout.y += 7;
    } else {
      layout.y += 3;
    }
  } else if (block.kind === 'paragraph') {
    paragraphLines(layout, block.runs, { x: MARGIN_X, width: CONTENT_W, size: BODY, lineHeight: BODY_LH, color: INK });
    layout.y += 5;
  } else if (block.kind === 'list') {
    layoutList(layout, block.items, 0);
    layout.y += 4;
  } else if (block.kind === 'todo') {
    for (const item of block.items) {
      layout.ensure(BODY_LH + 2);
      layout.box(MARGIN_X + 1, layout.y + 3.2, 8);
      paragraphLines(layout, item, { x: MARGIN_X + 18, width: CONTENT_W - 18, size: BODY, lineHeight: BODY_LH, color: INK });
      layout.y += 3;
    }
    layout.y += 3;
  } else {
    layout.ensure(16);
    layout.y += 7;
    layout.rule(MARGIN_X, PAGE_W - MARGIN_X, layout.y, RULE, 0.8);
    layout.y += 9;
  }
}

function addFooters(layout: Layout, title: string) {
  const total = layout.pages.length;
  const titleCodes = encode(title);
  const maxWidth = CONTENT_W - 90;
  let shown = titleCodes;
  if (measure(shown, 0, 8.5) > maxWidth) {
    shown = shown.slice();
    while (shown.length > 1 && measure([...shown, 0x85], 0, 8.5) > maxWidth) shown.pop();
    shown.push(0x85);
  }
  layout.pages.forEach((ops, index) => {
    const label = encode(`Page ${index + 1} / ${total}`);
    const labelWidth = measure(label, 0, 8.5);
    ops.push(`${rgb(RULE)} RG 0.5 w ${num(MARGIN_X)} ${num(PAGE_H - (PAGE_H - 46))} m ${num(PAGE_W - MARGIN_X)} ${num(PAGE_H - (PAGE_H - 46))} l S`);
    ops.push(`${rgb(MUTED)} rg BT /F1 8.5 Tf 1 0 0 1 ${num(MARGIN_X)} 32 Tm ${pdfString(shown)} Tj ET`);
    ops.push(`${rgb(MUTED)} rg BT /F1 8.5 Tf 1 0 0 1 ${num(PAGE_W - MARGIN_X - labelWidth)} 32 Tm ${pdfString(label)} Tj ET`);
  });
}

const hex16 = (text: string) => `<FEFF${Array.from(text).flatMap((char) => {
  const code = char.codePointAt(0) ?? 63;
  if (code > 0xffff) {
    const v = code - 0x10000;
    return [0xd800 + (v >> 10), 0xdc00 + (v & 0x3ff)];
  }
  return [code];
}).map((unit) => unit.toString(16).padStart(4, '0')).join('')}>`;

export function buildPdf(input: ExportInput): Uint8Array {
  const layout = new Layout();
  for (const block of buildDocModel(input)) layoutBlock(layout, block);
  addFooters(layout, input.title);

  const pageCount = layout.pages.length;
  const objects: string[] = [];
  objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objects[2] = `<< /Type /Pages /Kids [${layout.pages.map((_, i) => `${8 + 2 * i} 0 R`).join(' ')}] /Count ${pageCount} >>`;
  ['Helvetica', 'Helvetica-Bold', 'Helvetica-Oblique', 'Helvetica-BoldOblique'].forEach((name, i) => {
    objects[3 + i] = `<< /Type /Font /Subtype /Type1 /BaseFont /${name} /Encoding /WinAnsiEncoding >>`;
  });
  const now = new Date();
  const stamp = `D:${now.getUTCFullYear()}${String(now.getUTCMonth() + 1).padStart(2, '0')}${String(now.getUTCDate()).padStart(2, '0')}${String(now.getUTCHours()).padStart(2, '0')}${String(now.getUTCMinutes()).padStart(2, '0')}${String(now.getUTCSeconds()).padStart(2, '0')}Z`;
  objects[7] = `<< /Title ${hex16(input.title)} /Creator ${hex16('Audio Synthèse')} /Producer ${hex16('Audio Synthèse')} /CreationDate (${stamp}) >>`;
  layout.pages.forEach((ops, i) => {
    const content = ops.join('\n');
    objects[8 + 2 * i] = `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_W} ${PAGE_H}] /Resources << /Font << /F1 3 0 R /F2 4 0 R /F3 5 0 R /F4 6 0 R >> >> /Contents ${9 + 2 * i} 0 R >>`;
    objects[9 + 2 * i] = `<< /Length ${content.length} >>\nstream\n${content}\nendstream`;
  });

  let file = '%PDF-1.4\n%\u00e2\u00e3\u00cf\u00d3\n';
  const offsets: number[] = [];
  for (let id = 1; id < objects.length; id += 1) {
    offsets[id] = file.length;
    file += `${id} 0 obj\n${objects[id]}\nendobj\n`;
  }
  const xrefOffset = file.length;
  file += `xref\n0 ${objects.length}\n0000000000 65535 f \n`;
  for (let id = 1; id < objects.length; id += 1) file += `${String(offsets[id]).padStart(10, '0')} 00000 n \n`;
  file += `trailer\n<< /Size ${objects.length} /Root 1 0 R /Info 7 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  const bytes = new Uint8Array(file.length);
  for (let i = 0; i < file.length; i += 1) bytes[i] = file.charCodeAt(i) & 0xff;
  return bytes;
}

export const PDF_MIME = 'application/pdf';
export const pdfFileName = (title: string) => `${fileBaseName(title)}.pdf`;
