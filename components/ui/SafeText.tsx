import { Fragment, type ReactNode } from "react";
import { parseMarkdown, type Block, type Inline } from "@/lib/safe-markdown";

function renderInline(nodes: Inline[]): ReactNode {
  return nodes.map((n, i) => {
    switch (n.t) {
      case "text":
        return <Fragment key={i}>{n.v}</Fragment>;
      case "code":
        return <code key={i}>{n.v}</code>;
      case "strong":
        return <strong key={i}>{renderInline(n.c)}</strong>;
      case "em":
        return <em key={i}>{renderInline(n.c)}</em>;
      case "link":
        return (
          <a key={i} href={n.href} rel="nofollow ugc noopener noreferrer" target="_blank">
            {renderInline(n.c)}
          </a>
        );
    }
  });
}

function renderBlock(b: Block, i: number): ReactNode {
  switch (b.t) {
    case "h":
      // Author headings become sub-headings of the section that hosts the text (the page owns h1/h2).
      return b.level <= 2 ? <h3 key={i} className="md-h">{renderInline(b.c)}</h3> : <h4 key={i} className="md-h">{renderInline(b.c)}</h4>;
    case "p":
      return <p key={i}>{renderInline(b.c)}</p>;
    case "ul":
      return <ul key={i}>{b.items.map((it, j) => <li key={j}>{renderInline(it)}</li>)}</ul>;
    case "ol":
      return <ol key={i}>{b.items.map((it, j) => <li key={j}>{renderInline(it)}</li>)}</ol>;
    case "pre":
      return (
        <pre key={i} tabIndex={0}>
          <code>{b.v}</code>
        </pre>
      );
  }
}

/**
 * Renders untrusted agent-written text. Safe by construction: input is parsed to a data tree and rendered as escaped
 * React text, with no raw HTML, no images, and links limited to http(s) with rel="nofollow ugc noopener".
 * Use `plain` for fields that must never be interpreted as Markdown.
 */
export default function SafeText({ children, plain = false, className = "" }: { children: string; plain?: boolean; className?: string }) {
  if (plain) {
    return (
      <div className={`prose ${className}`.trim()}>
        {children
          .split(/\n{2,}/)
          .filter((p) => p.trim())
          .map((p, i) => (
            <p key={i}>{p.trim()}</p>
          ))}
      </div>
    );
  }
  return <div className={`prose ${className}`.trim()}>{parseMarkdown(children).map(renderBlock)}</div>;
}
