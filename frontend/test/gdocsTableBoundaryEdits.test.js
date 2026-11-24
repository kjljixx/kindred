import { describe, expect, it } from "vitest";
import { CellSelection } from "@tiptap/pm/tables";
import {
  googleDocumentToKindredHtml,
  transactionToGoogleDocsBatchUpdateRequests,
  transactionsToGoogleDocsBatchUpdatePhases,
} from "../src/gdocsSync.js";
import { createKindredEditor } from "../src/tiptapEditor.js";
import { textOnlyDeletionRanges } from "../src/tableBoundaryDelete.js";

const ALL_FLAGS = {
  disableTrailingNode: true,
  mergeAdjacentLists: () => true,
  preserveInitialTableParagraph: () => true,
  requireTableSeparatorParagraphs: () => true,
  requireParagraphsAroundTables: () => true,
  keepTablesOutOfLists: () => true,
  deleteTextOnlyAcrossTableBoundaries: () => true,
};

function table(rows) {
  const body = rows.map((cells) => `<tr>${cells.map((cell) => `<td><p>${cell}</p></td>`).join("")}</tr>`).join("");
  return `<table><tbody>${body}</tbody></table>`;
}

function openEditor(content, flags = ALL_FLAGS) {
  const element = document.createElement("div");
  document.body.append(element);
  const events = [];
  const editor = createKindredEditor({
    element,
    content,
    googleDocsCompatibility: flags,
    onTransaction: ({ transaction, appendedTransactions }) => {
      if (!transaction.docChanged) return;
      events.push(...[transaction, ...appendedTransactions].map((current) => ({
        transaction: current,
        before: current.before,
        skipped: current.getMeta("skipGoogleDocsSync") || null,
      })));
    },
  });
  return { editor, events, close: () => { editor.destroy(); element.remove(); } };
}

const pushed = (events) => events.filter(({ skipped }) => !skipped);
const pushedRequests = (events) => pushed(events)
  .flatMap(({ transaction, before }) => transactionToGoogleDocsBatchUpdateRequests(transaction, before));
const requestTypes = (requests) => requests.map((request) => Object.keys(request)[0]);
const deletedRanges = (requests) => requests.map(({ deleteContentRange }) => [
  deleteContentRange.range.startIndex,
  deleteContentRange.range.endIndex,
]);

function blocks(doc) {
  const described = [];
  doc.forEach((node) => {
    described.push(node.type.name === "table" ? `table[${node.textContent}]` : `${node.type.name}:${node.textContent}`);
  });
  return described;
}

function positionOfText(doc, needle, offset = 0) {
  let position = null;
  doc.descendants((node, nodePosition) => {
    if (position === null && node.isText && node.text.includes(needle)) {
      position = nodePosition + node.text.indexOf(needle) + offset;
    }
  });
  return position;
}

function selectBetween(editor, [fromNeedle, fromOffset], [toNeedle, toOffset]) {
  editor.commands.setTextSelection({
    from: positionOfText(editor.state.doc, fromNeedle, fromOffset),
    to: positionOfText(editor.state.doc, toNeedle, toOffset),
  });
}

function cellPosition(doc, text) {
  let position = null;
  doc.descendants((node, nodePosition) => {
    if (position === null && node.type.name === "tableCell" && node.textContent === text) position = nodePosition;
  });
  return position;
}

function selectCells(editor, firstText, lastText) {
  const { doc } = editor.state;
  editor.view.dispatch(editor.state.tr.setSelection(
    CellSelection.create(doc, cellPosition(doc, firstText), cellPosition(doc, lastText)),
  ));
}

describe("deleting a selection that crosses a table boundary", () => {
  it("deletes only the paragraph text and the cell text when a selection runs from a paragraph into a cell", () => {
    const { editor, events, close } = openEditor(`<p>Apple</p>${table([["aa", "ab"]])}<p>Brick</p>`);
    selectBetween(editor, ["Apple", 3], ["aa", 2]);
    editor.commands.deleteSelection();

    expect(blocks(editor.state.doc)).toEqual(["paragraph:App", "table[ab]", "paragraph:Brick"]);
    expect(editor.state.doc.child(1).childCount).toBe(1);
    expect(editor.state.doc.child(1).firstChild.childCount).toBe(2);
    expect(events).toHaveLength(1);
    const requests = pushedRequests(events);
    expect(requestTypes(requests)).toEqual(["deleteContentRange", "deleteContentRange"]);
    expect(deletedRanges(requests)).toEqual([[10, 12], [4, 6]]);
    close();
  });

  it("deletes only the cell text and the paragraph text when a selection runs from a cell into the next paragraph", () => {
    const { editor, events, close } = openEditor(`<p>Apple</p>${table([["aa", "bb"]])}<p>Brick</p>`);
    selectBetween(editor, ["bb", 0], ["Brick", 3]);
    editor.commands.deleteSelection();

    expect(blocks(editor.state.doc)).toEqual(["paragraph:Apple", "table[aa]", "paragraph:ck"]);
    expect(editor.state.doc.child(1).firstChild.childCount).toBe(2);
    expect(deletedRanges(pushedRequests(events))).toEqual([[18, 21], [14, 16]]);
    close();
  });

  it("keeps both tables and the paragraph between them when a selection runs across two tables", () => {
    const { editor, events, close } = openEditor(
      `<p>Apple</p>${table([["t1a", "t1b"]])}<p>sep</p>${table([["t2a", "t2b"]])}<p>Cedar</p>`,
    );
    selectBetween(editor, ["t1b", 0], ["t2a", 3]);
    editor.commands.deleteSelection();

    expect(blocks(editor.state.doc)).toEqual([
      "paragraph:Apple", "table[t1a]", "paragraph:", "table[t2b]", "paragraph:Cedar",
    ]);
    expect(editor.state.doc.child(1).firstChild.childCount).toBe(2);
    expect(editor.state.doc.child(3).firstChild.childCount).toBe(2);
    expect(requestTypes(pushedRequests(events))).toEqual(Array(3).fill("deleteContentRange"));
    close();
  });

  it("rewrites a Delete key press the same way", () => {
    const { editor, events, close } = openEditor(`<p>Apple</p>${table([["aa", "ab"]])}<p>Brick</p>`);
    selectBetween(editor, ["Apple", 3], ["aa", 2]);
    const handled = editor.view.someProp("handleKeyDown", (handler) =>
      handler(editor.view, new KeyboardEvent("keydown", { key: "Delete" })));

    expect(handled).toBe(true);
    expect(blocks(editor.state.doc)).toEqual(["paragraph:App", "table[ab]", "paragraph:Brick"]);
    expect(requestTypes(pushedRequests(events))).not.toContain("insertTableColumn");
    close();
  });

  it("leaves a deletion that covers a whole table to the editor", () => {
    const { editor, close } = openEditor(`<p>Apple</p>${table([["aa"]])}<p>Brick</p>`);
    selectBetween(editor, ["Apple", 3], ["Brick", 2]);
    editor.commands.deleteSelection();

    expect(editor.state.doc.childCount).toBe(1);
    close();
  });

  it("leaves the deletion to the editor when the flag is off", () => {
    const { editor, close } = openEditor(`<p>Apple</p>${table([["aa", "ab"]])}<p>Brick</p>`, {
      ...ALL_FLAGS,
      deleteTextOnlyAcrossTableBoundaries: () => false,
    });
    selectBetween(editor, ["Apple", 3], ["aa", 2]);
    editor.commands.deleteSelection();

    expect(editor.state.doc.child(1).firstChild.childCount).toBe(1);
    close();
  });

  it("reports no text-only ranges for a selection inside one paragraph", () => {
    const { editor, close } = openEditor(`<p>Apple</p>${table([["aa"]])}<p>Brick</p>`);
    const from = positionOfText(editor.state.doc, "Apple", 1);

    expect(textOnlyDeletionRanges(editor.state.doc, from, from + 2)).toBeNull();
    close();
  });
});

describe("clearing and pasting table cells", () => {
  const TABLE_2X2 = table([["aa", "ab"], ["ba", "bb"]]);

  it("clears the text of selected cells and keeps each cell's final newline", () => {
    const { editor, events, close } = openEditor(`<p>Apple</p>${TABLE_2X2}<p>Brick</p>`);
    selectCells(editor, "aa", "ab");
    editor.commands.deleteSelection();

    expect(blocks(editor.state.doc)).toEqual(["paragraph:Apple", "table[babb]", "paragraph:Brick"]);
    expect(deletedRanges(pushedRequests(events))).toEqual([[14, 16], [10, 12]]);
    close();
  });

  it("clears every paragraph of a multi-paragraph cell except its final newline", () => {
    const { editor, events, close } = openEditor(
      `<p>Apple</p><table><tbody><tr><td><p>one</p><p>two</p></td></tr></tbody></table><p>Brick</p>`,
    );
    selectCells(editor, "onetwo", "onetwo");
    editor.commands.deleteSelection();

    expect(deletedRanges(pushedRequests(events))).toEqual([[10, 17]]);
    close();
  });

  it("replaces the text of the cells a paste lands on", () => {
    const { editor, events, close } = openEditor(`<p>Apple</p>${TABLE_2X2}<p>Brick</p>`);
    selectCells(editor, "aa", "ab");
    const copied = editor.state.selection.content();
    editor.commands.setTextSelection(positionOfText(editor.state.doc, "ba", 0));
    events.length = 0;
    const handled = editor.view.someProp("handlePaste", (handler) => handler(editor.view, new Event("paste"), copied));

    expect(handled).toBe(true);
    expect(blocks(editor.state.doc)).toEqual(["paragraph:Apple", "table[aaabaaab]", "paragraph:Brick"]);
    const requests = pushedRequests(events);
    expect(requestTypes(requests)).toEqual([
      "deleteContentRange", "insertText", "deleteContentRange", "insertText", "updateTextStyle", "updateTextStyle",
    ]);
    expect(requests[0].deleteContentRange.range).toEqual({ startIndex: 23, endIndex: 25 });
    expect(requests[1].insertText).toEqual({ location: { index: 23 }, text: "ab" });
    expect(requests[2].deleteContentRange.range).toEqual({ startIndex: 19, endIndex: 21 });
    expect(requests[3].insertText).toEqual({ location: { index: 19 }, text: "aa" });
    close();
  });

  it("does not push anything for cells replaced by identical empty cells", () => {
    const { editor, events, close } = openEditor(`<p>Apple</p>${table([["", ""]])}<p>Brick</p>`);
    selectCells(editor, "", "");
    editor.commands.deleteSelection();

    expect(pushedRequests(events)).toEqual([]);
    close();
  });
});

describe("restoring a deleted table", () => {
  it("fills restored cells from the first cell to the last after the table exists", () => {
    const { editor, events, close } = openEditor(`<p>Apple</p>${table([["aa", "ab"], ["ba", "bb"]])}<p>Brick</p>`);
    editor.commands.setTextSelection(positionOfText(editor.state.doc, "aa", 0));
    editor.commands.deleteTable();
    events.length = 0;
    editor.commands.undo();

    expect(blocks(editor.state.doc)).toEqual(["paragraph:Apple", "table[aaabbabb]", "paragraph:Brick"]);
    const phases = transactionsToGoogleDocsBatchUpdatePhases(pushed(events));
    expect(phases.map((phase) => requestTypes(phase))).toEqual([
      ["deleteContentRange", "insertTable"],
      ["insertText", "insertText", "insertText", "insertText"],
    ]);
    expect(phases[1].map(({ insertText }) => [insertText.location.index, insertText.text])).toEqual([
      [10, "aa"], [14, "ab"], [19, "ba"], [23, "bb"],
    ]);
    close();
  });
});

describe("Google lists inside table cells", () => {
  const paragraph = (startIndex, text, bullet = null) => ({
    startIndex,
    endIndex: startIndex + text.length + 1,
    paragraph: {
      paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
      ...(bullet ? { bullet } : {}),
      elements: [{ startIndex, endIndex: startIndex + text.length + 1, textRun: { content: `${text}\n`, textStyle: {} } }],
    },
  });
  const bullet = { listId: "list-1" };
  const lists = { "list-1": { listProperties: { nestingLevels: [{ glyphSymbol: "●", startNumber: 1 }] } } };

  it("converts a cell that opens with a list item", () => {
    const cell = (content) => ({ content, tableCellStyle: {} });
    const html = googleDocumentToKindredHtml({
      lists,
      body: {
        content: [
          paragraph(1, "Apple"),
          { startIndex: 7, endIndex: 40, table: { rows: 1, columns: 2, tableRows: [{ tableCells: [
            cell([paragraph(10, "plain")]),
            cell([paragraph(17, "item a", bullet), paragraph(24, "item b", bullet)]),
          ] }] } },
          paragraph(40, ""),
        ],
      },
    });

    expect(html).toContain("<ul>");
    expect(html).toContain("item a");
    expect(html).toContain("item b");
    expect(html).not.toContain("sentinel");
    expect(html.match(/<p>/g)).toHaveLength(2 + 2 + 1);
  });
});
