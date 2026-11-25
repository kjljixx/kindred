import { describe, expect, it } from "vitest";
import {
  PRESETS, expectGoogleToMatchEditor, googleParagraphsOf, placeCursor, pressKey, recordEdit, textRange, textblocks,
} from "./gdocsListEditHarness.js";

describe("lifting a list item that owns nested items", () => {
  it("keeps the nested items bulleted when the first item is lifted (seed 113318 replay)", () => {
    const edit = recordEdit(
      "<p>apple pie</p><ul><li><p>banana split</p><ul><li><p>cherry tart</p></li></ul></li><li><p>damson jam</p></li></ul><p>elder wine</p>",
      (editor) => {
        placeCursor(editor, 2, "start");
        pressKey(editor, "Enter", 13);
        pressKey(editor, "Enter", 13);
        const [, , , , cherryTart, , elderWine] = textblocks(editor);
        editor.chain().focus().setTextSelection({
          from: cherryTart.pos + 1 + Math.round(cherryTart.size * 0.3),
          to: elderWine.pos + 1 + elderWine.size,
        }).deleteSelection().run();
        placeCursor(editor, 0, 0.5);
        pressKey(editor, "Enter", 13);
        placeCursor(editor, 2, "start");
        editor.chain().focus().liftListItem("listItem").run();
      },
    );
    expect(googleParagraphsOf(edit.finalDoc)).toEqual([
      { text: "apple", bullet: null, level: 0, list: null },
      { text: " pie", bullet: null, level: 0, list: null },
      { text: "banana split", bullet: null, level: 0, list: null },
      { text: "", bullet: PRESETS.bulletList, level: 0, list: 0 },
      { text: "", bullet: PRESETS.bulletList, level: 0, list: 0 },
      { text: "che", bullet: PRESETS.bulletList, level: 0, list: 0 },
    ]);
    expectGoogleToMatchEditor(edit);
  });

  it.each([
    ["first of several", "<p>head</p><ul><li><p>banana</p><ul><li><p>x</p></li></ul></li><li><p>last</p></li></ul>"],
    ["only item", "<p>head</p><ul><li><p>banana</p><ul><li><p>x</p><ul><li><p>deep</p></li></ul></li><li><p>y</p></li></ul></li></ul>"],
    ["middle of several", "<p>head</p><ul><li><p>first</p></li><li><p>banana</p><ul><li><p>x</p></li><li><p>y</p></li></ul></li><li><p>last</p></li></ul>"],
    ["last of several", "<p>head</p><ul><li><p>first</p></li><li><p>banana</p><ul><li><p>x</p></li><li><p>y</p></li></ul></li></ul>"],
  ])("keeps the nested items bulleted when the %s is lifted", (_label, content) => {
    const edit = recordEdit(content, (editor) => {
      editor.chain().focus().setTextSelection(textRange(editor, "banana").from).liftListItem("listItem").run();
    });
    expect(edit.requestGroups.flat().length).toBeGreaterThan(0);
    expectGoogleToMatchEditor(edit);
  });
});

describe("splitting a paragraph inside a list item", () => {
  const seedParagraphs = "<p>Fuzz one</p><p>Fuzz two</p><p>Fuzz three</p><p>Fuzz four</p>";
  const itemTexts = (doc) => {
    const items = [];
    doc.descendants((node) => {
      if (node.type.name === "listItem") items.push(node.childCount);
    });
    return items;
  };
  const replayFuzzOps = (editor) => {
    placeCursor(editor, 3, "start");
    editor.chain().focus().toggleBulletList().run();
    placeCursor(editor, 3, 0.428);
    editor.chain().focus().insertContent("oak").run();
    const [first] = textblocks(editor);
    editor.chain().focus().deleteRange({ from: first.pos + 2, to: first.pos + 3 }).run();
    placeCursor(editor, 3, 0.1754);
    editor.chain().focus().splitBlock().run();
  };

  it("turns the two paragraphs into two list items that match what Google holds (sequence fuzz seed 20260101)", () => {
    const edit = recordEdit(seedParagraphs, replayFuzzOps);
    expect(googleParagraphsOf(edit.finalDoc).slice(3)).toEqual([
      { text: "Fu", bullet: PRESETS.bulletList, level: 0, list: 0 },
      { text: "zzoak four", bullet: PRESETS.bulletList, level: 0, list: 0 },
    ]);
    expect(itemTexts(edit.finalDoc)).toEqual([1, 1]);
    expect(edit.skippedReasons).toEqual(["list-item-paragraph-split"]);
    expect(edit.requestGroups.at(-1)).toEqual([{ insertText: { location: { index: 31 }, text: "\n" } }]);
    expectGoogleToMatchEditor(edit);
  });

  it("keeps the two paragraphs in one list item when the compatibility flag is off", () => {
    const edit = recordEdit(seedParagraphs, replayFuzzOps, {});
    expect(itemTexts(edit.finalDoc)).toEqual([2]);
    expect(edit.skippedReasons).toEqual([]);
  });

  it("keeps Google in step when undo and redo follow the split", () => {
    const edit = recordEdit(seedParagraphs, (editor) => {
      replayFuzzOps(editor);
      editor.commands.undo();
      editor.commands.redo();
      editor.commands.undo();
    });
    expect(itemTexts(edit.finalDoc)).toEqual([1]);
    expectGoogleToMatchEditor(edit);
  });

  it("splits only the list items an edit touched and keeps nested lists with the paragraph before them", () => {
    const edit = recordEdit(
      "<ul><li><p>one</p><p>two</p><ul><li><p>nested</p></li></ul><p>three</p></li></ul>",
      (editor) => {
        placeCursor(editor, 0, "end");
        editor.chain().focus().insertContent("!").run();
      },
    );
    expect(edit.finalDoc.toString()).toBe(
      'doc(bulletList(listItem(paragraph("one!")), listItem(paragraph("two"), bulletList(listItem(paragraph("nested")))), listItem(paragraph("three"))))',
    );
  });
});

describe("undo restoring a list item next to an existing list", () => {
  it("rebuilds both items as one Google list (list fuzz seed 113318, step 14)", () => {
    const edit = recordEdit(
      "<p>apple pie</p><ul><li><p>banana split</p><ul><li><p>cherry tart</p></li></ul></li><li><p>damson jam</p></li></ul><p>elder wine</p>",
      (editor) => {
        const enter = () => pressKey(editor, "Enter", 13);
        const backspace = () => pressKey(editor, "Backspace", 8);
        placeCursor(editor, 2, "start");
        enter();
        enter();
        const [, , , , cherryTart, , elderWine] = textblocks(editor);
        editor.chain().focus().setTextSelection({
          from: cherryTart.pos + 1 + Math.round(cherryTart.size * 0.3),
          to: elderWine.pos + 1 + elderWine.size,
        }).deleteSelection().run();
        placeCursor(editor, 0, 0.5);
        enter();
        placeCursor(editor, 2, "start");
        editor.chain().focus().liftListItem("listItem").run();
        placeCursor(editor, 2, "start");
        backspace();
        placeCursor(editor, 4, "start");
        editor.chain().focus().toggleBulletList().run();
        editor.commands.undo();
        editor.commands.redo();
        placeCursor(editor, 2, "start");
        backspace();
        editor.commands.undo();
      },
    );
    expect(edit.finalDoc.toString()).toBe(
      'doc(paragraph("apple"), paragraph(" piebanana split"), bulletList(listItem(paragraph), listItem(paragraph)), paragraph("che"))',
    );
    expectGoogleToMatchEditor(edit);
  });

  it("keeps the items of a new bullet list and the list that follows it in one Google list", () => {
    const edit = recordEdit("<p>apple</p><ul><li><p>banana</p></li><li><p>cherry</p></li></ul>", (editor) => {
      placeCursor(editor, 0, "start");
      editor.chain().focus().toggleBulletList().run();
    });
    expect(googleParagraphsOf(edit.finalDoc).map(({ list }) => list)).toEqual([0, 0, 0]);
    expectGoogleToMatchEditor(edit);
  });
});
