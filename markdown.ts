// Lecture d'un Markdown simple : titres (#, ##, ###), séparateurs (---), listes à puces ou
// numérotées (avec sous-listes), gras (**) et italique (*). Utilisé pour l'affichage et pour les exports.

export type ListItem = { text: string; ordered: boolean; indent: number; children: ListItem[] };
export type Block =
  | { kind: 'heading'; level: 1 | 2 | 3; text: string }
  | { kind: 'rule' }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; items: ListItem[] };

const LIST_LINE = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;

export function parseBlocks(source: string): Block[] {
  const lines = source.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let paragraph: string[] = [];
  let stack: ListItem[] = [];
  let currentList: Extract<Block, { kind: 'list' }> | null = null;

  const flushParagraph = () => {
    if (paragraph.length) blocks.push({ kind: 'paragraph', text: paragraph.join(' ') });
    paragraph = [];
  };
  const endList = () => {
    currentList = null;
    stack = [];
  };
  const nextNonBlankIsList = (from: number) => {
    for (let j = from; j < lines.length; j += 1) {
      if (lines[j].trim()) return LIST_LINE.test(lines[j]);
    }
    return false;
  };

  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (!trimmed) {
      flushParagraph();
      // Une ligne vide ne coupe pas une liste si la suite est encore une liste.
      if (currentList && !nextNonBlankIsList(index + 1)) endList();
      return;
    }
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      flushParagraph();
      endList();
      blocks.push({ kind: 'rule' });
      return;
    }
    const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      endList();
      blocks.push({ kind: 'heading', level: heading[1].length as 1 | 2 | 3, text: heading[2] });
      return;
    }
    const item = LIST_LINE.exec(line);
    if (item) {
      flushParagraph();
      const node: ListItem = { text: item[3], ordered: /\d/.test(item[2]), indent: item[1].replace(/\t/g, '    ').length, children: [] };
      while (stack.length && stack[stack.length - 1].indent >= node.indent) stack.pop();
      const parent = stack[stack.length - 1];
      if (parent) {
        parent.children.push(node);
      } else {
        if (!currentList) {
          currentList = { kind: 'list', items: [] };
          blocks.push(currentList);
        }
        currentList.items.push(node);
      }
      stack.push(node);
      return;
    }
    endList();
    paragraph.push(trimmed);
  });
  flushParagraph();
  return blocks;
}

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function inlineToHtml(text: string): string {
  return escapeHtml(text)
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/\*([^*\s][^*]*)\*/g, '<em>$1</em>');
}

function itemsToHtml(items: ListItem[]): string {
  const tag = items[0]?.ordered ? 'ol' : 'ul';
  const content = items.map((item) => `<li>${inlineToHtml(item.text)}${item.children.length ? itemsToHtml(item.children) : ''}</li>`).join('');
  return `<${tag}>${content}</${tag}>`;
}

// Les titres du Markdown descendent d'un niveau (le titre du document est déjà le niveau 1).
export function markdownToHtml(source: string): string {
  return parseBlocks(source)
    .map((block) => {
      if (block.kind === 'rule') return '<hr />';
      if (block.kind === 'heading') return `<h${block.level + 1}>${inlineToHtml(block.text)}</h${block.level + 1}>`;
      if (block.kind === 'list') return itemsToHtml(block.items);
      return `<p>${inlineToHtml(block.text)}</p>`;
    })
    .join('\n');
}
