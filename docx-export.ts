import { buildDocModel, fileBaseName, groupByType, type DocBlock, type ExportInput, type ListNode, type Run } from '@/lib/document-model';
import { zipStore } from '@/lib/zip';

// Fabrique un vrai fichier Word (.docx) : une archive ZIP de fichiers XML, sans dépendance.

const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
const R = 'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"';
const XML = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';

function esc(value: string) {
  return value
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function runXml(run: Run, forceBold = false): string {
  const props = `${forceBold || run.bold ? '<w:b/>' : ''}${run.italic ? '<w:i/>' : ''}`;
  return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}<w:t xml:space="preserve">${esc(run.text)}</w:t></w:r>`;
}

const runsXml = (runs: Run[], forceBold = false) => runs.map((run) => runXml(run, forceBold)).join('');
const paragraph = (properties: string, content: string) => `<w:p>${properties ? `<w:pPr>${properties}</w:pPr>` : ''}${content}</w:p>`;

const HEADING_STYLES = { 2: 'Heading1', 3: 'Heading2', 4: 'Heading3' } as const;

function buildBody(blocks: DocBlock[]): { xml: string; orderedLists: number } {
  const parts: string[] = [];
  let nextNumId = 2; // 1 = puces ; 2 et plus = listes numérotées (chacune repart à 1)

  const addList = (items: ListNode[], depth: number) => {
    for (const group of groupByType(items)) {
      const numId = group[0].ordered ? nextNumId++ : 1;
      for (const item of group) {
        parts.push(paragraph(`<w:pStyle w:val="ListParagraph"/><w:numPr><w:ilvl w:val="${Math.min(depth, 8)}"/><w:numId w:val="${numId}"/></w:numPr>`, runsXml(item.runs)));
        if (item.children.length) addList(item.children, depth + 1);
      }
    }
  };

  for (const block of blocks) {
    if (block.kind === 'title') {
      parts.push(paragraph('<w:pStyle w:val="Title"/>', runXml({ text: block.text })));
    } else if (block.kind === 'meta') {
      parts.push(paragraph('<w:spacing w:after="240"/>', `<w:r><w:rPr><w:color w:val="6B7280"/><w:sz w:val="20"/></w:rPr><w:t xml:space="preserve">${esc(block.text)}</w:t></w:r>`));
    } else if (block.kind === 'heading') {
      parts.push(paragraph(`<w:pStyle w:val="${HEADING_STYLES[block.level]}"/>`, runsXml(block.runs)));
    } else if (block.kind === 'paragraph') {
      parts.push(paragraph('', runsXml(block.runs)));
    } else if (block.kind === 'list') {
      addList(block.items, 0);
    } else if (block.kind === 'todo') {
      for (const item of block.items) {
        parts.push(
          paragraph(
            '<w:spacing w:after="60"/><w:ind w:left="397" w:hanging="397"/>',
            `<w:r><w:rPr><w:rFonts w:ascii="Segoe UI Symbol" w:hAnsi="Segoe UI Symbol"/></w:rPr><w:t xml:space="preserve">\u2610\u2002</w:t></w:r>${runsXml(item)}`,
          ),
        );
      }
    } else {
      parts.push(paragraph('<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="1" w:color="D9CFC7"/></w:pBdr><w:spacing w:before="120" w:after="120"/>', ''));
    }
  }
  return { xml: parts.join(''), orderedLists: nextNumId - 2 };
}

function numberingXml(orderedLists: number): string {
  const bulletChars = ['\u2022', '\u2013', '\u2022'];
  const decimalFormats = ['decimal', 'lowerLetter', 'lowerRoman'];
  const levels = (ordered: boolean) =>
    Array.from({ length: 9 }, (_, i) => {
      const format = ordered ? decimalFormats[i % 3] : 'bullet';
      const text = ordered ? `%${i + 1}.` : bulletChars[i % 3];
      return `<w:lvl w:ilvl="${i}"><w:start w:val="1"/><w:numFmt w:val="${format}"/><w:lvlText w:val="${text}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${720 + 360 * i}" w:hanging="360"/></w:pPr></w:lvl>`;
    }).join('');
  const overrides = Array.from({ length: 9 }, (_, i) => `<w:lvlOverride w:ilvl="${i}"><w:startOverride w:val="1"/></w:lvlOverride>`).join('');
  const instances = Array.from({ length: orderedLists }, (_, i) => `<w:num w:numId="${i + 2}"><w:abstractNumId w:val="1"/>${overrides}</w:num>`).join('');
  return `${XML}<w:numbering ${W}><w:abstractNum w:abstractNumId="0"><w:multiLevelType w:val="hybridMultilevel"/>${levels(false)}</w:abstractNum><w:abstractNum w:abstractNumId="1"><w:multiLevelType w:val="hybridMultilevel"/>${levels(true)}</w:abstractNum><w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>${instances}</w:numbering>`;
}

const STYLES = `${XML}<w:styles ${W}>
<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:hAnsi="Calibri" w:eastAsia="Calibri" w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="fr-FR" w:eastAsia="fr-FR" w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="100" w:line="276" w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="10"/><w:qFormat/><w:pPr><w:spacing w:after="60" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr><w:b/><w:color w:val="1F2328"/><w:sz w:val="44"/><w:szCs w:val="44"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:pBdr><w:bottom w:val="single" w:sz="6" w:space="2" w:color="E5DDD5"/></w:pBdr><w:spacing w:before="360" w:after="120"/><w:outlineLvl w:val="0"/></w:pPr><w:rPr><w:b/><w:color w:val="8A4B2D"/><w:sz w:val="30"/><w:szCs w:val="30"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="240" w:after="80"/><w:outlineLvl w:val="1"/></w:pPr><w:rPr><w:b/><w:sz w:val="26"/><w:szCs w:val="26"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="Heading3"><w:name w:val="heading 3"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:uiPriority w:val="9"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:spacing w:before="160" w:after="60"/><w:outlineLvl w:val="2"/></w:pPr><w:rPr><w:b/><w:sz w:val="23"/><w:szCs w:val="23"/></w:rPr></w:style>
<w:style w:type="paragraph" w:styleId="ListParagraph"><w:name w:val="List Paragraph"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="34"/><w:qFormat/><w:pPr><w:spacing w:after="40"/></w:pPr></w:style>
<w:style w:type="paragraph" w:styleId="Footer"><w:name w:val="footer"/><w:basedOn w:val="Normal"/><w:uiPriority w:val="99"/><w:pPr><w:spacing w:after="0"/></w:pPr></w:style>
</w:styles>`;

const FOOTER_RUN = '<w:rPr><w:color w:val="6B7280"/><w:sz w:val="18"/></w:rPr>';
const FOOTER = `${XML}<w:ftr ${W}><w:p><w:pPr><w:pStyle w:val="Footer"/><w:jc w:val="center"/></w:pPr><w:r>${FOOTER_RUN}<w:t xml:space="preserve">Page </w:t></w:r><w:fldSimple w:instr=" PAGE "><w:r>${FOOTER_RUN}<w:t>1</w:t></w:r></w:fldSimple><w:r>${FOOTER_RUN}<w:t xml:space="preserve"> / </w:t></w:r><w:fldSimple w:instr=" NUMPAGES "><w:r>${FOOTER_RUN}<w:t>1</w:t></w:r></w:fldSimple></w:p></w:ftr>`;

const CONTENT_TYPES = `${XML}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/><Override PartName="/word/footer1.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml"/><Override PartName="/docProps/core.xml" ContentType="application/vnd.openxmlformats-package.core-properties+xml"/><Override PartName="/docProps/app.xml" ContentType="application/vnd.openxmlformats-officedocument.extended-properties+xml"/></Types>`;

const PACKAGE_RELS = `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties" Target="docProps/core.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties" Target="docProps/app.xml"/></Relationships>`;

const DOCUMENT_RELS = `${XML}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/><Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer" Target="footer1.xml"/></Relationships>`;

const APP = `${XML}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"><Application>Audio Synthèse</Application></Properties>`;

// Page A4, marges de 2 cm.
const SECTION = '<w:sectPr><w:footerReference w:type="default" r:id="rId3"/><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="1134" w:bottom="1134" w:left="1134" w:header="567" w:footer="567" w:gutter="0"/></w:sectPr>';

export function buildDocx(input: ExportInput): Uint8Array {
  const body = buildBody(buildDocModel(input));
  const encoder = new TextEncoder();
  const created = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const core = `${XML}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><dc:title>${esc(input.title)}</dc:title><dc:creator>Audio Synthèse</dc:creator><dcterms:created xsi:type="dcterms:W3CDTF">${created}</dcterms:created></cp:coreProperties>`;
  const document = `${XML}<w:document ${W} ${R}><w:body>${body.xml}${SECTION}</w:body></w:document>`;

  const files: Array<[string, string]> = [
    ['[Content_Types].xml', CONTENT_TYPES],
    ['_rels/.rels', PACKAGE_RELS],
    ['word/document.xml', document],
    ['word/_rels/document.xml.rels', DOCUMENT_RELS],
    ['word/styles.xml', STYLES],
    ['word/numbering.xml', numberingXml(body.orderedLists)],
    ['word/footer1.xml', FOOTER],
    ['docProps/core.xml', core],
    ['docProps/app.xml', APP],
  ];
  return zipStore(files.map(([name, content]) => ({ name, data: encoder.encode(content) })));
}

export const DOCX_MIME = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
export const docxFileName = (title: string) => `${fileBaseName(title)}.docx`;
