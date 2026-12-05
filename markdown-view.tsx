import type { ReactNode } from 'react';

import { parseBlocks, type ListItem } from '@/lib/markdown';

function renderInline(text: string): ReactNode[] {
  return text.split(/(\*\*[^*]+\*\*|\*[^*\s][^*]*\*)/g).filter(Boolean).map((part, index) => {
    if (part.startsWith('**') && part.endsWith('**') && part.length > 4) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('*') && part.endsWith('*') && part.length > 2) return <em key={index}>{part.slice(1, -1)}</em>;
    return part;
  });
}

function renderItems(items: ListItem[]): ReactNode {
  const ordered = items[0]?.ordered ?? false;
  const children = items.map((item, index) => (
    <li key={index}>
      {renderInline(item.text)}
      {item.children.length > 0 && renderItems(item.children)}
    </li>
  ));
  return ordered ? <ol>{children}</ol> : <ul>{children}</ul>;
}

export function MarkdownView({ text }: { text: string }) {
  const blocks = parseBlocks(text);
  return (
    <>
      {blocks.map((block, index) => {
        if (block.kind === 'rule') return <hr key={index} />;
        if (block.kind === 'heading') {
          if (block.level === 1) return <h3 key={index} className="md-h1">{renderInline(block.text)}</h3>;
          if (block.level === 2) return <h4 key={index} className="md-h2">{renderInline(block.text)}</h4>;
          return <h5 key={index} className="md-h3">{renderInline(block.text)}</h5>;
        }
        if (block.kind === 'list') return <div key={index}>{renderItems(block.items)}</div>;
        return <p key={index}>{renderInline(block.text)}</p>;
      })}
    </>
  );
}
