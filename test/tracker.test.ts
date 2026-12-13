import { describe, expect, it } from "vitest";
import { issuesClosedBy } from "../lib/tracker";

describe("the issues a pull request closes", () => {
  it.each([
    "Closes #15",
    "closes: #15",
    "Some text.\n\nFixed me/app#15.",
    "Resolves https://github.com/me/app/issues/15",
  ])("reads %j", (body) => {
    expect(issuesClosedBy("me/app", body)).toEqual(["15"]);
  });

  it.each([
    null,
    "See #15 and https://github.com/me/app/issues/15",
    "Closes 15",
    "Closes me/other#15",
    "Closes https://github.com/me/other/issues/15",
    "A prefix #15",
  ])("ignores %j", (body) => {
    expect(issuesClosedBy("me/app", body)).toEqual([]);
  });
});
