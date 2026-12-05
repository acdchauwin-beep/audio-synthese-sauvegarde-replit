import type { AudioAnalysis } from '@workspace/api-client-react';
import { parseBlocks, type ListItem } from '@/lib/markdown';

// Contenu d'un document exporté, indépendant du format (Word ou PDF).

export type ExportInput = { title: string; context?: string; createdAt: string; result: AudioAnalysis };

export type Run = { text: string; bold?: boolean; italic?: boolean };
export type ListNode = { runs: Run[]; ordered: boolean; children: ListNode[] };
export type DocBlock =
  | { kind: 'title'; text: string }
  | { kind: 'meta'; text: string }
  | { kind: 'heading'; level: 2 | 3 | 4; runs: Run[] }
  | { kind: 'paragraph'; runs: Run[] }
  | { kind: 'list'; items: ListNode[] }
  | { kind: 'todo'; items: Run[][] }
  | { kind: 'rule' };

// Nom de fichier sûr : lettres sans accent, chiffres, tirets. Certains téléphones perdent le nom
// (et donc l'extension .docx ou .pdf) quand il contient des accents ou des caractères spéciaux.
export function fileBaseName(title: string) {
  const name = title
    .replace(/œ/g, 'oe')
    .replace(/Œ/g, 'OE')
    .replace(/æ/g, 'ae')
    .replace(/Æ/g, 'AE')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60)
    .replace(/-+$/g, '');
  return name || 'synthese';
}

export function formatLongDate(value: string) {
  return new Intl.DateTimeFormat('fr-FR', { dateStyle: 'long' }).format(new Date(value));
}

export function parseInline(text: string): Run[] {
  return text
    .split(/(\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g)
    .filter(Boolean)
    .map((part): Run => {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return { text: part.slice(2, -2), bold: true };
      if (part.startsWith('*') && part.endsWith('*') && part.length > 2) return { text: part.slice(1, -1), italic: true };
      return { text: part };
    });
}

// Sépare une liste en groupes d'éléments de même type (puces ou numéros) : chaque groupe est une liste à part.
export function groupByType(items: ListNode[]): ListNode[][] {
  const groups: ListNode[][] = [];
  for (const item of items) {
    const last = groups[groups.length - 1];
    if (last && last[0].ordered === item.ordered) last.push(item);
    else groups.push([item]);
  }
  return groups;
}

function toListNodes(items: ListItem[]): ListNode[] {
  return items.map((item) => ({ runs: parseInline(item.text), ordered: item.ordered, children: toListNodes(item.children) }));
}

// Le titre généré par l'IA en tête de la synthèse est remplacé par le titre du document.
function stripLeadingHeading(markdown: string) {
  return markdown.replace(/^\s*#\s+.*\n?/, '');
}

export function buildDocModel({ title, context, createdAt, result }: ExportInput): DocBlock[] {
  const blocks: DocBlock[] = [{ kind: 'title', text: title }];
  const meta = [context?.trim(), formatLongDate(createdAt)].filter(Boolean).join(' · ');
  if (meta) blocks.push({ kind: 'meta', text: meta });

  const summary = result.summary.trim();
  if (summary) {
    blocks.push({ kind: 'heading', level: 2, runs: [{ text: 'En bref' }] });
    for (const paragraph of summary.split(/\n{2,}/)) {
      if (paragraph.trim()) blocks.push({ kind: 'paragraph', runs: parseInline(paragraph.replace(/\s*\n\s*/g, ' ').trim()) });
    }
  }
  if (result.keyPoints.length) {
    blocks.push({ kind: 'heading', level: 2, runs: [{ text: 'À retenir' }] });
    blocks.push({ kind: 'list', items: result.keyPoints.map((point) => ({ runs: parseInline(point), ordered: false, children: [] })) });
  }
  const actions = result.actionItems ?? [];
  if (actions.length) {
    blocks.push({ kind: 'heading', level: 2, runs: [{ text: 'Actions à entreprendre' }] });
    blocks.push({ kind: 'todo', items: actions.map((action) => parseInline(action)) });
  }
  const synthesis = stripLeadingHeading(result.detailedSynthesis).trim();
  if (synthesis) {
    blocks.push({ kind: 'heading', level: 2, runs: [{ text: 'Synthèse détaillée' }] });
    for (const block of parseBlocks(synthesis)) {
      if (block.kind === 'rule') blocks.push({ kind: 'rule' });
      else if (block.kind === 'heading') blocks.push({ kind: 'heading', level: (block.level + 1) as 2 | 3 | 4, runs: parseInline(block.text) });
      else if (block.kind === 'list') blocks.push({ kind: 'list', items: toListNodes(block.items) });
      else blocks.push({ kind: 'paragraph', runs: parseInline(block.text) });
    }
  }
  return blocks;
}
