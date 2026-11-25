import { expect } from "vitest";
import { transactionToGoogleDocsBatchUpdateRequests } from "../src/gdocsSync.js";
import { createKindredEditor } from "../src/tiptapEditor.js";

export const PRESETS = { bulletList: "BULLET_DISC_CIRCLE_SQUARE", orderedList: "NUMBERED_DECIMAL_ALPHA_ROMAN" };

export function recordEdit(content, act, compatibility = { splitMultiParagraphListItems: () => true, mergeAdjacentLists: () => true }) {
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

export function pressKey(editor, key, keyCode) {
  editor.view.someProp("handleKeyDown", (handler) =>
    handler(editor.view, new KeyboardEvent("keydown", { key, keyCode })));
}

export function textblocks(editor) {
  const blocks = [];
  editor.state.doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    blocks.push({ pos, size: node.content.size });
    return false;
  });
  return blocks;
}

export function placeCursor(editor, blockIndex, where) {
  const { pos, size } = textblocks(editor)[blockIndex];
  const offset = where === "start" ? 0 : where === "end" ? size : Math.round(size * where);
  editor.commands.setTextSelection(pos + 1 + offset);
}

export function textRange(editor, needle) {
  let range = null;
  editor.state.doc.descendants((node, position) => {
    const offset = node.isText && !range ? node.text.indexOf(needle) : -1;
    if (offset >= 0) range = { from: position + offset, to: position + offset + needle.length };
  });
  return range;
}

const TABLE_MARKER = { marker: true };
const MARKER_CHAR = "\u0001";

export function googleParagraphsOf(doc) {
  const paragraphs = [];
  const outermostLists = [];
  const markers = (count) => paragraphs.push(...Array(count).fill(TABLE_MARKER));
  const visit = (node, position, $parent) => {
    if (node.type.name === "table") {
      node.forEach((row, rowOffset) => row.forEach((cell, cellOffset) => {
        const cellPosition = position + 1 + rowOffset + 1 + cellOffset;
        if (rowOffset === 0 && cellOffset === 0) markers(3);
        else markers(cellOffset === 0 ? 2 : 1);
        visit(cell, cellPosition);
      }));
      markers(1);
      return;
    }
    if (node.type.name === "paragraph") {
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
      return;
    }
    node.forEach((child, offset) => visit(child, position + (node === doc ? 0 : 1) + offset));
  };
  visit(doc, 0);
  return paragraphs;
}

/**
 * Models Google paragraphs with nesting levels and list ids: creating bullets turns the leading tabs into the level
 * and puts the whole range in one new list, and deleting a bullet resets it.
 */
function applyGoogleRequests(paragraphs, requests) {
  const chars = paragraphs.flatMap(({ marker, text, bullet, level, list }) => (marker
    ? [{ ch: MARKER_CHAR }]
    : [...text].map((ch) => ({ ch })).concat({ ch: "\n", bullet, level, listId: list })));
  let nextListId = 1000;
  const newlineAtOrAfter = (at) => chars.findIndex((entry, index) => index >= at && entry.ch === "\n");
  const paragraphsOverlapping = (startIndex, endIndex) => {
    const overlapping = [];
    let paragraphStart = 0;
    chars.forEach((entry, at) => {
      if (entry.ch === MARKER_CHAR) paragraphStart = at + 1;
      if (entry.ch !== "\n") return;
      if (paragraphStart < endIndex - 1 && at >= startIndex - 1) overlapping.push({ start: paragraphStart, newline: at });
      paragraphStart = at + 1;
    });
    return overlapping;
  };
  for (const request of requests) {
    if (request.deleteContentRange) {
      const { startIndex, endIndex } = request.deleteContentRange.range;
      const deletedChars = chars.slice(startIndex - 1, endIndex - 1);
      if (deletedChars.some((entry) => entry.ch === MARKER_CHAR)) throw new Error(`deleteContentRange ${startIndex}-${endIndex} deletes table structure`);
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
    if (entry.ch === MARKER_CHAR) {
      result.push(TABLE_MARKER);
    } else if (entry.ch === "\n") {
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

export function expectGoogleToMatchEditor({ initialDoc, finalDoc, requestGroups }) {
  const google = requestGroups.reduce(applyGoogleRequests, googleParagraphsOf(initialDoc));
  expect(google).toEqual(googleParagraphsOf(finalDoc));
}
