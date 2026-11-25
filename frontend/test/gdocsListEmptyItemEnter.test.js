import { describe, it } from "vitest";
import { expectGoogleToMatchEditor, placeCursor, pressKey, recordEdit } from "./gdocsListEditHarness.js";

const item = (text, ...children) => `<li><p>${text}</p>${children.length ? `<ul>${children.join("")}</ul>` : ""}</li>`;
const bulletList = (...items) => `<ul>${items.join("")}</ul>`;

const seed55123Document = `<p></p><p>apple piepasteone</p>${bulletList(
  item("pastenested"),
  item("banana split"),
  item(
    "",
    item(
      "banana",
      item("bananapastpa"),
      item("steone", item("pastenested")),
      item(""),
      item("eone"),
    ),
    item("pastetwo"),
    item("cheelder wine"),
  ),
)}`;

const enterTwiceAt = (blockIndex, where = "end") => (editor) => {
  placeCursor(editor, blockIndex, where);
  pressKey(editor, "Enter", 13);
  pressKey(editor, "Enter", 13);
};

describe("pressing Enter on an empty nested list item", () => {
  it("lifts the empty item one level (seed 55123 step 26, first Enter)", () => {
    const edit = recordEdit(seed55123Document, (editor) => {
      placeCursor(editor, 9, "end");
      pressKey(editor, "Enter", 13);
    });
    expectGoogleToMatchEditor(edit);
  });

  it("keeps both empty level-1 items bulleted after the second Enter (seed 55123 step 26)", () => {
    const edit = recordEdit(seed55123Document, enterTwiceAt(9));
    expectGoogleToMatchEditor(edit);
  });

  it("splits an empty level-1 item in the middle of a list", () => {
    const edit = recordEdit(
      bulletList(item("one", item("two"), item(""), item("three")), item("four")),
      enterTwiceAt(2),
    );
    expectGoogleToMatchEditor(edit);
  });

  it("handles an empty level-2 item as the last item of the list", () => {
    const edit = recordEdit(
      bulletList(item("one", item("two", item("three"), item("")))),
      enterTwiceAt(3),
    );
    expectGoogleToMatchEditor(edit);
  });

  it("handles an empty level-1 item at the end of the list", () => {
    const edit = recordEdit(
      bulletList(item("one", item("two"), item(""))),
      enterTwiceAt(2),
    );
    expectGoogleToMatchEditor(edit);
  });
});
