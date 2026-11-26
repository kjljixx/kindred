import { vi } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { alignTwoWay } from "../src/docAlign.js";
import { imageDiffsFromOps, tableDiffsFromOps } from "../src/diffProjection.js";
import { listDiffsFromAlignOps } from "../src/listAlign.js";
import { htmlToDoc, htmlToPlainText, normalizeDoc } from "../src/kindredSchema.js";
import { createKindredEditor, getPlain, refreshOverlay } from "../src/tiptapEditor.js";

globalThis.HtmlDiff = new Function(
  `${readFileSync(resolve(process.cwd(), "public/htmldiff.js"), "utf8")}; return HtmlDiff;`
)();
vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ ranges: [] }) }));

/** Renders HEAD vs dirty through the real editor overlay, as the Diff view does. */
export function renderDiffView(headHtml, dirtyHtml) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = createKindredEditor({ element, content: dirtyHtml });
  const ops = alignTwoWay(htmlToDoc(headHtml), normalizeDoc(editor.getJSON()));
  refreshOverlay(editor, {
    baseline: htmlToPlainText(headHtml),
    currentPlain: getPlain(editor),
    imageDiffs: imageDiffsFromOps(ops),
    tableDiffs: tableDiffsFromOps(ops),
    listDiffs: listDiffsFromAlignOps(ops),
  });
  const dom = editor.view.dom;
  const result = {
    ops,
    blocks: [...dom.children],
    texts: (selector) => [...dom.querySelectorAll(selector)].map((node) => node.textContent),
    html: dom.innerHTML,
    destroy() {
      editor.destroy();
      element.remove();
    },
  };
  return result;
}
