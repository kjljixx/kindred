import { afterEach, describe, expect, it } from "vitest";
import { renderDiffView } from "./diffViewHarness.js";

const item = (...paragraphs) => `<li>${paragraphs.map((text) => `<p>${text}</p>`).join("")}</li>`;
const list = (...items) => `<ul>${items.join("")}</ul>`;

let view = null;
function render(headHtml, dirtyHtml) {
  view = renderDiffView(headHtml, dirtyHtml);
  return view;
}
afterEach(() => view?.destroy());

const insertedText = (texts) => texts(".diff-ins").join("").trim();
const deletedText = (texts) => texts(".diff-del").join("").trim();

describe("Diff of an edited list item", () => {
  it("marks the new word in a single-paragraph item", () => {
    const { texts } = render(list(item("alpha beta")), list(item("alpha delta beta")));
    expect(insertedText(texts)).toBe("delta");
  });

  it("marks the new word in the second paragraph of an item", () => {
    const { texts } = render(list(item("alpha", "beta gamma")), list(item("alpha", "beta delta gamma")));
    expect(insertedText(texts)).toBe("delta");
    expect(deletedText(texts)).toBe("");
  });

  it("marks the new word in the first paragraph of an item with two paragraphs", () => {
    const { texts } = render(list(item("alpha beta", "gamma")), list(item("alpha delta beta", "gamma")));
    expect(insertedText(texts)).toBe("delta");
  });

  it("shows the removed word of the second paragraph after the text that stays", () => {
    const { texts, html } = render(list(item("alpha", "beta gamma")), list(item("alpha", "beta")));
    expect(deletedText(texts)).toBe("gamma");
    expect(html).toMatch(/<p>beta<span class="diff-del/);
  });

  it("marks an added paragraph word after a hard-to-measure emoji", () => {
    const { texts } = render(list(item("alpha", "\u{1F600} beta")), list(item("alpha", "\u{1F600} beta delta")));
    expect(insertedText(texts)).toBe("delta");
  });

  it("keeps an emoji in a later paragraph whole", () => {
    const { html } = render(list(item("alpha", "beta")), list(item("alpha", "beta \u{1F600} gamma")));
    expect(html).toContain("\u{1F600}");
    expect(html).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });

  it("covers every inserted character of a replaced two-paragraph item", () => {
    const { texts } = render(list(item("alpha", "beta")), list(item("one", "two")));
    expect(insertedText(texts)).toBe("onetwo");
  });

  it("shows a rewritten item as one phrase instead of word-by-word swaps", () => {
    const { texts } = render(list(item("alpha beta gamma delta")), list(item("one two three four")));
    expect(texts(".diff-del")).toEqual(["alpha beta gamma delta"]);
    expect(texts(".diff-ins")).toEqual(["one two three four"]);
  });

  it("replaces a changed emoji as a whole character", () => {
    const { texts, html } = render(list(item("a \u{1F600} b")), list(item("a \u{1F601} b")));
    expect(insertedText(texts)).toBe("\u{1F601}");
    expect(deletedText(texts)).toBe("\u{1F600}");
    expect(html).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
  });
});
