/*
 * Built-in "Стандарт 0.10" panel tab: renders `docs/ostis-0.10-spec.md` using the pure
 * `specMarkdown.ts` AST (no HTML injection), with section navigation, code copy, and one-click
 * loading of valid SCs 0.10 examples onto the canvas.
 */

import { Fragment, useMemo, useRef, useState } from 'react';
import specSource from '../../docs/ostis-0.10-spec.md?raw';
import { parseSpecMarkdown, type InlineNode, type MarkdownBlock } from './specMarkdown.ts';

interface SpecTabProps {
  readonly onLoadScsExample?: (scsText: string, fileName: string) => void;
  readonly onToast: (msg: string) => void;
}

function renderInlines(nodes: readonly InlineNode[]) {
  return nodes.map((node, i) => {
    switch (node.kind) {
      case 'text':
        return <Fragment key={i}>{node.value}</Fragment>;
      case 'code':
        return (
          <code key={i} className="spec-inline-code">
            {node.value}
          </code>
        );
      case 'strong':
        return <strong key={i}>{node.value}</strong>;
      case 'link':
        return (
          <a key={i} href={node.href} target="_blank" rel="noopener noreferrer" className="spec-link">
            {node.label}
          </a>
        );
    }
  });
}

export function SpecTab({ onLoadScsExample, onToast }: SpecTabProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const parsed = useMemo(() => parseSpecMarkdown(specSource), []);
  const tocHeadings = useMemo(() => parsed.headings.filter((h) => h.level === 2), [parsed]);

  const scrollToHeading = (slug: string): void => {
    const target = containerRef.current?.querySelector<HTMLElement>(`[data-spec-heading="${slug}"]`);
    target?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  const handleCopy = async (code: string, index: number): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code);
      setCopiedIdx(index);
      onToast('Фрагмент SCs скопирован');
      setTimeout(() => setCopiedIdx((cur) => (cur === index ? null : cur)), 1500);
    } catch {
      onToast('Не удалось скопировать фрагмент');
    }
  };

  const renderBlock = (block: MarkdownBlock, idx: number) => {
    switch (block.kind) {
      case 'heading': {
        if (block.level === 1) {
          return (
            <h1 key={idx} data-spec-heading={block.slug} className="spec-h1">
              {renderInlines(block.inlines)}
            </h1>
          );
        }
        if (block.level === 2) {
          return (
            <h2 key={idx} data-spec-heading={block.slug} className="spec-h2">
              {renderInlines(block.inlines)}
            </h2>
          );
        }
        return (
          <h3 key={idx} data-spec-heading={block.slug} className="spec-h3">
            {renderInlines(block.inlines)}
          </h3>
        );
      }
      case 'paragraph':
        return (
          <p key={idx} className="spec-p">
            {renderInlines(block.inlines)}
          </p>
        );
      case 'blockquote':
        return (
          <blockquote key={idx} className="spec-blockquote">
            {renderInlines(block.inlines)}
          </blockquote>
        );
      case 'list': {
        const Tag = block.ordered ? 'ol' : 'ul';
        return (
          <Tag key={idx} className="spec-list">
            {block.items.map((item, liIdx) => (
              <li key={liIdx}>{renderInlines(item)}</li>
            ))}
          </Tag>
        );
      }
      case 'table':
        return (
          <div key={idx} className="spec-table-wrap">
            <table className="spec-table">
              <thead>
                <tr>
                  {block.headers.map((cell, cIdx) => (
                    <th key={cIdx}>{renderInlines(cell)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {block.headers.map((_, cIdx) => (
                      <td key={cIdx}>{renderInlines(row[cIdx] ?? [])}</td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      case 'code': {
        const isScs = block.lang === 'scs';
        const canLoad = isScs && !block.invalid && onLoadScsExample !== undefined;
        const badgeText = block.invalid ? 'Невалидный SCs' : isScs ? 'SCs 0.10' : block.lang || 'Код';
        return (
          <div key={idx} className={`spec-code-block ${block.invalid ? 'spec-code-invalid' : ''}`}>
            <div className="spec-code-header">
              <span className="spec-code-badge">{badgeText}</span>
              <div className="spec-code-actions">
                <button
                  type="button"
                  className="spec-mini-btn"
                  onClick={() => void handleCopy(block.code, block.index)}
                >
                  {copiedIdx === block.index ? 'Скопировано' : 'Копировать'}
                </button>
                {canLoad && (
                  <button
                    type="button"
                    className="spec-mini-btn accent"
                    onClick={() => onLoadScsExample(block.code, `spec_example_${block.index + 1}.scs`)}
                  >
                    На холст
                  </button>
                )}
              </div>
            </div>
            <pre className="scs-code spec-pre">{block.code}</pre>
          </div>
        );
      }
    }
  };

  return (
    <div ref={containerRef} className="panel-body spec-tab">
      {tocHeadings.length > 0 && (
        <nav className="spec-toc" aria-label="Разделы спецификации OSTIS 0.10">
          <div className="spec-toc-title">Содержание стандарта 0.10</div>
          <div className="spec-toc-links">
            {tocHeadings.map((h) => (
              <button key={h.slug} type="button" className="spec-toc-btn" onClick={() => scrollToHeading(h.slug)}>
                {h.text}
              </button>
            ))}
          </div>
        </nav>
      )}
      <article className="spec-content">{parsed.blocks.map(renderBlock)}</article>
    </div>
  );
}
