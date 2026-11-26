import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createKindredEditor, refreshOverlay } from "../src/tiptapEditor.js";

vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ ranges: [] }) }));

let element;
let editor;

beforeEach(() => {
  element = document.createElement("div");
  document.body.append(element);
});

afterEach(() => {
  editor?.destroy();
  element.remove();
});

function openEditor(html, diffsFn = null) {
  editor = createKindredEditor({ element, content: html, diffsFn });
  return editor;
}

const deletedText = () => [...editor.view.dom.querySelectorAll("[class*='diff-'][class*='del']")].map((node) => node.textContent.trim());

describe("Diff widgets are rebuilt when their deleted content changes", () => {
  it("shows the second deleted list after the first one was replaced", () => {
    openEditor("<p>kept</p>");
    const deleted = (text) => ({ replacements: [{ oldHtml: `<ul><li><p>${text}</p></li></ul>`, newHtml: "", items: [{ action: "delete", oldIndex: 0 }] }] });
    refreshOverlay(editor, { baseline: "old", currentPlain: "kept", listDiffs: deleted("first list") });
    expect(deletedText()).toContain("first list");
    refreshOverlay(editor, { baseline: "old", currentPlain: "kept", listDiffs: deleted("second list") });
    expect(deletedText()).toContain("second list");
    expect(deletedText()).not.toContain("first list");
  });

  it("shows the second deleted table after the first one was replaced", () => {
    openEditor("<p>kept</p>");
    const deleted = (text) => ({ added: [], deleted: [`<table><tbody><tr><td><p>${text}</p></td></tr></tbody></table>`], replacements: [], blocks: [] });
    refreshOverlay(editor, { baseline: "old", currentPlain: "kept", tableDiffs: deleted("first table") });
    expect(deletedText().join(" ")).toContain("first table");
    refreshOverlay(editor, { baseline: "old", currentPlain: "kept", tableDiffs: deleted("second table") });
    expect(deletedText().join(" ")).toContain("second table");
    expect(deletedText().join(" ")).not.toContain("first table");
  });

  it("shows different deleted text of the same length at the same position", () => {
    openEditor("<p>kept</p>", (baseline, current) => [[-1, baseline], [0, current]]);
    refreshOverlay(editor, { baseline: "abc", currentPlain: "kept" });
    expect(deletedText()).toEqual(["abc"]);
    refreshOverlay(editor, { baseline: "xyz", currentPlain: "kept" });
    expect(deletedText()).toEqual(["xyz"]);
  });

  it("shows the old formatting preview of a different hunk at the same range", () => {
    openEditor("<p>kept</p>");
    const hunk = (oldHtml) => [{ from: 0, to: 4, oldHtml, differing: {} }];
    refreshOverlay(editor, { baseline: "kept", currentPlain: "kept", formatHunks: hunk("<strong>kept</strong>") });
    expect(editor.view.dom.querySelector("[data-diff-del] strong")).not.toBeNull();
    refreshOverlay(editor, { baseline: "kept", currentPlain: "kept", formatHunks: hunk("<em>kept</em>") });
    expect(editor.view.dom.querySelector("[data-diff-del] em")).not.toBeNull();
    expect(editor.view.dom.querySelector("[data-diff-del] strong")).toBeNull();
  });
});
