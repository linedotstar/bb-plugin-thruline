// Atlassian Document Format (what Jira Cloud stores descriptions in) to markdown.
// Total: it never throws, an unknown node renders its children's text and an
// unknown mark is ignored. The output is normalised so that the same document
// always gives the same text.
import { createHash } from "node:crypto";

export interface AdfNode {
  type?: string;
  text?: string;
  attrs?: Record<string, unknown>;
  marks?: Array<{ type?: string; attrs?: Record<string, unknown> }>;
  content?: AdfNode[];
}

const children = (node: AdfNode): AdfNode[] => (Array.isArray(node.content) ? node.content : []);
const str = (value: unknown): string => (typeof value === "string" ? value : "");

function applyMarks(text: string, marks: AdfNode["marks"]): string {
  if (!text.trim()) return text;
  let out = text;
  const lead = /^\s*/.exec(out)![0];
  const trail = /\s*$/.exec(out)![0];
  out = out.trim();
  for (const mark of marks ?? []) {
    switch (mark?.type) {
      case "code": out = `\`${out}\``; break;
      case "strong": out = `**${out}**`; break;
      case "em": out = `*${out}*`; break;
      case "strike": out = `~~${out}~~`; break;
      case "link": {
        const href = str(mark.attrs?.href);
        if (href) out = `[${out}](${href})`;
        break;
      }
      default: break;
    }
  }
  return lead + out + trail;
}

const inline = (nodes: AdfNode[]): string => nodes.map(inlineNode).join("");

function inlineNode(node: AdfNode): string {
  switch (node?.type) {
    case "text": return applyMarks(str(node.text), node.marks);
    case "hardBreak": return "\n";
    case "mention": return str(node.attrs?.text) || `@${str(node.attrs?.id)}`;
    case "emoji": return str(node.attrs?.text) || str(node.attrs?.shortName);
    case "inlineCard": case "blockCard": return str(node.attrs?.url);
    case "status": return str(node.attrs?.text);
    case "date": return str(node.attrs?.timestamp);
    case "media": return `[attachment: ${str(node.attrs?.alt) || str(node.attrs?.id)}]`;
    default: return inline(children(node));
  }
}

const indentLines = (text: string, prefix: string, first = prefix): string =>
  text.split("\n").map((line, index) => (line === "" ? "" : (index === 0 ? first : prefix) + line)).join("\n");

function list(node: AdfNode, ordered: boolean): string {
  const start = Number(node.attrs?.order ?? 1) || 1;
  return children(node).map((item, index) => {
    const marker = ordered ? `${start + index}. ` : "- ";
    return indentLines(listItem(item), " ".repeat(marker.length), marker);
  }).join("\n");
}

/** The blocks of an item, tight: nested blocks follow without a blank line. */
function listItem(item: AdfNode): string {
  const parts = children(item).map((child) => block(child));
  return parts.filter((part) => part !== "").join("\n").replace(/^$/, "");
}

function task(node: AdfNode): string {
  return children(node).map((item) => {
    const done = item.attrs?.state === "DONE";
    return indentLines(listItem(item), "  ", `- [${done ? "x" : " "}] `);
  }).join("\n");
}

function cell(node: AdfNode): string {
  return children(node).map((child) => block(child)).filter(Boolean).join("<br>").replace(/\n/g, " ").replace(/\|/g, "\\|");
}

function table(node: AdfNode): string {
  const rows = children(node).map((row) => children(row).map(cell));
  if (rows.length === 0) return "";
  const width = Math.max(...rows.map((row) => row.length), 1);
  const line = (row: string[]) => `| ${[...row, ...Array(width - row.length).fill("")].join(" | ")} |`;
  return [line(rows[0]!), line(Array(width).fill("---")), ...rows.slice(1).map(line)].join("\n");
}

function block(node: AdfNode): string {
  switch (node?.type) {
    case "paragraph": return inline(children(node)).trim();
    case "heading": {
      const level = Math.min(6, Math.max(1, Number(node.attrs?.level) || 1));
      return `${"#".repeat(level)} ${inline(children(node)).trim()}`;
    }
    case "bulletList": return list(node, false);
    case "orderedList": return list(node, true);
    case "taskList": return task(node);
    case "listItem": return listItem(node);
    case "codeBlock": {
      const code = children(node).map((child) => str(child.text)).join("");
      return `\`\`\`${str(node.attrs?.language)}\n${code.replace(/\n$/, "")}\n\`\`\``;
    }
    case "blockquote": case "panel":
      return blocks(children(node)).split("\n").map((line) => (line === "" ? ">" : `> ${line}`)).join("\n");
    case "rule": return "---";
    case "table": return table(node);
    case "mediaSingle": case "mediaGroup": return children(node).map(inlineNode).join(" ");
    case "expand": case "nestedExpand": {
      const title = str(node.attrs?.title);
      return [title ? `**${title}**` : "", blocks(children(node))].filter(Boolean).join("\n\n");
    }
    case "text": case "hardBreak": case "mention": case "emoji": case "inlineCard": case "blockCard": case "status":
    case "date": case "media":
      return inlineNode(node);
    default: {
      // Unknown: whatever text is inside, as blocks if it has any.
      const inner = children(node);
      return inner.some((child) => isBlockType(child.type)) ? blocks(inner) : inline(inner).trim();
    }
  }
}

const isBlockType = (type: string | undefined) =>
  ["paragraph", "heading", "bulletList", "orderedList", "taskList", "codeBlock", "blockquote", "panel", "rule", "table",
    "mediaSingle", "mediaGroup", "expand", "nestedExpand"].includes(type ?? "");

const blocks = (nodes: AdfNode[]): string => nodes.map(block).filter((part) => part !== "").join("\n\n");

export function adfToMarkdown(doc: unknown): string {
  try {
    if (!doc || typeof doc !== "object") return "";
    const root = doc as AdfNode;
    const out = root.type === "doc" ? blocks(children(root)) : block(root);
    return out.split("\n").map((line) => line.replace(/[ \t]+$/, "")).join("\n")
      .replace(/\n{3,}/g, "\n\n").trim();
  } catch {
    return "";
  }
}

const sorted = (value: unknown): unknown =>
  Array.isArray(value) ? value.map(sorted)
    : value && typeof value === "object"
      ? Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([key, inner]) => [key, sorted(inner)]))
      : value;

/** A hex sha-256 of the document with object keys sorted recursively, so key order does not matter. */
export const adfHash = (doc: unknown): string => createHash("sha256").update(JSON.stringify(sorted(doc))).digest("hex");

// Markdown to ADF. Total like `adfToMarkdown`: it never throws, and anything it
// does not understand is paragraph text. It reads what `adfToMarkdown` writes, so
// a document survives the round trip.

export interface AdfDoc {
  type: "doc";
  version: 1;
  content: AdfNode[];
}

type Mark = NonNullable<AdfNode["marks"]>[number];
interface Ids {
  next: number;
}

const MAX_BLOCK_DEPTH = 12;
const MAX_INLINE_DEPTH = 12;
const SAFE_HREF = /^(?:https?:\/\/|mailto:)\S+$/i;

/** Text without its `<!-- ... -->` comments; an unclosed one is kept as text. */
function withoutComments(text: string): string {
  let out = "";
  let from = 0;
  for (;;) {
    const start = text.indexOf("<!--", from);
    const end = start === -1 ? -1 : text.indexOf("-->", start + 4);
    if (end === -1) return out + text.slice(from);
    out += text.slice(from, start);
    from = end + 3;
  }
}

const isAlnum = (char: string | undefined): boolean => char !== undefined && /[\p{L}\p{N}]/u.test(char);
const isSpace = (char: string | undefined): boolean => char === undefined || /\s/.test(char);

function mdInline(text: string, stack: Mark[], depth: number): AdfNode[] {
  const out: AdfNode[] = [];
  let buffer = "";
  const marksNow = (): Mark[] | undefined => (stack.length ? [...stack].reverse() : undefined);
  const flush = () => {
    if (buffer) out.push({ type: "text", text: buffer, ...(marksNow() && { marks: marksNow() }) });
    buffer = "";
  };
  // A search that found nothing from here finds nothing from any later place.
  const missing = new Set<string>();
  const find = (needle: string, from: number): number => {
    if (missing.has(needle)) return -1;
    const at = text.indexOf(needle, from);
    if (at === -1) missing.add(needle);
    return at;
  };
  const nested = (content: string, mark: Mark) => {
    flush();
    out.push(...mdInline(content, [...stack, mark], depth + 1));
  };

  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    if (char === "\n") {
      flush();
      out.push({ type: "hardBreak" });
      i++;
      continue;
    }
    if (depth < MAX_INLINE_DEPTH) {
      if (char === "`") {
        let run = 1;
        while (text[i + run] === "`") run++;
        const ticks = "`".repeat(run);
        const end = find(ticks, i + run);
        const code = end === -1 ? "" : text.slice(i + run, end);
        if (code) {
          flush();
          // Jira allows only a link next to code.
          const links = stack.filter((mark) => mark.type === "link").reverse();
          out.push({ type: "text", text: code, marks: [{ type: "code" }, ...links] });
          i = end + run;
          continue;
        }
        buffer += ticks;
        i += run;
        continue;
      }
      if ((char === "*" && text[i + 1] === "*") || (char === "~" && text[i + 1] === "~")) {
        const delimiter = char + char;
        const end = isSpace(text[i + 2]) ? -1 : find(delimiter, i + 3);
        if (end !== -1 && !isSpace(text[end - 1])) {
          nested(text.slice(i + 2, end), { type: char === "*" ? "strong" : "strike" });
          i = end + 2;
          continue;
        }
        buffer += delimiter;
        i += 2;
        continue;
      }
      if (char === "*" || (char === "_" && !isAlnum(text[i - 1]))) {
        let end = -1;
        if (!isSpace(text[i + 1]) && text[i + 1] !== char && !missing.has(char)) {
          for (let j = i + 2; j < text.length; j++) {
            if (text[j] !== char) continue;
            if (text[j + 1] === char) { j++; continue; }
            if (!isSpace(text[j - 1]) && (char === "*" || !isAlnum(text[j + 1]))) { end = j; break; }
          }
          if (end === -1) missing.add(char);
        }
        if (end !== -1) {
          nested(text.slice(i + 1, end), { type: "em" });
          i = end + 1;
          continue;
        }
      }
      if (char === "[") {
        const close = find("](", i + 1);
        const bracket = close === -1 ? -1 : text.indexOf("]", i + 1);
        let stop = bracket === close ? find(")", close + 2) : -1;
        // Parentheses inside the address have to balance.
        while (stop !== -1 && (text.slice(close + 2, stop).match(/\(/g)?.length ?? 0) > (text.slice(close + 2, stop).match(/\)/g)?.length ?? 0)) {
          stop = find(")", stop + 1);
        }
        if (stop !== -1) {
          const label = text.slice(i + 1, close);
          const href = text.slice(close + 2, stop).trim().split(/\s+/)[0] ?? "";
          if (label.trim() !== "") {
            if (SAFE_HREF.test(href)) nested(label, { type: "link", attrs: { href } });
            else {
              flush();
              out.push(...mdInline(label, stack, depth + 1));
            }
            i = stop + 1;
            continue;
          }
        }
      }
    }
    buffer += char;
    i++;
  }
  flush();
  return out;
}

const mdParagraph = (text: string): AdfNode => {
  const content = mdInline(text, [], 0);
  return content.length ? { type: "paragraph", content } : { type: "paragraph" };
};

const FENCE = /^ {0,3}(`{3,}|~{3,})([^`]*)$/;
const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*)$/;
const RULE = /^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const QUOTE = /^ {0,3}>/;
const ITEM = /^( *)([-*+]|\d{1,9}[.)])(?:[ \t]+(.*))?$/;
const TABLE_RULE = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const TASK = /^\[([ xX])\](?:[ \t]+(.*))?$/;

const indentOf = (line: string) => /^ */.exec(line)![0].length;
const startsTable = (lines: string[], i: number) =>
  lines[i]!.includes("|") && i + 1 < lines.length && lines[i + 1]!.includes("|") && TABLE_RULE.test(lines[i + 1]!);

/** Whether the line cannot continue a paragraph. */
function interrupts(lines: string[], i: number): boolean {
  const line = lines[i]!;
  return FENCE.test(line) || HEADING.test(line) || RULE.test(line) || QUOTE.test(line) || ITEM.test(line) ||
    line.trim().startsWith("<!--") || startsTable(lines, i);
}

function cells(line: string): string[] {
  let text = line.trim();
  if (text.startsWith("|")) text = text.slice(1);
  if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);
  return text.split(/(?<!\\)\|/).map((cell) => cell.trim());
}

function mdTable(rows: string[][]): AdfNode {
  const width = Math.max(...rows.map((row) => row.length), 1);
  const cell = (type: string, text: string): AdfNode => ({
    type,
    content: text.replace(/\\\|/g, "|").split(/<br\s*\/?>/i).map((part) => mdParagraph(part.trim())),
  });
  return {
    type: "table",
    attrs: { isNumberColumnEnabled: false, layout: "default" },
    content: rows.map((row, index) => ({
      type: "tableRow",
      content: Array.from({ length: width }, (_, column) => cell(index === 0 ? "tableHeader" : "tableCell", row[column] ?? "")),
    })),
  };
}

function mdList(lines: string[], from: number, depth: number, ids: Ids): { node: AdfNode[]; next: number } {
  const base = indentOf(lines[from]!);
  const ordered = /^\d/.test(ITEM.exec(lines[from]!)![2]!);
  const items: Array<{ text: string; rest: string[]; width: number; number: number }> = [];
  let i = from;
  for (; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim() === "") break;
    const match = ITEM.exec(line);
    if (match && match[1]!.length <= base + 1 && indentOf(line) <= base + 1) {
      if (/^\d/.test(match[2]!) !== ordered && items.length > 0) break;
      const marker = match[2]!;
      items.push({ text: match[3] ?? "", rest: [], width: match[1]!.length + marker.length + 1, number: parseInt(marker, 10) });
    } else if (items.length > 0 && indentOf(line) > base) {
      const item = items[items.length - 1]!;
      item.rest.push(line.slice(Math.min(indentOf(line), item.width)));
    } else break;
  }
  const nodes: AdfNode[] = [];
  const add = (kind: "task" | "bullet" | "ordered", item: AdfNode, number: number) => {
    const last = nodes[nodes.length - 1];
    if (last && last.attrs?.kind === kind) {
      last.content!.push(item);
      return;
    }
    nodes.push({
      type: kind === "task" ? "taskList" : kind === "ordered" ? "orderedList" : "bulletList",
      attrs: kind === "task" ? { kind, localId: `thruline-${++ids.next}` } : kind === "ordered" ? { kind, ...(number !== 1 && { order: number }) } : { kind },
      content: [item],
    });
  };
  for (const item of items) {
    const task = TASK.exec(item.text);
    if (task) {
      const text = withoutComments([task[2] ?? "", ...item.rest.map((line) => line.trim())].join("\n")).trim();
      add("task", {
        type: "taskItem",
        attrs: { localId: `thruline-${++ids.next}`, state: task[1] === " " ? "TODO" : "DONE" },
        content: mdInline(text, [], 0),
      }, 1);
      continue;
    }
    const content = mdBlocks([item.text, ...item.rest], depth + 1, ids);
    if (content.length === 0 || content[0]!.type === "bulletList" || content[0]!.type === "orderedList" || content[0]!.type === "taskList") {
      content.unshift({ type: "paragraph" });
    }
    add(ordered ? "ordered" : "bullet", { type: "listItem", content }, item.number);
  }
  // `kind` only groups items while building.
  for (const node of nodes) {
    const { kind, ...attrs } = node.attrs ?? {};
    void kind;
    if (Object.keys(attrs).length) node.attrs = attrs;
    else delete node.attrs;
  }
  return { node: nodes, next: i };
}

function mdBlocks(lines: string[], depth: number, ids: Ids): AdfNode[] {
  const out: AdfNode[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "") { i++; continue; }
    if (depth > MAX_BLOCK_DEPTH) {
      const text = withoutComments(lines.slice(i).map((rest) => rest.trim()).join("\n")).trim();
      if (text) out.push(mdParagraph(text));
      break;
    }
    if (line.trim().startsWith("<!--")) {
      // A comment on its own lines is dropped, and what follows its end stays.
      while (i < lines.length && !lines[i]!.includes("-->")) i++;
      if (i < lines.length) {
        const rest = lines[i]!.slice(lines[i]!.indexOf("-->") + 3);
        if (rest.trim()) lines = [...lines.slice(0, i), rest, ...lines.slice(i + 1)];
        else i++;
      }
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const mark = fence[1]!;
      const language = fence[2]!.trim().split(/\s+/)[0] ?? "";
      const code: string[] = [];
      i++;
      while (i < lines.length) {
        const closing = lines[i]!.trim();
        if (closing.length >= mark.length && closing === mark[0]!.repeat(closing.length)) break;
        code.push(lines[i]!);
        i++;
      }
      i++;
      const text = code.join("\n");
      out.push({
        type: "codeBlock",
        ...(language && { attrs: { language } }),
        ...(text && { content: [{ type: "text", text }] }),
      });
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const content = mdInline(withoutComments(heading[2]!).trim(), [], 0);
      out.push({ type: "heading", attrs: { level: heading[1]!.length }, ...(content.length && { content }) });
      i++;
      continue;
    }
    if (RULE.test(line)) { out.push({ type: "rule" }); i++; continue; }
    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i]!)) quoted.push(lines[i++]!.replace(/^ {0,3}> ?/, ""));
      const content = mdBlocks(quoted, depth + 1, ids);
      out.push({ type: "blockquote", content: content.length ? content : [{ type: "paragraph" }] });
      continue;
    }
    if (startsTable(lines, i)) {
      const rows = [cells(lines[i]!)];
      i += 2;
      while (i < lines.length && lines[i]!.trim() !== "" && lines[i]!.includes("|")) rows.push(cells(lines[i++]!));
      out.push(mdTable(rows));
      continue;
    }
    if (ITEM.test(line)) {
      const found = mdList(lines, i, depth, ids);
      out.push(...found.node);
      i = found.next;
      continue;
    }
    const start = i;
    i++;
    while (i < lines.length && lines[i]!.trim() !== "" && !interrupts(lines, i)) i++;
    const text = withoutComments(lines.slice(start, i).map((rest) => rest.trim()).join("\n")).trim();
    if (text) out.push(mdParagraph(text));
  }
  return out;
}

export function markdownToAdf(markdown: string): AdfDoc {
  try {
    const lines = markdown.replace(/\r\n?/g, "\n").split("\n").map((line) =>
      line.replace(/^\t+/, (tabs) => "  ".repeat(tabs.length)).replace(/[ \t]+$/, ""));
    return { type: "doc", version: 1, content: mdBlocks(lines, 0, { next: 0 }) };
  } catch {
    const text = String(markdown).trim();
    return { type: "doc", version: 1, content: text ? [{ type: "paragraph", content: [{ type: "text", text }] }] : [] };
  }
}
