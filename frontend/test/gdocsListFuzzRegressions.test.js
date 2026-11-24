import { describe, expect, it } from "vitest";
import { transactionToGoogleDocsBatchUpdateRequests } from "../src/gdocsSync.js";
import { createKindredEditor } from "../src/tiptapEditor.js";

const PRESETS = { bulletList: "BULLET_DISC_CIRCLE_SQUARE", orderedList: "NUMBERED_DECIMAL_ALPHA_ROMAN" };

function recordEdit(content, act, compatibility = { splitMultiParagraphListItems: () => true, mergeAdjacentLists: () => true }) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = createKindredEditor({
    element,
    content,
    googleDocsCompatibility: { disableTrailingNode: true, ...compatibility },
  });
  const initialDoc = editor.state.doc;
  const transactions = [];
  const skippedReasons = [];
  editor.on("transaction", ({ transaction, appendedTransactions = [] }) => {
    for (const current of [transaction, ...appendedTransactions]) {
      if (!current.docChanged) continue;
      const reason = current.getMeta("skipGoogleDocsSync");
      if (reason) skippedReasons.push(reason);
      else transactions.push(current);
    }
  });
  act(editor);
  const requestGroups = transactions.map((transaction) =>
    transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before));
  const finalDoc = editor.state.doc;
  editor.destroy();
  element.remove();
  return { initialDoc, finalDoc, requestGroups, skippedReasons };
}

function pressKey(editor, key, keyCode) {
  editor.view.someProp("handleKeyDown", (handler) =>
    handler(editor.view, new KeyboardEvent("keydown", { key, keyCode })));
}

function textblocks(editor) {
  const blocks = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    blocks.push({ pos, size: node.content.size });
    return false;
  });
  return blocks;
}

function placeCursor(editor, blockIndex, where) {
  const { pos, size } = textblocks(editor)[blockIndex];
  const offset = where === "start" ? 0 : where === "end" ? size : Math.round(size * where);
  editor.commands.setTextSelection(pos + 1 + offset);
}

function textRange(editor, needle) {
  let range = null;
  editor.state.doc.descendants((node, position) => {
    const offset = node.isText && !range ? node.text.indexOf(needle) : -1;
    if (offset >= 0) range = { from: position + offset, to: position + offset + needle.length };
  });
  return range;
}

function googleParagraphsOf(doc) {
  const paragraphs = [];
  const outermostLists = [];
  doc.descendants((node, position) => {
    if (node.type.name !== "paragraph") return;
    const $position = doc.resolve(position);
    const lists = [...Array($position.depth + 1).keys()]
      .map((depth) => $position.node(depth))
      .filter((ancestor) => ancestor.type.name in PRESETS);
    if (lists.length && !outermostLists.includes(lists[0])) outermostLists.push(lists[0]);
    paragraphs.push({
      text: node.textContent,
      bullet: lists.length ? PRESETS[lists[0].type.name] : null,
      level: Math.max(0, lists.length - 1),
      list: lists.length ? outermostLists.indexOf(lists[0]) : null,
    });
  });
  return paragraphs;
}

/**
 * Models Google paragraphs with nesting levels and list ids: creating bullets turns the leading tabs into the level
 * and puts the whole range in one new list, and deleting a bullet resets it.
 */
function applyGoogleRequests(paragraphs, requests) {
  const chars = paragraphs.flatMap(({ text, bullet, level, list }) =>
    [...text].map((ch) => ({ ch })).concat({ ch: "\n", bullet, level, listId: list }));
  let nextListId = 1000;
  const newlineAtOrAfter = (at) => chars.findIndex((entry, index) => index >= at && entry.ch === "\n");
  const paragraphsOverlapping = (startIndex, endIndex) => {
    const overlapping = [];
    let paragraphStart = 0;
    chars.forEach((entry, at) => {
      if (entry.ch !== "\n") return;
      if (paragraphStart < endIndex - 1 && at >= startIndex - 1) overlapping.push({ start: paragraphStart, newline: at });
      paragraphStart = at + 1;
    });
    return overlapping;
  };
  for (const request of requests) {
    if (request.deleteContentRange) {
      const { startIndex, endIndex } = request.deleteContentRange.range;
      chars.splice(startIndex - 1, endIndex - startIndex);
    } else if (request.insertText) {
      const { location: { index }, text } = request.insertText;
      const { bullet, level, listId } = chars[newlineAtOrAfter(index - 1)];
      chars.splice(index - 1, 0, ...[...text].map((ch) => (ch === "\n" ? { ch, bullet, level, listId } : { ch })));
    } else if (request.deleteParagraphBullets) {
      const { startIndex, endIndex } = request.deleteParagraphBullets.range;
      paragraphsOverlapping(startIndex, endIndex).forEach(({ newline }) => {
        chars[newline].bullet = null;
        chars[newline].level = 0;
        chars[newline].listId = null;
      });
    } else if (request.createParagraphBullets) {
      const { range, bulletPreset } = request.createParagraphBullets;
      const targets = paragraphsOverlapping(range.startIndex, range.endIndex);
      nextListId += 1;
      for (const { start, newline } of targets.reverse()) {
        let tabs = 0;
        while (start + tabs < newline && chars[start + tabs].ch === "\t") tabs += 1;
        chars.splice(start, tabs);
        const newlineEntry = chars[newline - tabs];
        newlineEntry.bullet = bulletPreset;
        newlineEntry.level = tabs;
        newlineEntry.listId = nextListId;
      }
    }
  }
  const result = [];
  const listOrder = [];
  let text = "";
  chars.forEach((entry) => {
    if (entry.ch === "\n") {
      if (entry.bullet && !listOrder.includes(entry.listId)) listOrder.push(entry.listId);
      result.push({
        text,
        bullet: entry.bullet ?? null,
        level: entry.bullet ? entry.level : 0,
        list: entry.bullet ? listOrder.indexOf(entry.listId) : null,
      });
      text = "";
    } else {
      text += entry.ch;
    }
  });
  return result;
}

function expectGoogleToMatchEditor({ initialDoc, finalDoc, requestGroups }) {
  const google = requestGroups.reduce(applyGoogleRequests, googleParagraphsOf(initialDoc));
  expect(google).toEqual(googleParagraphsOf(finalDoc));
}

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
