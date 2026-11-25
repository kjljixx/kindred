import { describe, expect, it } from "vitest";
import {
  compareGoogleDocumentToEditorDoc,
  googleDocumentToKindredHtml,
  transactionToGoogleDocsBatchUpdateRequests,
} from "../src/gdocsSync.js";
import { htmlToDoc } from "../src/kindredSchema.js";
import { Fragment, Slice } from "@tiptap/pm/model";
import { createKindredEditor, setHtml } from "../src/tiptapEditor.js";

function withEditor(content, act) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = createKindredEditor({ element, content });
  try {
    return act(editor);
  } finally {
    editor.destroy();
    element.remove();
  }
}

function captureRequestGroups(content, act) {
  return withEditor(content, (editor) => {
    const transactions = [];
    editor.on("transaction", ({ transaction }) => {
      if (transaction.docChanged) transactions.push(transaction);
    });
    act(editor);
    return transactions.map((transaction) => transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before));
  });
}

const captureRequests = (content, act) => captureRequestGroups(content, act).flat();
const requestType = (request) => Object.keys(request)[0];
const styleRanges = (requests) => requests.filter((request) => request.updateTextStyle)
  .map(({ updateTextStyle }) => updateTextStyle.range);

describe("text inserted next to styled text clears the style Google inherits (X16)", () => {
  it("restyles pasted paragraphs that follow italic text", () => {
    const requests = captureRequests("<p>aa <em>nut</em></p>", (editor) => {
      editor.commands.setTextSelection(7);
      editor.view.pasteHTML("<p>first pasted</p><p>second pasted</p>");
    });
    expect(requests[0]).toEqual({ insertText: { location: { index: 7 }, text: "first pasted\nsecond pasted" } });
    const styles = requests.filter((request) => request.updateTextStyle).map((request) => request.updateTextStyle);
    expect(styles.map((style) => style.range)).toEqual([
      { startIndex: 7, endIndex: 19 },
      { startIndex: 20, endIndex: 33 },
    ]);
    styles.forEach((style) => expect(style.textStyle.italic).toBe(false));
  });

  it("keeps the pasted marks when they differ from the neighbour", () => {
    const requests = captureRequests("<p>aa <em>nut</em></p>", (editor) => {
      editor.commands.setTextSelection(7);
      editor.view.pasteHTML("<p><b>bold</b> one</p><p>two</p>");
    });
    const [boldStyle] = requests.filter((request) => request.updateTextStyle).map((request) => request.updateTextStyle);
    expect(boldStyle.range).toEqual({ startIndex: 7, endIndex: 11 });
    expect(boldStyle.textStyle).toMatchObject({ bold: true, italic: false });
  });

  it("restyles a paragraph restored next to styled text", () => {
    const requestGroups = captureRequestGroups("<p><em>one</em></p><p>two</p>", (editor) => {
      editor.chain().setTextSelection({ from: 6, to: 11 }).deleteSelection().run();
      editor.commands.undo();
    });
    const restored = requestGroups.at(-1);
    expect(restored.find((request) => request.insertText)).toBeTruthy();
    const styles = restored.filter((request) => request.updateTextStyle).map((request) => request.updateTextStyle);
    expect(styles.length).toBeGreaterThan(0);
    styles.forEach((style) => expect(style.textStyle.italic).toBe(false));
  });
});

describe("link over colored text keeps the color (X12)", () => {
  const googleParagraphElement = (text, startIndex, textStyle = {}) => ({
    startIndex,
    endIndex: startIndex + text.length + 1,
    paragraph: {
      paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
      elements: [{ startIndex, endIndex: startIndex + text.length + 1, textRun: { content: `${text}\n`, textStyle } }],
    },
  });
  const googleDocumentAfterLead = (text, textStyle) => ({
    body: { content: [googleParagraphElement("Lead", 1), googleParagraphElement(text, 6, textStyle)] },
  });
  const gray = { color: { rgbColor: { red: 0.6157, green: 0.6157, blue: 0.6157 } } };
  const linkBlue = { color: { rgbColor: { red: 0.06666667, green: 0.33333334, blue: 0.8 } } };
  const link = { url: "https://example.com/a" };

  it("re-applies the foreground color after the link request", () => {
    const requestGroups = captureRequestGroups("<p>link</p>", (editor) => {
      editor.chain().setTextSelection({ from: 1, to: 5 }).setColor("#808080").run();
      editor.chain().setTextSelection({ from: 1, to: 5 }).setLink({ href: "https://example.com" }).run();
    });
    const requests = requestGroups.at(-1);
    expect(requests.map((request) => Object.keys(request.updateTextStyle)[0] && request.updateTextStyle.fields))
      .toEqual(["link", "foregroundColor"]);
    expect(requests[1].updateTextStyle.range).toEqual({ startIndex: 1, endIndex: 5 });
    expect(requests[1].updateTextStyle.textStyle.foregroundColor).toBeTruthy();
  });

  it("does not add a color request when the linked text has no color", () => {
    const requests = captureRequestGroups("<p>link</p>", (editor) => {
      editor.chain().setTextSelection({ from: 1, to: 5 }).setLink({ href: "https://example.com" }).run();
    }).at(-1);
    expect(requests.map((request) => request.updateTextStyle.fields)).toEqual(["link"]);
  });

  it("pulls a link that Google colored gray as colored text", () => {
    const html = googleDocumentToKindredHtml(googleDocumentAfterLead("pie", { link, underline: true, foregroundColor: gray }));
    expect(html).toContain('<span style="color: rgb(128, 128, 128)">pie</span>');
  });

  it("pulls a link with Google's default blue as an uncolored link", () => {
    const html = googleDocumentToKindredHtml(googleDocumentAfterLead("pie", { link, underline: true, foregroundColor: linkBlue }));
    expect(html).not.toContain("color");
  });

  it("matches an editor link over colored text", () => {
    const googleDocument = googleDocumentAfterLead("pie", { link, underline: true, foregroundColor: gray });
    const editorHtml = '<p>Lead</p><p><a href="https://example.com/a"><span style="color: #808080">pie</span></a></p>';
    const result = withEditor(editorHtml, (editor) => compareGoogleDocumentToEditorDoc(googleDocument, editor.state.doc));
    expect(result.matches).toBe(true);
  });
});

describe("whitespace at the end of a pulled paragraph (X13)", () => {
  it("keeps non-breaking spaces at the end of bare text", () => {
    const [paragraph] = htmlToDoc("ab\u00a0\u00a0").content;
    expect(paragraph.content[0].text).toBe("ab\u00a0\u00a0");
  });
});

describe("edits that start or end inside a grapheme cluster (X14)", () => {
  const cafe = "<p>Cafe\u0301 au lait</p>";

  it("deletes the base letter by rewriting its whole cluster", () => {
    const requests = captureRequests(cafe, (editor) => {
      editor.chain().setTextSelection({ from: 4, to: 5 }).deleteSelection().run();
    });
    expect(requests.slice(0, 2)).toEqual([
      { deleteContentRange: { range: { startIndex: 4, endIndex: 6 } } },
      { insertText: { location: { index: 4 }, text: "\u0301" } },
    ]);
    expect(requests.slice(2).map(requestType)).toEqual(["updateTextStyle"]);
  });

  it("deletes the combining accent by rewriting its whole cluster", () => {
    const requests = captureRequests(cafe, (editor) => {
      editor.chain().setTextSelection({ from: 5, to: 6 }).deleteSelection().run();
    });
    expect(requests.slice(0, 2)).toEqual([
      { deleteContentRange: { range: { startIndex: 4, endIndex: 6 } } },
      { insertText: { location: { index: 4 }, text: "e" } },
    ]);
  });

  it("deletes a range that ends inside a cluster", () => {
    const requests = captureRequests(cafe, (editor) => {
      editor.chain().setTextSelection({ from: 1, to: 5 }).deleteSelection().run();
    });
    expect(requests.slice(0, 2)).toEqual([
      { deleteContentRange: { range: { startIndex: 1, endIndex: 6 } } },
      { insertText: { location: { index: 1 }, text: "\u0301" } },
    ]);
  });

  it("replaces the accent inside a cluster", () => {
    const requests = captureRequests(cafe, (editor) => {
      editor.chain().setTextSelection({ from: 5, to: 6 }).run();
      editor.view.dispatch(editor.state.tr.insertText("X"));
    });
    expect(requests.slice(0, 2)).toEqual([
      { deleteContentRange: { range: { startIndex: 4, endIndex: 6 } } },
      { insertText: { location: { index: 4 }, text: "eX" } },
    ]);
  });

  it("deletes whole clusters without extra requests", () => {
    const requests = captureRequests(cafe, (editor) => {
      editor.chain().setTextSelection({ from: 4, to: 6 }).deleteSelection().run();
    });
    expect(requests).toEqual([{ deleteContentRange: { range: { startIndex: 4, endIndex: 6 } } }]);
  });
});

describe("new paragraphs get the alignment the editor shows (X15)", () => {
  const centeredThenPlain = '<p style="text-align: center">Apple</p><p>Tail</p>';
  const alignmentRequests = (requests) => requests.filter((request) => request.updateParagraphStyle)
    .map(({ updateParagraphStyle }) => updateParagraphStyle);

  it("resets alignment of a pasted plain-text line after a centered paragraph", () => {
    const requests = captureRequests(centeredThenPlain, (editor) => {
      editor.commands.setTextSelection(6);
      editor.view.pasteText("one\ntwo");
    });
    expect(alignmentRequests(requests)).toEqual([{
      range: { startIndex: 10, endIndex: 14 },
      paragraphStyle: { alignment: "START" },
      fields: "alignment",
    }]);
  });

  it("resets alignment of pasted paragraphs after a centered paragraph", () => {
    const requests = captureRequests(centeredThenPlain, (editor) => {
      editor.commands.setTextSelection(6);
      editor.view.pasteHTML("<p>one</p><p>two</p>");
    });
    expect(alignmentRequests(requests).map(({ paragraphStyle }) => paragraphStyle.alignment)).toEqual(["START"]);
  });

  it("sends no alignment request when Enter keeps the centered paragraph's alignment", () => {
    const requests = captureRequests(centeredThenPlain, (editor) => {
      editor.commands.setTextSelection(6);
      editor.commands.splitBlock();
    });
    expect(alignmentRequests(requests)).toEqual([]);
  });

  it("aligns a restored paragraph that differs from its neighbour", () => {
    const content = '<p>One</p><p style="text-align: center">Mid</p><p>Tail</p>';
    const requestGroups = captureRequestGroups(content, (editor) => {
      editor.chain().setTextSelection({ from: 6, to: 11 }).deleteSelection().run();
      editor.commands.undo();
    });
    const aligned = alignmentRequests(requestGroups.at(-1));
    expect(aligned.map(({ paragraphStyle }) => paragraphStyle.alignment)).toContain("CENTER");
  });

  it("styles the text of a single pasted paragraph", () => {
    const requests = captureRequests(centeredThenPlain, (editor) => {
      editor.commands.setTextSelection(6);
      editor.view.pasteHTML("<p>one</p>");
    });
    expect(styleRanges(requests)).toEqual([{ startIndex: 6, endIndex: 9 }]);
  });
});

describe("link removed from colored or underlined text keeps the editor's styles (X17)", () => {
  const coloredUnderlined = '<p>pre <a href="https://example.com/b"><span style="color: #00aa55"><u>cherry</u></span></a> post</p>';
  const lastRequests = (content, act) => captureRequestGroups(content, act).at(-1);
  const styleFields = (requests) => requests.map((request) => request.updateTextStyle.fields);

  it("sends the complete style after unlinking colored underlined text", () => {
    const requests = lastRequests(coloredUnderlined, (editor) => {
      editor.chain().setTextSelection({ from: 5, to: 11 }).unsetLink().run();
    });
    expect(requests[0].updateTextStyle).toMatchObject({ range: { startIndex: 5, endIndex: 11 }, fields: "link" });
    const restore = requests[1].updateTextStyle;
    expect(restore.range).toEqual({ startIndex: 5, endIndex: 11 });
    expect(restore.textStyle).toMatchObject({ underline: true, link: null });
    expect(restore.textStyle.foregroundColor).toBeTruthy();
    expect(requests).toHaveLength(2);
  });

  it("restores only the unlinked part of a partly unlinked range", () => {
    const requests = lastRequests(coloredUnderlined, (editor) => {
      editor.chain().setTextSelection({ from: 5, to: 8 }).unsetLink().run();
    });
    expect(requests[1].updateTextStyle.range).toEqual({ startIndex: 5, endIndex: 8 });
  });

  it("restores the styles when undo removes the link", () => {
    const requests = lastRequests("<p>pre cherry post</p>", (editor) => {
      editor.chain().setTextSelection({ from: 5, to: 11 }).setColor("#00aa55").toggleUnderline().run();
      editor.chain().setTextSelection({ from: 5, to: 11 }).setLink({ href: "https://example.com/b" }).run();
      editor.commands.undo();
    });
    expect(styleFields(requests)[0]).toBe("link");
    expect(requests[1].updateTextStyle.textStyle).toMatchObject({ underline: true, link: null });
  });

  it("adds no restore request for unlinked text without color or underline", () => {
    const requests = lastRequests('<p>pre <a href="https://example.com/b">cherry</a> post</p>', (editor) => {
      editor.chain().setTextSelection({ from: 5, to: 11 }).unsetLink().run();
    });
    expect(styleFields(requests)).toEqual(["link"]);
  });
});

describe("font family over partly bold text keeps the bold runs bold (X18)", () => {
  const familyRequests = (content, act) => captureRequestGroups(content, act).at(-1).filter((request) => request.updateTextStyle);

  it("sends the bold weight only for the bold runs", () => {
    const requests = familyRequests("<p>aa <strong>bb</strong> cc</p>", (editor) => {
      editor.chain().setTextSelection({ from: 1, to: 9 }).setFontFamily("'Courier New', sans-serif").run();
    });
    expect(requests.map(({ updateTextStyle }) => updateTextStyle.range)).toEqual([
      { startIndex: 1, endIndex: 4 },
      { startIndex: 4, endIndex: 6 },
      { startIndex: 6, endIndex: 9 },
    ]);
    expect(requests.map(({ updateTextStyle }) => updateTextStyle.textStyle.weightedFontFamily)).toEqual([
      { fontFamily: "Courier New" },
      { fontFamily: "Courier New", weight: 700 },
      { fontFamily: "Courier New" },
    ]);
  });

  it("keeps one request for entirely plain or entirely bold text", () => {
    const plain = familyRequests("<p>aa bb</p>", (editor) => {
      editor.chain().setTextSelection({ from: 1, to: 6 }).setFontFamily("Georgia").run();
    });
    const bold = familyRequests("<p><strong>aa bb</strong></p>", (editor) => {
      editor.chain().setTextSelection({ from: 1, to: 6 }).setFontFamily("Georgia").run();
    });
    expect(plain).toHaveLength(1);
    expect(bold).toHaveLength(1);
    expect(bold[0].updateTextStyle.textStyle.weightedFontFamily).toEqual({ fontFamily: "Georgia", weight: 700 });
  });
});

describe("explicit left alignment equals Google's default alignment (X19)", () => {
  const googleParagraph = (text, startIndex, alignment) => ({
    startIndex,
    endIndex: startIndex + text.length + 1,
    paragraph: {
      paragraphStyle: { namedStyleType: "NORMAL_TEXT", ...(alignment && { alignment }) },
      elements: [{ startIndex, endIndex: startIndex + text.length + 1, textRun: { content: `${text}\n`, textStyle: {} } }],
    },
  });
  const compare = (editorHtml, alignment) => withEditor(editorHtml, (editor) => compareGoogleDocumentToEditorDoc(
    { body: { content: [googleParagraph("one", 1, alignment), googleParagraph("two", 5, alignment)] } },
    editor.state.doc,
  ));

  it("matches paragraphs the editor aligns left against unaligned Google paragraphs", () => {
    expect(compare('<p style="text-align: left">one</p><p style="text-align: left">two</p>').matches).toBe(true);
    expect(compare('<p style="text-align: left">one</p><p style="text-align: left">two</p>', "START").matches).toBe(true);
  });

  it("still reports a real alignment difference", () => {
    expect(compare('<p style="text-align: left">one</p><p>two</p>', "CENTER").matches).toBe(false);
    expect(compare('<p style="text-align: center">one</p><p>two</p>').matches).toBe(false);
  });
});

describe("link removed across paragraphs restores every run (X17b)", () => {
  it("sends the complete style for the plain run beside the colored run in each paragraph", () => {
    const requests = captureRequestGroups("<p>pre cherry post</p>", (editor) => {
      editor.chain().setTextSelection({ from: 5, to: 11 }).setColor("#00aa55").toggleUnderline().run();
      editor.chain().setTextSelection(8).splitBlock().run();
      editor.chain().selectAll().setLink({ href: "https://example.com/d" }).run();
      editor.commands.undo();
    }).at(-1);
    const restored = requests.filter((request) => request.updateTextStyle.fields.startsWith("bold,"))
      .map(({ updateTextStyle }) => updateTextStyle)
      .sort((a, b) => a.range.startIndex - b.range.startIndex);
    expect(restored.map(({ range }) => range)).toEqual([
      { startIndex: 1, endIndex: 5 },
      { startIndex: 5, endIndex: 8 },
      { startIndex: 9, endIndex: 12 },
      { startIndex: 12, endIndex: 17 },
    ]);
    expect(restored.map(({ textStyle }) => textStyle.underline)).toEqual([false, true, true, false]);
  });
});

describe("text replacing a range across paragraphs keeps the alignment the editor shows (X20)", () => {
  const alignmentRequests = (requests) => requests.filter((request) => request.updateParagraphStyle)
    .map(({ updateParagraphStyle }) => updateParagraphStyle);
  const leftThenRight = '<p style="text-align: left">alpha</p><p style="text-align: right">beta</p>';
  const rightThenLeft = '<p style="text-align: right">alpha</p><p style="text-align: left">beta</p>';
  const replaceAcross = (content, replace) => captureRequests(content, (editor) => {
    editor.chain().setTextSelection({ from: 3, to: 10 }).run();
    replace(editor);
  });

  it("restates the first paragraph's alignment when typing over a left to right range", () => {
    const requests = replaceAcross(leftThenRight, (editor) => editor.view.dispatch(editor.state.tr.insertText("plum")));
    expect(requests.map(requestType).slice(0, 2)).toEqual(["deleteContentRange", "insertText"]);
    expect(alignmentRequests(requests).map(({ paragraphStyle }) => paragraphStyle.alignment)).toEqual(["START"]);
  });

  it("restates the first paragraph's alignment when typing over a right to left range", () => {
    const requests = replaceAcross(rightThenLeft, (editor) => editor.view.dispatch(editor.state.tr.insertText("plum")));
    expect(alignmentRequests(requests).map(({ paragraphStyle }) => paragraphStyle.alignment)).toEqual(["END"]);
  });

  it("restates the alignment when pasting text over the range", () => {
    const requests = replaceAcross(leftThenRight, (editor) => editor.view.pasteText("plum"));
    expect(alignmentRequests(requests).map(({ paragraphStyle }) => paragraphStyle.alignment)).toEqual(["START"]);
  });

  it("restates the alignment when pasting a paragraph over the range", () => {
    const requests = replaceAcross(leftThenRight, (editor) => editor.view.pasteHTML("<p>plum</p>"));
    expect(alignmentRequests(requests).map(({ paragraphStyle }) => paragraphStyle.alignment)).toEqual(["START"]);
  });

  it("restates the alignment of every paragraph when pasting paragraphs over the range", () => {
    const requests = replaceAcross(leftThenRight, (editor) => editor.view.pasteHTML("<p>one</p><p>two</p>"));
    const alignments = alignmentRequests(requests);
    expect(alignments.length).toBeGreaterThan(0);
    alignments.forEach(({ paragraphStyle }) => expect(paragraphStyle.alignment).toBe("START"));
  });

  it("sends no alignment request when both paragraphs are left aligned", () => {
    const requests = replaceAcross("<p>alpha</p><p>beta</p>", (editor) => editor.view.dispatch(editor.state.tr.insertText("plum")));
    expect(alignmentRequests(requests)).toEqual([]);
  });
});

describe("spaces at the boundary between styled runs survive the pull (X21)", () => {
  const run = (content, textStyle) => ({ content, textStyle });
  const googleDocumentWithRuns = (runs) => {
    let index = 6;
    const elements = runs.map(({ content, textStyle }) => {
      const element = { startIndex: index, endIndex: index + content.length, textRun: { content, textStyle } };
      index += content.length;
      return element;
    });
    const lead = { startIndex: 1, endIndex: 6, paragraph: { paragraphStyle: { namedStyleType: "NORMAL_TEXT" }, elements: [{ startIndex: 1, endIndex: 6, textRun: { content: "Lead\n", textStyle: {} } }] } };
    return { body: { content: [lead, { startIndex: 6, endIndex: index, paragraph: { paragraphStyle: { namedStyleType: "NORMAL_TEXT" }, elements } }] } };
  };
  const pulledText = (runs) => withEditor("<p>old</p>", (editor) => {
    setHtml(editor, googleDocumentToKindredHtml(googleDocumentWithRuns(runs)), { source: "google-docs-pull" });
    return editor.state.doc.lastChild.textContent;
  });

  it("keeps both spaces of 'x ' and ' pea' in neighbouring runs", () => {
    const text = pulledText([run("mo", { underline: true }), run("n plum ", { bold: true, underline: true }), run(" pea\n", { underline: true })]);
    expect(text).toBe("mon plum  pea");
  });

  it("keeps a space that ends one run and starts the next with a different style", () => {
    expect(pulledText([run("a ", { bold: true }), run(" b\n", { italic: true })])).toBe("a  b");
  });

  it("keeps single spaces between runs", () => {
    expect(pulledText([run("a ", { bold: true }), run("b\n", {})])).toBe("a b");
  });

  it("matches an editor holding the same two spaces", () => {
    const googleDocument = googleDocumentWithRuns([run("n plum ", { bold: true }), run(" pea\n", { italic: true })]);
    const result = withEditor("<p>Lead</p><p>x</p>", (editor) => {
      editor.commands.setContent({ type: "doc", content: [
        { type: "paragraph", content: [{ type: "text", text: "Lead" }] },
        { type: "paragraph", content: [
          { type: "text", text: "n plum ", marks: [{ type: "bold" }] },
          { type: "text", text: " pea", marks: [{ type: "italic" }] },
        ] },
      ] });
      return compareGoogleDocumentToEditorDoc(googleDocument, editor.state.doc);
    });
    expect(result.matches).toBe(true);
  });
});

describe("style ranges of an earlier step ignore the steps after it (X23)", () => {
  it("styles pasted paragraphs where Google holds them before a later paragraph join", () => {
    const requests = withEditor("<p>one</p><p>two</p><p>three four</p>", (editor) => {
      const { schema } = editor;
      const bold = schema.marks.bold.create();
      const slice = new Slice(Fragment.from([
        schema.nodes.paragraph.create(null, schema.text("X")),
        schema.nodes.paragraph.create(null, schema.text("YY", [bold])),
      ]), 1, 1);
      const transaction = editor.state.tr.replace(11, 16, slice).delete(4, 6);
      return transactionToGoogleDocsBatchUpdateRequests(transaction, editor.state.doc);
    });
    expect(requests.find((request) => request.insertText)).toEqual({ insertText: { location: { index: 9 }, text: "X\nYY" } });
    const boldStyle = requests.map((request) => request.updateTextStyle).find((style) => style?.textStyle.bold);
    expect(boldStyle.range).toEqual({ startIndex: 11, endIndex: 13 });
    const joinIndex = requests.findIndex((request) => request.deleteContentRange?.range.startIndex === 4);
    expect(joinIndex).toBeGreaterThan(requests.indexOf(requests.find((request) => request.insertText)));
  });
});

describe("delete steps after an earlier step are judged in their own document (X25)", () => {
  it("keeps a delete whose range lies beyond the end of the document before the transaction", () => {
    const requests = withEditor("<p>ab</p>", (editor) => {
      const transaction = editor.state.tr.insertText("0123456789", 3).delete(8, 12);
      return transactionToGoogleDocsBatchUpdateRequests(transaction, editor.state.doc);
    });
    expect(requests.filter((request) => request.deleteContentRange)).toEqual([
      { deleteContentRange: { range: { startIndex: 8, endIndex: 12 } } },
    ]);
  });

  it("deletes the text an undo inserted after restoring a deleted range", () => {
    const requests = captureRequestGroups("<p>aa bb cc dd ee ff</p>", (editor) => {
      editor.chain().setTextSelection(10).run();
      editor.view.dispatch(editor.state.tr.insertText("grape "));
      editor.chain().setTextSelection({ from: 3, to: 20 }).deleteSelection().run();
      editor.commands.undo();
    }).at(-1);
    expect(requests.filter((request) => request.deleteContentRange).length).toBeGreaterThan(0);
  });
});
