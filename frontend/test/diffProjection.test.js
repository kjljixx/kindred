import { describe, expect, it } from "vitest";
import { createDiffs, DIFF_EQUAL, DIFF_INSERT } from "../src/diffProjection.js";
import { docToPlainText, htmlToDoc } from "../src/kindredSchema.js";

const wordDiffParts = (before, after) =>
  before === after ? [[DIFF_EQUAL, after]] : [[-1, before], [DIFF_INSERT, after]];

function makeDiffs() {
  const statuses = [];
  const diffs = createDiffs({ wordDiffParts, setStatus: (message) => statuses.push(message) });
  return { diffs, statuses };
}

describe("createDiffs", () => {
  const baseDoc = htmlToDoc("<p>alpha</p>");
  const currentDoc = htmlToDoc("<p>alpha beta</p>");
  const currentText = docToPlainText(currentDoc);

  it("projects aligned ops into parts", () => {
    const { diffs } = makeDiffs();
    const parts = diffs("alpha", currentText, baseDoc, currentDoc);
    expect(parts.filter(([op]) => op !== -1).map(([, text]) => text).join("")).toBe(currentText);
  });

  it("returns the cached parts for the same texts without documents", () => {
    const { diffs } = makeDiffs();
    const parts = diffs("alpha", currentText, baseDoc, currentDoc);
    expect(diffs("alpha", currentText)).toBe(parts);
  });

  it("names the missing input when asked for uncached texts without documents", () => {
    const { diffs } = makeDiffs();
    expect(() => diffs("alpha", currentText)).toThrow(/no cached diff.*documents/i);
  });

  it("reports the plain text that the projection missed instead of reading length of null", () => {
    const { diffs } = makeDiffs();
    expect(() => diffs("alpha", "alpha gamma", baseDoc, currentDoc)).toThrow(/projection.*alpha gamma/is);
  });

  it("lets an aligner error reach the caller unchanged", () => {
    const { diffs } = makeDiffs();
    const malformed = { type: "doc", content: [null] };
    expect(() => diffs("alpha", "x", baseDoc, malformed)).toThrow();
    expect(() => diffs("alpha", "x", baseDoc, malformed)).not.toThrow(/reading 'length'/);
  });

  it("does not cache a failed projection", () => {
    const { diffs } = makeDiffs();
    expect(() => diffs("alpha", "alpha gamma", baseDoc, currentDoc)).toThrow();
    expect(() => diffs("alpha", "alpha gamma")).toThrow(/no cached diff/i);
  });
});
