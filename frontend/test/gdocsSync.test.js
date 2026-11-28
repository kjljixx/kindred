import { describe, expect, it, vi } from "vitest";
import { Fragment, Slice } from "@tiptap/pm/model";
import { EditorState, Plugin } from "@tiptap/pm/state";
import { AddMarkStep } from "@tiptap/pm/transform";
import { CONFIG } from "../src/config.js";
import { overlayKey } from "../src/editorKeys.js";
import {
  buildProseMirrorToGoogleDocsPositionMap,
  compareGoogleDocumentToEditorDoc,
  fetchGoogleDocumentRevision,
  googleDocumentToKindredHtml,
  googleDocumentIdFromUrl,
  joinListsAroundNestedLists,
  googleDocsTransactionsFromEditorEvent,
  needsGoogleDocsAuthentication,
  pullGoogleDocument,
  pushGoogleDocsTransactions,
  transactionToGoogleDocsBatchUpdateRequests,
  transactionsToGoogleDocsBatchUpdatePhases,
} from "../src/gdocsSync.js";
import { bindToolbar, createKindredEditor, setHtml } from "../src/tiptapEditor.js";
import { htmlToDoc } from "../src/kindredSchema.js";
import { toHast } from "@googleworkspace/google-docs-hast";
import { unified } from "unified";
import rehypeStringify from "rehype-stringify";

describe("Google Docs revision polling", () => {
  it("sends tab activity and preserves skipped-check responses", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      json: async () => ({ checked: false, revisionId: null }),
    });
    try {
      const result = await fetchGoogleDocumentRevision("document-1", {
        tabId: "tab-1",
        background: true,
        idleSeconds: 42,
      });
      const query = new URL(fetchMock.mock.calls[0][0], "https://kindred.test").searchParams;
      expect(Object.fromEntries(query)).toEqual({
        documentId: "document-1",
        tabId: "tab-1",
        background: "true",
        idleSeconds: "42",
      });
      expect(result).toEqual({ checked: false, revisionId: null });
    } finally {
      fetchMock.mockRestore();
    }
  });
});

describe("Google Docs links", () => {
  it("extracts a document ID from pasted editor and sharing links", () => {
    expect(googleDocumentIdFromUrl("https://docs.google.com/document/d/document_123/edit")).toBe("document_123");
    expect(googleDocumentIdFromUrl("  https://docs.google.com/document/d/document-456/view?usp=sharing  ")).toBe("document-456");
  });

  it("rejects non-document links and surrounding clipboard text", () => {
    expect(googleDocumentIdFromUrl("https://docs.google.com/spreadsheets/d/sheet-id/edit")).toBeNull();
    expect(googleDocumentIdFromUrl("Open https://docs.google.com/document/d/document-id/edit")).toBeNull();
  });
});

describe("Google Docs editor transaction events", () => {
  it("returns root and appended transactions in order with their own before-documents", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element, content: "<p>Text</p>" });
    const state = EditorState.create({
      doc: editor.state.doc,
      plugins: [new Plugin({
        appendTransaction(transactions, _oldState, newState) {
          if (!transactions.some((transaction) => transaction.getMeta("appendTest"))) {
            return null;
          }
          return newState.tr.insertText("B", 6);
        },
      })],
    });
    const applied = state.applyTransaction(
      state.tr.insertText("A", 5).setMeta("appendTest", true),
    );
    const [rootTransaction, ...appendedTransactions] = applied.transactions;
    const transactions = googleDocsTransactionsFromEditorEvent({
      transaction: rootTransaction,
      appendedTransactions,
    });

    expect(transactions).toHaveLength(2);
    expect(transactions[0].transaction).toBe(rootTransaction);
    expect(transactions[0].before).toBe(state.doc);
    expect(transactions[1].transaction).toBe(appendedTransactions[0]);
    expect(transactions[1].before).toBe(rootTransaction.doc);

    editor.destroy();
    element.remove();
  });

  it("captures and translates a math conversion appended after equals is typed", async () => {
    const element = document.createElement("div");
    document.body.append(element);
    const events = [];
    const editor = createKindredEditor({
      element,
      content: "<p>2+2</p>",
      onTransaction: (event) => events.push(event),
    });
    editor.view.dispatch(editor.state.tr.setMeta(overlayKey, {
      type: "set",
      partial: { showDiffs: false },
    }));
    events.length = 0;

    editor.view.dispatch(editor.state.tr.insertText("=", 4));

    const event = events[0];
    expect(editor.state.doc.firstChild.firstChild.type.name).toBe("mathLive");
    expect(editor.state.doc.firstChild.firstChild.attrs.asciiMath).toBe("2+2=4");
    expect(event.appendedTransactions.some(
      (transaction) => transaction.getMeta("mathNodeConversion"),
    )).toBe(true);
    const transactions = googleDocsTransactionsFromEditorEvent(event);
    expect(transactions).toHaveLength(
      1 + event.appendedTransactions.length,
    );
    const requests = transactions.flatMap(({ transaction, before }) => (
      transactionToGoogleDocsBatchUpdateRequests(transaction, before)
    ));
    expect(requests).toContainEqual({
      insertText: { location: { index: 1 }, text: "2+2=4" },
    });

    await new Promise((resolve) => requestAnimationFrame(resolve));
    editor.destroy();
    element.remove();
  });
});

describe("Google Docs pull", () => {
  it("preserves a separately styled space between text runs", () => {
    const html = googleDocumentToKindredHtml({
      body: {
        content: [{
          startIndex: 1,
          endIndex: 10,
          paragraph: {
            paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
            elements: [
              { startIndex: 1, endIndex: 5, textRun: { content: "This", textStyle: { italic: true } } },
              { startIndex: 5, endIndex: 6, textRun: { content: " ", textStyle: { bold: true } } },
              { startIndex: 6, endIndex: 10, textRun: { content: "can\n", textStyle: { italic: true } } },
            ],
          },
        }],
      },
    });

    expect(html).toContain("<strong> </strong>");
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element, content: "<p>Before</p>" });
    setHtml(editor, html, { source: "google-docs-pull" });
    expect(editor.state.doc.textContent).toBe("This can");
    editor.destroy();
    element.remove();
  });

  const googleDocumentWithText = (text, textStyle = {}) => ({
    body: {
      content: [{
        startIndex: 1,
        endIndex: text.length + 2,
        paragraph: {
          paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
          elements: [{
            startIndex: 1,
            endIndex: text.length + 2,
            textRun: { content: `${text}\n`, textStyle },
          }],
        },
      }],
    },
  });

  const editorDocWithHtml = (html) => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element, content: html });
    const doc = editor.state.doc;
    editor.destroy();
    element.remove();
    return doc;
  };

  const googleDocumentWithTexts = (...texts) => ({
    body: { content: texts.flatMap((text) => googleDocumentWithText(text).body.content) },
  });

  const editorDocWithPlainTexts = (...texts) => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element });
    const doc = editor.schema.nodeFromJSON({
      type: "doc",
      content: texts.map((text) => ({ type: "paragraph", content: [{ type: "text", text }] })),
    });
    editor.destroy();
    element.remove();
    return doc;
  };

  describe("push verification", () => {
    it("matches when the readback equals the editor document", () => {
      const result = compareGoogleDocumentToEditorDoc(
        googleDocumentWithText("Same"),
        editorDocWithHtml("<p>Same</p>"),
      );

      expect(result).toMatchObject({
        matches: true,
        expectedBlockCount: 1,
        actualBlockCount: 1,
        mismatchCount: 0,
        mismatches: [],
      });
    });

    it("reports the differing block with both sides", () => {
      const result = compareGoogleDocumentToEditorDoc(
        googleDocumentWithText("Remote"),
        editorDocWithHtml("<p>Local</p>"),
      );

      expect(result.matches).toBe(false);
      expect(result.mismatchCount).toBe(1);
      expect(result.mismatches[0]).toMatchObject({ index: 0 });
      expect(result.mismatches[0].expected).toContain("Local");
      expect(result.mismatches[0].actual).toContain("Remote");
    });

    it("reports blocks missing from the readback", () => {
      const result = compareGoogleDocumentToEditorDoc(
        googleDocumentWithText("One"),
        editorDocWithHtml("<p>One</p><p>Two</p>"),
      );

      expect(result.mismatchCount).toBe(1);
      expect(result.mismatches[0]).toMatchObject({ index: 1, actual: null });
      expect(result.mismatches[0].expected).toContain("Two");
    });
  });

  describe("verifier normalization", () => {
    const compare = (text, textStyle, editorHtml) => compareGoogleDocumentToEditorDoc(
      googleDocumentWithText(text, textStyle),
      editorDocWithHtml(editorHtml),
    );
    const sizeStyle = (magnitude) => ({ fontSize: { magnitude, unit: "pt" } });
    const familyStyle = (fontFamily) => ({ weightedFontFamily: { fontFamily, weight: 400 } });

    const compareEdges = (googleText, editorText) => compareGoogleDocumentToEditorDoc(
      googleDocumentWithTexts(googleText, "Next"),
      editorDocWithPlainTexts(editorText, "Next"),
    );

    it("treats the pull's encoding of edge spaces as the editor's plain edge spaces", () => {
      const result = compareEdges("  Edge ", "  Edge ");

      expect(result.matches).toBe(true);
    });

    it("still reports changed text next to edge spaces", () => {
      const result = compareEdges(" Remote ", " Local ");

      expect(result.mismatchCount).toBe(1);
    });

    it("still reports a missing or extra edge space", () => {
      expect(compareEdges("Edge", "Edge ").matches).toBe(false);
      expect(compareEdges("Edge ", "Edge").matches).toBe(false);
    });

    it("still reports a changed interior space", () => {
      const result = compareGoogleDocumentToEditorDoc(
        googleDocumentWithTexts("Lead", "a  b"),
        editorDocWithPlainTexts("Lead", "a b"),
      );

      expect(result.matches).toBe(false);
    });

    it("treats px and pt font sizes of the same size as equal", () => {
      const result = compare(
        "Sized",
        sizeStyle(15),
        '<p><span style="font-size: 20px">Sized</span></p>',
      );

      expect(result.matches).toBe(true);
    });

    it("still reports a different font size", () => {
      const result = compare(
        "Sized",
        sizeStyle(16),
        '<p><span style="font-size: 20px">Sized</span></p>',
      );

      expect(result.mismatchCount).toBe(1);
    });

    it("ignores the editor font fallback list when the first family matches", () => {
      const result = compare(
        "Mono",
        familyStyle("Courier New"),
        "<p><span style=\"font-family: 'Courier New', sans-serif\">Mono</span></p>",
      );

      expect(result.matches).toBe(true);
    });

    it("still reports a different font family", () => {
      const result = compare(
        "Mono",
        familyStyle("Georgia"),
        "<p><span style=\"font-family: 'Courier New', sans-serif\">Mono</span></p>",
      );

      expect(result.mismatchCount).toBe(1);
    });

    it("treats an explicit Arial font as no font because Google drops it", () => {
      const result = compare(
        "Plain",
        {},
        '<p><span style="font-family: Arial, Helvetica, sans-serif">Plain</span></p>',
      );

      expect(result.matches).toBe(true);
    });

    it("still reports a non-Arial font that Google lacks", () => {
      const result = compare(
        "Plain",
        {},
        "<p><span style=\"font-family: 'Courier New', sans-serif\">Plain</span></p>",
      );

      expect(result.mismatchCount).toBe(1);
    });

    it("still reports a different mark", () => {
      expect(compare("Mark", {}, "<p><strong>Mark</strong></p>").matches).toBe(false);
      expect(compare("Mark", { italic: true }, "<p><strong>Mark</strong></p>").matches).toBe(false);
    });

    it("still reports an extra block in the readback", () => {
      const result = compareGoogleDocumentToEditorDoc(
        googleDocumentWithTexts("One", "Two"),
        editorDocWithHtml("<p>One</p>"),
      );

      expect(result.mismatches[0]).toMatchObject({ index: 1, expected: null });
      expect(result.mismatches[0].actual).toContain("Two");
    });
  });

  it("preserves a permission response status for authentication handling", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ detail: "The caller does not have permission" }),
    }));

    const error = await pullGoogleDocument("document-id").catch((caught) => caught);

    expect(error.message).toBe("The caller does not have permission");
    expect(error.status).toBe(403);
    expect(needsGoogleDocsAuthentication(error)).toBe(true);
    vi.unstubAllGlobals();
  });

  it("does not append a trailing paragraph when replacing content with a list", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p>Before</p>",
      googleDocsCompatibility: { disableTrailingNode: true },
    });
    setHtml(editor, "<ul><li><p>test1</p></li><li><p>test2</p></li></ul>", {
      source: "google-docs-pull",
    });

    expect(editor.getJSON().content.map((node) => node.type)).toEqual(["bulletList"]);
    const positionMap = buildProseMirrorToGoogleDocsPositionMap(editor.state.doc);
    expect(positionMap.mapPosition(editor.state.doc.content.size)).toBe(13);
    let transaction = null;
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });
    editor.commands.selectAll();
    editor.commands.deleteSelection();
    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before)).toEqual([
      { deleteParagraphBullets: { range: { startIndex: 1, endIndex: 13 } } },
      { deleteContentRange: { range: { startIndex: 1, endIndex: 12 } } },
    ]);
    editor.destroy();
    editorElement.remove();
  });

  it("preserves leading paragraph spaces", () => {
    const html = googleDocumentToKindredHtml({
      body: {
        content: [{
          startIndex: 1,
          endIndex: 12,
          paragraph: {
            paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
            elements: [{
              startIndex: 1,
              endIndex: 12,
              textRun: { content: "  a  b\n", textStyle: {} },
            }],
          },
        }],
      },
    });

    expect(html).toMatch(/^<p>&nbsp;&nbsp;a/);
  });

  it("preserves trailing paragraph spaces used by Google Docs positions", () => {
    const html = googleDocumentToKindredHtml({
      body: {
        content: [
          {
            startIndex: 1,
            endIndex: 7,
            paragraph: {
              paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
              elements: [{
                startIndex: 1,
                endIndex: 7,
                textRun: { content: "test \n", textStyle: {} },
              }],
            },
          },
          {
            startIndex: 7,
            endIndex: 13,
            paragraph: {
              paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
              elements: [{
                startIndex: 7,
                endIndex: 13,
                textRun: { content: "test2\n", textStyle: {} },
              }],
            },
          },
        ],
      },
    });

    expect(html).toBe("<p>test&nbsp;</p><p>test2</p>");

    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: html });
    const before = editor.state.doc;
    const transaction = editor.state.tr.insertText("3", before.content.size - 1);

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)[0]).toEqual({
      insertText: { location: { index: 12 }, text: "3" },
    });

    editor.destroy();
    editorElement.remove();
  });

  it("keeps bold when Google supplies a normal font-family weight", () => {
    const html = googleDocumentToKindredHtml({
      body: {
        content: [{
          startIndex: 1,
          endIndex: 15,
          paragraph: {
            paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
            elements: [{
              startIndex: 1,
              endIndex: 15,
              textRun: {
                content: "Unordered one\n",
                textStyle: {
                  bold: true,
                  weightedFontFamily: { fontFamily: "Times New Roman", weight: 400 },
                },
              },
            }],
          },
        }],
      },
    });

    expect(html).toContain("<strong>");
    expect(html).toContain("Unordered one");
  });

  it("uses the editor content font as the fallback for pulled fonts", () => {
    const html = googleDocumentToKindredHtml({
      body: {
        content: [{
          startIndex: 1,
          endIndex: 14,
          paragraph: {
            paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
            elements: [{
              startIndex: 1,
              endIndex: 14,
              textRun: {
                content: "Calibri text\n",
                textStyle: {
                  weightedFontFamily: { fontFamily: "Calibri", weight: 400 },
                },
              },
            }],
          },
        }],
      },
    });

    expect(html).toContain("font-family: Calibri, var(--font-content)");
  });

  it("preserves formatting on linked text", () => {
    const html = googleDocumentToKindredHtml({
      body: {
        content: [{
          startIndex: 1,
          endIndex: 70,
          paragraph: {
            paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
            elements: [{
              startIndex: 1,
              endIndex: 70,
              textRun: {
                content: "https://github.com/kjljixx/Aurora-Chess-Engine\n",
                textStyle: {
                  bold: true,
                  fontSize: { magnitude: 9, unit: "PT" },
                  link: { url: "https://github.com/kjljixx/Aurora-Chess-Engine" },
                  weightedFontFamily: { fontFamily: "Times New Roman", weight: 400 },
                },
              },
            }],
          },
        }],
      },
    });

    expect(html).toContain("<strong>");
    expect(html).toContain("font-size: 9pt");
    expect(html).toContain("Times New Roman");
    expect(html).toContain('href="https://github.com/kjljixx/Aurora-Chess-Engine"');
  });

  it("inverts pulled Google Docs text and highlight colors for the dark editor", () => {
    const html = googleDocumentToKindredHtml({
      body: {
        content: [{
          startIndex: 1,
          endIndex: 6,
          paragraph: {
            paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
            elements: [{
              startIndex: 1,
              endIndex: 6,
              textRun: {
                content: "Text\n",
                textStyle: {
                  foregroundColor: { color: { rgbColor: { red: 0, green: 0, blue: 0 } } },
                  backgroundColor: { color: { rgbColor: { red: 1, green: 1, blue: 1 } } },
                },
              },
            }],
          },
        }],
      },
    });

    expect(html).toContain("color: rgb(255, 255, 255)");
    expect(html).toContain("background-color: rgb(0, 0, 0)");
  });

  it("inverts Google Docs colors serialized with fractional RGB channels", () => {
    const html = googleDocumentToKindredHtml({
      body: {
        content: [{
          startIndex: 1,
          endIndex: 6,
          paragraph: {
            paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
            elements: [{
              startIndex: 1,
              endIndex: 6,
              textRun: {
                content: "Text\n",
                textStyle: {
                  foregroundColor: {
                    color: { rgbColor: { red: 0.2627451, green: 0.2627451, blue: 0.2627451 } },
                  },
                },
              },
            }],
          },
        }],
      },
    });

    expect(html).toContain("color: rgb(209, 209, 209)");
  });

  it("shows a pulled bare font family in the toolbar picker", () => {
    const editorElement = document.createElement("div");
    const toolbar = document.createElement("div");
    toolbar.innerHTML = [
      '<select data-font-family>',
      '<option value="Verdana, Geneva, sans-serif">Verdana</option>',
      '<option value="\'Noto Sans\', sans-serif">Noto Sans</option>',
      "</select>",
    ].join("");
    document.body.append(editorElement, toolbar);

    const editor = createKindredEditor({
      element: editorElement,
      content: '<p><span style="font-family: Verdana">Verdana text</span></p>',
    });
    const binding = bindToolbar(editor, toolbar);

    expect(toolbar.querySelector("[data-font-family]").value).toBe("Verdana, Geneva, sans-serif");

    binding.destroy();
    editor.destroy();
    editorElement.remove();
    toolbar.remove();
  });

  it("rounds fractional font sizes only in the toolbar display", () => {
    const editorElement = document.createElement("div");
    const toolbar = document.createElement("div");
    toolbar.innerHTML = '<input type="number" data-font-size value="12">';
    document.body.append(editorElement, toolbar);

    const editor = createKindredEditor({
      element: editorElement,
      content: '<p><span style="font-size: 11.04pt">Fractional size</span></p>',
    });
    editor.commands.setTextSelection({ from: 1, to: 16 });
    const binding = bindToolbar(editor, toolbar);

    expect(toolbar.querySelector("[data-font-size]").value).toBe("11");
    expect(editor.getHTML()).toContain("font-size: 11.04pt");

    binding.destroy();
    editor.destroy();
    editorElement.remove();
    toolbar.remove();
  });

  it("applies the displayed whole font size after an explicit edit", () => {
    const editorElement = document.createElement("div");
    const toolbar = document.createElement("div");
    toolbar.innerHTML = '<input type="number" data-font-size value="12">';
    document.body.append(editorElement, toolbar);

    const editor = createKindredEditor({
      element: editorElement,
      content: '<p><span style="font-size: 11.04pt">Fractional size</span></p>',
    });
    editor.commands.setTextSelection({ from: 1, to: 16 });
    const binding = bindToolbar(editor, toolbar);
    const input = toolbar.querySelector("[data-font-size]");

    input.dispatchEvent(new Event("focus"));
    input.value = "11";
    input.dispatchEvent(new Event("change"));

    expect(editor.getHTML()).toContain("font-size: 11pt");
    expect(editor.getHTML()).not.toContain("11.04pt");

    binding.destroy();
    editor.destroy();
    editorElement.remove();
    toolbar.remove();
  });
});

describe("Google Docs text push", () => {
  it("preserves hard breaks when replacing a document with HTML", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>Old</p>" });
    const before = editor.state.doc;
    let transaction = null;
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });

    setHtml(editor, "<p>First<br>Second<br>Third</p>", { source: "git-reset" });

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);
    expect(requests.filter((request) => request.insertText).map((request) => request.insertText.text))
      .toEqual(["First\u000bSecond\u000bThird"]);
    editor.destroy();
    editorElement.remove();
  });

  it("inserts one newline when splitting a paragraph", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>a</p><p>b</p>" });
    editor.commands.setTextSelection(2);
    const before = editor.state.doc;
    let transaction = null;
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });

    editor.commands.splitBlock();

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)).toEqual([
      { insertText: { location: { index: 2 }, text: "\n" } },
    ]);

    editor.destroy();
    editorElement.remove();
  });

  it("styles text when an open multi-paragraph slice replaces through the document end", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p>keep</p><p>old one</p><p>old two</p>",
    });
    const before = editor.state.doc;
    const { schema } = editor.state;
    const paragraph = (text) => schema.nodes.paragraph.create(null, schema.text(text));
    const slice = new Slice(Fragment.from([paragraph("new one"), paragraph("new two")]), 1, 1);
    const transaction = editor.state.tr.replace(9, before.content.size, slice);

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests.map((request) => Object.keys(request)[0])).toEqual([
      "deleteContentRange",
      "insertText",
      "updateTextStyle",
      "updateTextStyle",
    ]);

    editor.destroy();
    editorElement.remove();
  });

  it("inserts multiple pasted paragraphs between existing paragraphs", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p>Test1</p><p></p><p>Test3</p>",
    });
    const before = editor.state.doc;
    let transaction = null;
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });

    editor.commands.setTextSelection(8);
    editor.view.pasteText("Test2\nTest2");

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)).toEqual([
      { insertText: { location: { index: 7 }, text: "Test2\nTest2" } },
    ]);

    editor.destroy();
    editorElement.remove();
  });

  it("applies pasted formatting when replacing selected text", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>old</p>" });
    const before = editor.state.doc;
    const bold = editor.schema.marks.bold.create();
    const transaction = editor.state.tr.replaceWith(
      1,
      4,
      editor.schema.text("formatted", [bold]),
    );

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests.map((request) => Object.keys(request)[0])).toEqual([
      "deleteContentRange",
      "insertText",
      "updateTextStyle",
    ]);
    expect(requests[1]).toEqual({
      insertText: { location: { index: 1 }, text: "formatted" },
    });
    expect(requests[2].updateTextStyle).toMatchObject({
      range: { startIndex: 1, endIndex: 10 },
      textStyle: { bold: true },
    });

    editor.destroy();
    editorElement.remove();
  });

  it("preserves mixed formatting across pasted text runs", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>old</p>" });
    const before = editor.state.doc;
    const pastedParagraph = editor.schema.node("paragraph", null, [
      editor.schema.text("bold ", [editor.schema.marks.bold.create()]),
      editor.schema.text("italic", [editor.schema.marks.italic.create()]),
      editor.schema.text(" plain"),
    ]);
    const transaction = editor.state.tr.replaceWith(0, before.content.size, pastedParagraph);

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);
    const textStyleRequests = requests
      .filter((request) => request.updateTextStyle)
      .map((request) => request.updateTextStyle);

    expect(requests[1].insertText.text).toBe("bold italic plain");
    expect(textStyleRequests).toHaveLength(3);
    expect(textStyleRequests.map(({ range }) => range)).toEqual([
      { startIndex: 1, endIndex: 6 },
      { startIndex: 6, endIndex: 12 },
      { startIndex: 12, endIndex: 18 },
    ]);
    expect(textStyleRequests.map(({ textStyle }) => textStyle.bold)).toEqual([true, false, false]);
    expect(textStyleRequests.map(({ textStyle }) => textStyle.italic)).toEqual([false, true, false]);

    editor.destroy();
    editorElement.remove();
  });

  it("preserves each text run when rich HTML is pasted at a caret", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>prepost</p>" });
    editor.commands.setTextSelection(4);
    const before = editor.state.doc;
    let transaction = null;
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });

    editor.view.pasteHTML("<strong>Bold</strong> plain <em>Italic</em>");

    expect(transaction.getMeta("uiEvent")).toBe("paste");
    expect(transaction.steps[0].toJSON()).toMatchObject({ stepType: "replace", from: 4, to: 4 });
    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);
    expect(requests[0].insertText).toEqual({ location: { index: 4 }, text: "Bold plain Italic" });
    expect(requests.filter((request) => request.updateTextStyle).map(({ updateTextStyle }) => ({
      range: updateTextStyle.range,
      bold: updateTextStyle.textStyle.bold,
      italic: updateTextStyle.textStyle.italic,
    }))).toEqual([
      { range: { startIndex: 4, endIndex: 8 }, bold: true, italic: false },
      { range: { startIndex: 8, endIndex: 15 }, bold: false, italic: false },
      { range: { startIndex: 15, endIndex: 21 }, bold: false, italic: true },
    ]);

    editor.destroy();
    editorElement.remove();
  });

  it("pushes an inline paste containing hard breaks and formatted text", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>before after</p>" });
    editor.commands.setTextSelection(8);
    const before = editor.state.doc;
    let transaction = null;
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });

    editor.view.pasteHTML("<strong>First<br><br>Second</strong>");

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);
    expect(requests[0].insertText).toEqual({
      location: { index: 8 },
      text: "First\u000b\u000bSecond",
    });
    expect(requests.some((request) => request.updateTextStyle?.textStyle.bold)).toBe(true);
    editor.destroy();
    editorElement.remove();
  });

  it("preserves formatting in rich HTML pasted as multiple paragraphs", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>before after</p>" });
    editor.commands.setTextSelection(8);
    const before = editor.state.doc;
    let transaction = null;
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });

    editor.view.pasteHTML("<p><strong>Bold</strong></p><p><em>Italic</em></p>");

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);
    expect(requests.filter((request) => request.updateTextStyle).map(({ updateTextStyle }) => ({
      range: updateTextStyle.range,
      bold: updateTextStyle.textStyle.bold,
      italic: updateTextStyle.textStyle.italic,
    }))).toEqual([
      { range: { startIndex: 8, endIndex: 12 }, bold: true, italic: false },
      { range: { startIndex: 13, endIndex: 19 }, bold: false, italic: true },
    ]);

    editor.destroy();
    editorElement.remove();
  });

  it.each([
    ["between paragraphs that repeat the pasted text", "<p>foo</p><p>foo</p>", 5, ["foo", "B"], 0, 5, "foo\nB\n"],
    ["into a paragraph where the pasted text repeats the following text", "<p>abcdef</p>", 4, ["d", "B"], 1, 4, "d\nB"],
    ["at the end of a paragraph where the pasted text repeats the next paragraph", "<p>foo</p><p>bar</p>", 4, ["bar", "B"], 1, 4, "bar\nB"],
  ])("inserts pasted paragraphs at the step position %s", (_name, html, from, paragraphs, open, index, text) => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element, content: html });
    const before = editor.state.doc;
    const { schema } = editor.state;
    const nodes = paragraphs.map((value) => schema.nodes.paragraph.create(null, schema.text(value)));
    const transaction = editor.state.tr.replace(from, from, new Slice(Fragment.from(nodes), open, open));

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)).toEqual([
      { insertText: { location: { index }, text } },
    ]);

    editor.destroy();
    element.remove();
  });

  it.each([
    ["through the middle of a styled paragraph", 3, 18, "A one\nB two\nC three", { start: 3, end: 17 }],
    ["over the text of a paragraph but not its end", 1, 11, "A one\nB two\nC three", { start: 1, end: 11 }],
    ["over the end of a paragraph", 14, 25, "A one\nB two\nC three\n", { start: 13, end: 24 }],
  ])("replaces a styled range %s with pasted paragraphs without extra newlines", (_name, from, to, text, deleted) => {
    const element = document.createElement("div");
    document.body.append(element);
    const styled = (value) => `<p><span style="color: #ff0000; font-size: 20pt">${value}</span></p>`;
    const editor = createKindredEditor({
      element,
      content: ["first para", "second para", "third para", "fourth"].map(styled).join(""),
    });
    const before = editor.state.doc;
    editor.commands.setTextSelection({ from, to });
    let transaction = null;
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });

    editor.view.pasteText("A one\n\nB two\n\nC three");

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before)
      .filter((request) => !request.updateTextStyle);
    expect(requests).toEqual([
      { deleteContentRange: { range: { startIndex: deleted.start, endIndex: deleted.end } } },
      { insertText: { location: { index: deleted.start }, text } },
    ]);

    editor.destroy();
    element.remove();
  });

  it("pushes a paste of five paragraphs", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>Eee</p><p></p>" });
    editor.commands.setTextSelection(6);
    const before = editor.state.doc;
    let transaction = null;
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });

    editor.view.pasteText("1\n2\n3\n4\n5");

    expect(transaction.steps[0].toJSON().slice.content).toHaveLength(5);
    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)).toEqual([
      { insertText: { location: { index: 5 }, text: "1\n2\n3\n4\n5" } },
    ]);

    editor.destroy();
    editorElement.remove();
  });

  it("appends a paragraph before the final newline instead of after it", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>first</p>" });
    const before = editor.state.doc;
    const paragraph = before.type.schema.nodes.paragraph.create(null, before.type.schema.text("second"));
    const transaction = editor.state.tr.insert(before.content.size, paragraph);

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)).toEqual([
      { insertText: { location: { index: 6 }, text: "\nsecond" } },
    ]);

    editor.destroy();
    editorElement.remove();
  });

  it("preserves the required final newline when all document text is deleted", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>Test</p>" });
    const before = editor.state.doc;
    const transaction = editor.state.tr.delete(0, before.content.size);

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)).toEqual([
      { deleteContentRange: { range: { startIndex: 1, endIndex: 5 } } },
    ]);

    editor.destroy();
    editorElement.remove();
  });

  it("deletes the only character while preserving the required final newline", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>x</p>" });
    const before = editor.state.doc;
    const transaction = editor.state.tr.delete(1, 2);

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)).toEqual([
      { deleteContentRange: { range: { startIndex: 1, endIndex: 2 } } },
    ]);

    editor.destroy();
    editorElement.remove();
  });

  it("preserves the final newline when selecting all of a one-character document", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>x</p>" });
    const before = editor.state.doc;
    const transaction = editor.state.tr.delete(0, before.content.size);

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)).toEqual([
      { deleteContentRange: { range: { startIndex: 1, endIndex: 2 } } },
    ]);

    editor.destroy();
    editorElement.remove();
  });

  it("preserves the required final newline when an entire list document is deleted", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({
      element: editorElement,
      content: "<ul><li><p>First</p></li><li><p>Second</p></li></ul><p></p>",
    });
    editor.commands.setTextSelection({ from: 0, to: editor.state.doc.content.size });
    const before = editor.state.doc;
    let transaction = null;
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });
    editor.commands.deleteSelection();

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)).toEqual([
      { deleteParagraphBullets: { range: { startIndex: 1, endIndex: 14 } } },
      { deleteContentRange: { range: { startIndex: 1, endIndex: 14 } } },
    ]);

    editor.destroy();
    editorElement.remove();
  });

  it("restores all document text without sending an empty deletion", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>Test</p>" });
    editor.commands.setTextSelection({ from: 0, to: editor.state.doc.content.size });
    editor.commands.deleteSelection();
    const before = editor.state.doc;
    let transaction = null;
    const captureTransaction = ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    };
    editor.on("transaction", captureTransaction);
    editor.commands.undo();
    editor.off("transaction", captureTransaction);

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests[0]).toEqual({ insertText: { location: { index: 1 }, text: "Test" } });
    expect(requests.some((request) => request.deleteContentRange)).toBe(false);

    editor.destroy();
    editorElement.remove();
  });
});

describe("Google Docs math push", () => {
  function createMathEditor(content) {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element, content });
    return { editor, element };
  }

  it("maps text after a math atom to its raw ASCIIMath position", () => {
    const { editor, element } = createMathEditor('<p>A<span data-kindred-math="x+1"></span>B</p>');

    const positionMap = buildProseMirrorToGoogleDocsPositionMap(editor.state.doc);

    expect(positionMap.mapPosition(2)).toBe(2);
    expect(positionMap.mapPosition(3)).toBe(5);

    editor.destroy();
    element.remove();
  });

  it("inserts text after a trailing math atom after its raw ASCIIMath source", () => {
    const { editor, element } = createMathEditor('<p>A<span data-kindred-math="x+1"></span></p>');
    const before = editor.state.doc;
    const transaction = editor.state.tr.insertText("!", 3);

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests).toEqual([
      { insertText: { location: { index: 5 }, text: "!" } },
      expect.objectContaining({ updateTextStyle: expect.any(Object) }),
    ]);

    editor.destroy();
    element.remove();
  });

  it("inserts text in the paragraph after a math-only paragraph at its raw-text index", () => {
    const { editor, element } = createMathEditor(
      '<p><span data-kindred-math="x+1"></span></p><p>some text here</p>',
    );
    const before = editor.state.doc;
    const transaction = editor.state.tr.insertText("s", 13);

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests[0]).toEqual({ insertText: { location: { index: 14 }, text: "s" } });

    editor.destroy();
    element.remove();
  });

  it("replaces a math atom with its raw ASCIIMath text", () => {
    const { editor, element } = createMathEditor('<p>A<span data-kindred-math="x+1"></span>B</p>');
    const before = editor.state.doc;
    const transaction = editor.state.tr.setNodeMarkup(2, undefined, { asciiMath: "y^2" });

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests).toEqual([
      { deleteContentRange: { range: { startIndex: 2, endIndex: 5 } } },
      { insertText: { location: { index: 2 }, text: "y^2" } },
    ]);

    editor.destroy();
    element.remove();
  });

  it("pushes the result appended by automatic math calculation", () => {
    const { editor, element } = createMathEditor("<p>ab</p>");
    const transaction = editor.state.tr
      .insertText("2+2=", 2)
      .setMeta("googleDocsTextInsertions", [{ position: 6, text: "4" }]);

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before)).toEqual([
      { insertText: { location: { index: 2 }, text: "2+2=" } },
      expect.objectContaining({ updateTextStyle: expect.any(Object) }),
      { insertText: { location: { index: 6 }, text: "4" } },
    ]);

    editor.destroy();
    element.remove();
  });
});

describe("Google Docs list push", () => {
  it("restores deleted list items as their text instead of an empty split", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({
      element,
      content: "<ol><li><p>One</p></li><li><p>Two</p></li><li><p>Three</p></li></ol>",
    });
    const original = editor.state.doc;
    const deletion = editor.state.tr.delete(6, original.content.size - 3);
    const restore = editor.state.apply(deletion).tr.step(deletion.steps[0].invert(original));

    expect(transactionToGoogleDocsBatchUpdateRequests(restore, deletion.doc)).toEqual([
      { insertText: { location: { index: 4 }, text: "\nTwo\nThree" } },
    ]);

    editor.destroy();
    element.remove();
  });

  it("keeps a text-preserving list split as a single newline", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element, content: "<ol><li><p>OneTwo</p></li></ol>" });
    editor.commands.setTextSelection(6);
    const before = editor.state.doc;
    let transaction = null;
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });

    editor.commands.splitListItem("listItem");

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)).toEqual([
      { insertText: { location: { index: 4 }, text: "\n" } },
    ]);

    editor.destroy();
    element.remove();
  });

  it("clears inherited formatting when typing after disabling a stored mark", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    let before = null;
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p><strong>Bold</strong></p>",
      onTransaction: ({ transaction: nextTransaction }) => {
        if (!nextTransaction.docChanged) return;
        transaction = nextTransaction;
        before = nextTransaction.before;
      },
    });
    editor.commands.setTextSelection(5);
    editor.commands.toggleBold();
    editor.commands.insertContent(" plain");

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests.map((request) => Object.keys(request)[0])).toEqual(["insertText", "updateTextStyle"]);
    expect(requests[1].updateTextStyle).toMatchObject({
      textStyle: { bold: false },
    });
    expect(requests[1].updateTextStyle.fields.split(",")).toEqual(expect.arrayContaining([
      "bold",
      "italic",
      "underline",
      "strikethrough",
      "link",
      "foregroundColor",
      "backgroundColor",
      "weightedFontFamily",
      "fontSize",
    ]));
    editor.destroy();
    editorElement.remove();
  });

  it("always sets the complete style of inserted text", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    let before = null;
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p>Plain</p>",
      onTransaction: ({ transaction: nextTransaction }) => {
        if (!nextTransaction.docChanged) return;
        transaction = nextTransaction;
        before = nextTransaction.before;
      },
    });
    editor.commands.setTextSelection(6);
    editor.commands.insertContent(" text");

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests.map((request) => Object.keys(request)[0])).toEqual(["insertText", "updateTextStyle"]);
    expect(requests[1].updateTextStyle.textStyle).toEqual({
      bold: false,
      italic: false,
      underline: false,
      strikethrough: false,
      link: null,
      foregroundColor: null,
      backgroundColor: null,
      weightedFontFamily: null,
      fontSize: null,
    });
    editor.destroy();
    editorElement.remove();
  });

  it("preserves text styles when replacing the complete document", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const transactions = [];
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p>Old text</p>",
      onTransaction: ({ transaction }) => {
        if (transaction.docChanged) transactions.push({
          transaction,
          before: transaction.before,
        });
      },
    });
    editor.commands.setContent(
      '<p><strong>Bold</strong> <span style="color: #ff0000">red</span></p>',
      true,
    );

    const requests = transactions.flatMap(({ transaction, before }) =>
      transactionToGoogleDocsBatchUpdateRequests(transaction, before),
    );

    expect(requests.map((request) => Object.keys(request)[0])).toEqual([
      "deleteContentRange",
      "insertText",
      "updateTextStyle",
      "updateTextStyle",
      "updateTextStyle",
    ]);
    expect(requests[2].updateTextStyle).toMatchObject({
      range: { startIndex: 1, endIndex: 5 },
      textStyle: { bold: true },
    });
    expect(requests[4].updateTextStyle).toMatchObject({
      range: { startIndex: 6, endIndex: 9 },
      textStyle: {
        foregroundColor: { color: { rgbColor: expect.any(Object) } },
      },
    });

    editor.destroy();
    editorElement.remove();
  });

  it("inverts editor text color before pushing it to Google Docs", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({ element: editorElement, content: "<p>Color</p>" });
    const before = editor.state.doc;
    const transaction = editor.state.tr.addMark(
      1,
      6,
      editor.schema.marks.textStyle.create({ color: "#000000" }),
    );

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests).toEqual([{
      updateTextStyle: {
        range: { startIndex: 1, endIndex: 6 },
        textStyle: {
          foregroundColor: { color: { rgbColor: { red: 1, green: 1, blue: 1 } } },
        },
        fields: "foregroundColor",
      },
    }]);
    editor.destroy();
    editorElement.remove();
  });

  it("merges adjacent lists only in Google Docs compatibility mode", () => {
    const makeEditor = (enabled) => {
      const element = document.createElement("div");
      document.body.append(element);
      const editor = createKindredEditor({
        element,
        content: "<ol><li><p>One</p></li></ol><p>remove me</p><ol><li><p>Two</p></li></ol>",
        googleDocsCompatibility: {
          mergeAdjacentLists: () => enabled,
        },
      });
      const separatorStart = editor.state.doc.child(0).nodeSize;
      editor.view.dispatch(editor.state.tr.delete(
        separatorStart,
        separatorStart + editor.state.doc.child(1).nodeSize,
      ));
      return { editor, element };
    };
    const compatible = makeEditor(true);
    const regular = makeEditor(false);

    expect(compatible.editor.state.doc.childCount).toBe(2);
    expect(compatible.editor.state.doc.firstChild.childCount).toBe(2);
    expect(regular.editor.state.doc.childCount).toBe(3);

    compatible.editor.destroy();
    regular.editor.destroy();
    compatible.element.remove();
    regular.element.remove();
  });

  it("outdents a nested list item in Google Docs compatibility mode", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({
      element: editorElement,
      content: "<ul><li><p>Parent</p><ul><li><p>Child</p></li></ul></li></ul>",
      googleDocsCompatibility: {
        mergeAdjacentLists: () => true,
      },
    });
    editor.commands.setTextSelection(10);

    const lifted = editor.commands.liftListItem("listItem");

    expect(lifted).toBe(true);
    expect(editor.getHTML()).toContain("<li><p>Parent</p></li><li><p>Child</p></li>");
    editor.destroy();
    editorElement.remove();
  });

});

describe("Google Docs table push", () => {
  it("deletes complete document blocks in reverse order around tables", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    const editor = createKindredEditor({
      element: editorElement,
      content: [
        "<p>Before</p>",
        "<table><tbody><tr><td><p>Cell</p></td></tr></tbody></table>",
        "<p>After</p>",
      ].join(""),
    });
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });
    editor.commands.selectAll();
    editor.commands.deleteSelection();

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before);

    expect(requests).toEqual([
      { deleteContentRange: { range: { startIndex: 17, endIndex: 22 } } },
      { deleteContentRange: { range: { startIndex: 8, endIndex: 17 } } },
      { deleteContentRange: { range: { startIndex: 1, endIndex: 8 } } },
    ]);
    editor.destroy();
    editorElement.remove();
  });

  it("deletes a table-only document using the exact table range", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    const editor = createKindredEditor({
      element: editorElement,
      content: "<table><tbody><tr><td><p>Cell</p></td></tr></tbody></table>",
      googleDocsCompatibility: { disableTrailingNode: true },
    });
    editor.on("transaction", ({ transaction: nextTransaction }) => {
      if (nextTransaction.docChanged) transaction = nextTransaction;
    });
    const before = editor.state.doc;
    const positionMap = buildProseMirrorToGoogleDocsPositionMap(before);
    editor.commands.selectAll();
    editor.commands.deleteSelection();

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, before)).toEqual([
      {
        deleteContentRange: {
          range: {
            startIndex: 1,
            endIndex: positionMap.mapPosition(before.content.size),
          },
        },
      },
    ]);
    editor.destroy();
    editorElement.remove();
  });

  it("generates a push for each of three consecutively inserted tables", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const transactions = [];
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p>a</p>",
      googleDocsCompatibility: {
        requireTableSeparatorParagraphs: () => true,
      },
      onTransaction: ({ transaction }) => {
        if (transaction.docChanged && !transaction.getMeta("skipGoogleDocsSync")) {
          transactions.push({ transaction, before: transaction.before });
        }
      },
    });

    for (let index = 0; index < 3; index += 1) {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      editor.commands.insertTable({ rows: 3, cols: 3, withHeaderRow: false });
    }

    const requests = transactions.flatMap(({ transaction, before }) =>
      transactionToGoogleDocsBatchUpdateRequests(transaction, before),
    );
    expect(requests.filter((request) => request.insertTable)).toHaveLength(3);
    editor.destroy();
    editorElement.remove();
  });

  it("removes Google's preceding separator after inserting a table from an empty paragraph", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    let before = null;
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p>Plain one</p><p></p><p>Plain two</p>",
      onTransaction: ({ transaction: nextTransaction }) => {
        if (!nextTransaction.docChanged) return;
        transaction = nextTransaction;
        before = nextTransaction.before;
      },
    });
    editor.commands.setTextSelection(12);
    editor.commands.insertTable({ rows: 1, cols: 1, withHeaderRow: false });

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);
    const phases = transactionsToGoogleDocsBatchUpdatePhases([{ transaction, before }]);

    expect(requests.map((request) => Object.keys(request)[0])).toEqual([
      "insertTable",
      "deleteContentRange",
      "deleteContentRange",
    ]);
    expect(requests[0].insertTable.location.index).toBe(11);
    expect(requests[1].deleteContentRange.range).toEqual({ startIndex: 10, endIndex: 11 });
    expect(requests[2].deleteContentRange.range).toEqual({ startIndex: 16, endIndex: 17 });
    expect(phases.flat()).toEqual(requests);
    editor.destroy();
    editorElement.remove();
  });

  it("uses the same empty-paragraph cleanup before an existing table", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    let before = null;
    const table = "<table><tbody><tr><td><p></p></td></tr></tbody></table>";
    const editor = createKindredEditor({
      element: editorElement,
      content: `<p>Test</p><p></p>${table}<p></p>`,
      googleDocsCompatibility: {
        requireTableSeparatorParagraphs: () => true,
      },
      onTransaction: ({ transaction: nextTransaction }) => {
        if (!nextTransaction.docChanged) return;
        transaction = nextTransaction;
        before = nextTransaction.before;
      },
    });
    editor.commands.setTextSelection(7);
    editor.commands.insertTable({ rows: 1, cols: 1, withHeaderRow: false });

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests.map((request) => Object.keys(request)[0])).toEqual(["insertTable", "deleteContentRange"]);
    expect(requests[0].insertTable.location.index).toBe(6);
    expect(requests[1].deleteContentRange.range).toEqual({ startIndex: 5, endIndex: 6 });
    expect(editor.state.doc.content.content.map((node) => node.type.name)).toEqual([
      "paragraph",
      "table",
      "paragraph",
      "table",
      "paragraph",
    ]);
    editor.destroy();
    editorElement.remove();
  });

  it("removes a paragraph separator before inserting a table at the end of a paragraph", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    let before = null;
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p>Plain one</p><p>Plain two</p>",
      onTransaction: ({ transaction: nextTransaction }) => {
        if (!nextTransaction.docChanged) return;
        transaction = nextTransaction;
        before = nextTransaction.before;
      },
    });
    editor.commands.setTextSelection(10);
    editor.commands.insertTable({ rows: 1, cols: 1, withHeaderRow: false });

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests.map((request) => Object.keys(request)[0])).toEqual(["deleteContentRange", "insertTable"]);
    expect(requests[0].deleteContentRange.range).toEqual({ startIndex: 10, endIndex: 11 });
    expect(requests[1].insertTable.location.index).toBe(10);
    editor.destroy();
    editorElement.remove();
  });

  it("preserves the initial empty paragraph when inserting a table into an empty document", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const transactions = [];
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p></p>",
      googleDocsCompatibility: {
        preserveInitialTableParagraph: () => true,
      },
      onTransaction: ({ transaction }) => {
        if (transaction.docChanged) transactions.push(transaction);
      },
    });
    editor.commands.insertTable({ rows: 1, cols: 1, withHeaderRow: false });

    expect(editor.state.doc.content.content.map((node) => node.type.name)).toEqual([
      "paragraph",
      "table",
      "paragraph",
    ]);
    expect(transactions).toHaveLength(1);
    expect(transactions[0].getMeta("skipGoogleDocsSync")).toBeUndefined();
    expect(editor.commands.undo()).toBe(true);
    expect(editor.state.doc.content.content.map((node) => node.type.name)).toEqual(["paragraph"]);
    editor.destroy();
    editorElement.remove();
  });

  it("uses normal table insertion when initial paragraph preservation is disabled", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p></p>",
      googleDocsCompatibility: {
        preserveInitialTableParagraph: () => false,
      },
    });
    editor.commands.insertTable({ rows: 1, cols: 1, withHeaderRow: false });

    expect(editor.state.doc.firstChild.type.name).toBe("table");
    editor.destroy();
    editorElement.remove();
  });

  it("keeps Google's preceding table intact when appending a table from an empty paragraph", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    let before = null;
    const table = "<table><tbody><tr><td><p></p></td></tr></tbody></table>";
    const editor = createKindredEditor({
      element: editorElement,
      content: `${table}<p></p>`,
      onTransaction: ({ transaction: nextTransaction }) => {
        if (!nextTransaction.docChanged) return;
        transaction = nextTransaction;
        before = nextTransaction.before;
      },
    });
    editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    editor.commands.insertTable({ rows: 1, cols: 1, withHeaderRow: false });

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests.map((request) => Object.keys(request)[0])).toEqual(["insertTable"]);
    expect(requests[0].insertTable.location.index).toBe(6);
    editor.destroy();
    editorElement.remove();
  });

  it("preserves the required separator when inserting before another table", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    let before = null;
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p>Plain one</p><table><tbody><tr><td><p></p></td></tr></tbody></table><p></p>",
      googleDocsCompatibility: {
        requireTableSeparatorParagraphs: () => true,
      },
      onTransaction: ({ transaction: nextTransaction }) => {
        if (!nextTransaction.docChanged) return;
        transaction = nextTransaction;
        before = nextTransaction.before;
      },
    });
    editor.commands.setTextSelection(10);
    editor.commands.insertTable({ rows: 3, cols: 3, withHeaderRow: false });

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests.map((request) => Object.keys(request)[0])).toEqual(["insertTable"]);
    expect(requests[0].insertTable.location.index).toBe(10);
    expect(transaction.getMeta("skipGoogleDocsSync")).toBeUndefined();
    expect(editor.state.doc.content.content.map((node) => node.type.name)).toEqual([
      "paragraph",
      "table",
      "paragraph",
      "table",
      "paragraph",
    ]);
    editor.destroy();
    editorElement.remove();
  });

  it("does not upsync deletion of a required table separator", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    const table = "<table><tbody><tr><td><p></p></td></tr></tbody></table>";
    const editor = createKindredEditor({
      element: editorElement,
      content: `${table}<p></p>${table}`,
      googleDocsCompatibility: {
        requireTableSeparatorParagraphs: () => true,
      },
      onTransaction: ({ transaction: nextTransaction }) => {
        if (nextTransaction.docChanged) transaction = nextTransaction;
      },
    });
    const separatorPosition = editor.state.doc.child(0).nodeSize;

    editor.view.dispatch(editor.state.tr.delete(
      separatorPosition,
      separatorPosition + editor.state.doc.child(1).nodeSize,
    ));

    expect(transaction.getMeta("skipGoogleDocsSync")).toBe("table-separator-repair");
    expect(editor.state.doc.content.content.map((node) => node.type.name)).toEqual([
      "table",
      "paragraph",
      "table",
      "paragraph",
    ]);
    editor.destroy();
    editorElement.remove();
  });

  it("hydrates cells when a prefilled table is inserted", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    let before = null;
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p>Before</p>",
      onTransaction: ({ transaction: nextTransaction }) => {
        transaction = nextTransaction;
        before = nextTransaction.before;
      },
    });

    editor.commands.insertContent({
      type: "table",
      content: [{
        type: "tableRow",
        content: [{
          type: "tableCell",
          content: [{
            type: "paragraph",
            content: [{ type: "text", text: "Restored cell", marks: [{ type: "bold" }] }],
          }],
        }],
      }],
    });

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests.map((request) => Object.keys(request)[0])).toEqual(["insertTable", "insertText", "updateTextStyle"]);
    expect(requests[1].insertText.text).toBe("Restored cell");
    expect(requests[2].updateTextStyle.textStyle.bold).toBe(true);

    const phases = transactionsToGoogleDocsBatchUpdatePhases([{ transaction, before }]);
    expect(phases.map((phase) => phase.map((request) => Object.keys(request)[0]))).toEqual([
      ["insertTable"],
      ["insertText", "updateTextStyle"],
    ]);

    editor.destroy();
    editorElement.remove();
  });

  it("reads back the new revision before hydrating inserted cells", async () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    let before = null;
    const editor = createKindredEditor({
      element: editorElement,
      content: "<p>Before</p>",
      onTransaction: ({ transaction: nextTransaction }) => {
        transaction = nextTransaction;
        before = nextTransaction.before;
      },
    });
    editor.commands.insertContent({
      type: "table",
      content: [{
        type: "tableRow",
        content: [{
          type: "tableCell",
          content: [{ type: "paragraph", content: [{ type: "text", text: "Hydrate" }] }],
        }],
      }],
    });
    const fetchMock = vi.spyOn(globalThis, "fetch")
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ document: {}, revisionId: "revision-2" }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({}) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ document: {}, revisionId: "revision-3" }) });

    const readbackDocuments = [];
    const result = await pushGoogleDocsTransactions(
      [{ transaction, before }],
      { documentId: "document-1", revisionId: "revision-1" },
      { onReadback: (document) => readbackDocuments.push(document) },
    );

    expect(readbackDocuments).toHaveLength(2);
    const firstPush = JSON.parse(fetchMock.mock.calls[0][1].body);
    const secondPush = JSON.parse(fetchMock.mock.calls[2][1].body);
    expect(firstPush.targetRevisionId).toBe("revision-1");
    expect(firstPush.requests.map((request) => Object.keys(request)[0])).toEqual(["insertTable"]);
    expect(secondPush.targetRevisionId).toBe("revision-2");
    expect(secondPush.requests.map((request) => Object.keys(request)[0])).toEqual(["insertText"]);
    expect(result.revisionId).toBe("revision-3");

    fetchMock.mockRestore();
    editor.destroy();
    editorElement.remove();
  });

  it("hydrates restored cells when undo inserts a deleted column", () => {
    const editorElement = document.createElement("div");
    document.body.append(editorElement);
    let transaction = null;
    let before = null;
    const editor = createKindredEditor({
      element: editorElement,
      content: "<table><tbody><tr><td><p>Keep</p></td><td><p>Restore</p></td></tr></tbody></table>",
      onTransaction: ({ transaction: nextTransaction }) => {
        if (!nextTransaction.docChanged) return;
        transaction = nextTransaction;
        before = nextTransaction.before;
      },
    });

    editor.commands.setTextSelection(12);
    editor.commands.deleteColumn();
    editor.commands.undo();

    const requests = transactionToGoogleDocsBatchUpdateRequests(transaction, before);

    expect(requests.map((request) => Object.keys(request)[0])).toEqual(["insertTableColumn", "insertText"]);
    expect(requests[1].insertText.text).toBe("Restore");

    editor.destroy();
    editorElement.remove();
  });
});

describe("text push fixes", () => {
  function captureRequests(content, act) {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element, content });
    const before = editor.state.doc;
    const transactions = [];
    editor.on("transaction", ({ transaction }) => {
      if (transaction.docChanged) transactions.push(transaction);
    });
    act(editor);
    const requests = transactions.flatMap((transaction) =>
      transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before));
    editor.destroy();
    element.remove();
    return { requests, before };
  }

  it("pushes a hard break as a vertical tab instead of a paragraph split", () => {
    const { requests } = captureRequests("<p>ab</p>", (editor) => {
      editor.commands.setTextSelection(2);
      editor.commands.setHardBreak();
    });
    expect(requests).toEqual([{ insertText: { location: { index: 2 }, text: "\u000b" } }]);
  });

  it("keeps style ranges aligned after a hard break in pasted text", () => {
    const { requests } = captureRequests("<p>before after</p>", (editor) => {
      editor.commands.setTextSelection(8);
      editor.view.pasteHTML("<strong>First<br>Second</strong>");
    });
    const ranges = requests.filter((request) => request.updateTextStyle).map((request) => request.updateTextStyle.range);
    expect(requests[0].insertText.text).toBe("First\u000bSecond");
    expect(ranges).toContainEqual({ startIndex: 14, endIndex: 20 });
  });

  it("replaces the grapheme cluster instead of inserting inside it", () => {
    const { requests } = captureRequests("<p>Cafe\u0301 au lait</p>", (editor) => {
      editor.commands.setTextSelection(5);
      editor.view.dispatch(editor.state.tr.insertText("X"));
    });
    expect(requests.slice(0, 2)).toEqual([
      { deleteContentRange: { range: { startIndex: 4, endIndex: 6 } } },
      { insertText: { location: { index: 4 }, text: "eX\u0301" } },
    ]);
    const styleRanges = requests.slice(2).map((request) => request.updateTextStyle.range);
    expect(styleRanges).toEqual([{ startIndex: 4, endIndex: 7 }]);
  });

  it("inserts normally at a grapheme cluster boundary", () => {
    const { requests } = captureRequests("<p>Cafe\u0301 au lait</p>", (editor) => {
      editor.commands.setTextSelection(6);
      editor.view.dispatch(editor.state.tr.insertText("X"));
    });
    expect(requests[0]).toEqual({ insertText: { location: { index: 6 }, text: "X" } });
  });

  it("never emits a text style request with an empty range", () => {
    const { requests } = captureRequests("<p>abc</p><p>def</p>", (editor) => {
      const bold = editor.schema.marks.bold.create();
      editor.view.dispatch(editor.state.tr.step(new AddMarkStep(5, 6, bold)));
    });
    expect(requests).toEqual([]);
  });

  it("pushes START when paragraph alignment is reset", () => {
    const { requests } = captureRequests("<p style=\"text-align: center\">abc</p>", (editor) => {
      editor.commands.setTextSelection(2);
      editor.commands.unsetTextAlign();
    });
    expect(requests).toEqual([{ updateParagraphStyle: {
      range: { startIndex: 1, endIndex: 5 },
      paragraphStyle: { alignment: "START" },
      fields: "alignment",
    } }]);
  });

  it("resets alignment of paragraphs pasted over aligned paragraphs", () => {
    const { requests } = captureRequests(
      "<p style=\"text-align: center\">Apple</p><p style=\"text-align: center\">Banana</p>",
      (editor) => {
        editor.chain().focus().selectAll().run();
        editor.view.pasteHTML("<p>Plum one</p><p>Plum two</p>");
      },
    );
    const alignments = requests.filter((request) => request.updateParagraphStyle).map((request) => request.updateParagraphStyle);
    expect(alignments.map(({ paragraphStyle }) => paragraphStyle.alignment)).toEqual(["START", "START"]);
    expect(alignments.map(({ range }) => range)).toEqual([
      { startIndex: 1, endIndex: 10 },
      { startIndex: 10, endIndex: 19 },
    ]);
  });
});

describe("list undo and paste fixes", () => {
  function captureListRequests(content, act) {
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
    const requestGroups = transactions.map((transaction) =>
      transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before));
    const doc = editor.state.doc.toString();
    editor.destroy();
    element.remove();
    return { requestGroups, doc };
  }

  function textRange(editor, needle) {
    let range = null;
    editor.state.doc.descendants((node, position) => {
      if (range || !node.isText || !node.text.includes(needle)) return;
      const from = position + node.text.indexOf(needle);
      range = { from, to: from + needle.length };
    });
    return range;
  }

  const requestTypes = (requests) => requests.map((request) => Object.keys(request)[0]);

  it("inserts a deleted list again when undo restores it", () => {
    const { requestGroups } = captureListRequests(
      "<p>headline</p><ol><li><p>apple</p></li><li><p>banana</p></li></ol><p>footer</p>",
      (editor) => {
        editor.chain().focus()
          .setTextSelection({ from: textRange(editor, "apple").from, to: textRange(editor, "banana").to })
          .deleteSelection().run();
        editor.commands.undo();
      },
    );
    const undoRequests = requestGroups.at(-1);
    expect(undoRequests[0]).toEqual({ insertText: { location: { index: 10 }, text: "apple\nbanana\n" } });
    expect(undoRequests.at(-1)).toEqual({ createParagraphBullets: {
      range: { startIndex: 10, endIndex: 23 },
      bulletPreset: "NUMBERED_DECIMAL_ALPHA_ROMAN",
    } });
  });

  it("restores the bullet of a lifted list item when undo joins it back", () => {
    const { requestGroups } = captureListRequests(
      "<ul><li><p>apple pie</p></li><li><p>banana split</p></li><li><p>cherry tart</p></li></ul>",
      (editor) => {
        editor.chain().focus().setTextSelection(textRange(editor, "banana").from).liftListItem("listItem").run();
        editor.commands.undo();
      },
    );
    const undoRequests = requestGroups.flat().slice(1);
    expect(requestTypes(undoRequests)).toEqual([
      "deleteParagraphBullets",
      "updateParagraphStyle",
      "createParagraphBullets",
    ]);
    expect(undoRequests.at(-1).createParagraphBullets).toEqual({
      range: { startIndex: 1, endIndex: 36 },
      bulletPreset: "BULLET_DISC_CIRCLE_SQUARE",
    });
  });

  it("pushes a bullet list pasted at the end of a paragraph", () => {
    const { requestGroups, doc } = captureListRequests("<p>apple</p><p>banana</p><p>cherry</p>", (editor) => {
      editor.chain().focus().setTextSelection(textRange(editor, "banana").to).run();
      editor.view.pasteHTML("<ul><li>pasteone</li><li>pastetwo</li></ul>");
    });
    expect(doc).toContain('paragraph("bananapasteone"), bulletList(listItem(paragraph("pastetwo")))');
    const requests = requestGroups.flat();
    expect(requests.find((request) => request.insertText)).toEqual(
      { insertText: { location: { index: 7 }, text: "bananapasteone\npastetwo\n" } },
    );
    expect(requests.find((request) => request.deleteContentRange)).toEqual(
      { deleteContentRange: { range: { startIndex: 7, endIndex: 14 } } },
    );
    expect(requests.at(-1)).toEqual({ createParagraphBullets: {
      range: { startIndex: 22, endIndex: 31 },
      bulletPreset: "BULLET_DISC_CIRCLE_SQUARE",
    } });
  });

  it("indents restored nested list items with tabs before bulleting them", () => {
    const { requestGroups } = captureListRequests(
      "<p>headline</p><ul><li><p>apple</p><ul><li><p>nested</p></li></ul></li><li><p>cherry</p></li></ul><p>footer</p>",
      (editor) => {
        editor.chain().focus()
          .setTextSelection({ from: textRange(editor, "apple").from, to: textRange(editor, "cherry").to })
          .deleteSelection().run();
        editor.commands.undo();
      },
    );
    expect(requestGroups.at(-1).filter((request) => !request.updateTextStyle)).toEqual([
      { insertText: { location: { index: 10 }, text: "apple\nnested\ncherry\n" } },
      { deleteParagraphBullets: { range: { startIndex: 10, endIndex: 30 } } },
      { updateParagraphStyle: {
        range: { startIndex: 10, endIndex: 30 },
        paragraphStyle: { indentStart: null, indentFirstLine: null },
        fields: "indentStart,indentFirstLine",
      } },
      { insertText: { location: { index: 16 }, text: "\t" } },
      { createParagraphBullets: {
        range: { startIndex: 10, endIndex: 31 },
        bulletPreset: "BULLET_DISC_CIRCLE_SQUARE",
      } },
    ]);
  });

  it("turns pasted multi-line text in a list item into one list item per line", () => {
    const { requestGroups, doc } = captureListRequests(
      "<ul><li><p>apple</p></li><li><p>banana</p></li></ul>",
      (editor) => {
        editor.chain().focus().setTextSelection(textRange(editor, "apple").to).run();
        editor.view.pasteText("line one\nline two\nline three");
      },
    );
    expect(doc).toContain(
      'bulletList(listItem(paragraph("appleline one")), listItem(paragraph("line two")), listItem(paragraph("line three")), listItem(paragraph("banana")))',
    );
    expect(requestGroups.flat()).toEqual([
      { insertText: { location: { index: 6 }, text: "line one\nline two\nline three" } },
    ]);
  });

  it("keeps pasted multi-line text in a plain paragraph as paragraphs", () => {
    const { doc } = captureListRequests("<p>apple</p>", (editor) => {
      editor.chain().focus().setTextSelection(6).run();
      editor.view.pasteText("one\ntwo");
    });
    expect(doc).toContain('paragraph("appleone"), paragraph("two")');
  });
});

describe("text pull fixes", () => {
  const LEADING_TEXT = "Lead";
  const googleParagraphElement = (text, startIndex, textStyle = {}, paragraphStyle = {}) => ({
    startIndex,
    endIndex: startIndex + text.length + 1,
    paragraph: {
      paragraphStyle: { namedStyleType: "NORMAL_TEXT", ...paragraphStyle },
      elements: [{
        startIndex,
        endIndex: startIndex + text.length + 1,
        textRun: { content: `${text}\n`, textStyle },
      }],
    },
  });
  // The test DOM drops the tag of the first sanitized block, so the paragraph under test follows a plain one.
  const googleDocumentAfterLead = (text, textStyle = {}, paragraphStyle = {}) => ({
    body: {
      content: [
        googleParagraphElement(LEADING_TEXT, 1),
        googleParagraphElement(text, LEADING_TEXT.length + 2, textStyle, paragraphStyle),
      ],
    },
  });
  const pulledParagraph = (...args) => googleDocumentToKindredHtml(googleDocumentAfterLead(...args))
    .replace(`<p>${LEADING_TEXT}</p>`, "");

  const withEditor = (content, act) => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element, content });
    try {
      return act(editor);
    } finally {
      editor.destroy();
      element.remove();
    }
  };
  const pullIntoEditor = (googleDocument) => withEditor("<p>old</p>", (editor) => {
    setHtml(editor, googleDocumentToKindredHtml(googleDocument), { source: "google-docs-pull" });
    return editor.state.doc.lastChild;
  });
  const compareWithEditorHtml = (googleDocument, editorHtml) => withEditor(editorHtml, (editor) =>
    compareGoogleDocumentToEditorDoc(googleDocument, editor.state.doc));

  it("keeps right alignment, which Google reports as END", () => {
    const rightAligned = googleDocumentAfterLead("Right", {}, { alignment: "END" });
    expect(pulledParagraph("Right", {}, { alignment: "END" })).toContain("text-align: right");
    expect(pullIntoEditor(rightAligned).attrs.textAlign).toBe("right");
    expect(compareWithEditorHtml(
      rightAligned,
      `<p>${LEADING_TEXT}</p><p style="text-align: right">Right</p>`,
    ).matches).toBe(true);
  });

  it("keeps START alignment as the default", () => {
    const paragraph = pullIntoEditor(googleDocumentAfterLead("Left", {}, { alignment: "START" }));
    expect(paragraph.attrs.textAlign).not.toBe("right");
  });

  it("keeps bold when a font family is set", () => {
    const bold = { bold: true, weightedFontFamily: { fontFamily: "Times New Roman", weight: 700 } };
    expect(pulledParagraph("Both", bold)).toContain("<strong>Both</strong>");
  });

  describe("pushing bold with a font family", () => {
    const captureStyleRequests = (act) => withEditor("<p>Apple pie</p>", (editor) => {
      const transactions = [];
      editor.on("transaction", ({ transaction }) => {
        if (transaction.docChanged) transactions.push(transaction);
      });
      act(editor);
      return transactions
        .flatMap((transaction) => transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before))
        .map((request) => request.updateTextStyle)
        .filter(Boolean);
    });

    it("sends the bold weight with the font family so Google keeps the text bold", () => {
      const styles = captureStyleRequests((editor) => {
        editor.chain().setTextSelection({ from: 1, to: 6 }).toggleBold().setFontFamily("'Times New Roman', Times, serif").run();
      });
      expect(styles.find((style) => style.fields === "weightedFontFamily").textStyle.weightedFontFamily)
        .toEqual({ fontFamily: "Times New Roman", weight: 700 });
    });

    it("does not send a weight for regular text", () => {
      const styles = captureStyleRequests((editor) => {
        editor.chain().setTextSelection({ from: 1, to: 6 }).setFontFamily("Georgia").run();
      });
      expect(styles[0].textStyle.weightedFontFamily).toEqual({ fontFamily: "Georgia" });
    });
  });

  describe("whitespace", () => {
    const pulledText = (text) => pullIntoEditor(googleDocumentAfterLead(text)).textContent;

    it("keeps repeated spaces that google-docs-hast turns into space plus en-space", () => {
      expect(pulledText("aa  bb")).toBe("aa  bb");
      expect(pulledText("aa   bb")).toBe("aa   bb");
      expect(pulledText("aa    bb")).toBe("aa    bb");
    });

    it("keeps tabs", () => {
      expect(pulledText("aa\tbb")).toBe("aa\tbb");
      expect(pulledText("a\t\tb")).toBe("a\t\tb");
      expect(pulledText("a \tb")).toBe("a \tb");
    });

    it("keeps non-breaking spaces and single spaces unchanged", () => {
      expect(pulledText("aa  bb")).toBe("aa  bb");
      expect(pulledText("aa bb")).toBe("aa bb");
    });

    it("keeps repeated spaces in a block with a hard break", () => {
      expect(pulledText("a  \u000bb")).toBe("a  b");
    });

    it("turns a Google vertical tab into a hard break", () => {
      const pulled = pullIntoEditor(googleDocumentAfterLead("one\u000btwo\u000bthree"));
      const childTypes = [];
      pulled.forEach((child) => childTypes.push(child.type.name));
      expect(childTypes).toEqual(["text", "hardBreak", "text", "hardBreak", "text"]);
    });

    it("matches an editor paragraph typed with repeated spaces and a tab", () => {
      const editorHtml = `<p>${LEADING_TEXT}</p><p style="white-space: pre-wrap">aa  bb\tcc</p>`;
      expect(compareWithEditorHtml(googleDocumentAfterLead("aa  bb\tcc"), editorHtml).matches).toBe(true);
    });
  });

  describe("colors", () => {
    const pushedGoogleColor = (command, field) => withEditor("<p>Apple pie</p>", (editor) => {
      let transaction;
      editor.on("transaction", ({ transaction: next }) => {
        if (next.docChanged) transaction = next;
      });
      command(editor.chain().setTextSelection({ from: 1, to: 6 })).run();
      const style = transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before)
        .find((request) => request.updateTextStyle).updateTextStyle.textStyle;
      return style[field];
    });
    const pulledChannels = (textStyle) => {
      const match = /rgb\((\d+), (\d+), (\d+)\)/.exec(pulledParagraph("Apple", textStyle));
      return match.slice(1, 4).map(Number);
    };
    const hexChannels = (hex) => [1, 3, 5].map((index) => parseInt(hex.slice(index, index + 2), 16));

    it.each(["#0044cc", "#ff0000", "#008000", "#808080", "#435360"])("round-trips text color %s", (color) => {
      const foregroundColor = pushedGoogleColor((chain) => chain.setColor(color), "foregroundColor");
      expect(pulledChannels({ foregroundColor })).toEqual(hexChannels(color));
    });

    it.each(["#ffff00", "#ffeb3b", "#ff0000"])("round-trips highlight %s without washing it out", (color) => {
      const backgroundColor = pushedGoogleColor((chain) => chain.toggleHighlight({ color }), "backgroundColor");
      const expected = hexChannels(color);
      pulledChannels({ backgroundColor }).forEach((channel, index) => {
        expect(Math.abs(channel - expected[index])).toBeLessThanOrEqual(3);
      });
    });
  });

  describe("links", () => {
    const linkStyle = {
      link: { url: "https://example.com/a" },
      underline: true,
      foregroundColor: { color: { rgbColor: { red: 0.0667, green: 0.3333, blue: 0.8 } } },
    };

    it("does not add an underline to linked text, because Google underlines every link", () => {
      const html = pulledParagraph("pie", linkStyle);
      expect(html).toContain("<a ");
      expect(html).not.toContain("<u>");
    });

    it("matches an editor link without an underline mark", () => {
      const editorHtml = `<p>${LEADING_TEXT}</p><p><a href="https://example.com/a">pie</a></p>`;
      expect(compareWithEditorHtml(googleDocumentAfterLead("pie", linkStyle), editorHtml).matches).toBe(true);
    });

    it("keeps other styles on linked text", () => {
      const html = pulledParagraph("pie", { ...linkStyle, bold: true, italic: true });
      expect(html).toContain("<strong>");
      expect(html).toContain("<em>");
      expect(html).not.toContain("<u>");
    });

    it("keeps an underline on text that is not linked", () => {
      expect(pulledParagraph("plain", { underline: true })).toContain("<u>plain</u>");
    });
  });
});

describe("list pull and font cleanup", () => {
  const bulletLevels = [0, 1].map((level) => ({
    glyphSymbol: "●",
    glyphFormat: `%${level}`,
    indentStart: { magnitude: 36 * (level + 1), unit: "PT" },
  }));
  const googleListDocument = (items) => {
    let index = 1;
    return {
      lists: { "kix.a": { listProperties: { nestingLevels: bulletLevels } } },
      body: {
        content: [{ endIndex: 1, sectionBreak: {} }, ...items.map(([nestingLevel, text]) => {
          const startIndex = index;
          index += text.length + 1;
          return {
            startIndex,
            endIndex: index,
            paragraph: {
              paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
              bullet: { listId: "kix.a", ...(nestingLevel ? { nestingLevel } : {}) },
              elements: [{ startIndex, endIndex: index, textRun: { content: `${text}\n`, textStyle: {} } }],
            },
          };
        })],
      },
    };
  };

  const compareWithEditorHtml = (googleDocument, editorHtml) => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element, content: editorHtml });
    try {
      return compareGoogleDocumentToEditorDoc(googleDocument, editor.state.doc);
    } finally {
      editor.destroy();
      element.remove();
    }
  };

  const withEditor = (content, act) => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element, content });
    try {
      return act(editor);
    } finally {
      editor.destroy();
      element.remove();
    }
  };

  it("keeps a nested item after empty parent items in one list", () => {
    const googleDocument = googleListDocument([[0, "banana"], [0, ""], [0, ""], [1, "cherry"], [0, "damson"]]);
    expect(htmlToDoc(googleDocumentToKindredHtml(googleDocument)).content).toHaveLength(1);
    const editorHtml = "<ul><li><p>banana</p></li><li><p></p></li><li><p></p><ul><li><p>cherry</p></li></ul></li><li><p>damson</p></li></ul>";
    expect(compareWithEditorHtml(googleDocument, editorHtml).matches).toBe(true);
  });

  it("keeps trailing and leading spaces of a list item that has a nested list", () => {
    const googleDocument = googleListDocument([[0, " parent "], [1, "child"]]);
    expect(googleDocumentToKindredHtml(googleDocument)).toContain("<p>&nbsp;parent&nbsp;</p>");
    expect(compareWithEditorHtml(googleDocument, googleDocumentToKindredHtml(googleDocument)).matches).toBe(true);
  });

  describe("explicit Arial", () => {
    const fontFamiliesIn = (editor) => {
      const families = [];
      editor.state.doc.descendants((node) => {
        node.marks.forEach((mark) => {
          if (mark.type.name === "textStyle" && mark.attrs.fontFamily) families.push(mark.attrs.fontFamily);
        });
      });
      return families;
    };
    const fontFamilyAfterSetting = (family) => withEditor("<p>Apple pie</p>", (editor) => {
      editor.chain().setTextSelection({ from: 1, to: 6 }).setFontFamily(family).run();
      return fontFamiliesIn(editor);
    });

    it.each(["Arial, Helvetica, sans-serif", "Arial", "'Arial', sans-serif"])("clears the font family when %s is chosen", (family) => {
      expect(fontFamilyAfterSetting(family)).toEqual([]);
    });

    it("keeps Arial when the treatArialAsDefaultFont flag is off", () => {
      const flags = CONFIG.googleDocs.compatibility;
      flags.treatArialAsDefaultFont = false;
      try {
        expect(fontFamilyAfterSetting("Arial")).toEqual(["Arial"]);
      } finally {
        flags.treatArialAsDefaultFont = true;
      }
    });

    it("replaces another font family with the default when Arial is chosen", () => {
      withEditor('<p><span style="font-family: Georgia, serif">Apple</span> pie</p>', (editor) => {
        expect(fontFamiliesIn(editor)).toEqual(["Georgia, serif"]);
        editor.chain().setTextSelection({ from: 1, to: 6 }).setFontFamily("Arial, Helvetica, sans-serif").run();
        expect(fontFamiliesIn(editor)).toEqual([]);
      });
    });

    it.each(["Georgia, serif", "'Arial Narrow', sans-serif", "'Times New Roman', Times, serif"])("keeps the font family %s", (family) => {
      expect(fontFamilyAfterSetting(family)).toEqual([family]);
    });

    it.each([
      '<p><span style="font-family: Arial, Helvetica, sans-serif">Apple</span> pie</p>',
      "<p><span style=\"font-family: 'Arial'; color: #ff0000\">Apple</span> pie</p>",
    ])("drops Arial from pasted or imported HTML %s", (html) => {
      withEditor("<p>old</p>", (editor) => {
        setHtml(editor, html);
        expect(fontFamiliesIn(editor)).toEqual([]);
      });
    });

    it("keeps other fonts in pasted or imported HTML", () => {
      withEditor("<p>old</p>", (editor) => {
        setHtml(editor, '<p><span style="font-family: Georgia, serif">Apple</span> pie</p>');
        expect(fontFamiliesIn(editor)).toEqual(["Georgia, serif"]);
      });
    });
  });

  describe("color tolerance", () => {
    const googleDocumentWithText = (text, textStyle) => ({
      body: {
        content: [{
          startIndex: 1,
          endIndex: text.length + 2,
          paragraph: {
            paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
            elements: [{ startIndex: 1, endIndex: text.length + 2, textRun: { content: `${text}
`, textStyle } }],
          },
        }],
      },
    });
    const editorDocWithHtml = (html) => withEditor(html, (editor) => editor.state.doc);
    const googleColor = { color: { rgbColor: { red: 0.2, green: 0.5, blue: 0.7 } } };
    const pulledChannels = (textStyle) => {
      const html = googleDocumentToKindredHtml(googleDocumentWithText("Tint", textStyle));
      return /rgb\((\d+), (\d+), (\d+)\)/.exec(html).slice(1, 4).map(Number);
    };
    const offsetBy = (channels, offsets) => `rgb(${channels.map((channel, index) => channel + offsets[index]).join(", ")})`;
    const compareToEditorColor = (textStyle, editorHtml) => compareGoogleDocumentToEditorDoc(
      googleDocumentWithText("Tint", textStyle),
      editorDocWithHtml(editorHtml),
    );
    const textColorMismatches = (offsets) => {
      const textStyle = { foregroundColor: googleColor };
      const editorColor = offsetBy(pulledChannels(textStyle), offsets);
      return compareToEditorColor(textStyle, `<p><span style="color: ${editorColor}">Tint</span></p>`).mismatchCount;
    };
    const highlightMismatches = (offsets) => {
      const textStyle = { backgroundColor: googleColor };
      const editorColor = offsetBy(pulledChannels(textStyle), offsets);
      return compareToEditorColor(textStyle, `<p><mark style="background-color: ${editorColor}">Tint</mark></p>`).mismatchCount;
    };

    it("accepts the exact pulled color", () => {
      expect(textColorMismatches([0, 0, 0])).toBe(0);
    });

    it.each([[3, 0, 0], [-3, 3, -3], [0, 0, 1]])("treats a text color %j levels off as equal", (...offsets) => {
      expect(textColorMismatches(offsets)).toBe(0);
    });

    it.each([[3, 0, 0], [-3, 3, -3], [0, 0, 1]])("treats a highlight %j levels off as equal", (...offsets) => {
      expect(highlightMismatches(offsets)).toBe(0);
    });

    it.each([[4, 0, 0], [0, -4, 0], [0, 0, 10]])("still reports a text color %j levels off", (...offsets) => {
      expect(textColorMismatches(offsets)).toBe(1);
    });

    it("still reports a highlight 4 levels off", () => {
      expect(highlightMismatches([0, 4, 0])).toBe(1);
    });

    it("still reports a clearly different color", () => {
      const result = compareToEditorColor({ foregroundColor: googleColor }, '<p><span style="color: #ff0000">Tint</span></p>');
      expect(result.mismatchCount).toBe(1);
    });

    it("still reports a color that only one side has", () => {
      expect(compareToEditorColor({}, '<p><span style="color: #ff0000">Tint</span></p>').mismatchCount).toBe(1);
      expect(compareToEditorColor({ foregroundColor: googleColor }, "<p>Tint</p>").mismatchCount).toBe(1);
    });

    it("still reports other differences next to a tolerated color", () => {
      const textStyle = { foregroundColor: googleColor, bold: true };
      const editorColor = offsetBy(pulledChannels(textStyle), [1, 1, 1]);
      expect(compareToEditorColor(textStyle, `<p><span style="color: ${editorColor}">Tint</span></p>`).mismatchCount).toBe(1);
    });
  });
});

describe("list type and nesting fixes", () => {
  const ORDERED = "NUMBERED_DECIMAL_ALPHA_ROMAN";
  const BULLET = "BULLET_DISC_CIRCLE_SQUARE";
  const indentReset = (range) => ({ updateParagraphStyle: {
    range,
    paragraphStyle: { indentStart: null, indentFirstLine: null },
    fields: "indentStart,indentFirstLine",
  } });
  const tab = (index) => ({ insertText: { location: { index }, text: "\t" } });
  const anchor = (index) => ({ insertText: { location: { index }, text: "\n" } });
  const removeAnchor = (index) => ({ deleteContentRange: { range: { startIndex: index, endIndex: index + 1 } } });

  function listRequests(content, act) {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({
      element,
      content,
      googleDocsCompatibility: { disableTrailingNode: true, mergeAdjacentLists: () => true },
    });
    const transactions = [];
    editor.on("transaction", (event) => {
      transactions.push(...googleDocsTransactionsFromEditorEvent(event)
        .map(({ transaction }) => transaction)
        .filter((transaction) => transaction.docChanged));
    });
    const textStart = (text) => {
      let start = null;
      editor.state.doc.descendants((node, position) => {
        if (node.isText && node.text === text) start = position + 1;
      });
      return start;
    };
    act(editor, textStart);
    const requests = transactions.flatMap((transaction) =>
      transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before));
    const html = editor.getHTML();
    editor.destroy();
    element.remove();
    return { requests, html };
  }

  it("keeps the nesting level and the parent's list type when toggling the list type of a nested item", () => {
    const { requests } = listRequests(
      "<ol><li><p>apple</p><ol><li><p>banana</p></li></ol></li><li><p>cherry</p></li></ol>",
      (editor, textStart) => {
        editor.commands.setTextSelection(textStart("banana"));
        editor.commands.toggleBulletList();
      },
    );

    expect(requests).toEqual([
      { deleteParagraphBullets: { range: { startIndex: 7, endIndex: 14 } } },
      indentReset({ startIndex: 7, endIndex: 14 }),
      tab(7),
      anchor(7),
      { createParagraphBullets: { range: { startIndex: 7, endIndex: 16 }, bulletPreset: ORDERED } },
      removeAnchor(7),
    ]);
  });

  it("merges the Google lists around a paragraph converted into a list item", () => {
    const { requests, html } = listRequests(
      "<ol><li><p>apple</p></li></ol><p>divider</p><ol><li><p>banana</p></li><li><p>cherry</p></li></ol>",
      (editor, textStart) => {
        editor.commands.setTextSelection(textStart("divider"));
        editor.commands.toggleOrderedList();
      },
    );

    expect(html).toContain("<ol><li><p>apple</p></li><li><p>divider</p></li><li><p>banana</p></li><li><p>cherry</p></li></ol>");
    expect(requests.slice(-2)).toEqual([
      { deleteParagraphBullets: { range: { startIndex: 1, endIndex: 29 } } },
      { createParagraphBullets: { range: { startIndex: 1, endIndex: 29 }, bulletPreset: ORDERED } },
    ]);
  });

  it("merges the Google lists when the separator paragraph is deleted", () => {
    const { requests, html } = listRequests(
      "<ul><li><p>apple</p></li></ul><p></p><ul><li><p>banana</p></li></ul>",
      (editor) => {
        const separatorStart = editor.state.doc.child(0).nodeSize;
        editor.view.dispatch(editor.state.tr.delete(separatorStart, separatorStart + 2));
      },
    );

    expect(html).toContain("<ul><li><p>apple</p></li><li><p>banana</p></li></ul>");
    expect(requests.slice(-3)).toEqual([
      { deleteParagraphBullets: { range: { startIndex: 1, endIndex: 14 } } },
      indentReset({ startIndex: 1, endIndex: 14 }),
      { createParagraphBullets: { range: { startIndex: 1, endIndex: 14 }, bulletPreset: BULLET } },
    ]);
  });

  it("rebuilds nested items as part of the same Google list when switching the list type", () => {
    const { requests } = listRequests(
      "<ul><li><p>apple</p><ul><li><p>banana</p></li><li><p>cherry</p></li></ul></li><li><p>damson</p></li></ul>",
      (editor, textStart) => {
        editor.commands.setTextSelection(textStart("apple"));
        editor.commands.toggleOrderedList();
      },
    );

    expect(requests).toEqual([
      { deleteParagraphBullets: { range: { startIndex: 1, endIndex: 28 } } },
      indentReset({ startIndex: 1, endIndex: 28 }),
      tab(14),
      tab(7),
      { createParagraphBullets: { range: { startIndex: 1, endIndex: 30 }, bulletPreset: ORDERED } },
    ]);
  });

  it("still switches a flat list with one delete and one create request", () => {
    const { requests } = listRequests(
      "<ul><li><p>apple</p></li><li><p>banana</p></li></ul>",
      (editor, textStart) => {
        editor.commands.setTextSelection(textStart("apple"));
        editor.commands.toggleOrderedList();
      },
    );

    expect(requests).toEqual([
      { deleteParagraphBullets: { range: { startIndex: 1, endIndex: 14 } } },
      { createParagraphBullets: { range: { startIndex: 1, endIndex: 14 }, bulletPreset: ORDERED } },
    ]);
  });
});

describe("list delete and join fixes", () => {
  const APP_COMPATIBILITY = {
    disableTrailingNode: true,
    mergeAdjacentLists: () => true,
    preserveInitialTableParagraph: () => true,
    requireTableSeparatorParagraphs: () => true,
  };
  const PRESETS = { bulletList: "BULLET_DISC_CIRCLE_SQUARE", orderedList: "NUMBERED_DECIMAL_ALPHA_ROMAN" };

  function recordEdit(content, act) {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element, content, googleDocsCompatibility: APP_COMPATIBILITY });
    const initialDoc = editor.state.doc;
    const transactions = [];
    editor.on("transaction", ({ transaction }) => {
      if (transaction.docChanged && !transaction.getMeta("skipGoogleDocsSync")) transactions.push(transaction);
    });
    act(editor);
    const requestGroups = transactions.map((transaction) =>
      transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before));
    const finalDoc = editor.state.doc;
    editor.destroy();
    element.remove();
    return { initialDoc, finalDoc, requestGroups, requests: requestGroups.flat() };
  }

  function textRange(editor, needle) {
    let range = null;
    editor.state.doc.descendants((node, position) => {
      const offset = node.isText && !range ? node.text.indexOf(needle) : -1;
      if (offset >= 0) range = { from: position + offset, to: position + offset + needle.length };
    });
    return range;
  }

  function pressBackspace(editor) {
    return editor.view.someProp("handleKeyDown", (handler) =>
      handler(editor.view, new KeyboardEvent("keydown", { key: "Backspace", keyCode: 8 })));
  }

  function deleteTextBetween(editor, fromNeedle, toNeedle) {
    const from = textRange(editor, fromNeedle).from;
    const to = textRange(editor, toNeedle).to;
    editor.chain().focus().setTextSelection({ from, to }).deleteSelection().run();
  }

  function googleParagraphsOf(doc) {
    const paragraphs = [];
    doc.descendants((node, position) => {
      if (node.type.name !== "paragraph") return;
      const $position = doc.resolve(position);
      const outermostList = [...Array($position.depth + 1).keys()]
        .map((depth) => $position.node(depth))
        .find((ancestor) => ancestor.type.name in PRESETS);
      paragraphs.push({ text: node.textContent, bullet: outermostList ? PRESETS[outermostList.type.name] : null });
    });
    return paragraphs;
  }

  /**
   * Models Google Docs paragraphs: index 1 is the first character, each paragraph style lives on its
   * newline, the final newline cannot be deleted, and a merge keeps the style of the first or last paragraph.
   */
  function applyGoogleRequests(paragraphs, requests, mergeKeeps) {
    const chars = paragraphs.flatMap(({ text, bullet }) => [...text].map((ch) => ({ ch })).concat({ ch: "\n", bullet }));
    const newlineAtOrAfter = (at) => chars.findIndex((entry, index) => index >= at && entry.ch === "\n");
    const newlinesOverlapping = (startIndex, endIndex) => {
      const overlapping = [];
      let paragraphStart = 0;
      chars.forEach((entry, at) => {
        if (entry.ch !== "\n") return;
        if (paragraphStart < endIndex - 1 && at >= startIndex - 1) overlapping.push(at);
        paragraphStart = at + 1;
      });
      return overlapping;
    };
    for (const request of requests) {
      if (request.deleteContentRange) {
        const { startIndex, endIndex } = request.deleteContentRange.range;
        if (endIndex - 1 >= chars.length) throw new Error(`deleteContentRange ${startIndex}-${endIndex} removes the final newline`);
        const firstBullet = chars[newlineAtOrAfter(startIndex - 1)].bullet;
        const removesNewline = chars.slice(startIndex - 1, endIndex - 1).some((entry) => entry.ch === "\n");
        chars.splice(startIndex - 1, endIndex - startIndex);
        if (removesNewline && mergeKeeps === "first") chars[newlineAtOrAfter(startIndex - 1)].bullet = firstBullet;
      } else if (request.insertText) {
        const { location: { index }, text } = request.insertText;
        const bullet = chars[newlineAtOrAfter(index - 1)].bullet;
        chars.splice(index - 1, 0, ...[...text].map((ch) => (ch === "\n" ? { ch, bullet } : { ch })));
      } else if (request.deleteParagraphBullets || request.createParagraphBullets) {
        const { range } = request.deleteParagraphBullets || request.createParagraphBullets;
        const bullet = request.createParagraphBullets?.bulletPreset ?? null;
        newlinesOverlapping(range.startIndex, range.endIndex).forEach((at) => { chars[at].bullet = bullet; });
      }
    }
    const result = [];
    let text = "";
    chars.forEach((entry) => {
      if (entry.ch === "\n") {
        result.push({ text, bullet: entry.bullet ?? null });
        text = "";
      } else {
        text += entry.ch;
      }
    });
    return result;
  }

  function expectGoogleToMatchEditor({ initialDoc, finalDoc, requestGroups }) {
    for (const mergeKeeps of ["first", "last"]) {
      const google = requestGroups.reduce(
        (paragraphs, requests) => applyGoogleRequests(paragraphs, requests, mergeKeeps),
        googleParagraphsOf(initialDoc),
      );
      expect(google, `merge keeps the ${mergeKeeps} paragraph`).toEqual(googleParagraphsOf(finalDoc));
    }
  }

  it("leaves no trailing empty paragraph when backspace joins the last list item into the previous one", () => {
    const edit = recordEdit("<ol><li><p>apple</p></li><li><p>banana</p></li></ol>", (editor) => {
      editor.commands.setTextSelection(textRange(editor, "banana").from);
      pressBackspace(editor);
      pressBackspace(editor);
    });
    expect(edit.requestGroups).toHaveLength(2);
    expectGoogleToMatchEditor(edit);
  });

  it("removes a deleted final paragraph together with the newline before it", () => {
    const edit = recordEdit("<p>apple</p><p>banana</p>", (editor) => {
      const { from, to } = textRange(editor, "banana");
      editor.chain().focus().setTextSelection({ from: from - 1, to: to + 1 }).deleteSelection().run();
    });
    expect(edit.requests).toEqual([{ deleteContentRange: { range: { startIndex: 6, endIndex: 13 } } }]);
    expectGoogleToMatchEditor(edit);
  });

  it("matches Google to the editor when a delete runs from a paragraph into a list item", () => {
    const edit = recordEdit(
      "<p>headline</p><ul><li><p>apple</p></li><li><p>banana</p></li><li><p>cherry</p></li></ul><p>footer</p>",
      (editor) => deleteTextBetween(editor, "line", "banana"),
    );
    expect(edit.requests.length).toBeGreaterThan(0);
    expectGoogleToMatchEditor(edit);
  });

  it("matches Google to the editor when a delete runs from a list item into a following paragraph", () => {
    const edit = recordEdit(
      "<p>headline</p><ul><li><p>apple</p></li><li><p>banana</p></li><li><p>cherry</p></li></ul><p>footer</p>",
      (editor) => deleteTextBetween(editor, "anana", "oot"),
    );
    expect(edit.requests.length).toBeGreaterThan(0);
    expectGoogleToMatchEditor(edit);
  });

  it("converts the items of the second list when a delete merges a bullet list and an ordered list", () => {
    const edit = recordEdit(
      "<ul><li><p>apple</p></li><li><p>banana</p></li></ul><p>middle</p><ol><li><p>cherry</p></li><li><p>damson</p></li></ol>",
      (editor) => deleteTextBetween(editor, "nana", "herr"),
    );
    expect(googleParagraphsOf(edit.finalDoc).map(({ bullet }) => bullet)).toEqual(Array(3).fill(PRESETS.bulletList));
    expectGoogleToMatchEditor(edit);
  });

  it("bullets a paragraph that backspace joins into the preceding list", () => {
    const edit = recordEdit(
      "<ul><li><p>Para one</p></li></ul><p>Para two</p><p>Para three</p>",
      (editor) => {
        editor.commands.setTextSelection(textRange(editor, "Para two").from);
        editor.commands.joinBackward();
      },
    );
    expect(edit.finalDoc.child(0).childCount).toBe(2);
    expect(edit.requests.length).toBeGreaterThan(0);
    expectGoogleToMatchEditor(edit);
  });
});

describe("undo redo lift and join fixes", () => {
  it("expects the merged list after backspace lifts a middle item and joins it back", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const events = [];
    const editor = createKindredEditor({
      element,
      content: "<ol><li><p>apple</p></li><li><p>banana</p></li><li><p>cherry</p></li></ol><p>tail</p>",
      googleDocsCompatibility: { disableTrailingNode: true, mergeAdjacentLists: () => true },
      onTransaction: (event) => events.push(event),
    });
    const backspace = () => editor.view.someProp("handleKeyDown", (handler) =>
      handler(editor.view, new KeyboardEvent("keydown", { key: "Backspace", keyCode: 8 })));
    let bananaStart = null;
    editor.state.doc.descendants((node, position) => {
      if (node.isText && node.text === "banana") bananaStart = position;
    });
    editor.commands.setTextSelection(bananaStart);
    backspace();
    events.length = 0;
    backspace();

    const [{ transaction, expectedDoc }] = googleDocsTransactionsFromEditorEvent(events[0]);
    const blockTypes = (doc) => doc.content.content.map((node) => node.type.name);
    expect(blockTypes(transaction.doc)).toEqual(["orderedList", "orderedList", "paragraph"]);
    expect(blockTypes(expectedDoc)).toEqual(["orderedList", "paragraph"]);
    expect(expectedDoc.eq(editor.state.doc)).toBe(true);
    editor.destroy();
    element.remove();
  });

  it("removes the bullet that a paragraph inserted before a list inherits in Google Docs", () => {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({ element, content: "<p>head</p><ol><li><p>cherry</p></li></ol>" });
    const { paragraph } = editor.schema.nodes;
    const transaction = editor.state.tr.insert(6, paragraph.create(null, editor.schema.text("banana")));

    expect(transactionToGoogleDocsBatchUpdateRequests(transaction, editor.state.doc)).toEqual([
      { insertText: { location: { index: 6 }, text: "banana\n" } },
      { deleteParagraphBullets: { range: { startIndex: 6, endIndex: 13 } } },
    ]);
    editor.destroy();
    element.remove();
  });
});

describe("list nesting pull fixes", () => {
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
              ...(listId ? { bullet: { listId, ...(nestingLevel ? { nestingLevel } : {}) } } : {}),
              elements: [{ startIndex, endIndex: index, textRun: { content: `${text}\n`, textStyle: {} } }],
            },
          };
        })],
      },
    };
  };
  const pulledListHtml = (items) => unified().use(rehypeStringify)
    .stringify(toHast(joinListsAroundNestedLists(googleListDocument(items))))
    .replace(/ (class|list-style-type)="[^"]*"/g, "")
    .replaceAll("\n", "");

  it("keeps the next top-level item in the list after a nested list of another type", () => {
    expect(pulledListHtml([
      ["kix.ordered", 0, "apple"],
      ["kix.bullet", 1, "banana"],
      ["kix.ordered", 0, "cherry"],
    ])).toBe("<ol><li>apple<ul><li>banana</li></ul></li><li>cherry</li></ol>");
  });

  it("keeps following top-level items in the list too", () => {
    expect(pulledListHtml([
      ["kix.bullet", 0, "apple"],
      ["kix.ordered", 1, "banana"],
      ["kix.bullet", 0, "cherry"],
      ["kix.bullet", 0, "damson"],
    ])).toBe("<ul><li>apple<ol><li>banana</li></ol></li><li>cherry</li><li>damson</li></ul>");
  });

  it("keeps separate top-level Google lists separate", () => {
    expect(pulledListHtml([
      ["kix.ordered", 0, "apple"],
      ["kix.bullet", 0, "banana"],
      ["kix.ordered", 0, "cherry"],
    ])).toBe("<ol><li>apple</li></ol><ul><li>banana</li></ul><ol><li>cherry</li></ol>");
  });

  it("does not change documents where nested items share their parent's Google list", () => {
    const document = googleListDocument([
      ["kix.ordered", 0, "apple"],
      ["kix.ordered", 1, "banana"],
      ["kix.ordered", 0, "cherry"],
    ]);
    expect(joinListsAroundNestedLists(document)).toBe(document);
  });

  it("pulls a document with a nested list of another type as one list", () => {
    const html = googleDocumentToKindredHtml(googleListDocument([
      ["kix.ordered", 0, "apple"],
      ["kix.bullet", 1, "banana"],
      ["kix.ordered", 0, "cherry"],
    ]));
    expect(htmlToDoc(html).content).toHaveLength(1);
  });
});

describe("list nesting push fixes", () => {
  const ORDERED = "NUMBERED_DECIMAL_ALPHA_ROMAN";
  const BULLET = "BULLET_DISC_CIRCLE_SQUARE";

  function syncedRequests(content, act) {
    const element = document.createElement("div");
    document.body.append(element);
    const editor = createKindredEditor({
      element,
      content,
      googleDocsCompatibility: { disableTrailingNode: true, mergeAdjacentLists: () => true },
    });
    const transactions = [];
    editor.on("transaction", (event) => {
      transactions.push(...googleDocsTransactionsFromEditorEvent(event)
        .map(({ transaction }) => transaction)
        .filter((transaction) => transaction.docChanged && !transaction.getMeta("skipGoogleDocsSync")));
    });
    act(editor);
    const requests = transactions.flatMap((transaction) =>
      transactionToGoogleDocsBatchUpdateRequests(transaction, transaction.before));
    editor.destroy();
    element.remove();
    return requests;
  }

  it("anchors a nested bullet run with a temporary empty paragraph", () => {
    const requests = syncedRequests(
      "<ul><li><p>apple</p><ol><li><p>banana</p></li></ol></li><li><p>cherry</p></li></ul>",
      (editor) => {
        let start = null;
        editor.state.doc.descendants((node, position) => {
          if (node.isText && node.text === "banana") start = position + 1;
        });
        editor.commands.setTextSelection(start);
        editor.commands.toggleBulletList();
      },
    );

    expect(requests.map((request) => Object.keys(request)[0])).toEqual([
      "deleteParagraphBullets",
      "updateParagraphStyle",
      "insertText",
      "insertText",
      "createParagraphBullets",
      "deleteContentRange",
    ]);
    expect(requests.at(-3)).toEqual({ insertText: { location: { index: 7 }, text: "\n" } });
    expect(requests.at(-2).createParagraphBullets).toEqual({
      range: { startIndex: 7, endIndex: 16 },
      bulletPreset: BULLET,
    });
    expect(requests.at(-1)).toEqual({ deleteContentRange: { range: { startIndex: 7, endIndex: 8 } } });
  });

  it("does not anchor a run that starts at the first level", () => {
    const requests = syncedRequests(
      "<ul><li><p>apple</p></li><li><p>banana</p></li></ul>",
      (editor) => {
        editor.commands.setTextSelection(2);
        editor.commands.toggleOrderedList();
      },
    );

    expect(requests).toEqual([
      { deleteParagraphBullets: { range: { startIndex: 1, endIndex: 14 } } },
      { createParagraphBullets: { range: { startIndex: 1, endIndex: 14 }, bulletPreset: ORDERED } },
    ]);
  });

  it("rebuilds one Google list when the paragraph between two lists is removed", () => {
    const requests = syncedRequests(
      "<ul><li><p>apple</p></li></ul><p></p><ul><li><p>banana</p></li></ul>",
      (editor) => {
        const separatorStart = editor.state.doc.child(0).nodeSize;
        editor.view.dispatch(editor.state.tr.delete(separatorStart, separatorStart + 2));
      },
    );

    expect(requests).toEqual([
      { deleteContentRange: { range: { startIndex: 7, endIndex: 8 } } },
      { deleteParagraphBullets: { range: { startIndex: 1, endIndex: 14 } } },
      { createParagraphBullets: { range: { startIndex: 1, endIndex: 14 }, bulletPreset: BULLET } },
    ]);
  });
});
