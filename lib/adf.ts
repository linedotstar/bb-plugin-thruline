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
    case "blockquote": case "panel": return indentLines(blocks(children(node)), "> ", "> ").replace(/^> $/gm, ">");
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
