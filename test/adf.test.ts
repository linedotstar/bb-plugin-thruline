import { describe, expect, it } from "vitest";
import { adfHash, adfToMarkdown, markdownToAdf } from "../lib/adf";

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

const round = (md: string) => adfToMarkdown(markdownToAdf(md));

describe("markdownToAdf", () => {
  const types = (md: string) => markdownToAdf(md).content.map((node) => node.type);

  it("gives an empty document for empty markdown", () => {
    expect(markdownToAdf("")).toEqual({ type: "doc", version: 1, content: [] });
    expect(markdownToAdf("  \n\n")).toEqual({ type: "doc", version: 1, content: [] });
  });

  it("reads headings, paragraphs and breaks", () => {
    expect(markdownToAdf("## Scope\n\nOne\ntwo\n\nThree").content).toEqual([
      { type: "heading", attrs: { level: 2 }, content: [{ type: "text", text: "Scope" }] },
      { type: "paragraph", content: [{ type: "text", text: "One" }, { type: "hardBreak" }, { type: "text", text: "two" }] },
      { type: "paragraph", content: [{ type: "text", text: "Three" }] },
    ]);
  });

  it("reads marks, nested marks and safe links only", () => {
    const [node] = markdownToAdf("**b** *i* _j_ `c` ~~s~~ [a](https://e.org) [x](javascript:alert(1)) **[l](https://e.org)** snake_case_name").content;
    const parts = node!.content!.filter((part) => part.text?.trim());
    expect(parts.map((part) => [part.text, part.marks?.map((mark) => mark.type)])).toEqual([
      ["b", ["strong"]], ["i", ["em"]], ["j", ["em"]], ["c", ["code"]], ["s", ["strike"]], ["a", ["link"]], ["x", undefined],
      ["l", ["link", "strong"]], [" snake_case_name", undefined],
    ]);
    expect(node!.content!.find((part) => part.marks?.some((mark) => mark.type === "link"))!.marks![0]!.attrs).toEqual({ href: "https://e.org" });
  });

  it("reads lists, nesting, numbering and tasks", () => {
    const [bullets, ordered, tasks] = markdownToAdf("- a\n  - b\n- c\n\n3. x\n4. y\n\n- [x] done\n- [ ] todo").content;
    expect(bullets!.type).toBe("bulletList");
    expect(bullets!.content).toHaveLength(2);
    expect(bullets!.content![0]!.content!.map((n) => n.type)).toEqual(["paragraph", "bulletList"]);
    expect(ordered).toMatchObject({ type: "orderedList", attrs: { order: 3 } });
    expect(tasks).toMatchObject({ type: "taskList", attrs: { localId: expect.any(String) } });
    expect(tasks!.content!.map((item) => item.attrs?.state)).toEqual(["DONE", "TODO"]);
    expect(tasks!.content![0]!.attrs?.localId).toEqual(expect.any(String));
  });

  it("reads code, quotes, rules and tables", () => {
    expect(types("```ts\nconst a = 1;\n```\n\n> q\n\n---\n\n| A | B |\n| --- | --- |\n| 1 | 2 |")).toEqual([
      "codeBlock", "blockquote", "rule", "table",
    ]);
    const table = markdownToAdf("| A | B |\n| --- | --- |\n| 1<br>1b | a \\| b |").content[0]!;
    expect(table.content![0]!.content!.map((cell) => cell.type)).toEqual(["tableHeader", "tableHeader"]);
    const row = table.content![1]!.content!;
    expect(row.map((cell) => cell.type)).toEqual(["tableCell", "tableCell"]);
    expect(row[0]!.content).toHaveLength(2);
    expect(JSON.stringify(row[1])).toContain("a | b");
  });

  it("drops html comments from the document", () => {
    const doc = markdownToAdf("Thread: x\n<!-- thruline:thread thr_1 -->\n\n<!-- multi\nline -->\n\nafter <!-- inline --> text");
    expect(JSON.stringify(doc)).not.toContain("<!--");
    expect(adfToMarkdown(doc)).toBe("Thread: x\n\nafter  text");
  });

  it("is deterministic and never makes empty text", () => {
    const md = "- [ ] a\n- [x] b\n\n**\n\n``\n\n- \n";
    expect(markdownToAdf(md)).toEqual(markdownToAdf(md));
    const empties: unknown[] = [];
    const walk = (node: any) => { if (node.type === "text" && !node.text) empties.push(node); (node.content ?? []).forEach(walk); };
    walk(markdownToAdf(md));
    expect(empties).toEqual([]);
  });

  const DESIGN = [
    "# Design", "", "Thread: thr_1", "", "## Scope", "",
    "One paragraph with **strong**, *em*, `code`, ~~gone~~ and [a link](https://example.org/x).", "Second line.", "",
    "- first", "  - nested one", "  - nested two", "- second", "", "1. one", "2. two", "   - under two", "",
    "- [ ] todo", "- [x] done", "",
    "> quoted", ">", "> again", "", "---", "",
    "```ts", "const a = 1;", "", "const b = 2;", "```", "",
    "| Thruline | GitHub | Jira |", "| --- | --- | --- |", "| Stage | `thruline:*` | label |", "| Close<br>reason | state | a \\| b |", "",
    "## Clarifications", "", "- 2026-01-02", "  **Question:** Which?", "  **Answer:** This one.",
  ].join("\n");

  it("round trips the markdown that adfToMarkdown writes", () => {
    expect(round(DESIGN)).toBe(DESIGN);
    for (const md of ["a", "## H", "- a\n- b", "1. a\n2. b", "> a", "---", "```\ncode\n```", "**a** b", "x\ny", "[a](https://e.org)", "| a |\n| --- |\n| b |"]) {
      expect(round(md)).toBe(md);
    }
    expect(round(round(DESIGN))).toBe(round(DESIGN));
  });

  it("survives hostile input quickly", () => {
    const start = Date.now();
    const inputs = [
      "```ts\nnever closed", "**never closed", "**a ".repeat(20_000), "*a ".repeat(20_000), "_a ".repeat(20_000), "[".repeat(60_000),
      "[a](b ".repeat(10_000), "`".repeat(60_000), "~~x ".repeat(15_000), "> ".repeat(500) + "deep", "- ".repeat(500) + "deep",
      "  ".repeat(100) + "- x\n".repeat(100), "<!-- ".repeat(10_000), "|".repeat(60_000), "x".repeat(60_000),
      "[click](javascript:alert(1)) [m](mailto:a@b.c) [d](data:text/html,x)", "\u0000\ud800 odd", "| a |\n| --- |\n".repeat(2000),
    ];
    for (const input of inputs) {
      expect(() => markdownToAdf(input)).not.toThrow();
      expect(() => adfToMarkdown(markdownToAdf(input))).not.toThrow();
    }
    expect(JSON.stringify(markdownToAdf("[click](javascript:alert(1))"))).not.toContain("javascript");
    expect(JSON.stringify(markdownToAdf("[m](mailto:a@b.c)"))).toContain("mailto:a@b.c");
    expect(Date.now() - start).toBeLessThan(5000);
  });
});
