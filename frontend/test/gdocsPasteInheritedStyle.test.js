import { describe, expect, it } from "vitest";
import { transactionToGoogleDocsBatchUpdateRequests } from "../src/gdocsSync.js";
import { createKindredEditor } from "../src/tiptapEditor.js";

const PASTED_PARAGRAPHS = "<p>first pasted</p><p>second pasted</p>";

function captureRequests(content, act) {
  const element = document.createElement("div");
  document.body.append(element);
  const editor = createKindredEditor({
    element,
    content,
    googleDocsCompatibility: { disableTrailingNode: true, pasteParagraphsAsListItems: () => true },
  });
  const transactions = [];
  editor.on("transaction", ({ transaction }) => {
    if (transaction.docChanged) transactions.push(transaction);
  });
  act(editor);
  const requests = transactions.flatMap((transaction) =>
    transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before));
  const html = editor.getHTML();
  editor.destroy();
  element.remove();
  return { requests, html };
}

function endOfText(editor, needle) {
  let end = null;
  editor.state.doc.descendants((node, position) => {
    if (node.isText && node.text.includes(needle) && end === null) end = position + node.text.indexOf(needle) + needle.length;
  });
  return end;
}

function pasteAfter(content, needle, pastedHtml = PASTED_PARAGRAPHS) {
  return captureRequests(content, (editor) => {
    editor.commands.setTextSelection(endOfText(editor, needle));
    editor.view.pasteHTML(pastedHtml);
  });
}

const textStyles = (requests) => requests.filter((request) => request.updateTextStyle).map((request) => request.updateTextStyle);

describe("pasted paragraphs next to bold text are explicitly not bold (X27)", () => {
  it("clears bold on both runs pasted into a list item after bold text", () => {
    const { requests, html } = pasteAfter("<ul><li><p>Fuoak<strong>zz</strong>o</p></li></ul>", "zz");
    expect(html).toBe("<ul><li><p>Fuoak<strong>zz</strong>first pasted</p></li><li><p>second pastedo</p></li></ul>");
    expect(requests[0]).toEqual({ insertText: { location: { index: 8 }, text: "first pasted\nsecond pasted" } });
    const styles = textStyles(requests);
    expect(styles.map((style) => style.range)).toEqual([
      { startIndex: 8, endIndex: 20 },
      { startIndex: 21, endIndex: 34 },
    ]);
    styles.forEach((style) => {
      expect(style.textStyle.bold).toBe(false);
      expect(style.fields.split(",")).toEqual(expect.arrayContaining(["bold", "weightedFontFamily"]));
      expect(style.textStyle.weightedFontFamily).toBeNull();
    });
  });

  it("clears bold on both runs pasted into a paragraph after bold text", () => {
    const { requests, html } = pasteAfter("<p>Fuoak<strong>zz</strong>o</p>", "zz");
    expect(html).toBe("<p>Fuoak<strong>zz</strong>first pasted</p><p>second pastedo</p>");
    const styles = textStyles(requests);
    expect(styles).toHaveLength(2);
    styles.forEach((style) => expect(style.textStyle.bold).toBe(false));
  });

  it("clears bold on a list item pasted before bold text", () => {
    const { requests } = pasteAfter("<ul><li><p>Fuoak<strong>zz</strong></p></li></ul>", "Fuoak");
    const styles = textStyles(requests);
    expect(styles).toHaveLength(2);
    styles.forEach((style) => expect(style.textStyle.bold).toBe(false));
  });

  it("keeps bold only on the pasted text that is bold", () => {
    const { requests } = pasteAfter(
      "<ul><li><p>Fuoak<strong>zz</strong>o</p></li></ul>",
      "zz",
      "<p><strong>bold one</strong> plain</p><p>second pasted</p>",
    );
    const bolds = textStyles(requests).map((style) => style.textStyle.bold);
    expect(bolds).toEqual([true, false, false]);
  });

  it.each([
    ["italic", "<em>zz</em>", "italic"],
    ["underline", "<u>zz</u>", "underline"],
    ["strikethrough", "<s>zz</s>", "strikethrough"],
  ])("clears %s on both runs pasted into a list item", (_name, styled, property) => {
    const { requests } = pasteAfter(`<ul><li><p>Fuoak${styled}o</p></li></ul>`, "zz");
    const styles = textStyles(requests);
    expect(styles).toHaveLength(2);
    styles.forEach((style) => expect(style.textStyle[property]).toBe(false));
  });

  it("clears color and link on both runs pasted into a list item", () => {
    const { requests } = pasteAfter(
      "<ul><li><p>Fuoak<a href=\"https://example.com/page\"><span style=\"color: rgb(255, 0, 0)\">zz</span></a>o</p></li></ul>",
      "zz",
    );
    const styles = textStyles(requests);
    expect(styles).toHaveLength(2);
    styles.forEach((style) => {
      expect(style.textStyle.link).toBeNull();
      expect(style.textStyle.foregroundColor).toBeNull();
      expect(style.fields.split(",")).toEqual(expect.arrayContaining(["link", "foregroundColor"]));
    });
  });

  it("sends no style requests when neither the neighbours nor the pasted text have marks", () => {
    const { requests } = pasteAfter("<ul><li><p>Fuoakzzo</p></li></ul>", "Fuoakzz");
    expect(textStyles(requests)).toEqual([]);
  });
});
