import { Checkbox, Button as UiButton } from '@helpra/ui/primitives';
import { useMemo, type ReactNode } from "react";
import type { SystemBrowserSource } from "./systemBrowser.types.js";

interface MarkdownProps {
  source?: SystemBrowserSource;
  path: string;
  text: string;
  onFile?: (path: string) => void;
  hideDividers?: boolean;
  documentPaths?: ReadonlySet<string>;
  topicLink?: (href: string) => string | undefined;
  onTopic?: (id: string) => void;
}

function inline(value: string, props: MarkdownProps): ReactNode[] {
  const parts = value.split(/(!?\[[^\]]+\]\([^)]+\)|`[^`]+`|\*\*[^*]+\*\*|~~[^~]+~~|\*[^*]+\*)/g);
  return parts.map((part, index) => {
    if (part.startsWith("`"))
      return <code key={index}>{part.slice(1, -1)}</code>;
    if (part.startsWith("**"))
      return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (part.startsWith("~~") && part.endsWith("~~")) return <del key={index}>{part.slice(2, -2)}</del>;
    if (part.startsWith("*") && part.endsWith("*") && part.length > 2) return <em key={index}>{part.slice(1, -1)}</em>;
    if (part.startsWith("![")) return part.match(/^!\[([^\]]+)\]/)?.[1] ?? part;
    const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
    if (!link) return part;
    const label = link[1],
      href = link[2];
    if (!href || !label) return part;
    const caption = label.startsWith("`") && label.endsWith("`") ? <code>{label.slice(1, -1)}</code> : label;
    const topic = props.topicLink?.(href);
    if (topic && props.onTopic) return (
      <a key={index} href={`#${topic}`} onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        props.onTopic?.(topic);
      }}>{caption}</a>
    );
    if (/^https?:\/\//i.test(href))
      return (
        <a key={index} href={href} target="_blank" rel="noopener noreferrer">
          {caption}
        </a>
      );
    try {
      const target = new URL(href, `https://system.invalid/${props.path}`);
      const member = decodeURIComponent(target.pathname.slice(1));
      if (
        props.onFile && target.origin === "https://system.invalid" &&
        (props.documentPaths?.has(member) || props.source?.catalog.files.some((file) => file.path === member))
      )
        return (
          <UiButton variant="ghost" size="sm"
            type="button"
            className="system-inline-link"
            key={index}
            onClick={() => props.onFile?.(member)}
          >
            {label}
          </UiButton>
        );
    } catch {
      /* Keep unsupported source links readable as text. */
    }
    return <span key={index}>{label}</span>;
  });
}

const listMarker = /^( *)([-+*]|\d+[.)])[ \t]+(.+)/;
const quoteMarker = /^ {0,3}> ?/;
const fenceMarker = /^ {0,3}(`{3,}|~{3,})/;
const divider = /^ {0,3}(?:(?:-\s*){3,}|(?:\*\s*){3,}|(?:_\s*){3,})$/;

function cells(line: string): string[] {
  return line
    .trim()
    .replace(/^\||\|$/g, "")
    .split(/(?<!\\)\|/)
    .map((cell) => cell.replaceAll("\\|", "|").trim());
}

/** Render source Markdown as React text; source HTML and scripts never enter the shell. */
function blocks(props: MarkdownProps, lines = props.text.replace(/\r\n/g, "\n").split("\n"), depth = 0): ReactNode[] {
  const result: ReactNode[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (!line.trim()) {
      index += 1;
      continue;
    }
    const key = index;
    if (divider.test(line)) {
      if (!props.hideDividers) result.push(<hr key={key} />);
      index += 1;
      continue;
    }
    const fence = fenceMarker.exec(line)?.[1];
    if (fence) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length) {
        const next = lines[index] ?? "";
        if (next.trim().startsWith(fence) && [...next.trim()].every(char => char === fence[0])) break;
        code.push(next);
        index += 1;
      }
      index += 1;
      result.push(
        <pre key={key}>
          <code>{code.join("\n")}</code>
        </pre>,
      );
      continue;
    }
    if (
      line.includes("|") &&
      cells(lines[index + 1] ?? "").length === cells(line).length &&
      cells(lines[index + 1] ?? "").every(cell => /^:?-{3,}:?$/.test(cell))
    ) {
      const headers = cells(line),
        rows: string[][] = [];
      index += 2;
      while (index < lines.length && (lines[index] ?? "").includes("|"))
        rows.push(cells(lines[index++] ?? ""));
      result.push(
        <div
          className="system-markdown-table"
          key={key}
          role="region"
          aria-label={headers.join(", ")}
          tabIndex={0}
        >
          <table>
            <thead>
              <tr>
                {headers.map((header, cell) => (
                  <th scope="col" key={cell}>
                    {inline(header, props)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map((row, number) => (
                <tr key={number}>
                  {headers.map((_, cell) =>
                    cell === 0 ? (
                      <th scope="row" key={cell}>
                        {inline(row[cell] ?? "", props)}
                      </th>
                    ) : (
                      <td key={cell}>{inline(row[cell] ?? "", props)}</td>
                    ),
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        </div>,
      );
      continue;
    }
    const heading = line.match(/^ {0,3}(#{1,6})\s+(.+?)(?:\s+#+)?\s*$/);
    if (heading) {
      const level = Math.min(6, (heading[1]?.length ?? 1) + 1);
      const children = inline(heading[2] ?? "", props);
      result.push(
        level <= 3 ? (
          <h3 key={key}>{children}</h3>
        ) : level === 4 ? (
          <h4 key={key}>{children}</h4>
        ) : level === 5 ? (
          <h5 key={key}>{children}</h5>
        ) : (
          <h6 key={key}>{children}</h6>
        ),
      );
      index += 1;
      continue;
    }
    if (quoteMarker.test(line) && depth < 12) {
      const quoted: string[] = [];
      while (index < lines.length && quoteMarker.test(lines[index] ?? "")) {
        quoted.push((lines[index++] ?? "").replace(quoteMarker, ""));
      }
      result.push(<blockquote key={key}>{blocks(props, quoted, depth + 1)}</blockquote>);
      continue;
    }
    const list = listMarker.exec(line);
    if (list?.[1] !== undefined && list[2] && depth < 12) {
      const indent = list[1].length;
      const ordered = /^\d/.test(list[2]);
      const items: ReactNode[] = [];
      while (index < lines.length) {
        const item = listMarker.exec(lines[index] ?? "");
        if (item?.[1]?.length !== indent || !item[2] || /^\d/.test(item[2]) !== ordered) break;
        let text = item[3] ?? "";
        const task = /^\[([ xX])\] /.exec(text);
        const body: string[] = [];
        const continuation = indent + item[2].length + 1;
        index += 1;
        while (index < lines.length) {
          const next = lines[index] ?? "";
          if (next.startsWith(" ".repeat(continuation))) body.push(next.slice(continuation));
          else if (!next.trim() && (lines[index + 1] ?? "").startsWith(" ".repeat(continuation))) body.push("");
          else break;
          index += 1;
        }
        if (task) text = text.slice(task[0].length);
        items.push(
          <li key={items.length}>
            {task ? <Checkbox  disabled checked={task[1] !== " "} /> : null}
            {inline(text, props)}
            {body.length > 0 ? blocks(props, body, depth + 1) : null}
          </li>,
        );
        if (!(lines[index] ?? "").trim() && listMarker.exec(lines[index + 1] ?? "")?.[1]?.length === indent) index += 1;
      }
      result.push(ordered ? <ol key={key} start={parseInt(list[2], 10)}>{items}</ol> : <ul key={key}>{items}</ul>);
      continue;
    }
    const paragraph = [line];
    index += 1;
    while (
      index < lines.length &&
      (lines[index] ?? "").trim() &&
      !divider.test(lines[index] ?? "") &&
      !/^ {0,3}#{1,6}\s/.test(lines[index] ?? "") &&
      !quoteMarker.test(lines[index] ?? "") &&
      !listMarker.test(lines[index] ?? "") &&
      !fenceMarker.test(lines[index] ?? "") &&
      !/^\s*\|/.test(lines[index] ?? "")
    )
      paragraph.push(lines[index++] ?? "");
    result.push(<p key={key}>{inline(paragraph.join(" "), props)}</p>);
  }
  return result;
}

export function SystemMarkdown(props: MarkdownProps) {
  const content = useMemo(
    () => blocks(props),
    [props.text, props.path, props.source, props.onFile, props.hideDividers, props.documentPaths, props.topicLink, props.onTopic],
  );
  return <div className="system-markdown">{content}</div>;
}
