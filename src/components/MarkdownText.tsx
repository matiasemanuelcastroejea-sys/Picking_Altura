import React from 'react';

interface MarkdownTextProps {
  text: string;
  className?: string;
}

function renderInline(line: string): React.ReactNode[] {
  const nodes: React.ReactNode[] = [];
  // Matches **bold** or `code`
  const tokenRegex = /(\*\*[^*]+\*\*|`[^`]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    if (token.startsWith('**') && token.endsWith('**')) {
      nodes.push(
        <strong key={key++} className="font-bold text-slate-950">
          {token.slice(2, -2)}
        </strong>
      );
    } else if (token.startsWith('`') && token.endsWith('`')) {
      nodes.push(
        <code
          key={key++}
          className="font-mono text-[0.9em] bg-slate-100 text-slate-900 px-1.5 py-0.5 rounded border border-slate-200 tabular-nums"
        >
          {token.slice(1, -1)}
        </code>
      );
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }

  return nodes;
}

export const MarkdownText: React.FC<MarkdownTextProps> = ({ text, className = '' }) => {
  const lines = text.split('\n');
  const elements: React.ReactNode[] = [];
  let listItems: React.ReactNode[] = [];

  const flushList = (keyPrefix: number) => {
    if (listItems.length > 0) {
      elements.push(
        <ul key={`ul-${keyPrefix}`} className="my-1.5 space-y-1 pl-4 list-disc marker:text-orange-600">
          {listItems}
        </ul>
      );
      listItems = [];
    }
  };

  lines.forEach((rawLine, idx) => {
    const line = rawLine.trimEnd();
    const trimmed = line.trim();

    if (!trimmed) {
      flushList(idx);
      elements.push(<div key={`sp-${idx}`} className="h-1.5" />);
      return;
    }

    const bulletMatch = trimmed.match(/^[-*•]\s+(.*)$/);
    if (bulletMatch) {
      listItems.push(
        <li key={`li-${idx}`} className="leading-relaxed">
          {renderInline(bulletMatch[1])}
        </li>
      );
      return;
    }

    const numMatch = trimmed.match(/^\d+\.\s+(.*)$/);
    if (numMatch) {
      listItems.push(
        <li key={`li-${idx}`} className="leading-relaxed">
          {renderInline(numMatch[1])}
        </li>
      );
      return;
    }

    flushList(idx);

    const headingMatch = trimmed.match(/^#{1,3}\s+(.*)$/);
    if (headingMatch) {
      elements.push(
        <p key={`h-${idx}`} className="font-bold text-slate-950 text-[15px] mt-2 mb-1">
          {renderInline(headingMatch[1])}
        </p>
      );
      return;
    }

    elements.push(
      <p key={`p-${idx}`} className="leading-relaxed">
        {renderInline(trimmed)}
      </p>
    );
  });

  flushList(lines.length);

  return <div className={`text-sm sm:text-[15px] text-slate-800 space-y-0.5 ${className}`}>{elements}</div>;
};
