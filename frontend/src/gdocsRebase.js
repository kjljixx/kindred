import { ReplaceStep, Transform } from "@tiptap/pm/transform";
import { CONFIG } from "./config.js";
import { comparableNode } from "./gdocsSync.js";

const NBSP = " ";

const isSpace = (char) => char === " " || char === NBSP;
const sameChar = (a, b) => a === b || (isSpace(a) && isSpace(b));

function blockKey(node) {
  return JSON.stringify(comparableNode(node.toJSON()));
}

function topLevelBlocks(doc) {
  const blocks = [];
  let from = 0;
  doc.forEach((node) => {
    blocks.push({ node, from, to: from + node.nodeSize, key: blockKey(node) });
    from += node.nodeSize;
  });
  return blocks;
}

export function documentsEquivalent(a, b) {
  if (a.childCount !== b.childCount) return false;
  const aBlocks = topLevelBlocks(a);
  const bBlocks = topLevelBlocks(b);
  return aBlocks.every((block, index) => block.key === bBlocks[index].key);
}

function firstTextDifference(a, b) {
  const shared = Math.min(a.length, b.length);
  for (let index = 0; index < shared; index += 1) {
    if (!sameChar(a[index], b[index])) return index;
  }
  return a.length === b.length ? null : shared;
}

function commonTextSuffixLength(a, b) {
  const shared = Math.min(a.length, b.length);
  let length = 0;
  while (length < shared && sameChar(a[a.length - 1 - length], b[b.length - 1 - length])) length += 1;
  return length;
}

/** Fragment.findDiffStart that treats a space and a no-break space as the same character. */
function findDiffStart(a, b, position = 0) {
  for (let index = 0; ; index += 1) {
    if (index === a.childCount || index === b.childCount) return a.childCount === b.childCount ? null : position;
    const childA = a.child(index);
    const childB = b.child(index);
    if (childA === childB) {
      position += childA.nodeSize;
      continue;
    }
    if (!childA.sameMarkup(childB)) return position;
    if (childA.isText) {
      const offset = firstTextDifference(childA.text, childB.text);
      if (offset !== null) return position + offset;
    } else if (childA.content.size || childB.content.size) {
      const inner = findDiffStart(childA.content, childB.content, position + 1);
      if (inner !== null) return inner;
    }
    position += childA.nodeSize;
  }
}

function findDiffEnd(a, b, positionA, positionB) {
  for (let indexA = a.childCount, indexB = b.childCount; ;) {
    if (indexA === 0 || indexB === 0) return indexA === indexB ? null : { a: positionA, b: positionB };
    const childA = a.child(--indexA);
    const childB = b.child(--indexB);
    const size = childA.nodeSize;
    if (childA === childB) {
      positionA -= size;
      positionB -= size;
      continue;
    }
    if (!childA.sameMarkup(childB)) return { a: positionA, b: positionB };
    if (childA.isText) {
      const same = commonTextSuffixLength(childA.text, childB.text);
      if (same !== childA.text.length || same !== childB.text.length) {
        return { a: positionA - same, b: positionB - same };
      }
    } else if (childA.content.size || childB.content.size) {
      const inner = findDiffEnd(childA.content, childB.content, positionA - 1, positionB - 1);
      if (inner) return inner;
    }
    positionA -= size;
    positionB -= size;
  }
}

/** One step turning the old fragment (at oldPosition in the old doc) into the new one (at newPosition in the target doc). */
function fragmentDiffStep(oldFragment, oldPosition, newFragment, newPosition, target) {
  const start = findDiffStart(oldFragment, newFragment);
  if (start === null) return null;
  const end = findDiffEnd(oldFragment, newFragment, oldFragment.size, newFragment.size);
  let { a: endA, b: endB } = end;
  const overlap = start - Math.min(endA, endB);
  if (overlap > 0) {
    endA += overlap;
    endB += overlap;
  }
  return new ReplaceStep(
    oldPosition + start,
    oldPosition + endA,
    target.slice(newPosition + start, newPosition + endB),
  );
}

function matchedBlockPairs(oldKeys, newKeys, maxCells) {
  if (!oldKeys.length || !newKeys.length || oldKeys.length * newKeys.length > maxCells) return [];
  const width = newKeys.length + 1;
  const lengths = new Uint32Array((oldKeys.length + 1) * width);
  for (let i = oldKeys.length - 1; i >= 0; i -= 1) {
    for (let j = newKeys.length - 1; j >= 0; j -= 1) {
      lengths[i * width + j] = oldKeys[i] === newKeys[j]
        ? lengths[(i + 1) * width + j + 1] + 1
        : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
  }
  const pairs = [];
  let i = 0;
  let j = 0;
  while (i < oldKeys.length && j < newKeys.length) {
    if (oldKeys[i] === newKeys[j]) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

function changedBlockGaps(oldBlocks, newBlocks, maxCells) {
  let prefix = 0;
  while (prefix < oldBlocks.length && prefix < newBlocks.length && oldBlocks[prefix].key === newBlocks[prefix].key) prefix += 1;
  let suffix = 0;
  while (
    suffix < oldBlocks.length - prefix
    && suffix < newBlocks.length - prefix
    && oldBlocks.at(-1 - suffix).key === newBlocks.at(-1 - suffix).key
  ) suffix += 1;
  const oldEnd = oldBlocks.length - suffix;
  const newEnd = newBlocks.length - suffix;
  const pairs = matchedBlockPairs(
    oldBlocks.slice(prefix, oldEnd).map(({ key }) => key),
    newBlocks.slice(prefix, newEnd).map(({ key }) => key),
    maxCells,
  ).map(([i, j]) => [i + prefix, j + prefix]);
  const gaps = [];
  let oldStart = prefix;
  let newStart = prefix;
  for (const [i, j] of [...pairs, [oldEnd, newEnd]]) {
    if (i > oldStart || j > newStart) gaps.push({ oldStart, oldEnd: i, newStart, newEnd: j });
    oldStart = i + 1;
    newStart = j + 1;
  }
  return gaps;
}

function blockPosition(blocks, index, doc) {
  return blocks[index]?.from ?? doc.content.size;
}

function gapSteps(gap, oldBlocks, newBlocks, base, target) {
  const oldFrom = blockPosition(oldBlocks, gap.oldStart, base);
  const oldTo = gap.oldEnd > gap.oldStart ? oldBlocks[gap.oldEnd - 1].to : oldFrom;
  const newFrom = blockPosition(newBlocks, gap.newStart, target);
  const newTo = gap.newEnd > gap.newStart ? newBlocks[gap.newEnd - 1].to : newFrom;
  const oldCount = gap.oldEnd - gap.oldStart;
  if (oldCount > 0 && oldCount === gap.newEnd - gap.newStart) {
    return Array.from({ length: oldCount }, (_, offset) => {
      const oldBlock = oldBlocks[gap.oldStart + offset];
      const newBlock = newBlocks[gap.newStart + offset];
      return fragmentDiffStep(base.content.cut(oldBlock.from, oldBlock.to), oldBlock.from, target.content.cut(newBlock.from, newBlock.to), newBlock.from, target);
    }).filter(Boolean);
  }
  const step = fragmentDiffStep(base.content.cut(oldFrom, oldTo), oldFrom, target.content.cut(newFrom, newTo), newFrom, target);
  return step ? [step] : [];
}

/**
 * Steps that turn `base` into `target`, one replace per changed block (or per changed run of blocks).
 * Space and no-break space compare equal, and blocks Google normalizes in the same way as the pull count as unchanged,
 * so the editor keeps its own text where Google only re-encoded it.
 */
export function diffDocumentSteps(base, target, { maxCells = CONFIG.googleDocs.sync.maxRebaseDiffCells } = {}) {
  const oldBlocks = topLevelBlocks(base);
  const newBlocks = topLevelBlocks(target);
  const gaps = changedBlockGaps(oldBlocks, newBlocks, maxCells);
  const steps = gaps.flatMap((gap) => gapSteps(gap, oldBlocks, newBlocks, base, target));
  const transform = new Transform(base);
  try {
    steps.sort((a, b) => b.from - a.from).forEach((step) => transform.step(step));
  } catch (error) {
    return { failure: `diff-step-failed: ${error.message}` };
  }
  if (!documentsEquivalent(transform.doc, target)) return { failure: "diff-does-not-reproduce-target" };
  return { steps: transform.steps, doc: transform.doc, changedBlockRanges: gaps.length };
}

function localHistory(items) {
  const steps = [];
  const inverted = [];
  const owners = [];
  let doc = items[0].before;
  for (const [itemIndex, item] of items.entries()) {
    if (!item.before.eq(doc)) return { failure: `local-history-gap-before-item-${itemIndex}` };
    for (const step of item.transaction.steps) {
      const result = step.apply(doc);
      if (result.failed) return { failure: `local-step-not-replayable: ${result.failed}` };
      inverted.push(step.invert(doc));
      steps.push(step);
      owners.push(itemIndex);
      doc = result.doc;
    }
  }
  return { steps, inverted, owners, doc };
}

function rebaseOnce(history, remoteSteps, droppedItems) {
  const transform = new Transform(history.doc);
  for (let index = history.inverted.length - 1; index >= 0; index -= 1) transform.step(history.inverted[index]);
  remoteSteps.forEach((step) => transform.step(step));
  const remoteDoc = transform.doc;
  const stepCount = history.steps.length;
  const rebased = new Array(stepCount).fill(null);
  const stepCountAfter = new Array(stepCount);
  const failedItems = new Set();
  let mapFrom = stepCount;
  history.steps.forEach((step, index) => {
    const mapped = droppedItems.has(history.owners[index]) ? null : step.map(transform.mapping.slice(mapFrom));
    mapFrom -= 1;
    if (mapped && !transform.maybeStep(mapped).failed) {
      transform.mapping.setMirror(transform.steps.length - 1, mapFrom);
      rebased[index] = mapped;
    } else if (!droppedItems.has(history.owners[index])) {
      failedItems.add(history.owners[index]);
    }
    stepCountAfter[index] = transform.steps.length;
  });
  return { transform, remoteDoc, rebased, stepCountAfter, failedItems };
}

function rebaseDroppingConflicts(history, remoteSteps, itemCount) {
  const droppedItems = new Set();
  for (let attempt = 0; attempt <= itemCount; attempt += 1) {
    const outcome = rebaseOnce(history, remoteSteps, droppedItems);
    if (!outcome.failedItems.size) return { ...outcome, droppedItems };
    outcome.failedItems.forEach((itemIndex) => droppedItems.add(itemIndex));
  }
  return { failure: "rebase-did-not-converge" };
}

function rebasedItemResults(items, history, outcome) {
  let doc = outcome.remoteDoc;
  const lastStepOfItem = items.map((_, itemIndex) => history.owners.lastIndexOf(itemIndex));
  const results = items.map((item, itemIndex) => {
    const before = doc;
    const transaction = new Transform(before);
    history.owners.forEach((owner, stepIndex) => {
      if (owner === itemIndex && outcome.rebased[stepIndex]) transaction.step(outcome.rebased[stepIndex]);
    });
    doc = transaction.doc;
    const lastStep = lastStepOfItem[itemIndex];
    const positionMapping = outcome.transform.mapping.slice(history.steps.length - 1 - lastStep, outcome.stepCountAfter[lastStep]);
    return {
      item,
      dropped: outcome.droppedItems.has(itemIndex),
      before,
      transaction,
      doc,
      mapPosition: (position) => positionMapping.map(position),
    };
  });
  return results.map((result, index) => {
    let last = index;
    while (
      items[last + 1]
      && (!items[last + 1].entry || items[last + 1].entry.expectedDoc === items[index].entry?.expectedDoc)
    ) last += 1;
    return { ...result, expectedDoc: results[last].doc };
  });
}

/**
 * Merges local edits that Google has not seen into a newly pulled document.
 * `items` are the editor transactions since the last state both sides agree on (`items[0].before`);
 * `targetDoc` is the pulled Google document. Edits that cannot be mapped onto it are dropped whole and listed in `dropped`.
 * `transform` applies to the current editor document and yields `finalDoc`.
 */
export function rebaseLocalEditsOntoDocument({ items, targetDoc, maxCells }) {
  const base = items[0].before;
  const diff = diffDocumentSteps(base, targetDoc, { maxCells });
  if (diff.failure) return { status: "fallback", reason: diff.failure };
  if (!diff.steps.length) {
    return { status: "unchanged", remoteSteps: 0, changedBlockRanges: 0, dropped: [] };
  }
  const history = localHistory(items);
  if (history.failure) return { status: "fallback", reason: history.failure };
  let outcome;
  try {
    outcome = rebaseDroppingConflicts(history, diff.steps, items.length);
  } catch (error) {
    return { status: "fallback", reason: `rebase-threw: ${error.message}` };
  }
  if (outcome.failure) return { status: "fallback", reason: outcome.failure };
  const results = rebasedItemResults(items, history, outcome);
  return {
    status: "rebased",
    remoteSteps: diff.steps.length,
    changedBlockRanges: diff.changedBlockRanges,
    transform: outcome.transform,
    finalDoc: outcome.transform.doc,
    results,
    dropped: results.filter(({ dropped }) => dropped).map(({ item }) => item),
  };
}

/**
 * Editor transactions since the last state Google is known to share.
 * Items with an `entry` wait in the push queue; items without one (compatibility repairs) never reach Google
 * but still change the document, so a rebase must replay them.
 */
export function createLocalChangeJournal() {
  let items = [];
  let invalidReason = null;
  return {
    get size() {
      return items.length;
    },
    get invalidReason() {
      return invalidReason;
    },
    items: () => items.slice(),
    record(item) {
      if (!item.entry && !items.length) return false;
      items.push(item);
      return true;
    },
    invalidate(reason) {
      invalidReason ??= reason;
    },
    settle(settledEntries) {
      const settled = new Set(settledEntries);
      const lastSettled = items.findLastIndex(({ entry }) => settled.has(entry));
      if (lastSettled < 0) return;
      items = items.slice(lastSettled + 1);
      while (items.length && !items[0].entry) items.shift();
    },
    replace(nextItems) {
      items = nextItems.slice();
    },
    reset() {
      items = [];
      invalidReason = null;
    },
  };
}

function withMappedTextInsertions(rebased, original, mapPosition) {
  rebased.getMeta = (key) => {
    const value = original.getMeta?.(key);
    if (key !== "googleDocsTextInsertions" || !value) return value;
    return value.map(({ position, text }) => ({ position: mapPosition(position), text }));
  };
  return rebased;
}

function dispatchRebase(editor, transform) {
  const transaction = editor.state.tr;
  transform.steps.forEach((step, index) => {
    transaction.step(step);
    const mirror = transform.mapping.getMirror(index);
    if (mirror !== undefined && mirror < index) transaction.mapping.setMirror(index, mirror);
  });
  transaction.setMeta("skipGoogleDocsSync", "rebase");
  transaction.setMeta("addToHistory", false);
  transaction.setMeta("preventUpdate", true);
  editor.view.dispatch(transaction);
}

function rebasedEntry(result) {
  const { entry } = result.item;
  const transaction = withMappedTextInsertions(result.transaction, result.item.transaction, result.mapPosition);
  return {
    ...entry,
    transaction,
    before: result.before,
    expectedDoc: result.expectedDoc,
    detail: { ...entry.detail, rebased: true },
  };
}

function journalMatchesQueue(items, queueEntries, editorDoc) {
  const journalEntries = items.filter(({ entry }) => entry).map(({ entry }) => entry);
  return journalEntries.length === queueEntries.length
    && journalEntries.every((entry, index) => entry === queueEntries[index])
    && items.at(-1).transaction.doc.eq(editorDoc);
}

/**
 * Brings a pulled Google document into the editor without losing edits that wait in the push queue.
 * Returns `rebased` (queue, journal and editor now hold the merged document; `dropped` lists the entries that conflicted),
 * `unchanged` (the pull changes nothing the editor shows), `nothing-pending`, or `fallback`
 * (nothing was touched; the caller replaces the editor document and discards the pending edits).
 */
export function mergePendingEditsIntoPull({
  editor,
  journal,
  queue,
  targetDoc,
  config = CONFIG.googleDocs.sync,
  report = () => {},
}) {
  const entries = queue.entries();
  if (!entries.length) return { status: "nothing-pending" };
  const fallback = (reason) => {
    report("rebase-fallback", { reason, pendingEdits: entries.length });
    return { status: "fallback", reason, discarded: entries };
  };
  if (!config.rebasePendingEdits) return fallback("rebase-disabled");
  if (journal.invalidReason) return fallback(`document-changed-outside-sync: ${journal.invalidReason}`);
  if (queue.hasPartialJob) return fallback("push-partially-sent");
  const items = journal.items();
  if (!items.length || !journalMatchesQueue(items, entries, editor.state.doc)) return fallback("local-change-journal-out-of-sync");

  const startedAt = performance.now();
  const result = rebaseLocalEditsOntoDocument({ items, targetDoc, maxCells: config.maxRebaseDiffCells });
  if (result.status === "fallback") return fallback(result.reason);
  const summary = {
    pendingEdits: entries.length,
    remoteSteps: result.remoteSteps,
    changedBlockRanges: result.changedBlockRanges,
    droppedEdits: result.dropped.filter(({ entry }) => entry).length,
    elapsedMs: Math.round(performance.now() - startedAt),
  };
  if (result.status === "unchanged") {
    report("rebase-unchanged", summary);
    return { status: "unchanged", summary };
  }

  const keptResults = result.results.filter(({ dropped }) => !dropped);
  const nextItems = keptResults.map((itemResult) => ({
    transaction: itemResult.transaction,
    before: itemResult.before,
    entry: itemResult.item.entry ? rebasedEntry(itemResult) : null,
  }));
  if (!queue.replaceEntries(nextItems.filter(({ entry }) => entry).map(({ entry }) => entry))) {
    return fallback("queue-refused-rebased-entries");
  }
  journal.replace(nextItems);
  dispatchRebase(editor, result.transform);
  const droppedEntries = result.dropped.map(({ entry }) => entry).filter(Boolean);
  report("rebased", { ...summary, droppedTransactions: droppedEntries.map(({ detail }) => detail?.transactionId) });
  return { status: "rebased", dropped: droppedEntries, summary };
}
