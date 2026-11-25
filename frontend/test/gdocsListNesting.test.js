import { describe, expect, it } from "vitest";
import { toHast } from "@googleworkspace/google-docs-hast";
import rehypeStringify from "rehype-stringify";
import { unified } from "unified";
import { googleDocumentToKindredHtml, joinListsAroundNestedLists } from "../src/gdocsSync.js";
import {
  expectGoogleToMatchEditor, placeCursor, pressKey, recordEdit, textRange,
} from "./gdocsListEditHarness.js";

const matchingNestedTypes = {
  matchNestedListTypeToParent: () => true,
  mergeAdjacentLists: () => true,
  splitMultiParagraphListItems: () => true,
};

function selectText(editor, needle) {
  editor.commands.setTextSelection(textRange(editor, needle).from + 1);
}

describe("nested lists take the type of their parent list", () => {
  const orderedWithNested = "<ol><li><p>apple</p><ol><li><p>banana</p></li></ol></li><li><p>cherry</p></li></ol>";

  it("turns a bullet toggled on a nested item back into the parent's type without telling Google", () => {
    const edit = recordEdit(orderedWithNested, (editor) => {
      selectText(editor, "banana");
      editor.chain().focus().toggleBulletList().run();
    }, matchingNestedTypes);

    expect(edit.finalDoc.eq(edit.initialDoc)).toBe(true);
    expect(edit.requestGroups).toEqual([]);
    expect(edit.skippedReasons).toContain("nested-list-type-repair");
  });

  it("keeps the nested bullet when the compatibility flag is off", () => {
    const edit = recordEdit(orderedWithNested, (editor) => {
      selectText(editor, "banana");
      editor.chain().focus().toggleBulletList().run();
    }, { mergeAdjacentLists: () => true });

    expect(edit.finalDoc.toString()).toContain('orderedList(listItem(paragraph("apple"), bulletList(');
  });

  it("gives the nested items the new type when the outer list type is toggled", () => {
    const edit = recordEdit(
      "<ul><li><p>apple</p><ul><li><p>banana</p></li><li><p>cherry</p></li></ul></li><li><p>damson</p></li></ul>",
      (editor) => {
        selectText(editor, "apple");
        editor.chain().focus().toggleOrderedList().run();
      },
      matchingNestedTypes,
    );

    expect(edit.finalDoc.toString()).toBe(
      'doc(orderedList(listItem(paragraph("apple"), orderedList(listItem(paragraph("banana")), listItem(paragraph("cherry")))), listItem(paragraph("damson"))))',
    );
    expectGoogleToMatchEditor(edit);
  });

  it("sends Google an ordered rebuild when the outer list type is toggled, whatever type the nested items had", () => {
    const edit = recordEdit(
      "<ul><li><p>apple</p><ul><li><p>banana</p></li></ul></li></ul>",
      (editor) => {
        selectText(editor, "apple");
        editor.chain().focus().toggleOrderedList().run();
      },
      matchingNestedTypes,
    );

    const presets = edit.requestGroups.flat()
      .filter((request) => request.createParagraphBullets)
      .map((request) => request.createParagraphBullets.bulletPreset);
    expect(presets).toEqual(["NUMBERED_DECIMAL_ALPHA_ROMAN"]);
  });

  it("converts a pasted bullet list inside an ordered item into an ordered sublist (list fuzz seed 461101)", () => {
    const edit = recordEdit(orderedWithNested, (editor) => {
      placeCursor(editor, 1, "end");
      editor.view.pasteHTML("<ul><li>pasteone<ul><li>pastenested</li></ul></li></ul>");
    }, matchingNestedTypes);

    let bulletLists = 0;
    edit.finalDoc.descendants((node) => { if (node.type.name === "bulletList") bulletLists += 1; });
    expect(bulletLists).toBe(0);
    expect(edit.skippedReasons).toContain("nested-list-type-repair");
  });

  it("keeps a nested list the same type as its parent when an item is indented and lifted", () => {
    const edit = recordEdit(
      "<ol><li><p>apple</p></li><li><p>banana</p></li><li><p>cherry</p></li></ol>",
      (editor) => {
        selectText(editor, "banana");
        editor.chain().focus().sinkListItem("listItem").run();
        selectText(editor, "cherry");
        editor.chain().focus().sinkListItem("listItem").run();
        selectText(editor, "banana");
        editor.chain().focus().liftListItem("listItem").run();
      },
      matchingNestedTypes,
    );

    edit.finalDoc.descendants((node) => {
      if (node.type.name === "bulletList") throw new Error("a bullet list appeared in an ordered document");
    });
    expectGoogleToMatchEditor(edit);
  });
});

describe("pulling lists that use several Google list ids", () => {
  const glyphLevels = (glyph) => [0, 1].map((level) => ({
    ...glyph,
    indentStart: { magnitude: 36 * (level + 1), unit: "PT" },
  }));
  const lists = {
    "kix.ordered": { listProperties: { nestingLevels: glyphLevels({ glyphType: "DECIMAL", glyphFormat: "%0.", startNumber: 1 }) } },
    "kix.bullet": { listProperties: { nestingLevels: glyphLevels({ glyphSymbol: "●", glyphFormat: "%0" }) } },
  };
  const googleListDocument = (items) => {
    let index = 1;
    return {
      lists,
      body: {
        content: [{ endIndex: 1, sectionBreak: {} }, ...items.map(([listId, nestingLevel, text]) => {
          const startIndex = index;
          index += text.length + 1;
          return {
            startIndex,
            endIndex: index,
            paragraph: {
              paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
              bullet: { listId, ...(nestingLevel ? { nestingLevel } : {}) },
              elements: [{ startIndex, endIndex: index, textRun: { content: `${text}\n`, textStyle: {} } }],
            },
          };
        })],
      },
    };
  };
  const listTags = (html) => [...html.matchAll(/<(ul|ol)[ >]/g)].map(([, tag]) => tag);

  it("shows the nested list with the parent's type so the editor never holds a mixed list", () => {
    const html = googleDocumentToKindredHtml(googleListDocument([
      ["kix.bullet", 0, "apple"],
      ["kix.ordered", 1, "banana"],
      ["kix.bullet", 0, "cherry"],
    ]));
    expect(listTags(html)).toEqual(["ul", "ul"]);
  });

  const pulledListHtml = (items) => unified().use(rehypeStringify)
    .stringify(toHast(joinListsAroundNestedLists(googleListDocument(items))))
    .replace(/ (class|list-style-type)="[^"]*"/g, "")
    .replaceAll(/\n/g, "");

  it("starts a new top-level list for an item that shares the list of the nested item before it (L12)", () => {
    expect(pulledListHtml([
      ["kix.ordered", 0, "apple"],
      ["kix.bullet", 1, "banana"],
      ["kix.bullet", 0, "cherry"],
    ])).toBe("<ol><li>apple<ul><li>banana</li></ul></li></ol><ul><li>cherry</li></ul>");
  });

  it("keeps every later item of that list together in the new top-level list", () => {
    expect(pulledListHtml([
      ["kix.ordered", 0, "apple"],
      ["kix.bullet", 1, "banana"],
      ["kix.bullet", 0, "cherry"],
      ["kix.bullet", 1, "damson"],
      ["kix.bullet", 0, "elder"],
    ])).toBe("<ol><li>apple<ul><li>banana</li></ul></li></ol><ul><li>cherry<ul><li>damson</li></ul></li><li>elder</li></ul>");
  });

  it("still joins an item of the parent list that follows a nested item of another list", () => {
    expect(pulledListHtml([
      ["kix.ordered", 0, "apple"],
      ["kix.bullet", 1, "banana"],
      ["kix.ordered", 0, "cherry"],
    ])).toBe("<ol><li>apple<ul><li>banana</li></ul></li><li>cherry</li></ol>");
  });

  it("keeps a nested list that shares its parent's Google list and the item after it together", () => {
    expect(pulledListHtml([
      ["kix.bullet", 0, "apple"],
      ["kix.bullet", 1, "banana"],
      ["kix.bullet", 0, "cherry"],
    ])).toBe("<ul><li>apple<ul><li>banana</li></ul></li><li>cherry</li></ul>");
  });
});

describe("joining the first nested item backwards (sequences fuzz seed 31, step 48)", () => {
  const joinBackward = (blockIndex) => (editor) => {
    placeCursor(editor, blockIndex, "start");
    editor.commands.joinBackward();
  };

  it.each([
    ["a bullet list", "ul"],
    ["an ordered list", "ol"],
  ])("keeps the item bulleted in Google in %s", (_name, tag) => {
    const edit = recordEdit(
      `<${tag}><li><p>pa</p></li><li><p>sted</p><${tag}><li><p>Fuzz</p></li></${tag}></li></${tag}><p>next</p>`,
      joinBackward(2),
      matchingNestedTypes,
    );

    expect(edit.finalDoc.toString()).toMatch(/listItem\(paragraph\("Fuzz"\)\)\), paragraph\("next"\)\)$/);
    expectGoogleToMatchEditor(edit);
  });

  it("keeps the following nested items nested", () => {
    const edit = recordEdit(
      "<ul><li><p>pa</p></li><li><p>sted</p><ul><li><p>Fuzz</p></li><li><p>second</p></li></ul></li></ul><p>next</p>",
      joinBackward(2),
      matchingNestedTypes,
    );

    expectGoogleToMatchEditor(edit);
  });
});

describe("backspace joining a paragraph into an empty list item (lists fuzz seed 2468, step 30)", () => {
  const backspaceAtStart = (blockIndex) => (editor) => {
    placeCursor(editor, blockIndex, "start");
    pressKey(editor, "Backspace", 8);
  };

  it("keeps the empty last item bulleted when an empty paragraph follows it", () => {
    const edit = recordEdit(
      "<ul><li><p>apple</p></li><li><p></p></li><li><p></p></li></ul><p></p><p></p><p>damson</p>",
      backspaceAtStart(3),
      matchingNestedTypes,
    );

    expect(edit.finalDoc.toString()).toBe(
      'doc(bulletList(listItem(paragraph("apple")), listItem(paragraph), listItem(paragraph)), paragraph, paragraph("damson"))',
    );
    expectGoogleToMatchEditor(edit);
  });

  it("keeps a bulleted item when the joined paragraph has text", () => {
    const edit = recordEdit(
      "<ul><li><p>apple</p></li><li><p></p></li></ul><p>cherry</p><p>damson</p>",
      backspaceAtStart(2),
      matchingNestedTypes,
    );

    expect(edit.finalDoc.toString()).toContain('listItem(paragraph("cherry"))');
    expectGoogleToMatchEditor(edit);
  });

  it("keeps a nested last item bulleted at its nesting level", () => {
    const edit = recordEdit(
      "<ol><li><p>apple</p><ol><li><p></p></li></ol></li></ol><p></p><p>damson</p>",
      backspaceAtStart(2),
      matchingNestedTypes,
    );

    expectGoogleToMatchEditor(edit);
  });
});

describe("pasting a list at the start of a paragraph (sequences fuzz seed 8, step 81)", () => {
  const pasteList = "<ul><li>pasted one</li><li>pasted two</li></ul>";
  const pasteAt = (content, blockIndex, where) => recordEdit(
    content,
    (editor) => {
      placeCursor(editor, blockIndex, where);
      editor.view.pasteHTML(pasteList);
    },
    matchingNestedTypes,
  );

  it("sends the pasted text and bullets, and keeps the marks of the paragraph", () => {
    const edit = pasteAt("<p>x</p><p><em>u</em>i<s>nc</s></p>", 1, "start");

    expect(edit.finalDoc.toString()).toBe(
      'doc(paragraph("x"), bulletList(listItem(paragraph("pasted one")), listItem(paragraph("pasted two", italic("u"), "i", strike("nc")))))',
    );
    const requests = edit.requestGroups.flat();
    expect(requests.find((request) => request.insertText).insertText.text).toBe("pasted one\npasted twouinc");
    const styles = requests.filter((request) => request.updateTextStyle).map(({ updateTextStyle }) => updateTextStyle.textStyle);
    expect(styles.some((style) => style.italic === true)).toBe(true);
    expect(styles.some((style) => style.strikethrough === true)).toBe(true);
    expectGoogleToMatchEditor(edit);
  });

  it.each([
    ["the start of a paragraph before other blocks", "<p>x</p><p>uinc</p><p>z</p>", 1, "start"],
    ["the middle of a paragraph", "<p>x</p><p>uinc</p><p>z</p>", 1, 0.5],
    ["the end of a paragraph", "<p>x</p><p>uinc</p><p>z</p>", 1, "end"],
    ["the start of a list item", "<ul><li><p>apple</p></li><li><p>uinc</p></li></ul><p>z</p>", 1, "start"],
    ["the end of a list item", "<ul><li><p>apple</p></li><li><p>uinc</p></li></ul><p>z</p>", 1, "end"],
    ["the start of a paragraph after an ordered list", "<ol><li><p>apple</p></li></ol><p>uinc</p>", 1, "start"],
  ])("matches Google when pasted at %s", (_name, content, blockIndex, where) => {
    expectGoogleToMatchEditor(pasteAt(content, blockIndex, where));
  });
});
