import { Extension } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import { overlayKey } from "./editorKeys.js";
import { calculateTrailingEquals } from "./mathCompute.js";
import { classifyMathWithJev } from "./jevMathDetector.js";
import { placeCaretAtSourceEnd, selectCalculatedSuffix } from "./mathLiveNodeView.js";
import { classifyMath, mathFunctions } from "./mathTextDetector.js";

const mathTextKey = new PluginKey("kindredMathText");
const MATH_BLOCK_TYPES = new Set(["paragraph"]);

function getOverlayState(state) {
  const fromKey = overlayKey.getState(state);
  if (fromKey) return fromKey;
  for (const key of Object.getOwnPropertyNames(state)) {
    if (key.startsWith("kindredOverlay")) return state[key];
  }
  return null;
}

function isDiffOverlayActive(state) {
  const overlay = getOverlayState(state);
  return !!(overlay?.showDiffs && !overlay.conflicts);
}

function collectLinearText(node, blockPos, doc) {
  const segments = [];
  let linearText = "";

  node.descendants((child, pos) => {
    if (child.type.name === "hardBreak") {
      linearText += " ";
      return;
    }
    if (child.type.name === "mathLive") {
      const start = linearText.length;
      linearText += child.attrs.asciiMath;
      segments.push({
        start,
        end: linearText.length,
        pmStart: blockPos + 1 + pos,
        pmEnd: blockPos + 1 + pos + child.nodeSize,
        mathNode: child,
      });
      return false;
    }
    if (!child.isText) return;
    const start = linearText.length;
    linearText += child.text;
    segments.push({
      start,
      end: linearText.length,
      pmStart: blockPos + 1 + pos,
      pmEnd: blockPos + 1 + pos + child.nodeSize,
      mathNode: null,
    });
  });

  const $blockPos = doc.resolve(blockPos);
  if ($blockPos.parent.maybeChild($blockPos.index() + 1)) linearText += " ";

  return { linearText, segments };
}

function pmPosForOffset(segments, offset) {
  for (const segment of segments) {
    if (offset === segment.start) return segment.pmStart;
    if (offset === segment.end) return segment.pmEnd;
    if (!segment.mathNode && offset > segment.start && offset < segment.end) {
      return segment.pmStart + offset - segment.start;
    }
  }
  return null;
}

function rangesRequiringMathNode(linearText, segments, editingMathNodePos = null) {
  return classifyMath(linearText).candidates.filter((range) => {
    const includedMathNodes = segments.filter((segment) => (
      segment.mathNode &&
      segment.start >= range.start &&
      segment.end <= range.end
    ));
    const isUnchangedMathNode =
      includedMathNodes.length === 1 &&
      range.start === includedMathNodes[0].start &&
      range.end === includedMathNodes[0].end;
    const editsActiveMathNode = includedMathNodes.some(
      (segment) => segment.pmStart === editingMathNodePos,
    );
    return !isUnchangedMathNode && !editsActiveMathNode;
  });
}

export function changedRangesInFinalDoc(transactions) {
  const ranges = [];
  transactions.forEach((transaction, transactionIndex) => {
    transaction.mapping.maps.forEach((stepMap, stepIndex) => {
      stepMap.forEach((_oldStart, _oldEnd, newStart, newEnd) => {
        let from = newStart;
        let to = newEnd;
        for (let i = stepIndex + 1; i < transaction.mapping.maps.length; i += 1) {
          from = transaction.mapping.maps[i].map(from, -1);
          to = transaction.mapping.maps[i].map(to, 1);
        }
        for (let i = transactionIndex + 1; i < transactions.length; i += 1) {
          from = transactions[i].mapping.map(from, -1);
          to = transactions[i].mapping.map(to, 1);
        }
        ranges.push({ from: Math.min(from, to), to: Math.max(from, to) });
      });
    });
  });
  return ranges;
}

function blockTouchesRanges(pos, node, ranges) {
  if (!ranges) return true;
  const end = pos + node.nodeSize;
  return ranges.some((range) => pos <= range.to && end >= range.from);
}

const TRAILING_OPERATOR = /[=+\-*<>]\s*$/u;
const BRACKET_DEPTH_DELTA = { "(": 1, "[": 1, "{": 1, ")": -1, "]": -1, "}": -1 };
const BIG_OPERATOR = /(?:^|[^\p{L}])(?:int|sum|prod|lim)(?![\p{L}])/gu;
const DANGLING_FUNCTIONS = new Set([...mathFunctions, "prod"].filter((name) => name !== "sqrt"));

function skipLimitAtom(source, index) {
  if (!"([{".includes(source[index])) return index + (source.slice(index).match(/^[^\s^_]+/u)?.[0].length ?? 0);
  let depth = 0;
  for (let i = index; i < source.length; i += 1) {
    depth += BRACKET_DEPTH_DELTA[source[i]] ?? 0;
    if (depth === 0) return i + 1;
  }
  return -1;
}

function endsWithBodylessBigOperator(source) {
  const lastMatch = [...source.matchAll(BIG_OPERATOR)].at(-1);
  if (!lastMatch) return false;
  let index = lastMatch.index + lastMatch[0].length;
  for (const marker of ["_", "^"]) {
    while (/\s/u.test(source[index] ?? "")) index += 1;
    if (source[index] === marker) index = skipLimitAtom(source, index + 1);
    if (index < 0) return false;
  }
  return source.slice(index).trim() === "";
}

/**
 * True when the next typed character belongs at the very end of the rendered formula.
 * Trailing ^ _ / sqrt and open brackets are excluded: the field drops or restructures the empty slot,
 * so the end of the field is not where the missing operand goes.
 */
export function continuesAtFormulaEnd(asciiMath) {
  const source = String(asciiMath || "").trim();
  if (!source) return false;
  if (TRAILING_OPERATOR.test(source)) return true;
  if (DANGLING_FUNCTIONS.has(source.match(/(?:^|[^\p{L}])(\p{L}+)$/u)?.[1])) return true;
  return endsWithBodylessBigOperator(source);
}

function caretFollowsRange(state, range) {
  const { selection } = state;
  if (!selection.empty || !selection.$head.sameParent(state.doc.resolve(range.to))) return false;
  return selection.head >= range.to && state.doc.textBetween(range.to, selection.head).trim() === "";
}

export function mathNodeTransaction(
  state,
  editingMathNodePos = null,
  calculateAfterEquals = false,
  changedRanges = null,
  acceptRange = null,
  focusWhenUnfinished = false,
) {
  if (isDiffOverlayActive(state)) return null;
  const replacements = [];

  state.doc.descendants((node, pos) => {
    if (!MATH_BLOCK_TYPES.has(node.type.name) || !blockTouchesRanges(pos, node, changedRanges)) {
      return;
    }
    const { linearText, segments } = collectLinearText(node, pos, state.doc);
    for (const range of rangesRequiringMathNode(
      linearText,
      segments,
      editingMathNodePos,
    )) {
      if (acceptRange && !acceptRange(linearText, range, pos)) continue;
      const from = pmPosForOffset(segments, range.start);
      const to = pmPosForOffset(segments, range.end);
      if (from == null || to == null || from >= to) continue;
      const asciiMath = linearText.slice(range.start, range.end);
      replacements.push({ from, to, asciiMath });
    }
  });

  if (!replacements.length) return null;
  let tr = state.tr;
  let focusTarget = null;
  for (const replacement of replacements.reverse()) {
    const marks = tr.doc.resolve(replacement.from).marks();
    const calculatedResult = calculateAfterEquals
      ? calculateTrailingEquals(replacement.asciiMath)
      : null;
    if (calculatedResult != null) {
      tr.setMeta("selectCalculatedSuffix", {
        pos: replacement.from,
        expression: replacement.asciiMath,
        calculation: calculatedResult,
      });
    }
    const mathNode = tr.doc.type.schema.nodes.mathLive.create(
      { asciiMath: replacement.asciiMath + (calculatedResult ?? "") },
      null,
      marks,
    );
    const stepsBefore = tr.steps.length;
    tr = tr.replaceWith(replacement.from, replacement.to, mathNode);
    if (
      focusWhenUnfinished
      && calculatedResult == null
      && caretFollowsRange(state, replacement)
      && continuesAtFormulaEnd(replacement.asciiMath)
    ) {
      console.info(`Math caret moved into unfinished formula "${replacement.asciiMath.slice(-40)}"`);
      focusTarget = { stepsBefore, from: replacement.from, asciiMath: replacement.asciiMath };
    }
  }
  if (focusTarget) {
    tr.setMeta("focusMathNodeEnd", {
      pos: tr.mapping.slice(focusTarget.stepsBefore).map(focusTarget.from, -1),
      asciiMath: focusTarget.asciiMath,
    });
  }
  tr.setMeta("mathNodeConversion", true);
  return tr;
}

export function normalizeMathNodes(editor) {
  if (!editor?.state) return;
  const definiteRangeKeys = new Set();
  const candidates = [];

  editor.state.doc.descendants((node, pos) => {
    if (!MATH_BLOCK_TYPES.has(node.type.name)) return;
    const { linearText, segments } = collectLinearText(node, pos, editor.state.doc);
    const ranges = rangesRequiringMathNode(linearText, segments);
    const potentialRanges = ranges.filter(
      (range) => range.confidence === "potential",
    );
    for (const range of ranges) {
      if (range.confidence === "definite") {
        definiteRangeKeys.add(`${linearText}:${range.start}:${range.end}`);
      }
    }
    if (potentialRanges.length) {
      candidates.push({ linearText, ranges: potentialRanges });
    }
  });

  const immediateConversion = mathNodeTransaction(
    editor.state,
    null,
    false,
    null,
    (text, range) => (
      definiteRangeKeys.has(`${text}:${range.start}:${range.end}`)
    ),
  );
  if (immediateConversion) editor.view.dispatch(immediateConversion);
  if (!candidates.length) return;

  Promise.all(candidates.map(async (candidate) => {
    const result = await classifyMathWithJev(
      candidate.linearText,
      candidate.ranges,
    );
    return result.ranges.map(
      (range) => `${candidate.linearText}:${range.start}:${range.end}`,
    );
  })).then((acceptedByCandidate) => {
    if (!editor?.view) return;
    const acceptedRanges = new Set(acceptedByCandidate.flat());
    const conversion = mathNodeTransaction(
      editor.state,
      null,
      false,
      null,
      (text, range) => (
        acceptedRanges.has(`${text}:${range.start}:${range.end}`)
      ),
    );
    if (conversion) editor.view.dispatch(conversion);
  }).catch((error) => {
    console.error(
      "Jev math approval unavailable; leaving potential math as text.",
      error,
    );
  });
}

/** Replace mathLive atoms with their asciiMath text (Diff / plain view). */
export function expandMathNodesToText(editor) {
  if (!editor?.state) return false;
  const { state } = editor;
  const replacements = [];
  state.doc.descendants((node, pos) => {
    if (node.type.name !== "mathLive") return;
    replacements.push({ pos, size: node.nodeSize, asciiMath: node.attrs.asciiMath || "", marks: node.marks });
  });
  if (!replacements.length) return false;
  let tr = state.tr;
  for (const replacement of replacements.reverse()) {
    const textNode = replacement.asciiMath
      ? state.schema.text(replacement.asciiMath, replacement.marks)
      : null;
    tr = textNode
      ? tr.replaceWith(replacement.pos, replacement.pos + replacement.size, textNode)
      : tr.delete(replacement.pos, replacement.pos + replacement.size);
  }
  editor.view.dispatch(
    tr.setMeta("addToHistory", false).setMeta("mathNodeConversion", true),
  );
  return true;
}

export function userInsertedEquals(transactions) {
  for (const tr of transactions) {
    if (!tr.docChanged) continue;
    for (const step of tr.steps) {
      if (!(step instanceof ReplaceStep)) continue;
      if (step.slice.content.textBetween(0, step.slice.content.size, "").includes("=")) return true;
    }
  }
  return false;
}

export function userInsertedMathDelimiter(transactions) {
  for (const tr of transactions) {
    if (!tr.docChanged) continue;
    for (const step of tr.steps) {
      if (!(step instanceof ReplaceStep)) continue;
      const insertedText = step.slice.content.textBetween(
        0,
        step.slice.content.size,
        "\n",
        "\n",
      );
      if (/[\s()^_=+\-*/<>]/u.test(insertedText)) return true;
    }
  }
  return false;
}
export const MathText = Extension.create({
  name: "mathText",
  addProseMirrorPlugins() {
    let requestVersion = 0;
    const editor = this.editor;

    return [new Plugin({
      key: mathTextKey,
      state: {
        init: () => null,
        apply: (tr) => tr.getMeta("selectCalculatedSuffix") || tr.getMeta("focusMathNodeEnd") || null,
      },
      view() {
        return {
          update(view) {
            const pendingSelection = mathTextKey.getState(view.state);
            if (!pendingSelection) return;
            requestAnimationFrame(() => {
              const nodeDom = view.nodeDOM(pendingSelection.pos);
              const field = nodeDom?.querySelector?.("math-field");
              if (!field) return;
              field.focus();
              if (pendingSelection.calculation == null) {
                placeCaretAtSourceEnd(field, pendingSelection.asciiMath);
                return;
              }
              selectCalculatedSuffix(
                field,
                pendingSelection.expression,
                pendingSelection.calculation,
              );
            });
          },
        };
      },
      appendTransaction(transactions, _oldState, newState) {
        if (!transactions.some((tr) => tr.docChanged && !tr.getMeta("mathNodeConversion"))) return null;
        if (!userInsertedMathDelimiter(transactions)) return null;
        const editingTransaction = [...transactions].reverse().find(
          (tr) => tr.getMeta("mathNodeEditing") != null,
        );
        const changedRanges = changedRangesInFinalDoc(transactions);
        const editingMathNodePos = editingTransaction?.getMeta("mathNodeEditing");
        const candidates = [];
        const definiteRangeKeys = new Set();
        newState.doc.descendants((node, pos) => {
          if (
            !MATH_BLOCK_TYPES.has(node.type.name) ||
            !blockTouchesRanges(pos, node, changedRanges)
          ) {
            return;
          }
          const { linearText, segments } = collectLinearText(node, pos, newState.doc);
          const ranges = rangesRequiringMathNode(
            linearText,
            segments,
            editingMathNodePos,
          );
          const potentialRanges = ranges.filter(
            (range) => range.confidence === "potential",
          );
          for (const range of ranges) {
            if (range.confidence === "definite") {
              definiteRangeKeys.add(
                `${linearText}:${range.start}:${range.end}`,
              );
            }
          }
          if (potentialRanges.length) {
            candidates.push({ linearText, ranges: potentialRanges });
          }
        });

        const version = ++requestVersion;
        const calculateAfterEquals = userInsertedEquals(transactions);
        const typedByUser = !transactions.some((tr) => (
          tr.getMeta("uiEvent") || tr.getMeta("paste") || tr.getMeta("history$")
          || tr.getMeta("skipGoogleDocsSync")
        ));
        const immediateConversion = definiteRangeKeys.size
          ? mathNodeTransaction(
            newState,
            editingMathNodePos,
            calculateAfterEquals,
            changedRanges,
            (text, range) => (
              definiteRangeKeys.has(`${text}:${range.start}:${range.end}`)
            ),
            typedByUser,
          )
          : null;
        if (!candidates.length) return immediateConversion;

        Promise.all(candidates.map(async (candidate) => {
          const result = await classifyMathWithJev(
            candidate.linearText,
            candidate.ranges,
          );
          return {
            ...candidate,
            accepted: new Set(
              result.ranges.map((range) => `${range.start}:${range.end}`),
            ),
          };
        })).then((decisions) => {
          if (version !== requestVersion || !editor?.view) return;
          const acceptedRanges = new Set(
            decisions.flatMap((decision) => (
              [...decision.accepted].map(
                (rangeKey) => `${decision.linearText}:${rangeKey}`,
              )
            )),
          );
          const conversion = mathNodeTransaction(
            editor.state,
            editingMathNodePos,
            calculateAfterEquals,
            null,
            (text, range) => (
              acceptedRanges.has(`${text}:${range.start}:${range.end}`)
            ),
          );
          if (conversion) editor.view.dispatch(conversion);
        }).catch((error) => {
          console.error(
            "Jev math approval unavailable; leaving potential math as text.",
            error,
          );
        });

        return immediateConversion;
      },
    })];
  },
});
