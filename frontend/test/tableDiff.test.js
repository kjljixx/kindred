import { afterEach, describe, expect, it, vi } from "vitest";
import { renderDiffView } from "./diffViewHarness.js";
import { diffTable } from "../src/tableDaff.js";
import { createKindredEditor, getPlain, refreshOverlay } from "../src/tiptapEditor.js";
import { alignTwoWay } from "../src/docAlign.js";
import { tableDiffsFromOps } from "../src/diffProjection.js";
import { htmlToDoc, htmlToPlainText, normalizeDoc } from "../src/kindredSchema.js";

vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ ranges: [] }) }));

const table = (rows) =>
  `<table><tbody>${rows.map((cells) => `<tr>${cells.join("")}</tr>`).join("")}</tbody></table>`;
const cell = (text, attributes = "") => `<td${attributes}><p>${text}</p></td>`;

const MERGED_CELL_CASES = {
  "single cell widened by colspan": [
    table([[cell("")]]),
    table([[cell("1", ' colspan="3"')]]),
  ],
  "cell widened by colspan with a plain neighbor": [
    table([[cell("a"), cell("b")]]),
    table([[cell("a", ' colspan="2"'), cell("b"), cell("c")]]),
  ],
  "rows merged vertically by rowspan": [
    table([[cell("a"), cell("b")], [cell("c"), cell("d")]]),
    table([[cell("a", ' rowspan="2"'), cell("b")], [cell("d")]]),
  ],
  "colspan removed again": [
    table([[cell("x", ' colspan="3"')]]),
    table([[cell("x"), cell("y"), cell("z")]]),
  ],
  "empty covered row under a rowspan": [
    table([[cell("a")]]),
    '<table><tbody><tr><td colspan="3" rowspan="2"><p>a</p></td></tr><tr></tr></tbody></table>',
  ],
  "text typed into a rowspan cell over an empty row": [
    table([[cell("a")]]),
    '<table><tbody><tr><td colspan="3" rowspan="2"><p>ab</p></td></tr><tr></tr></tbody></table>',
  ],
  "cell covered by a rowspan below a plain cell": [
    table([[cell("a"), cell("b")], [cell("c"), cell("d")]]),
    '<table><tbody><tr><td><p>a</p></td><td rowspan="2"><p>b d</p></td></tr><tr><td><p>c</p></td></tr></tbody></table>',
  ],
  "columns removed under a colspan": [
    table([[cell("a"), cell("b"), cell("c")]]),
    table([[cell("x", ' colspan="2"')]]),
  ],
  "column removed beside a rowspan": [
    table([[cell("a"), cell("b"), cell("c")], [cell("d"), cell("e"), cell("f")]]),
    table([[cell("a"), cell("b", ' rowspan="2"')], [cell("d")]]),
  ],
  "column added beside a rowspan": [
    table([[cell("a"), cell("b")], [cell("c"), cell("d")]]),
    table([[cell("a"), cell("b", ' rowspan="2"'), cell("n")], [cell("c"), cell("m")]]),
  ],
  "column removed next to a colspan": [
    table([[cell("a"), cell("b"), cell("c")], [cell("d"), cell("e"), cell("f")]]),
    table([[cell("a", ' colspan="2"')], [cell("d"), cell("f")]]),
  ],
  "column added after a colspan": [
    table([[cell("a"), cell("b")]]),
    table([[cell("a", ' colspan="2"'), cell("b")]]),
  ],
  "column removed before a colspan": [
    table([[cell("a"), cell("b"), cell("c")], [cell("d"), cell("e"), cell("f")]]),
    table([[cell("b"), cell("c")], [cell("e", ' colspan="2"')]]),
  ],
  "colspan in only one row": [
    table([[cell("a"), cell("b"), cell("c")], [cell("d"), cell("e"), cell("f")]]),
    table([[cell("a"), cell("b"), cell("c")], [cell("d", ' colspan="3"')]]),
  ],
};

function physicalCellCount(html, rowIndex) {
  const parsed = new DOMParser().parseFromString(html, "text/html");
  return parsed.querySelectorAll("tr")[rowIndex].cells.length;
}

describe("diffTable cell changes", () => {
  for (const [name, [before, after]] of Object.entries(MERGED_CELL_CASES)) {
    it(`point at existing cells when ${name}`, () => {
      const { cells } = diffTable(before, after);
      for (const change of cells) {
        expect(change.columnIndex).toBeLessThan(physicalCellCount(after, change.rowIndex));
      }
    });
  }
});

describe("table diff overlay", () => {
  for (const [name, [before, after]] of Object.entries(MERGED_CELL_CASES)) {
    it(`renders without throwing when ${name}`, () => {
      const element = document.createElement("div");
      document.body.append(element);
      const editor = createKindredEditor({ element, content: after });
      const ops = alignTwoWay(htmlToDoc(before), normalizeDoc(editor.getJSON()));
      expect(() =>
        refreshOverlay(editor, {
          baseline: htmlToPlainText(before),
          currentPlain: getPlain(editor),
          tableDiffs: tableDiffsFromOps(ops),
        })
      ).not.toThrow();
      editor.destroy();
      element.remove();
    });
  }
});

describe("table diff column markers with merged cells", () => {
  let view = null;
  afterEach(() => view?.destroy());

  function renderedRows(before, after) {
    view = renderDiffView(before, after);
    return [...view.blocks[0].querySelectorAll("tr")].map((row) =>
      [...row.children].map((cellElement) => {
        const text = cellElement.textContent.trim();
        if (/diff-table-column-del/.test(cellElement.className)) return `${text}:del`;
        if (/diff-table-column-ins/.test(cellElement.className)) return `${text}:ins`;
        return text;
      })
    );
  }

  it("puts the removed column between its neighbors in a plain table", () => {
    expect(renderedRows(table([[cell("a"), cell("b"), cell("c")]]), table([[cell("a"), cell("c")]])))
      .toEqual([["a", "b:del", "c"]]);
  });

  it("puts a removed column after the last cell of each row beside a rowspan", () => {
    const rows = renderedRows(
      table([[cell("a"), cell("b"), cell("c")], [cell("d"), cell("e"), cell("f")]]),
      table([[cell("a"), cell("b", ' rowspan="2"')], [cell("d")]])
    );
    expect(rows[0].at(-1)).toBe("c:del");
    expect(rows[1].at(-1)).toBe("f:del");
  });

  it("marks only the new cells of an added column beside a rowspan", () => {
    const rows = renderedRows(
      table([[cell("a"), cell("b")], [cell("c"), cell("d")]]),
      table([[cell("a"), cell("b", ' rowspan="2"'), cell("n")], [cell("c"), cell("m")]])
    );
    expect(rows.flat().filter((text) => text.endsWith(":ins"))).toEqual(["n:ins", "m:ins"]);
  });
});
