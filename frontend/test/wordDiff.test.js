import { beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { wordDiffParts } from "../src/wordDiff.js";
import { DIFF_DELETE, DIFF_EQUAL, DIFF_INSERT } from "../src/diffProjection.js";

beforeAll(() => {
  globalThis.HtmlDiff = new Function(
    `${readFileSync(resolve(process.cwd(), "public/htmldiff.js"), "utf8")}; return HtmlDiff;`
  )();
});

const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function textOf(parts, skippedOp) {
  return parts.filter(([op]) => op !== skippedOp).map(([, text]) => text).join("");
}

describe("wordDiffParts with astral characters", () => {
  const CASES = {
    "emoji replaced by an emoji with the same high surrogate": ["a \u{1F600} b", "a \u{1F601} b"],
    "emoji replaced inside a word": ["x\u{1F600}y", "x\u{1F601}y"],
    "emoji replaced by an emoji with the same low surrogate": ["a \u{10000} b", "a \u{11000} b"],
    "emoji added next to another emoji": ["\u{1F469} one two", "\u{1F469}\u{1F469} one two"],
    "emoji removed": ["one \u{1F600} two", "one two"],
    "family sequence changed": ["\u{1F468}‍\u{1F469}‍\u{1F467} one", "\u{1F468}‍\u{1F467} one"],
    "several emoji replaced": ["\u{1F600}\u{1F601}\u{1F602}", "\u{1F600}\u{1F603}\u{1F602}"],
  };

  for (const [name, [before, after]] of Object.entries(CASES)) {
    it(`keeps surrogate pairs whole: ${name}`, () => {
      const parts = wordDiffParts(before, after);
      for (const [, text] of parts) expect(text).not.toMatch(LONE_SURROGATE);
    });

    it(`still rebuilds both texts: ${name}`, () => {
      const parts = wordDiffParts(before, after);
      expect(textOf(parts, DIFF_DELETE)).toBe(after);
      expect(textOf(parts, DIFF_INSERT)).toBe(before);
    });
  }

  it("keeps equal text equal when only a neighbor changed", () => {
    const parts = wordDiffParts("keep \u{1F600} old", "keep \u{1F600} new");
    expect(parts.filter(([op]) => op === DIFF_EQUAL).map(([, text]) => text).join("")).toContain("\u{1F600}");
  });

  it("keeps shared halves of different emoji out of the equal parts", () => {
    const parts = wordDiffParts("aa\u{1F601}\u{1F600}\u{1F600}", " \u{1F600}\u{1F469}\u{1F600} \u{1F469} a");
    expect(textOf(parts, DIFF_DELETE)).toBe(" \u{1F600}\u{1F469}\u{1F600} \u{1F469} a");
    expect(textOf(parts, DIFF_INSERT)).toBe("aa\u{1F601}\u{1F600}\u{1F600}");
    for (const [, text] of parts) expect(text).not.toMatch(LONE_SURROGATE);
  });

  it("does not mistake private-use characters in the text for shielded emoji", () => {
    const before = "a  \u{1F600} b";
    const after = "a  \u{1F601} b";
    const parts = wordDiffParts(before, after);
    expect(textOf(parts, DIFF_DELETE)).toBe(after);
    expect(textOf(parts, DIFF_INSERT)).toBe(before);
  });

  it("rebuilds both texts for random mixes of emoji, joiners and words", () => {
    const alphabet = ["a", "b", " ", "x", "\u{1F468}", "\u{1F469}", "\u{1F467}", "‍", "\u{1F600}", "\u{1F601}", "\u{10000}", "\u{11000}", ""];
    let state = 12345;
    const next = () => {
      state = (Math.imul(state ^ (state >>> 15), 2246822507) + 0x6d2b79f5) >>> 0;
      return state / 4294967296;
    };
    const randomText = () =>
      Array.from({ length: 1 + Math.floor(next() * 8) }, () => alphabet[Math.floor(next() * alphabet.length)]).join("");
    for (let round = 0; round < 400; round++) {
      const before = randomText();
      const after = randomText();
      const parts = wordDiffParts(before, after);
      expect(textOf(parts, DIFF_DELETE), JSON.stringify([before, after])).toBe(after);
      expect(textOf(parts, DIFF_INSERT), JSON.stringify([before, after])).toBe(before);
      for (const [, text] of parts) expect(text, JSON.stringify([before, after])).not.toMatch(LONE_SURROGATE);
    }
  });
});
