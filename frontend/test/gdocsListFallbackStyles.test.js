import { describe, expect, it } from "vitest";
import { googleDocumentToKindredHtml } from "../src/gdocsSync.js";
import { placeCursor, pressKey, recordEdit, textRange } from "./gdocsListEditHarness.js";

const compatibility = {
  matchNestedListTypeToParent: () => true,
  mergeAdjacentLists: () => true,
  splitMultiParagraphListItems: () => true,
};

function deleteBetween(startNeedle, startOffset, endNeedle, endOffset) {
  return (editor) => {
    const start = textRange(editor, startNeedle);
    const end = textRange(editor, endNeedle);
    editor.chain().focus().setTextSelection({ from: start.from + startOffset, to: end.from + endOffset }).deleteSelection().run();
  };
}

const requestsOf = (edit, name) => edit.requestGroups.flat().filter((request) => request[name]);
const textStyles = (edit) => requestsOf(edit, "updateTextStyle").map(({ updateTextStyle }) => ({
  range: updateTextStyle.range,
  bold: updateTextStyle.textStyle.bold,
  link: updateTextStyle.textStyle.link?.url ?? null,
}));
const alignments = (edit) => requestsOf(edit, "updateParagraphStyle")
  .filter(({ updateParagraphStyle }) => updateParagraphStyle.paragraphStyle.alignment)
  .map(({ updateParagraphStyle }) => ({
    range: updateParagraphStyle.range,
    alignment: updateParagraphStyle.paragraphStyle.alignment,
  }));

describe("rebuilding a list region keeps the formatting of the editor (L13)", () => {
  it("sends the bold and link marks of the rebuilt text again", () => {
    const edit = recordEdit(
      '<ul><li><p><strong>one</strong></p></li></ul><p>mid <a href="https://example.com/">link</a></p>',
      deleteBetween("one", 1, "mid", 1),
      compatibility,
    );

    expect(edit.finalDoc.toString()).toBe('doc(bulletList(listItem(paragraph(bold("o"), "id ", link("link")))))');
    expect(textStyles(edit)).toEqual([
      { range: { startIndex: 1, endIndex: 2 }, bold: true, link: null },
      { range: { startIndex: 2, endIndex: 5 }, bold: false, link: null },
      { range: { startIndex: 5, endIndex: 9 }, bold: false, link: "https://example.com/" },
    ]);
  });

  it("sends the alignment of a rebuilt list item again", () => {
    const edit = recordEdit(
      '<ul><li><p style="text-align: center">one</p></li><li><p>two</p></li></ul><p>mid</p>',
      deleteBetween("one", 1, "mid", 1),
      compatibility,
    );

    expect(alignments(edit)).toEqual([{ range: { startIndex: 1, endIndex: 5 }, alignment: "CENTER" }]);
  });

  it("resets the alignment that rebuilt paragraphs inherit from the aligned paragraph after them", () => {
    const edit = recordEdit(
      '<ul><li><p>one</p></li><li><p>two</p></li></ul><p>mid</p><p style="text-align: center">after</p>',
      deleteBetween("one", 1, "mid", 1),
      compatibility,
    );

    expect(edit.finalDoc.toString()).toBe('doc(bulletList(listItem(paragraph("oid"))), paragraph("after"))');
    expect(alignments(edit)).toEqual([{ range: { startIndex: 1, endIndex: 5 }, alignment: "START" }]);
  });

  it("does not touch the alignment when nothing aligned is involved", () => {
    const edit = recordEdit(
      "<ul><li><p>one</p></li><li><p>two</p></li></ul><p>mid</p><p>after</p>",
      deleteBetween("one", 1, "mid", 1),
      compatibility,
    );

    expect(alignments(edit)).toEqual([]);
  });
});

describe("joining a paragraph into an aligned list item", () => {
  it("sends the alignment of the merged paragraph after the paragraph break is deleted", () => {
    const edit = recordEdit(
      '<ul><li><p>apple</p></li><li><p style="text-align: center">banana</p></li></ul><p>cherry</p><p>damson</p>',
      (editor) => {
        placeCursor(editor, 2, "start");
        pressKey(editor, "Backspace", 8);
      },
      compatibility,
    );

    expect(edit.finalDoc.toString()).toBe('doc(bulletList(listItem(paragraph("apple")), listItem(paragraph("bananacherry"))), paragraph("damson"))');
    const requests = edit.requestGroups.flat();
    const lastDelete = requests.findLastIndex((request) => request.deleteContentRange);
    expect(requests.slice(lastDelete + 1).map((request) => request.updateParagraphStyle?.paragraphStyle.alignment)).toEqual(["CENTER"]);
  });

  it("sends no alignment when neither joined paragraph is aligned", () => {
    const edit = recordEdit(
      "<ul><li><p>apple</p></li></ul><p>cherry</p>",
      (editor) => {
        placeCursor(editor, 1, "start");
        pressKey(editor, "Backspace", 8);
      },
      compatibility,
    );

    expect(alignments(edit)).toEqual([]);
  });
});

describe("pulling aligned list items", () => {
  const listLevels = [{ glyphSymbol: "●", glyphFormat: "%0", indentStart: { magnitude: 36, unit: "PT" } }];
  const paragraph = (text, startIndex, { alignment, listId, nestingLevel } = {}) => ({
    startIndex,
    endIndex: startIndex + text.length + 1,
    paragraph: {
      paragraphStyle: { namedStyleType: "NORMAL_TEXT", ...(alignment ? { alignment } : {}) },
      ...(listId ? { bullet: { listId, ...(nestingLevel ? { nestingLevel } : {}) } } : {}),
      elements: [{ startIndex, endIndex: startIndex + text.length + 1, textRun: { content: `${text}\n`, textStyle: {} } }],
    },
  });
  // The test DOM drops the tag of the first sanitized block, so the list follows a plain paragraph.
  const pulledList = (items) => {
    let index = 6;
    const content = items.map(([text, options]) => {
      const element = paragraph(text, index, { listId: "kix.list", ...options });
      index = element.endIndex;
      return element;
    });
    return googleDocumentToKindredHtml({
      lists: { "kix.list": { listProperties: { nestingLevels: [listLevels[0], listLevels[0]] } } },
      body: { content: [paragraph("lead", 1), ...content] },
    }).replace("<p>lead</p>", "");
  };

  it("keeps the alignment Google stores on a bullet paragraph", () => {
    expect(pulledList([
      ["apple", { alignment: "CENTER" }],
      ["banana"],
      ["cherry", { alignment: "END" }],
    ])).toBe(
      '<ul>\n<li><p style="text-align: center">apple</p></li>\n<li><p>banana</p></li>\n<li><p style="text-align: right">cherry</p></li></ul>',
    );
  });

  it("keeps the alignment of a nested item", () => {
    expect(pulledList([
      ["apple"],
      ["banana", { alignment: "CENTER", nestingLevel: 1 }],
    ])).toContain('<p style="text-align: center">banana</p>');
  });
});
