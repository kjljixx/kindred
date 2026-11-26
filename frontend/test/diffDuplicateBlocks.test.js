import { describe, expect, it, vi } from "vitest";
import { alignTwoWay } from "../src/docAlign.js";
import { imageDiffsFromOps, tableDiffsFromOps } from "../src/diffProjection.js";
import { listDiffsFromAlignOps } from "../src/listAlign.js";
import { htmlToDoc, htmlToPlainText, normalizeDoc } from "../src/kindredSchema.js";
import { createKindredEditor, getPlain, refreshOverlay } from "../src/tiptapEditor.js";

vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ ranges: [] }) }));

const LIST = "<ul><li><p>alpha</p></li><li><p>beta</p></li></ul>";
const TABLE = "<table><tbody><tr><td><p>alpha</p></td><td><p>beta</p></td></tr></tbody></table>";
const IMAGE = '<img src="data:image/png;base64,AAAA" alt="logo">';

function renderDiff(headHtml, dirtyHtml) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = createKindredEditor({ element, content: dirtyHtml });
  const baseDoc = htmlToDoc(headHtml);
  const currentDoc = normalizeDoc(editor.getJSON());
  const ops = alignTwoWay(baseDoc, currentDoc);
  refreshOverlay(editor, {
    baseline: htmlToPlainText(headHtml),
    currentPlain: getPlain(editor),
    imageDiffs: imageDiffsFromOps(ops),
    tableDiffs: tableDiffsFromOps(ops),
    listDiffs: listDiffsFromAlignOps(ops),
  });
  const rendered = [...editor.view.dom.children].map((child) => ({
    tag: child.tagName,
    inserted: child.outerHTML.includes("diff-list-item-ins") ||
      child.outerHTML.includes("diff-table-ins") ||
      child.outerHTML.includes("diff-image-ins"),
  }));
  editor.destroy();
  element.remove();
  return { rendered, ops };
}

function expectOnlyInsertedBlockMarked(headHtml, dirtyHtml, tag) {
  const { rendered, ops } = renderDiff(headHtml, dirtyHtml);
  const markedIndexes = rendered.flatMap((entry, index) => (entry.tag === tag && entry.inserted ? [index] : []));
  const inserted = ops.filter((op) => op.type === "insert");
  expect(inserted).toHaveLength(1);
  expect(markedIndexes).toEqual([inserted[0].theirsIndex]);
}

describe("alignTwoWay current block indexes", () => {
  const paragraph = (text) => `<p>${text}</p>`;

  it("records where each current block sits in the dirty document", () => {
    const head = htmlToDoc([paragraph("one"), paragraph("two"), paragraph("three")].join(""));
    const dirty = htmlToDoc([paragraph("one"), paragraph("new block"), paragraph("three")].join(""));
    const ops = alignTwoWay(head, dirty).filter((op) => op.type !== "delete");
    expect(ops.map((op) => op.theirsIndex)).toEqual([0, 1, 2]);
  });

  it("leaves the index empty for blocks that only exist in the head", () => {
    const head = htmlToDoc([paragraph("one"), paragraph("two")].join(""));
    const dirty = htmlToDoc(paragraph("one"));
    const deleted = alignTwoWay(head, dirty).find((op) => op.type === "delete");
    expect(deleted.theirsIndex).toBeNull();
  });

  it("gives identical blocks their own indexes", () => {
    const head = htmlToDoc(LIST);
    const dirty = htmlToDoc(LIST + LIST);
    const ops = alignTwoWay(head, dirty);
    expect(ops.map((op) => op.type).sort()).toEqual(["equal", "insert"]);
    expect(ops.map((op) => op.theirsIndex).sort()).toEqual([0, 1]);
  });
});

describe("Diff overlay with identical blocks", () => {
  it("marks exactly one copy of a list as inserted", () => {
    expectOnlyInsertedBlockMarked(LIST, LIST + LIST, "UL");
  });

  it("marks exactly one copy of a list when it is added in front", () => {
    expectOnlyInsertedBlockMarked(`<p>keep</p>${LIST}`, `<p>keep</p>${LIST}${LIST}`, "UL");
  });

  it("marks exactly one copy of a table as inserted", () => {
    expectOnlyInsertedBlockMarked(TABLE, TABLE + TABLE, "DIV");
  });

  it("marks exactly one copy of an image as inserted", () => {
    expectOnlyInsertedBlockMarked(`<p>x</p>${IMAGE}`, `<p>x</p>${IMAGE}${IMAGE}`, "IMG");
  });

  it("marks the added list when the original keeps its place before another block", () => {
    expectOnlyInsertedBlockMarked(`${LIST}<p>x</p>`, `${LIST}<p>x</p>${LIST}`, "UL");
  });

  it("marks the added table when the original keeps its place before another block", () => {
    expectOnlyInsertedBlockMarked(`${TABLE}<p>x</p>`, `${TABLE}<p>x</p>${TABLE}`, "DIV");
  });

  it("marks the added image when the original keeps its place before another block", () => {
    expectOnlyInsertedBlockMarked(`${IMAGE}<p>x</p>`, `${IMAGE}<p>x</p>${IMAGE}`, "IMG");
  });
});
