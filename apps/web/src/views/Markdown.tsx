import { Fragment, type ComponentChildren } from "preact";
import { Lexer, type MarkedToken, type Token } from "marked";

const BUILTIN_TYPES = new Set(["blockquote", "br", "checkbox", "code", "codespan", "def", "del", "em", "escape", "heading", "hr", "html", "image", "link", "list", "list_item", "paragraph", "space", "strong", "table", "text"]);

function decoded(text: string): string {
  return text.replace(/&(?:#\d+|#x[\da-f]+|[a-z][\da-z]+);/gi, (entity) => new DOMParser().parseFromString(entity, "text/html").body.textContent ?? entity);
}

function safeLink(href: string): string | undefined {
  try {
    const clean = decoded(href);
    const url = new URL(clean, location.href);
    return ["https:", "http:", "mailto:"].includes(url.protocol) ? clean : undefined;
  } catch {
    return undefined;
  }
}

function renderTokens(tokens: readonly Token[], depth = 0): ComponentChildren {
  if (depth > 64) return tokens.map((t) => t.raw).join("");
  return tokens.filter((token): token is MarkedToken => BUILTIN_TYPES.has(token.type)).map((token, index) => <Fragment key={index}>{renderToken(token, depth)}</Fragment>);
}

function renderToken(token: MarkedToken, depth: number): ComponentChildren {
  const children = (tokens: readonly Token[]) => renderTokens(tokens, depth + 1);
  switch (token.type) {
    case "space":
    case "def":
      return null;
    case "text":
      return token.tokens ? children(token.tokens) : decoded(token.text);
    case "escape":
      return token.text;
    case "html":
      return token.text;
    case "paragraph":
      return <p>{children(token.tokens)}</p>;
    case "strong":
      return <strong>{children(token.tokens)}</strong>;
    case "em":
      return <em>{children(token.tokens)}</em>;
    case "del":
      return <del>{children(token.tokens)}</del>;
    case "codespan":
      return <code>{token.text}</code>;
    case "br":
      return <br />;
    case "hr":
      return <hr />;
    case "heading":
      return token.depth === 1 ? <h2>{children(token.tokens)}</h2> : token.depth === 2 ? <h3>{children(token.tokens)}</h3> : <h4>{children(token.tokens)}</h4>;
    case "blockquote":
      return <blockquote>{children(token.tokens)}</blockquote>;
    case "code": {
      const language = token.lang?.split(/\s/)[0] ?? "";
      const lines = token.text.split("\n");
      return <div class="markdown-code">{language && <span class="code-language">{language}</span>}<pre><code>{language === "diff" ? lines.map((line, index) => <span key={index} class={line.startsWith("+") ? "diff-add" : line.startsWith("-") ? "diff-remove" : ""}>{line}{index < lines.length - 1 ? "\n" : ""}</span>) : token.text}</code></pre></div>;
    }
    case "list":
      return token.ordered ? <ol start={token.start || 1}>{token.items.map((item, index) => <Fragment key={index}>{renderToken(item, depth + 1)}</Fragment>)}</ol> : <ul>{token.items.map((item, index) => <Fragment key={index}>{renderToken(item, depth + 1)}</Fragment>)}</ul>;
    case "list_item":
      return <li>{token.task && <span class="task-check" aria-label={token.checked ? "Checked" : "Unchecked"}>{token.checked ? "☑ " : "☐ "}</span>}{children(token.tokens)}</li>;
    case "checkbox":
      return <span class="task-check" aria-label={token.checked ? "Checked" : "Unchecked"}>{token.checked ? "☑ " : "☐ "}</span>;
    case "link": {
      const href = safeLink(token.href);
      return href ? <a href={href} title={token.title ?? undefined} target="_blank" rel="noopener noreferrer">{children(token.tokens)}</a> : children(token.tokens);
    }
    case "image": {
      const href = safeLink(token.href);
      return href ? <a href={href} target="_blank" rel="noopener noreferrer">Image: {token.text || "Open image"}</a> : token.text;
    }
    case "table":
      return <div class="markdown-table"><table><thead><tr>{token.header.map((cell, index) => <th key={index}>{children(cell.tokens)}</th>)}</tr></thead><tbody>{token.rows.map((row, index) => <tr key={index}>{row.map((cell, n) => <td key={n}>{children(cell.tokens)}</td>)}</tr>)}</tbody></table></div>;
    default: {
      const exhaustive: never = token;
      return exhaustive;
    }
  }
}

export function Markdown({ text }: { text: string }) {
  return <div class="markdown">{renderTokens(Lexer.lex(text, { gfm: true, breaks: false, extensions: null }))}</div>;
}
