import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createLocalChangeJournal,
  diffDocumentSteps,
  mergePendingEditsIntoPull,
  rebaseLocalEditsOntoDocument,
} from "../src/gdocsRebase.js";
import { createGoogleDocsPushQueue } from "../src/gdocsSyncQueue.js";
import {
  editorDocumentTextDigest,
  googleDocsTransactionsFromEditorEvent,
  googleDocumentTextDigest,
  transactionsToGoogleDocsPushPlan,
} from "../src/gdocsSync.js";
import { createKindredEditor, htmlToEditorDoc } from "../src/tiptapEditor.js";

const SYNC_CONFIG = { rebasePendingEdits: true, maxRebaseDiffCells: 250000 };
const cleanups = [];

afterEach(() => {
  while (cleanups.length) cleanups.pop()();
  vi.restoreAllMocks();
});

function paragraphs(...texts) {
  return texts.map((text) => `<p>${text}</p>`).join("");
}

function blockTexts(doc) {
  const texts = [];
  doc.forEach((node) => texts.push(node.textContent));
  return texts;
}

/** An editor wired like app.js: every document-changing transaction is queued and journaled. */
function createSyncedEditor(html) {
  const element = document.createElement("div");
  document.body.append(element);
  const queue = createGoogleDocsPushQueue({ config: SYNC_CONFIG });
  const journal = createLocalChangeJournal();
  let ready = false;
  let transactionId = 0;
  const editor = createKindredEditor({
    element,
    content: html,
    onTransaction: (event) => {
      if (!ready) return;
      for (const { transaction, before, expectedDoc } of googleDocsTransactionsFromEditorEvent(event)) {
        if (!transaction.docChanged || transaction.getMeta("skipGoogleDocsSync")) continue;
        transactionId += 1;
        const entry = { transaction, before, expectedDoc, detail: { transactionId } };
        queue.push(entry);
        journal.record({ transaction, before, entry });
      }
    },
  });
  ready = true;
  cleanups.push(() => {
    editor.destroy();
    element.remove();
  });
  const typeAtEndOf = (blockIndex, text) => {
    let end = 0;
    editor.state.doc.forEach((node, offset, index) => {
      if (index === blockIndex) end = offset + node.nodeSize - 1;
    });
    editor.chain().setTextSelection(end).insertContent(text).run();
  };
  const merge = (pulledHtml, config = SYNC_CONFIG) => mergePendingEditsIntoPull({
    editor,
    journal,
    queue,
    targetDoc: htmlToEditorDoc(editor, pulledHtml),
    config,
  });
  return { editor, queue, journal, typeAtEndOf, merge };
}

describe("diffDocumentSteps", () => {
  it("produces one step for a remote insertion inside a block and reproduces the target", () => {
    const { editor } = createSyncedEditor(paragraphs("Apple", "Berry", "Cherry"));
    const target = htmlToEditorDoc(editor, paragraphs("XX Apple", "Berry", "Cherry"));

    const diff = diffDocumentSteps(editor.state.doc, target);

    expect(diff.steps).toHaveLength(1);
    expect(blockTexts(diff.doc)).toEqual(["XX Apple", "Berry", "Cherry"]);
    expect(diff.changedBlockRanges).toBe(1);
  });

  it("finds a remote paragraph split and an inserted paragraph", () => {
    const { editor } = createSyncedEditor(paragraphs("Apple Pie", "Berry"));
    const split = diffDocumentSteps(editor.state.doc, htmlToEditorDoc(editor, paragraphs("Apple", "Pie", "Berry")));
    const inserted = diffDocumentSteps(editor.state.doc, htmlToEditorDoc(editor, paragraphs("Apple Pie", "New", "Berry")));

    expect(blockTexts(split.doc)).toEqual(["Apple", "Pie", "Berry"]);
    expect(blockTexts(inserted.doc)).toEqual(["Apple Pie", "New", "Berry"]);
    expect(inserted.steps).toHaveLength(1);
  });

  it("treats a trailing no-break space as the editor's trailing space", () => {
    const { editor, typeAtEndOf } = createSyncedEditor(paragraphs("Apple", "Cherry k0"));
    typeAtEndOf(1, " ");
    const target = htmlToEditorDoc(editor, paragraphs("Apple R", "Cherry k0&nbsp;"));

    const diff = diffDocumentSteps(editor.state.doc, target);

    expect(diff.steps).toHaveLength(1);
    expect(diff.doc.lastChild.textContent).toBe("Cherry k0 ");
  });

  it("reports no steps when the documents only differ in whitespace encoding", () => {
    const { editor, typeAtEndOf } = createSyncedEditor(paragraphs("Apple", "Berry"));
    typeAtEndOf(0, " ");
    const diff = diffDocumentSteps(editor.state.doc, htmlToEditorDoc(editor, paragraphs("Apple&nbsp;", "Berry")));
    expect(diff.steps).toHaveLength(0);
  });

  it("replaces one run of blocks when the block alignment table would be too large", () => {
    const { editor } = createSyncedEditor(paragraphs("a", "b", "c", "d"));
    const target = htmlToEditorDoc(editor, paragraphs("a", "B", "x", "c", "D"));

    const coarse = diffDocumentSteps(editor.state.doc, target, { maxCells: 1 });
    const aligned = diffDocumentSteps(editor.state.doc, target);

    expect(coarse.steps).toHaveLength(1);
    expect(aligned.steps).toHaveLength(2);
    expect(blockTexts(coarse.doc)).toEqual(["a", "B", "x", "c", "D"]);
  });
});

describe("rebaseLocalEditsOntoDocument", () => {
  it("keeps typing at the end of another block (S3)", () => {
    const { editor, journal, typeAtEndOf } = createSyncedEditor(paragraphs("Apple", "Berry", "Cherry"));
    typeAtEndOf(2, " B");
    const items = journal.items();
    const targetDoc = htmlToEditorDoc(editor, paragraphs("XXXXXXXXXXXXXX Apple", "Berry", "Cherry"));

    const result = rebaseLocalEditsOntoDocument({ items, targetDoc });

    expect(result.status).toBe("rebased");
    expect(blockTexts(result.finalDoc)).toEqual(["XXXXXXXXXXXXXX Apple", "Berry", "Cherry B"]);
    expect(blockTexts(result.results[0].before)).toEqual(["XXXXXXXXXXXXXX Apple", "Berry", "Cherry"]);
    expect(result.dropped).toEqual([]);
  });

  it("rebases a chain of typed characters and maps each transaction onto the previous rebased document", () => {
    const { editor, journal, typeAtEndOf } = createSyncedEditor(paragraphs("Apple", "Berry", "Cherry"));
    ["k0", "k1", "k2"].forEach((text) => typeAtEndOf(2, text));
    const targetDoc = htmlToEditorDoc(editor, paragraphs("Apple R3", "Berry", "Cherry"));

    const result = rebaseLocalEditsOntoDocument({ items: journal.items(), targetDoc });

    expect(blockTexts(result.finalDoc)).toEqual(["Apple R3", "Berry", "Cherry" + "k0k1k2"]);
    result.results.forEach((itemResult, index) => {
      if (index > 0) expect(itemResult.before.eq(result.results[index - 1].doc)).toBe(true);
    });
    expect(result.results.at(-1).doc.eq(result.finalDoc)).toBe(true);
  });

  it("keeps the editor's trailing space where Google re-encoded it (S4)", () => {
    const { editor, journal, typeAtEndOf } = createSyncedEditor(paragraphs("Apple", "Cherry"));
    typeAtEndOf(1, "k0 ");
    const settled = journal.items()[0].entry;
    journal.settle([settled]);
    typeAtEndOf(1, "k1 ");
    const targetDoc = htmlToEditorDoc(editor, paragraphs("Apple R3", "Cherryk0&nbsp;"));
    const items = journal.items();

    const result = rebaseLocalEditsOntoDocument({ items, targetDoc });

    expect(result.status).toBe("rebased");
    expect(result.dropped).toEqual([]);
    expect(blockTexts(result.finalDoc)).toEqual(["Apple R3", "Cherryk0 k1 "]);
  });

  it("puts two insertions at the same position in a stable order without dropping either", () => {
    const { editor, journal, typeAtEndOf } = createSyncedEditor(paragraphs("Apple"));
    typeAtEndOf(0, " local");
    const targetDoc = htmlToEditorDoc(editor, paragraphs("Apple remote"));

    const result = rebaseLocalEditsOntoDocument({ items: journal.items(), targetDoc });

    expect(result.dropped).toEqual([]);
    expect(blockTexts(result.finalDoc)).toEqual(["Apple remote local"]);
  });

  it("drops a local edit that sits inside text the remote edit replaced, and keeps the others", () => {
    const { editor, journal, typeAtEndOf } = createSyncedEditor(paragraphs("Apple", "alpha beta gamma", "Cherry"));
    editor.chain().setTextSelection(1 + 5 + 2 + 6 + 3).insertContent("ZZ").run();
    typeAtEndOf(2, " B");
    const targetDoc = htmlToEditorDoc(editor, paragraphs("Apple", "alpha DELTA gamma", "Cherry"));

    const result = rebaseLocalEditsOntoDocument({ items: journal.items(), targetDoc });

    expect(result.status).toBe("rebased");
    expect(result.dropped).toHaveLength(1);
    expect(result.dropped[0].entry.detail.transactionId).toBe(1);
    expect(blockTexts(result.finalDoc)).toEqual(["Apple", "alpha DELTA gamma", "Cherry B"]);
  });

  it("falls back when the local history does not chain", () => {
    const { editor, journal, typeAtEndOf } = createSyncedEditor(paragraphs("Apple", "Berry"));
    typeAtEndOf(0, "1");
    typeAtEndOf(1, "2");
    const [first, second] = journal.items();
    const gapped = [first, { ...second, before: htmlToEditorDoc(editor, paragraphs("elsewhere")) }];

    const result = rebaseLocalEditsOntoDocument({ items: gapped, targetDoc: htmlToEditorDoc(editor, paragraphs("Apple!", "Berry")) });

    expect(result.status).toBe("fallback");
    expect(result.reason).toContain("local-history-gap");
  });

  it("leaves everything alone when the pull changes nothing the editor shows", () => {
    const { editor, journal, typeAtEndOf } = createSyncedEditor(paragraphs("Apple", "Berry"));
    typeAtEndOf(1, "!");
    const result = rebaseLocalEditsOntoDocument({
      items: journal.items(),
      targetDoc: htmlToEditorDoc(editor, paragraphs("Apple", "Berry")),
    });
    expect(result).toMatchObject({ status: "unchanged", remoteSteps: 0 });
  });
});

describe("mergePendingEditsIntoPull", () => {
  it("merges the pull into the editor, rewrites the queue for the new base and keeps the cursor after the typed text", () => {
    const { editor, queue, journal, typeAtEndOf, merge } = createSyncedEditor(paragraphs("Apple", "Berry", "Cherry"));
    typeAtEndOf(2, " B");
    const cursor = editor.state.selection.head;

    const outcome = merge(paragraphs("XXXXXXXXXXXXXX Apple", "Berry", "Cherry"));

    expect(outcome.status).toBe("rebased");
    expect(outcome.dropped).toEqual([]);
    expect(blockTexts(editor.state.doc)).toEqual(["XXXXXXXXXXXXXX Apple", "Berry", "Cherry B"]);
    expect(editor.state.selection.head).toBe(cursor + "XXXXXXXXXXXXXX ".length);
    const [entry] = queue.entries();
    expect(entry.detail.rebased).toBe(true);
    expect(blockTexts(entry.before)).toEqual(["XXXXXXXXXXXXXX Apple", "Berry", "Cherry"]);
    expect(entry.expectedDoc.eq(editor.state.doc)).toBe(true);
    expect(journal.items()).toHaveLength(1);
  });

  it("generates the Google request for the rebased edit at the shifted index", () => {
    const { queue, typeAtEndOf, merge } = createSyncedEditor(paragraphs("Apple", "Berry", "Cherry"));
    typeAtEndOf(2, " B");
    const before = transactionsToGoogleDocsPushPlan(queue.entries()).phases[0].requests;
    merge(paragraphs("XXXXXXXXXXXXXX Apple", "Berry", "Cherry"));
    const after = transactionsToGoogleDocsPushPlan(queue.entries()).phases[0].requests;

    const indexOf = (requests) => requests.find((request) => request.insertText).insertText.location.index;
    expect(indexOf(after) - indexOf(before)).toBe("XXXXXXXXXXXXXX ".length);
  });

  it("drops conflicting edits, reports them and keeps the rest queued", () => {
    const { editor, queue, typeAtEndOf, merge } = createSyncedEditor(paragraphs("Apple", "alpha beta gamma", "Cherry"));
    editor.chain().setTextSelection(1 + 5 + 2 + 6 + 3).insertContent("ZZ").run();
    typeAtEndOf(2, " B");

    const outcome = merge(paragraphs("Apple", "alpha DELTA gamma", "Cherry"));

    expect(outcome.status).toBe("rebased");
    expect(outcome.dropped.map(({ detail }) => detail.transactionId)).toEqual([1]);
    expect(blockTexts(editor.state.doc)).toEqual(["Apple", "alpha DELTA gamma", "Cherry B"]);
    expect(queue.entries().map(({ detail }) => detail.transactionId)).toEqual([2]);
  });

  it("applies a pull that arrives while a different edit is typed: later typing continues on the merged document", () => {
    const { editor, queue, typeAtEndOf, merge } = createSyncedEditor(paragraphs("Apple", "Berry"));
    typeAtEndOf(0, " TYPED");
    merge(paragraphs("Apple", "Berry REMOTE"));
    typeAtEndOf(1, "!");

    expect(blockTexts(editor.state.doc)).toEqual(["Apple TYPED", "Berry REMOTE!"]);
    const entries = queue.entries();
    expect(entries).toHaveLength(2);
    expect(entries[1].before.eq(entries[0].expectedDoc)).toBe(true);
  });

  it("does nothing when nothing is pending", () => {
    const { merge } = createSyncedEditor(paragraphs("Apple"));
    expect(merge(paragraphs("Other"))).toEqual({ status: "nothing-pending" });
  });

  it("falls back without touching the editor or queue when the config disables rebasing", () => {
    const { editor, queue, typeAtEndOf, merge } = createSyncedEditor(paragraphs("Apple"));
    typeAtEndOf(0, "!");

    const outcome = merge(paragraphs("Remote"), { ...SYNC_CONFIG, rebasePendingEdits: false });

    expect(outcome).toMatchObject({ status: "fallback", reason: "rebase-disabled" });
    expect(outcome.discarded).toHaveLength(1);
    expect(blockTexts(editor.state.doc)).toEqual(["Apple!"]);
    expect(queue.size).toBe(1);
  });

  it("falls back when a document change was not journaled", () => {
    const { queue, journal, typeAtEndOf, merge } = createSyncedEditor(paragraphs("Apple"));
    typeAtEndOf(0, "!");
    journal.invalidate("suppressed-editor-update");

    const outcome = merge(paragraphs("Remote"));

    expect(outcome.status).toBe("fallback");
    expect(outcome.reason).toContain("suppressed-editor-update");
    expect(queue.size).toBe(1);
  });

  it("falls back when the journal and the queue disagree", () => {
    const { queue, journal, typeAtEndOf, merge } = createSyncedEditor(paragraphs("Apple"));
    typeAtEndOf(0, "!");
    journal.reset();
    expect(merge(paragraphs("Remote"))).toMatchObject({ status: "fallback", reason: "local-change-journal-out-of-sync" });
    expect(queue.size).toBe(1);
  });

  it("falls back when part of the current push already reached Google", () => {
    const { queue, typeAtEndOf, merge } = createSyncedEditor(paragraphs("Apple"));
    typeAtEndOf(0, "!");
    Object.defineProperty(queue, "hasPartialJob", { get: () => true });
    expect(merge(paragraphs("Remote"))).toMatchObject({ status: "fallback", reason: "push-partially-sent" });
  });

  it("reports the rebase summary", () => {
    const { editor, queue, journal, typeAtEndOf } = createSyncedEditor(paragraphs("Apple", "Berry"));
    typeAtEndOf(1, "!");
    const report = vi.fn();

    mergePendingEditsIntoPull({
      editor,
      journal,
      queue,
      targetDoc: htmlToEditorDoc(editor, paragraphs("Apple R", "Berry")),
      config: SYNC_CONFIG,
      report,
    });

    expect(report).toHaveBeenCalledWith("rebased", expect.objectContaining({
      pendingEdits: 1,
      remoteSteps: 1,
      droppedEdits: 0,
      droppedTransactions: [],
    }));
  });
});

describe("local change journal", () => {
  const entry = (id) => ({ id });
  const item = (id, withEntry = true) => ({ transaction: {}, before: {}, entry: withEntry ? entry(id) : null });

  it("ignores repairs that arrive while nothing is pending", () => {
    const journal = createLocalChangeJournal();
    expect(journal.record(item(1, false))).toBe(false);
    expect(journal.size).toBe(0);
  });

  it("keeps repairs between pending edits and removes settled edits with the repairs that follow them", () => {
    const journal = createLocalChangeJournal();
    const items = [item(1), item(2, false), item(3), item(4, false)];
    items.forEach((next) => journal.record(next));

    journal.settle([items[0].entry]);
    expect(journal.items()).toEqual([items[2], items[3]]);

    journal.settle([items[2].entry]);
    expect(journal.size).toBe(0);
  });

  it("remembers the first reason the document changed outside the journal until reset", () => {
    const journal = createLocalChangeJournal();
    journal.invalidate("converting");
    journal.invalidate("suppressed-editor-update");
    expect(journal.invalidReason).toBe("converting");
    journal.reset();
    expect(journal.invalidReason).toBeNull();
  });
});

describe("text digests that detect remote edits landed before a push", () => {
  const run = (content) => ({ textRun: { content } });
  const paragraph = (content) => ({ paragraph: { elements: [run(content)] } });

  it("matches a Google document and the editor document with the same text, ignoring whitespace and structure", () => {
    const googleDocument = { body: { content: [
      paragraph("Apple\n"),
      { table: { tableRows: [{ tableCells: [{ content: [paragraph("c11\n")] }, { content: [paragraph("c12\n")] }] }] } },
      paragraph("Cherry B\n"),
    ] } };
    const { editor } = createSyncedEditor(
      `${paragraphs("Apple")}<table><tbody><tr><td><p>c11</p></td><td><p>c12</p></td></tr></tbody></table>${paragraphs("Cherry&nbsp;B")}`,
    );

    expect(googleDocumentTextDigest(googleDocument)).toBe("Applec11c12CherryB");
    expect(editorDocumentTextDigest(editor.state.doc)).toBe(googleDocumentTextDigest(googleDocument));
  });

  it("differs when Google holds text the editor does not", () => {
    const { editor } = createSyncedEditor(paragraphs("Apple", "Berry"));
    const googleDocument = { body: { content: [paragraph("XXXXXXXXXXXXXX Apple\n"), paragraph("Berry\n")] } };
    expect(editorDocumentTextDigest(editor.state.doc)).not.toBe(googleDocumentTextDigest(googleDocument));
  });

  it("returns an empty digest for a document without a body", () => {
    expect(googleDocumentTextDigest({})).toBe("");
  });
});
