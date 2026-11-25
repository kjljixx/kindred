import { describe, expect, it } from "vitest";
import { expectGoogleToMatchEditor, placeCursor, pressKey, recordEdit } from "./gdocsListEditHarness.js";

const PASTED_BULLETS = "<ul><li>pasted one</li><li>pasted two</li></ul>";
const PASTED_NUMBERS = "<ol><li>pasted one</li><li>pasted two</li></ol>";
const FIRST_CELL = 1;
const LAST_CELL = 4;

const cellHtml = (content) => (content.startsWith("<") ? content : `<p>${content}</p>`);
const table = (cells) =>
  `<table><tbody><tr><td>${cellHtml(cells[0])}</td><td>${cellHtml(cells[1])}</td></tr>`
  + `<tr><td>${cellHtml(cells[2])}</td><td>${cellHtml(cells[3])}</td></tr></tbody></table>`;
const documentWith = (...cells) => `<p>before</p>${table(cells)}<p>after</p>`;
const EMPTY_TABLE = documentWith("", "", "", "");

const pasteInto = (blockIndex, where, html) => (editor) => {
  placeCursor(editor, blockIndex, where);
  editor.view.pasteHTML(html);
};

function expectPushedToGoogle(edit) {
  expect(edit.finalDoc.eq(edit.initialDoc)).toBe(false);
  expect(edit.requestGroups.flat().length).toBeGreaterThan(0);
  expectGoogleToMatchEditor(edit);
}

describe("pasting a list into a table cell (sequences fuzz seed 5555, X29)", () => {
  it("pushes a bullet list pasted into the empty bottom-right cell of a 2x2 table", () => {
    const edit = recordEdit(EMPTY_TABLE, pasteInto(LAST_CELL, "end", PASTED_BULLETS));

    expect(edit.finalDoc.toString()).toContain(
      'tableCell(bulletList(listItem(paragraph("pasted one")), listItem(paragraph("pasted two"))))',
    );
    expectPushedToGoogle(edit);
  });

  it.each([1, 2, 3, 4])("pushes a bullet list pasted into the empty cell %i", (cell) => {
    expectPushedToGoogle(recordEdit(EMPTY_TABLE, pasteInto(cell, "end", PASTED_BULLETS)));
  });

  it("pushes an ordered list pasted into an empty cell", () => {
    expectPushedToGoogle(recordEdit(EMPTY_TABLE, pasteInto(LAST_CELL, "end", PASTED_NUMBERS)));
  });

  it("pushes a list pasted into a table that ends the document", () => {
    const edit = recordEdit(table(["", "", "", ""]), pasteInto(LAST_CELL - 1, "end", PASTED_BULLETS));
    expectPushedToGoogle(edit);
  });

  it.each([
    ["the start", 0],
    ["the middle", 0.5],
    ["the end", "end"],
  ])("pushes a list pasted at %s of a cell that has text", (_name, where) => {
    const content = documentWith("one", "two", "three", "four words");
    expectPushedToGoogle(recordEdit(content, pasteInto(LAST_CELL, where, PASTED_BULLETS)));
    expectPushedToGoogle(recordEdit(content, pasteInto(FIRST_CELL, where, PASTED_BULLETS)));
  });

  it("pushes a list pasted below another paragraph of the cell", () => {
    const content = documentWith("one", "two", "three", "<p>first</p><p>second</p>");
    expectPushedToGoogle(recordEdit(content, pasteInto(LAST_CELL + 1, "end", PASTED_BULLETS)));
    expectPushedToGoogle(recordEdit(content, pasteInto(LAST_CELL, "end", PASTED_BULLETS)));
  });

  it("pushes a list pasted into a cell that already holds a list", () => {
    const content = documentWith("one", "two", "three", "<ul><li><p>apple</p></li></ul>");
    expectPushedToGoogle(recordEdit(content, pasteInto(LAST_CELL, "end", PASTED_BULLETS)));
  });

  it("pushes a nested list pasted into an empty cell", () => {
    const nested = "<ul><li>top<ul><li>inner</li></ul></li></ul>";
    expectPushedToGoogle(recordEdit(EMPTY_TABLE, pasteInto(LAST_CELL, "end", nested)));
  });
});

describe("creating and editing lists inside a table cell", () => {
  it("toggles a bullet list on an empty cell paragraph", () => {
    const edit = recordEdit(EMPTY_TABLE, (editor) => {
      placeCursor(editor, LAST_CELL, "end");
      editor.chain().focus().toggleBulletList().run();
    });
    expectPushedToGoogle(edit);
  });

  it("toggles a bullet list on a cell paragraph that has text", () => {
    const edit = recordEdit(documentWith("one", "two", "three", "four"), (editor) => {
      placeCursor(editor, LAST_CELL, 0.5);
      editor.chain().focus().toggleBulletList().run();
    });
    expectPushedToGoogle(edit);
  });

  it("toggles an ordered list on a cell paragraph in the first cell", () => {
    const edit = recordEdit(documentWith("one", "two", "three", "four"), (editor) => {
      placeCursor(editor, FIRST_CELL, "end");
      editor.chain().focus().toggleOrderedList().run();
    });
    expectPushedToGoogle(edit);
  });

  it("toggles the bullet list off again", () => {
    const edit = recordEdit(documentWith("one", "two", "three", "<ul><li><p>four</p></li></ul>"), (editor) => {
      placeCursor(editor, LAST_CELL, "end");
      editor.chain().focus().toggleBulletList().run();
    });
    expectPushedToGoogle(edit);
  });

  it("splits a list item with Enter", () => {
    const edit = recordEdit(documentWith("one", "two", "three", "<ul><li><p>fourfive</p></li></ul>"), (editor) => {
      placeCursor(editor, LAST_CELL, 0.5);
      pressKey(editor, "Enter", 13);
    });
    expectPushedToGoogle(edit);
  });

  it("adds an item with Enter at the end of a list item", () => {
    const edit = recordEdit(documentWith("one", "two", "three", "<ul><li><p>four</p></li></ul>"), (editor) => {
      placeCursor(editor, LAST_CELL, "end");
      pressKey(editor, "Enter", 13);
      editor.commands.insertContent("five");
    });
    expectPushedToGoogle(edit);
  });

  it("leaves the list when Enter is pressed on an empty last item", () => {
    const edit = recordEdit(documentWith("one", "two", "three", "<ul><li><p>four</p></li></ul>"), (editor) => {
      placeCursor(editor, LAST_CELL, "end");
      pressKey(editor, "Enter", 13);
      pressKey(editor, "Enter", 13);
    });
    expectPushedToGoogle(edit);
  });

  it("indents a list item with Tab", () => {
    const edit = recordEdit(documentWith("one", "two", "three", "<ul><li><p>four</p></li><li><p>five</p></li></ul>"), (editor) => {
      placeCursor(editor, LAST_CELL + 1, "end");
      pressKey(editor, "Tab", 9);
    });
    expectPushedToGoogle(edit);
  });

  it("converts a typed '- ' into a bullet list", () => {
    const edit = recordEdit(documentWith("one", "two", "three", "x"), (editor) => {
      placeCursor(editor, LAST_CELL, "end");
      const type = (text) => {
        const { from, to } = editor.state.selection;
        const handled = editor.view.someProp("handleTextInput", (handler) => handler(editor.view, from, to, text));
        if (!handled) editor.view.dispatch(editor.state.tr.insertText(text, from, to));
      };
      editor.commands.setTextSelection(editor.state.selection.from - 1);
      editor.commands.deleteRange({ from: editor.state.selection.from, to: editor.state.selection.from + 1 });
      type("-");
      type(" ");
    });
    expect(edit.finalDoc.toString()).toContain("bulletList");
    expectPushedToGoogle(edit);
  });
});
