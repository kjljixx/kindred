import { TextSelection } from "@tiptap/pm/state";
import { debugEvent } from "./debug.js";

/**
 * Google Docs cannot delete across a table boundary: cells keep their structure and a table
 * cannot merge with the paragraph next to it. Returns the text ranges (ascending) that a
 * deletion of [from, to] may remove instead, or null when the range crosses no table boundary.
 */
export function textOnlyDeletionRanges(doc, from, to) {
  let crossesTableBoundary = false;
  doc.nodesBetween(from, to, (node, position) => {
    if (node.type.name !== "table") return true;
    const containsRange = from <= position && to >= position + node.nodeSize;
    if (!containsRange) crossesTableBoundary = true;
    return false;
  });
  if (!crossesTableBoundary) return null;

  const ranges = [];
  doc.nodesBetween(from, to, (node, position) => {
    if (!node.isTextblock) return true;
    const rangeStart = Math.max(from, position + 1);
    const rangeEnd = Math.min(to, position + node.nodeSize - 1);
    if (rangeStart < rangeEnd) ranges.push({ from: rangeStart, to: rangeEnd });
    return false;
  });
  return ranges;
}

function insertsContent(transaction) {
  return transaction.steps.some((step) => {
    const content = step.slice?.content;
    if (!content) return true;
    let inserted = false;
    content.descendants((node) => {
      if (node.isInline) inserted = true;
      return !inserted;
    });
    return inserted;
  });
}

function coversSelection(transaction, selection) {
  const [firstStep] = transaction.steps;
  return firstStep?.from <= selection.from && firstStep?.to >= selection.to;
}

/**
 * Replaces a pure deletion of a text selection that crosses a table boundary with deletions of
 * the selected text inside each paragraph and cell. Returns null when the transaction needs no rewrite.
 */
export function textOnlyTableBoundaryDeletion(state, transaction) {
  const { selection } = state;
  if (!transaction.docChanged || transaction.before !== state.doc) return null;
  if (!(selection instanceof TextSelection) || selection.empty) return null;
  if (insertsContent(transaction) || !coversSelection(transaction, selection)) return null;
  const ranges = textOnlyDeletionRanges(state.doc, selection.from, selection.to);
  if (!ranges) return null;

  const rewritten = state.tr;
  for (const range of [...ranges].reverse()) rewritten.delete(range.from, range.to);
  const cursor = rewritten.mapping.map(selection.from, -1);
  rewritten.setSelection(TextSelection.near(rewritten.doc.resolve(cursor), -1));
  const uiEvent = transaction.getMeta("uiEvent");
  if (uiEvent) rewritten.setMeta("uiEvent", uiEvent);
  if (transaction.scrolledIntoView) rewritten.scrollIntoView();
  debugEvent("editor", "text-only-table-boundary-delete", {
    from: selection.from,
    to: selection.to,
    deletedRanges: ranges.length,
    deletedCharacters: ranges.reduce((total, range) => total + range.to - range.from, 0),
  });
  return rewritten;
}
