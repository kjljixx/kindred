import "mathlive";
import { Extension } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import { TextSelection } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { calculateTrailingEquals, isMathLiveEqualsInput } from "./mathCompute.js";
import { asciiMathToLatex } from "./mathRender.js";

/** asciimath2tex LaTeX for the field. \lvert/\rvert become pipes so getValue("ascii-math") roundtrips. */
function asciiMathForMathLive(source) {
  return asciiMathToLatex(source)
    .replace(/\\left\s*\\lvert/gu, "\\left|")
    .replace(/\\right\s*\\rvert/gu, "\\right|");
}

const SOURCE_END_MARKER = "\u2316";

/** Put the caret where the next typed character continues the source, even inside a sub/superscript or fence. */
export function placeCaretAtSourceEnd(field, asciiMath) {
  field.value = asciiMathForMathLive(`${asciiMath} ${SOURCE_END_MARKER}`);
  let offset = 0;
  while (offset <= field.lastOffset && !field.getValue(0, offset, "latex").includes(SOURCE_END_MARKER)) offset += 1;
  field.value = asciiMathForMathLive(asciiMath);
  const markerFound = offset <= field.lastOffset;
  field.position = markerFound ? offset - 1 : -1;
  if (!markerFound) console.warn(`Math caret marker not found for "${asciiMath.slice(-40)}"; caret placed at formula end`);
}

export function selectCalculatedSuffix(field, expression, calculation) {
  field.value = asciiMathForMathLive(expression);
  field.position = -1;
  const resultStart = field.position;
  field.value = asciiMathForMathLive(`${expression}${calculation}`);
  field.position = -1;
  field.selection = {
    ranges: [[resultStart, field.position]],
    direction: "forward",
  };
  field.dataset.autocalcResultSelected = "true";
}

let activeMathField = null;
const mathFocusListeners = new Set();

export function getActiveMathField() {
  return activeMathField;
}

/** Subscribe to math-field focus changes. Listener gets the field or null. */
export function subscribeMathFocus(listener) {
  mathFocusListeners.add(listener);
  return () => mathFocusListeners.delete(listener);
}

function setActiveMathField(field) {
  if (activeMathField === field) return;
  activeMathField = field;
  for (const listener of mathFocusListeners) listener(field);
}

function shouldKeepMathFocus(field) {
  if (document.activeElement === field) return true;
  const active = document.activeElement;
  if (active?.closest?.("[data-math-tools]")) return true;
  if (active?.closest?.(".clr-picker")) return true;
  if (document.querySelector(".clr-picker.clr-open")) return true;
  return false;
}

function focusMathField(view, pos, commands, caretAtSourceEnd = null) {
  const nodeDom = view.nodeDOM(pos);
  const field = nodeDom?.querySelector?.("math-field");
  if (!field) return false;
  field.focus();
  for (const command of commands) field.executeCommand(command);
  if (caretAtSourceEnd != null) placeCaretAtSourceEnd(field, caretAtSourceEnd);
  return true;
}

/** ProseMirror node view that lets MathLive own formula-internal interaction. */
export function createMathLiveNodeView({ node, view, getPos }) {
  const dom = document.createElement("span");
  dom.className = "kindred-math-node";
  dom.contentEditable = "false";

  const field = document.createElement("math-field");
  field.className = "kindred-math-field";
  field.value = asciiMathForMathLive(node.attrs.asciiMath);
  field.setAttribute("aria-label", `Formula: ${node.attrs.asciiMath}`);
  dom.append(field);

  let currentNode = node;
  let lastAsciiMath = node.attrs.asciiMath;
  let documentSelectionDrag = false;

  const exitToDocument = (direction) => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    const before = direction === "backward" || direction === "upward";
    const selectionPos = before ? pos : pos + currentNode.nodeSize;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, selectionPos)));
    view.focus();
  };

  const persist = (event) => {
    let nextAsciiMath = field.getValue("ascii-math");
    const calculatedResult = isMathLiveEqualsInput(event)
      ? calculateTrailingEquals(nextAsciiMath)
      : null;
    if (calculatedResult != null) {
      selectCalculatedSuffix(field, nextAsciiMath, calculatedResult);
      nextAsciiMath += calculatedResult;
    }
    if (nextAsciiMath === lastAsciiMath) return;
    const pos = getPos();
    if (typeof pos !== "number") return;
    if (!String(nextAsciiMath).trim() && String(field.value).trim()) {
      console.warn(`Math field has no ASCIIMath form; keeping stored source "${lastAsciiMath}"`);
      return;
    }
    if (!String(nextAsciiMath).trim()) {
      field.blur();
      const tr = view.state.tr.delete(pos, pos + currentNode.nodeSize);
      view.dispatch(
        tr.setSelection(TextSelection.create(tr.doc, pos)).setMeta("mathNodeEditing", pos),
      );
      view.focus();
      return;
    }
    lastAsciiMath = nextAsciiMath;
    view.dispatch(
      view.state.tr.setNodeMarkup(pos, undefined, {
        ...currentNode.attrs,
        asciiMath: nextAsciiMath,
      }).setMeta("mathNodeEditing", pos),
    );
  };

  const moveOut = (event) => {
    event.preventDefault();
    exitToDocument(event.detail?.direction);
  };

  const exitAfterSelectedAutocalcResult = (event) => {
    if (event.shiftKey) return;
    if (event.key !== "ArrowRight" || field.dataset.autocalcResultSelected !== "true") return;
    delete field.dataset.autocalcResultSelected;
    event.preventDefault();
    event.stopImmediatePropagation();
    exitToDocument("forward");
  };

  const exitOnEnter = (event) => {
    if (event.key !== "Enter" || event.isComposing) return;
    delete field.dataset.autocalcResultSelected;
    event.preventDefault();
    event.stopImmediatePropagation();
    exitToDocument("forward");
  };

  const exitOnSpaceAtEnd = (event) => {
    if (event.key !== " " || event.isComposing || event.shiftKey || event.altKey || event.ctrlKey || event.metaKey) return;
    if (!field.selectionIsCollapsed || field.position !== field.lastOffset) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    exitToDocument("forward");
    view.dispatch(view.state.tr.insertText(" "));
  };

  const clearDocumentSelection = () => {
    const pos = getPos();
    if (typeof pos !== "number") return;
    const { selection } = view.state;
    if (selection.empty && selection.from === pos) return;
    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));
  };

  const onFocus = () => {
    clearDocumentSelection();
    setActiveMathField(field);
  };

  const onBlur = () => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (shouldKeepMathFocus(field)) return;
        if (getActiveMathField() === field) setActiveMathField(null);
      });
    });
  };

  const copySelectionAsAsciiMath = (event) => {
    if (field.selectionIsCollapsed || !event.clipboardData) return;
    const selectedAsciiMath = field.getValue(field.selection, "ascii-math");
    if (!selectedAsciiMath) return;
    event.preventDefault();
    event.clipboardData.setData("text/plain", selectedAsciiMath);
  };

  const clearAutocalcSelectionState = () => {
    delete field.dataset.autocalcResultSelected;
  };

  field.addEventListener("input", persist);
  field.addEventListener("move-out", moveOut);
  field.addEventListener("focus", onFocus);
  field.addEventListener("blur", onBlur);
  field.addEventListener("copy", copySelectionAsAsciiMath);
  field.addEventListener("selection-change", clearAutocalcSelectionState);
  field.addEventListener("keydown", exitAfterSelectedAutocalcResult, true);
  field.addEventListener("keydown", exitOnEnter, true);
  field.addEventListener("keydown", exitOnSpaceAtEnd, true);

  const stopEvent = (event) => {
    if (!event.target.closest?.(".kindred-math-node")) return false;

    if (event.type === "mousemove" || event.type === "pointermove") {
      if (event.buttons) {
        documentSelectionDrag = true;
        return false;
      }
      return true;
    }

    if (event.type === "mouseup" || event.type === "pointerup") {
      if (documentSelectionDrag) {
        documentSelectionDrag = false;
        return false;
      }
      return true;
    }

    if (event.type === "mousedown" || event.type === "pointerdown") {
      documentSelectionDrag = false;
    }

    return true;
  };

  return {
    dom,
    stopEvent,
    ignoreMutation: () => true,
    update(nextNode) {
      if (nextNode.type !== currentNode.type) return false;
      currentNode = nextNode;
      if (nextNode.attrs.asciiMath !== lastAsciiMath && document.activeElement !== field) {
        lastAsciiMath = nextNode.attrs.asciiMath;
        field.value = asciiMathForMathLive(lastAsciiMath);
        field.setAttribute("aria-label", `Formula: ${lastAsciiMath}`);
      }
      return true;
    },
    destroy() {
      field.removeEventListener("input", persist);
      field.removeEventListener("move-out", moveOut);
      field.removeEventListener("focus", onFocus);
      field.removeEventListener("blur", onBlur);
      field.removeEventListener("copy", copySelectionAsAsciiMath);
      field.removeEventListener("selection-change", clearAutocalcSelectionState);
      field.removeEventListener("keydown", exitAfterSelectedAutocalcResult, true);
      field.removeEventListener("keydown", exitOnEnter, true);
      field.removeEventListener("keydown", exitOnSpaceAtEnd, true);
      if (getActiveMathField() === field) setActiveMathField(null);
    },
  };
}

/** Move seamlessly between ordinary text and an inline MathLive formula. */
export const MathLiveNavigation = Extension.create({
  name: "mathLiveNavigation",
  addProseMirrorPlugins() {
    return [new Plugin({
      props: {
        decorations(state) {
          const decorations = [];
          const { from, to } = state.selection;
          state.doc.descendants((node, pos) => {
            if (node.type.name !== "mathLive") return;
            if (from > pos || to < pos + node.nodeSize) return;
            decorations.push(
              Decoration.node(pos, pos + node.nodeSize, {
                class: "kindred-math-selected",
              }),
            );
          });
          return DecorationSet.create(state.doc, decorations);
        },
        handleKeyDown(view, event) {
          if (
            !view.state.selection.empty ||
            event.shiftKey ||
            event.altKey ||
            event.ctrlKey ||
            event.metaKey
          ) return false;
          const { $from } = view.state.selection;
          const forward = event.key === "ArrowRight";
          const left = event.key === "ArrowLeft";
          const backspace = event.key === "Backspace";
          if (!forward && !left && !backspace) return false;

          const target = forward ? $from.nodeAfter : $from.nodeBefore;
          if (target?.type.name !== "mathLive") return false;

          const pos = forward ? $from.pos : $from.pos - target.nodeSize;
          if (backspace) {
            event.preventDefault();
            const asciiMath = Array.from(target.attrs.asciiMath || "").slice(0, -1).join("");
            if (!asciiMath) {
              view.dispatch(view.state.tr.delete(pos, pos + target.nodeSize));
              return true;
            }
            view.dispatch(view.state.tr.setNodeMarkup(pos, undefined, {
              ...target.attrs,
              asciiMath,
            }));
            const nodeDom = view.nodeDOM(pos);
            const field = nodeDom?.querySelector?.("math-field");
            if (field) {
              field.focus();
              placeCaretAtSourceEnd(field, asciiMath);
            }
            return true;
          }
          const commands = forward ? ["moveToMathfieldStart"] : [];
          if (!focusMathField(view, pos, commands, forward ? null : target.attrs.asciiMath)) return false;
          event.preventDefault();
          return true;
        },
      },
    })];
  },
});
