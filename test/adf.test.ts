import { describe, expect, it } from "vitest";
import { adfHash, adfToMarkdown } from "../lib/adf";

const doc = (...content: unknown[]) => ({ type: "doc", version: 1, content });
const p = (...content: unknown[]) => ({ type: "paragraph", content });
const t = (text: string, ...marks: Array<{ type: string; attrs?: object }>) => ({ type: "text", text, ...(marks.length && { marks }) });

describe("adfToMarkdown", () => {
  it("renders headings and paragraphs", () => {
    expect(adfToMarkdown(doc({ type: "heading", attrs: { level: 2 }, content: [t("Scope")] }, p(t("One")), p(t("Two")))))
      .toBe("## Scope\n\nOne\n\nTwo");
  });

  it("renders marks", () => {
    const text = p(
      t("bold", { type: "strong" }), t(" "), t("it", { type: "em" }), t(" "), t("x", { type: "code" }), t(" "),
      t("gone", { type: "strike" }), t(" "), t("site", { type: "link", attrs: { href: "https://e.org" } }), t(" ignored", { type: "textColor" }),
    );
    expect(adfToMarkdown(doc(text))).toBe("**bold** *it* `x` ~~gone~~ [site](https://e.org) ignored");
  });

  it("renders bullet, ordered, nested and task lists", () => {
    const item = (...content: unknown[]) => ({ type: "listItem", content });
    expect(adfToMarkdown(doc(
      { type: "bulletList", content: [item(p(t("a")), { type: "bulletList", content: [item(p(t("b")))] }), item(p(t("c")))] },
      { type: "orderedList", attrs: { order: 3 }, content: [item(p(t("x"))), item(p(t("y")))] },
      { type: "taskList", content: [
        { type: "taskItem", attrs: { state: "DONE" }, content: [t("done")] },
        { type: "taskItem", attrs: { state: "TODO" }, content: [t("todo")] },
      ] },
    ))).toBe("- a\n  - b\n- c\n\n3. x\n4. y\n\n- [x] done\n- [ ] todo");
  });

  it("renders code, quotes, panels, rules and breaks", () => {
    expect(adfToMarkdown(doc(
      { type: "codeBlock", attrs: { language: "ts" }, content: [t("const a = 1;\n")] },
      { type: "blockquote", content: [p(t("quoted"))] },
      { type: "panel", attrs: { panelType: "info" }, content: [p(t("note"))] },
      { type: "rule" },
      p(t("a"), { type: "hardBreak" }, t("b")),
    ))).toBe("```ts\nconst a = 1;\n```\n\n> quoted\n\n> note\n\n---\n\na\nb");
  });

  it("renders inline nodes", () => {
    expect(adfToMarkdown(doc(p(
      { type: "mention", attrs: { id: "1", text: "@Ann" } }, t(" "), { type: "emoji", attrs: { shortName: ":ok:", text: "👍" } }, t(" "),
      { type: "inlineCard", attrs: { url: "https://e.org/x" } }, t(" "), { type: "status", attrs: { text: "DONE" } },
    )))).toBe("@Ann 👍 https://e.org/x DONE");
  });

  it("renders tables with the first row as the header", () => {
    const cell = (type: string, ...content: unknown[]) => ({ type, content: content.map((c) => p(t(c as string))) });
    expect(adfToMarkdown(doc({ type: "table", content: [
      { type: "tableRow", content: [cell("tableCell", "A"), cell("tableCell", "B")] },
      { type: "tableRow", content: [cell("tableCell", "1", "1b"), cell("tableHeader", "2")] },
    ] }))).toBe("| A | B |\n| --- | --- |\n| 1<br>1b | 2 |");
  });

  it("renders media and expands", () => {
    expect(adfToMarkdown(doc(
      { type: "mediaSingle", content: [{ type: "media", attrs: { id: "m1", alt: "shot.png" } }] },
      { type: "expand", attrs: { title: "More" }, content: [p(t("hidden"))] },
    ))).toBe("[attachment: shot.png]\n\n**More**\n\nhidden");
  });

  it("tolerates unknown nodes and bad input", () => {
    expect(adfToMarkdown(doc({ type: "futureThing", content: [p(t("inside"))] }))).toBe("inside");
    expect(adfToMarkdown(doc({ type: "futureInline", content: [t("x")] }))).toBe("x");
    expect(adfToMarkdown(null)).toBe("");
    expect(adfToMarkdown("text")).toBe("");
    expect(adfToMarkdown({ type: "doc", content: [null, 3] })).toBe("");
  });

  it("is deterministic", () => {
    const d = doc(p(t("a", { type: "strong" })), { type: "bulletList", content: [{ type: "listItem", content: [p(t("b"))] }] });
    expect(adfToMarkdown(d)).toBe(adfToMarkdown(JSON.parse(JSON.stringify(d))));
  });
});

describe("adfHash", () => {
  it("does not depend on key order", () => {
    expect(adfHash({ a: 1, b: { c: [1, { y: 1, x: 2 }], d: 2 } })).toBe(adfHash({ b: { d: 2, c: [1, { x: 2, y: 1 }] }, a: 1 }));
    expect(adfHash({ a: 1 })).not.toBe(adfHash({ a: 2 }));
    expect(adfHash({ a: 1 })).toMatch(/^[0-9a-f]{64}$/);
  });
});
