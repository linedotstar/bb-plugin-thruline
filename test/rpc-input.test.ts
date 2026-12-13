import { describe, expect, it } from "vitest";
import { set } from "../lib/rpc-input";

describe("server call input", () => {
  it("leaves out what has no value, which bb refuses", () => {
    expect(set({ threadId: "a", projectId: undefined, tab: false, seen: "" }))
      .toStrictEqual({ threadId: "a", tab: false, seen: "" });
  });
});
