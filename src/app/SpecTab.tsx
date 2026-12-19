/*
 * Built-in "Стандарт 0.10" panel tab: renders `docs/ostis-0.10-spec.md` using the pure
 * `specMarkdown.ts` AST (no HTML injection), with live canvas SCg glyphs, section
 * navigation, code copy, and one-click loading of valid SCs 0.10 examples onto the canvas.
 */

import { Fragment, useEffect, useMemo, useRef, useState } from 'react';
import specSource from '../../docs/ostis-0.10-spec.md?raw';
import type { RenderTheme } from '../rendering/alphabet.ts';
import { ScgGlyph } from './ScgGlyph.tsx';
import { SPEC_GLYPH_MAP } from './specGlyphs.ts';
import { parseSpecMarkdown, type InlineNode, type MarkdownBlock } from './specMarkdown.ts';

interface SpecTabProps {
  readonly theme: RenderTheme;
  readonly onLoadScsExample?: (scsText: string, fileName: string) => void;
  readonly onToast: (msg: string) => void;
}

function renderInlines(nodes: readonly InlineNode[], theme: RenderTheme) {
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
      case 'em':
        return <em key={i}>{node.value}</em>;
      case 'link':
        return (
          <a key={i} href={node.href} target="_blank" rel="noopener noreferrer" className="spec-link">
            {node.label}
          </a>
        );
      case 'glyph': {
        const def = Object.hasOwn(SPEC_GLYPH_MAP, node.glyphId) ? SPEC_GLYPH_MAP[node.glyphId] : undefined;
        if (def === undefined) return <Fragment key={i}>{node.alt}</Fragment>;
        return (
          <span key={i} className="spec-glyph-chip" title={node.alt} aria-label={node.alt}>
            <ScgGlyph kind={def.kind} scType={def.scType} theme={theme} size={30} />
          </span>
        );
      }
    }
  });
}

/** Built-in interactive OSTIS 0.10 specification tab with live SCg glyphs and runnable SCs examples. */
export function SpecTab({ theme, onLoadScsExample, onToast }: SpecTabProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const mountedRef = useRef(true);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [copiedIdx, setCopiedIdx] = useState<number | null>(null);
  const parsed = useMemo(() => parseSpecMarkdown(specSource), []);
  const tocHeadings = useMemo(() => parsed.headings.filter((h) => h.level === 2), [parsed]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copyTimerRef.current !== null) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
    };
  }, []);

  const scrollToHeading = (slug: string): void => {
    const headings = containerRef.current?.querySelectorAll<HTMLElement>('[data-spec-heading]');
    if (headings === undefined) return;
    for (const heading of headings) {
      if (heading.dataset['specHeading'] === slug) {
        heading.scrollIntoView({ behavior: 'smooth', block: 'start' });
        return;
      }
    }
  };

  const handleCopy = async (code: string, index: number): Promise<void> => {
    try {
      await navigator.clipboard.writeText(code);
      if (!mountedRef.current) return;
      setCopiedIdx(index);
      onToast('Фрагмент SCs скопирован');
      if (copyTimerRef.current !== null) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopiedIdx((cur) => (cur === index ? null : cur));
      }, 1500);
    } catch {
      if (!mountedRef.current) return;
      onToast('Не удалось скопировать фрагмент');
    }
  };

  const renderBlock = (block: MarkdownBlock, idx: number) => {
    switch (block.kind) {
      case 'heading': {
        if (block.level === 1) {
          return (
            <h1 key={idx} data-spec-heading={block.slug} className="spec-h1">
              {renderInlines(block.inlines, theme)}
            </h1>
          );
        }
        if (block.level === 2) {
          return (
            <h2 key={idx} data-spec-heading={block.slug} className="spec-h2">
              {renderInlines(block.inlines, theme)}
            </h2>
          );
        }
        if (block.level === 3) {
          return (
            <h3 key={idx} data-spec-heading={block.slug} className="spec-h3">
              {renderInlines(block.inlines, theme)}
            </h3>
          );
        }
        return (
          <h4 key={idx} data-spec-heading={block.slug} className="spec-h4">
            {renderInlines(block.inlines, theme)}
          </h4>
        );
      }
      case 'paragraph':
        return (
          <p key={idx} className="spec-p">
            {renderInlines(block.inlines, theme)}
          </p>
        );
      case 'blockquote':
        return (
          <blockquote key={idx} className="spec-blockquote">
            {renderInlines(block.inlines, theme)}
          </blockquote>
        );
      case 'list': {
        const Tag = block.ordered ? 'ol' : 'ul';
        return (
          <Tag key={idx} className="spec-list">
            {block.items.map((item, liIdx) => (
              <li key={liIdx}>{renderInlines(item, theme)}</li>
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
                    <th key={cIdx}>{renderInlines(cell, theme)}</th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {block.rows.map((row, rIdx) => (
                  <tr key={rIdx}>
                    {block.headers.map((_, cIdx) => (
                      <td key={cIdx}>{renderInlines(row[cIdx] ?? [], theme)}</td>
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
