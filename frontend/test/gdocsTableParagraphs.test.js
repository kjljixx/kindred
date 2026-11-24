import { describe, expect, it } from "vitest";
import { Fragment, Slice } from "@tiptap/pm/model";
import { createTable } from "@tiptap/extension-table";
import {
  buildProseMirrorToGoogleDocsPositionMap,
  googleDocumentToKindredHtml,
  transactionToGoogleDocsBatchUpdateRequests,
  transactionsToGoogleDocsBatchUpdatePhases,
} from "../src/gdocsSync.js";
import { createKindredEditor } from "../src/tiptapEditor.js";

const ALL_FLAGS = {
  disableTrailingNode: true,
  mergeAdjacentLists: () => true,
  preserveInitialTableParagraph: () => true,
  requireTableSeparatorParagraphs: () => true,
  requireParagraphsAroundTables: () => true,
  keepTablesOutOfLists: () => true,
};
const TABLE = "<table><tbody><tr><td><p>x</p></td></tr></tbody></table>";
const NEW_TABLE = { rows: 1, cols: 1, withHeaderRow: false };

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
  const close = () => {
    editor.destroy();
    element.remove();
  };
  return { editor, events, close };
}

function pushedRequests(events) {
  return events
    .filter(({ skipped }) => !skipped)
    .flatMap(({ transaction, before }) => transactionToGoogleDocsBatchUpdateRequests(transaction, before));
}

const requestTypes = (requests) => requests.map((request) => Object.keys(request)[0]);

function blocks(doc) {
  const described = [];
  doc.forEach((node) => {
    if (node.type.name === "paragraph") described.push(`p:${node.textContent}`);
    else if (node.type.name === "table") described.push("table");
    else described.push(`${node.type.name === "bulletList" ? "ul" : "ol"}:${node.textContent}`);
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

function selectInside(editor, needle, offset) {
  editor.commands.setTextSelection(positionOfText(editor.state.doc, needle, offset));
}

describe("paragraphs around tables", () => {
  it("adds the leading paragraph Google creates when a table is inserted at the document start", () => {
    const { editor, events, close } = openEditor("<p>Apple</p><p>Brick</p>");
    selectInside(editor, "Apple", 0);
    editor.commands.insertTable(NEW_TABLE);

    expect(blocks(editor.state.doc)).toEqual(["p:", "table", "p:Apple", "p:Brick"]);
    expect(events.map(({ skipped }) => skipped)).toEqual([null, "table-separator-repair"]);
    expect(pushedRequests(events)).toEqual([{ insertTable: { location: { index: 1 }, rows: 1, columns: 1 } }]);
    close();
  });

  it("adds the trailing paragraph Google keeps when a table is inserted at the document end", () => {
    const { editor, events, close } = openEditor("<p>Apple</p><p>Brick</p>");
    selectInside(editor, "Brick", 5);
    editor.commands.insertTable(NEW_TABLE);

    expect(blocks(editor.state.doc)).toEqual(["p:Apple", "p:Brick", "table", "p:"]);
    expect(events.map(({ skipped }) => skipped)).toEqual([null, "table-separator-repair"]);
    expect(pushedRequests(events)).toEqual([{ insertTable: { location: { index: 12 }, rows: 1, columns: 1 } }]);
    close();
  });

  it("types below the last table into the existing trailing paragraph", () => {
    const { editor, events, close } = openEditor(`<p>Apple</p>${TABLE}<p></p>`);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.commands.insertContent("below");

    const [{ transaction, before }] = events;
    const trailingParagraphStart = buildProseMirrorToGoogleDocsPositionMap(before)
      .mapPosition(before.content.size - 1);
    expect(blocks(editor.state.doc)).toEqual(["p:Apple", "table", "p:below"]);
    expect(events).toHaveLength(1);
    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)[0])
      .toEqual({ insertText: { location: { index: trailingParagraphStart }, text: "below" } });
    close();
  });

  it("restores the trailing paragraph after a table when a table loaded without one is edited", () => {
    const { editor, events, close } = openEditor(`<p>Apple</p>${TABLE}`);
    selectInside(editor, "x", 1);
    editor.commands.insertContent("y");

    expect(blocks(editor.state.doc)).toEqual(["p:Apple", "table", "p:"]);
    expect(events.map(({ skipped }) => skipped)).toEqual([null, "table-separator-repair"]);
    close();
  });

  it("separates a table inserted into the empty paragraph after a table without deleting the old table", () => {
    const { editor, events, close } = openEditor(`<p>head</p>${TABLE}<p></p>`);
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.commands.insertTable(NEW_TABLE);

    const { before } = events[0];
    const emptyParagraphStart = buildProseMirrorToGoogleDocsPositionMap(before)
      .mapPosition(before.content.size - 1);
    expect(blocks(editor.state.doc)).toEqual(["p:head", "table", "p:", "table", "p:"]);
    expect(pushedRequests(events)).toEqual([
      { insertTable: { location: { index: emptyParagraphStart }, rows: 1, columns: 1 } },
    ]);
    close();
  });

  it("inserts a table between two tables with paragraphs on both sides", () => {
    const { editor, events, close } = openEditor(`<p>head</p>${TABLE}<p></p>${TABLE}<p>tail</p>`);
    editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize + 1);
    editor.commands.insertTable(NEW_TABLE);

    expect(blocks(editor.state.doc)).toEqual(["p:head", "table", "p:", "table", "p:", "table", "p:tail"]);
    expect(requestTypes(pushedRequests(events))).toEqual(["insertTable"]);
    close();
  });

  it("adds both paragraphs around a table inserted into a blank document in one repair that matches Google", () => {
    const { editor, events, close } = openEditor("<p></p>");
    editor.commands.setTextSelection(1);
    editor.commands.insertTable(NEW_TABLE);

    expect(blocks(editor.state.doc)).toEqual(["p:", "table", "p:"]);
    expect(events.map(({ skipped }) => skipped)).toEqual([null, "table-separator-repair"]);
    expect(pushedRequests(events)).toEqual([{ insertTable: { location: { index: 1 }, rows: 1, columns: 1 } }]);
    close();
  });

  it("only restores the leading paragraph for a blank document when the other table rules are off", () => {
    const { editor, events, close } = openEditor("<p></p>", {
      ...ALL_FLAGS,
      requireTableSeparatorParagraphs: () => false,
      requireParagraphsAroundTables: () => false,
    });
    editor.commands.setTextSelection(1);
    editor.commands.insertTable(NEW_TABLE);

    expect(blocks(editor.state.doc)).toEqual(["p:", "table"]);
    expect(events.map(({ skipped }) => skipped)).toEqual([null, "initial-table-paragraph-repair"]);
    close();
  });

  it("ignores deleting the leading paragraph of a table that was inserted into a blank document", () => {
    const { editor, events, close } = openEditor("<p></p>");
    editor.commands.setTextSelection(1);
    editor.commands.insertTable(NEW_TABLE);
    const eventsBeforeDelete = events.length;
    editor.view.dispatch(editor.state.tr.delete(0, 2));

    expect(blocks(editor.state.doc)).toEqual(["p:", "table", "p:"]);
    expect(events.slice(eventsBeforeDelete).map(({ skipped }) => skipped)).toEqual([
      "table-separator-repair",
      "table-separator-repair",
    ]);
    expect(pushedRequests(events.slice(eventsBeforeDelete))).toEqual([]);
    close();
  });

  it("removes the paragraph half Google leaves when a table replaces one of two empty paragraphs after a table", () => {
    const { editor, events, close } = openEditor(`<p>head</p>${TABLE}<p></p><p></p>${TABLE}<p>tail</p>`);
    editor.commands.setTextSelection(editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize + 1);
    editor.commands.insertTable(NEW_TABLE);

    const { before } = events[0];
    const separatorStart = buildProseMirrorToGoogleDocsPositionMap(before)
      .mapPosition(before.child(0).nodeSize + before.child(1).nodeSize);
    expect(blocks(editor.state.doc)).toEqual(["p:head", "table", "p:", "table", "p:", "table", "p:tail"]);
    const requests = pushedRequests(events);
    expect(requestTypes(requests)).toEqual(["insertTable", "deleteContentRange"]);
    expect(requests[0].insertTable.location.index).toBe(separatorStart);
    const emptyOneCellTableLength = 5;
    expect(requests[1].deleteContentRange.range).toEqual({
      startIndex: separatorStart + 1 + emptyOneCellTableLength,
      endIndex: separatorStart + 2 + emptyOneCellTableLength,
    });
    close();
  });

  it("splits the paragraph and pushes the table when it is inserted in the middle of text", () => {
    const { editor, events, close } = openEditor("<p>Apple</p><p>Brick</p><p>Cedar</p>");
    selectInside(editor, "Brick", 2);
    editor.commands.insertTable(NEW_TABLE);

    expect(blocks(editor.state.doc)).toEqual(["p:Apple", "p:Br", "table", "p:ick", "p:Cedar"]);
    expect(events).toHaveLength(1);
    expect(pushedRequests(events)).toEqual([{ insertTable: { location: { index: 9 }, rows: 1, columns: 1 } }]);
    close();
  });

  it("does not add paragraphs around tables when the feature is off", () => {
    const { editor, events, close } = openEditor("<p>Apple</p>", {
      ...ALL_FLAGS,
      preserveInitialTableParagraph: () => false,
      requireTableSeparatorParagraphs: () => false,
      requireParagraphsAroundTables: () => false,
    });
    editor.commands.setTextSelection(1);
    editor.commands.insertTable(NEW_TABLE);

    expect(editor.state.doc.firstChild.type.name).toBe("table");
    expect(events).toHaveLength(1);
    close();
  });

  it("converts a Google document with paragraphs around a table into an editor document that needs no repair", () => {
    const paragraph = (startIndex, text) => ({
      startIndex,
      endIndex: startIndex + text.length + 1,
      paragraph: {
        paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
        elements: [{
          startIndex,
          endIndex: startIndex + text.length + 1,
          textRun: { content: `${text}\n`, textStyle: {} },
        }],
      },
    });
    const html = googleDocumentToKindredHtml({
      body: {
        content: [
          paragraph(1, "Apple"),
          {
            startIndex: 7,
            endIndex: 12,
            table: {
              rows: 1,
              columns: 1,
              tableRows: [{ tableCells: [{ content: [paragraph(10, "x")], tableCellStyle: {} }] }],
            },
          },
          paragraph(12, ""),
        ],
      },
    });
    const { editor, events, close } = openEditor(html);
    expect(blocks(editor.state.doc)).toEqual(["p:Apple", "table", "p:"]);
    selectInside(editor, "Apple", 5);
    editor.commands.insertContent("s");

    expect(events.map(({ skipped }) => skipped)).toEqual([null]);
    close();
  });
});

describe("deleting the paragraphs around tables", () => {
  it("shifts the deletion of an empty paragraph before a table onto the previous newline", () => {
    const { editor, events, close } = openEditor(`<p>Apple</p><p></p>${TABLE}<p>Z</p>`);
    const emptyStart = editor.state.doc.child(0).nodeSize;
    editor.view.dispatch(editor.state.tr.delete(emptyStart, emptyStart + 2));

    expect(blocks(editor.state.doc)).toEqual(["p:Apple", "table", "p:Z"]);
    expect(pushedRequests(events)).toEqual([{ deleteContentRange: { range: { startIndex: 6, endIndex: 7 } } }]);
    close();
  });

  it("ignores deleting the only paragraph before the first table", () => {
    const { editor, events, close } = openEditor(`<p></p>${TABLE}<p>Z</p>`);
    editor.view.dispatch(editor.state.tr.delete(0, 2));

    expect(blocks(editor.state.doc)).toEqual(["p:", "table", "p:Z"]);
    expect(events.map(({ skipped }) => skipped)).toEqual(["table-separator-repair", "table-separator-repair"]);
    expect(pushedRequests(events)).toEqual([]);
    close();
  });

  it("ignores deleting the trailing paragraph after the last table", () => {
    const { editor, events, close } = openEditor(`<p>a</p>${TABLE}<p></p>`);
    const trailingStart = editor.state.doc.content.size - 2;
    editor.view.dispatch(editor.state.tr.delete(trailingStart, trailingStart + 2));

    expect(blocks(editor.state.doc)).toEqual(["p:a", "table", "p:"]);
    expect(pushedRequests(events)).toEqual([]);
    close();
  });

  it("ignores deleting the paragraph between two tables", () => {
    const { editor, events, close } = openEditor(`<p>head</p>${TABLE}<p></p>${TABLE}<p></p>`);
    const separatorStart = editor.state.doc.child(0).nodeSize + editor.state.doc.child(1).nodeSize;
    editor.view.dispatch(editor.state.tr.delete(separatorStart, separatorStart + 2));

    expect(blocks(editor.state.doc)).toEqual(["p:head", "table", "p:", "table", "p:"]);
    expect(pushedRequests(events)).toEqual([]);
    close();
  });
});

describe("tables and list items", () => {
  const LIST = "<ul><li><p>one</p></li><li><p>two</p></li></ul>";

  it("places a table inserted at the end of a list item after a list that ends the document", () => {
    const { editor, events, close } = openEditor(LIST);
    selectInside(editor, "one", 3);
    editor.commands.insertTable(NEW_TABLE);

    expect(blocks(editor.state.doc)).toEqual(["ul:onetwo", "table", "p:"]);
    const requests = pushedRequests(events);
    expect(requestTypes(requests)).toEqual(["insertTable", "deleteParagraphBullets"]);
    expect(requests[0].insertTable.location.index).toBe(8);
    expect(requests[1].deleteParagraphBullets.range).toEqual({ startIndex: 14, endIndex: 15 });
    expect(editor.state.selection.$from.node(-1).type.name).toBe("tableCell");
    close();
  });

  it("places a table inserted in the middle of a list item before the paragraph that follows the list", () => {
    const { editor, events, close } = openEditor(`${LIST}<p>tail</p>`);
    selectInside(editor, "two", 1);
    editor.commands.insertTable(NEW_TABLE);

    expect(blocks(editor.state.doc)).toEqual(["ul:onetwo", "table", "p:tail"]);
    expect(events).toHaveLength(1);
    expect(pushedRequests(events)).toEqual([
      { insertTable: { location: { index: 9 }, rows: 1, columns: 1 } },
      { deleteContentRange: { range: { startIndex: 8, endIndex: 9 } } },
    ]);
    close();
  });

  it("places a table inserted at the start of the first list item after the list", () => {
    const { editor, events, close } = openEditor(`${LIST}<p>tail</p>`);
    selectInside(editor, "one", 0);
    editor.commands.insertTable(NEW_TABLE);

    expect(blocks(editor.state.doc)).toEqual(["ul:onetwo", "table", "p:tail"]);
    expect(requestTypes(pushedRequests(events))).toEqual(["insertTable", "deleteContentRange"]);
    close();
  });

  it("places a table inserted in a nested list item after the outermost list", () => {
    const { editor, close } = openEditor(
      "<ul><li><p>parent</p><ul><li><p>child</p></li></ul></li><li><p>next</p></li></ul><p>tail</p>",
    );
    selectInside(editor, "child", 5);
    editor.commands.insertTable(NEW_TABLE);

    expect(blocks(editor.state.doc)).toEqual(["ul:parentchildnext", "table", "p:tail"]);
    close();
  });

  it("separates a table inserted after a list that is already followed by a table", () => {
    const { editor, events, close } = openEditor(`<ul><li><p>one</p></li></ul>${TABLE}<p></p>`);
    selectInside(editor, "one", 1);
    editor.commands.insertTable(NEW_TABLE);

    expect(blocks(editor.state.doc)).toEqual(["ul:one", "table", "p:", "table", "p:"]);
    expect(requestTypes(pushedRequests(events))).toEqual(["insertTable", "deleteParagraphBullets"]);
    close();
  });

  it("never deletes Google's final newline when a table is inserted in the middle of the trailing list item", () => {
    const { editor, events, close } = openEditor("<p>head</p><ul><li><p>item text</p></li></ul><p></p>");
    selectInside(editor, "item", 4);
    editor.commands.insertTable({ rows: 2, cols: 2, withHeaderRow: false });

    const phases = transactionsToGoogleDocsBatchUpdatePhases(
      events.filter(({ skipped }) => !skipped),
    );
    expect(phases).toEqual([[
      { insertTable: { location: { index: 16 }, rows: 2, columns: 2 } },
      { deleteContentRange: { range: { startIndex: 15, endIndex: 16 } } },
    ]]);
    close();
  });

  it("nests the table in the list item when the feature is off", () => {
    const { editor, close } = openEditor(LIST, { ...ALL_FLAGS, keepTablesOutOfLists: () => false });
    selectInside(editor, "one", 3);
    editor.commands.insertTable(NEW_TABLE);

    expect(editor.state.doc.firstChild.firstChild.lastChild.type.name).toBe("table");
    close();
  });

  it("places a pasted table after the list instead of inside the list item", () => {
    const { editor, close } = openEditor(`${LIST}<p>tail</p>`);
    selectInside(editor, "one", 1);
    const slice = new Slice(Fragment.from(createTable(editor.schema, 1, 1, false)), 0, 0);
    const handled = editor.view.someProp("handlePaste", (handler) => handler(editor.view, new Event("paste"), slice));

    expect(handled).toBe(true);
    expect(blocks(editor.state.doc)).toEqual(["ul:onetwo", "table", "p:tail"]);
    close();
  });
});
