import { alignTwoWay } from "./docAlign.js";
import { debugEvent } from "./debug.js";
import { blockToHtml, docToPlainText, isStructuralBlock, isTableBlock } from "./kindredSchema.js";

export const DIFF_EQUAL = 0;
export const DIFF_INSERT = 1;
export const DIFF_DELETE = -1;

/** Project AST ops → plain DIFF parts (shape from aligner; words inside replace). */
export function diffsFromAstOps(ops, wordDiffParts) {
  const parts = [];
  let firstCurrent = true;
  let firstBase = true;

  for (const op of ops) {
    if (op.type === "equal") {
      const text = docToPlainText(op.node);
      if (!text) continue; // Skip empty blocks so no phantom \n\n is added

      if (!firstCurrent) parts.push([DIFF_EQUAL, "\n\n"]);
      firstCurrent = false;
      firstBase = false;
      parts.push([DIFF_EQUAL, text]);
      continue;
    }

    if (op.type === "replace") {
      const oldT = docToPlainText(op.base || op.ours);
      const newT = docToPlainText(op.theirs);
      if (!oldT && !newT) continue;

      if (isStructuralBlock(op.ours || op.theirs || op.base)) {
        if (!firstCurrent && newT) parts.push([DIFF_EQUAL, "\n\n"]);
        if (newT) {
          firstCurrent = false;
          parts.push([DIFF_EQUAL, newT]);
        }
        firstBase = false;
        continue;
      }

      // If new text was emptied, treat it as a delete
      if (oldT && !newT) {
        if (!firstBase) parts.push([DIFF_DELETE, "\n\n"]);
        firstBase = false;
        parts.push([DIFF_DELETE, oldT]);
        continue;
      }

      if (!firstCurrent) parts.push([DIFF_EQUAL, "\n\n"]);
      firstCurrent = false;
      firstBase = false;
      const inner = wordDiffParts(oldT, newT);
      if (inner.length) parts.push(...inner);
      else if (newT) parts.push([DIFF_EQUAL, newT]);
      continue;
    }

    if (op.type === "insert") {
      const text = docToPlainText(op.theirs || op.node);
      if (!text) continue;

      if (!firstCurrent) parts.push([DIFF_INSERT, "\n\n"]);
      firstCurrent = false;

      if (isStructuralBlock(op.theirs || op.node)) {
        parts.push([DIFF_EQUAL, text]);
      } else {
        parts.push([DIFF_INSERT, text]);
      }
      continue;
    }

    if (op.type === "delete") {
      if (isStructuralBlock(op.base || op.ours)) {
        continue;
      }
      if (op.side === "theirs") {
        const text = docToPlainText(op.base || op.ours);
        if (!text) continue;

        if (!firstBase) parts.push([DIFF_DELETE, "\n\n"]);
        firstBase = false;
        parts.push([DIFF_DELETE, text]);
      } else if (op.side === "ours") {
        const text = docToPlainText(op.theirs || op.base);
        if (!text) continue;

        if (!firstCurrent) parts.push([DIFF_INSERT, "\n\n"]);
        firstCurrent = false;
        parts.push([DIFF_INSERT, text]);
      }
    }
  }

  return parts;
}

export function createDiffs({ wordDiffParts, setStatus }) {
  let diffsCacheKey = null;
  let diffsCacheParts = null;

  function diffs(baselineText, current, baseDoc, currentDoc) {
    const key = baselineText + "\0" + current;
    if (diffsCacheKey === key) {
      debugEvent("diff", "cache-hit", { baselineText, current, parts: diffsCacheParts });
      return diffsCacheParts;
    }

    debugEvent("diff", "start", {
      baselineText,
      current,
      hasBaseDoc: Boolean(baseDoc),
      hasCurrentDoc: Boolean(currentDoc),
    });
    if (!baseDoc || !currentDoc) {
      throw new Error(
        "diffs: no cached diff for these texts and no documents to align; compute it with both documents first"
      );
    }
    const ops = alignTwoWay(baseDoc, currentDoc);
    const parts = diffsFromAstOps(ops, wordDiffParts);
    const projectedCurrent = parts
      .filter(([op]) => op !== DIFF_DELETE)
      .map(([, text]) => text)
      .join("")
      .replace(/\u00a0/g, " ");
    const exactCurrent = String(current || "").replace(/\u00a0/g, " ");

    if (projectedCurrent !== exactCurrent) {
      const detail = {
        projectedCurrent,
        current: exactCurrent,
        projectedLength: projectedCurrent.length,
        currentLength: exactCurrent.length,
        delta: exactCurrent.length - projectedCurrent.length,
      };
      debugEvent("diff", "ast-projection-mismatch", detail);
      setStatus("ast doc mismatch; check console", "danger");
      throw new Error(
        `diffs: AST projection ${JSON.stringify(projectedCurrent)} differs from current text ${JSON.stringify(exactCurrent)}`
      );
    }
    debugEvent("diff", "strategy", { type: "ast", opCount: ops.length });
    debugEvent("diff", "result", { partCount: parts.length, parts });
    diffsCacheKey = key;
    diffsCacheParts = parts;
    return parts;
  }

  return diffs;
}

function imageInfo(node) {
  if (node?.type !== "image" || !node.attrs?.src) return null;
  return {
    src: node.attrs.src,
    alt: node.attrs.alt || "",
    title: node.attrs.title || "",
  };
}

function sameImage(a, b) {
  return a?.src === b?.src && a?.alt === b?.alt && a?.title === b?.title;
}

export function imageDiffsFromOps(ops) {
  const added = [];
  const deleted = [];
  for (const op of ops) {
    const base = imageInfo(op.base);
    const current = imageInfo(op.theirs || op.node);
    if (op.type === "insert" && op.side === "theirs" && current) {
      added.push({ ...current, blockIndex: op.theirsIndex });
    } else if (op.type === "delete" && op.side === "theirs" && base) {
      deleted.push(base);
    } else if (op.type === "replace" && !sameImage(base, current)) {
      if (base) deleted.push(base);
      if (current) added.push({ ...current, blockIndex: op.theirsIndex });
    }
  }
  return added.length || deleted.length ? { added, deleted } : null;
}

export function tableDiffsFromOps(ops) {
  const added = [];
  const deleted = [];
  const replacements = [];
  const blocks = [];

  for (const op of ops) {
    if (op.type === "insert" && op.side === "theirs" && isTableBlock(op.theirs || op.node)) {
      const html = blockToHtml(op.theirs || op.node);
      added.push(html);
      blocks.push({ blockIndex: op.theirsIndex, html, oldHtml: null });
    } else if (op.type === "delete" && op.side === "theirs" && isTableBlock(op.base || op.ours)) {
      deleted.push(blockToHtml(op.base || op.ours));
    } else if (op.type === "replace" && (isTableBlock(op.base) || isTableBlock(op.theirs))) {
      const oldHtml = isTableBlock(op.base) ? blockToHtml(op.base) : "";
      const newHtml = isTableBlock(op.theirs) ? blockToHtml(op.theirs) : "";
      if (oldHtml && newHtml) {
        replacements.push({ oldHtml, newHtml });
        added.push(newHtml);
        blocks.push({ blockIndex: op.theirsIndex, html: newHtml, oldHtml });
      } else if (oldHtml) {
        deleted.push(oldHtml);
      } else if (newHtml) {
        added.push(newHtml);
        blocks.push({ blockIndex: op.theirsIndex, html: newHtml, oldHtml: null });
      }
    }
  }

  return added.length || deleted.length || replacements.length
    ? { added, deleted, replacements, blocks }
    : null;
}
