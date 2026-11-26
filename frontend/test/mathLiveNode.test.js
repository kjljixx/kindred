import { describe, expect, it } from "vitest";
import { Schema } from "@tiptap/pm/model";
import { Editor, getTextBetween, getTextSerializersFromSchema } from "@tiptap/core";
import Document from "@tiptap/extension-document";
import Paragraph from "@tiptap/extension-paragraph";
import Text from "@tiptap/extension-text";
import { MathLiveNode } from "../src/kindredSchema.js";
import { EditorState } from "@tiptap/pm/state";
import { blockToHtml, htmlToDoc, htmlToPlainText } from "../src/kindredSchema.js";
import { createMathLiveNodeView } from "../src/mathLiveNodeView.js";
import { renderMathForExport } from "../src/mathRender.js";

describe("mathLive node storage", () => {
  it("stores ASCIIMath in an atomic inline node and preserves it as plain text", () => {
    const html = '<p>Before <span data-kindred-math="x^2">x^2</span> after</p>';
    const doc = htmlToDoc(html);
    const formula = doc.content[0].content[1];

    expect(formula).toMatchObject({
      type: "mathLive",
      attrs: { asciiMath: "x^2" },
    });
    expect(htmlToPlainText(html)).toBe("Before x^2 after");
    const exported = renderMathForExport(blockToHtml(doc.content[0]));
    expect(exported).toContain('class="render-latex"');
    if (document.compatMode === "CSS1Compat") {
      expect(exported).toContain('class="katex"');
    }
  });
});

describe("mathLive clipboard text", () => {
  it("copies formulas as ASCIIMath in text/plain", () => {
    const editor = new Editor({
      extensions: [Document, Paragraph, Text, MathLiveNode],
      content: '<p>Let <span data-kindred-math="E = 5">E = 5</span> now</p>',
    });
    const { doc } = editor.state;
    const text = getTextBetween(doc, { from: 0, to: doc.content.size }, {
      textSerializers: getTextSerializersFromSchema(editor.schema),
    });
    editor.destroy();

    expect(text).toBe("Let E = 5 now");
  });
});

describe("mathLive node editing", () => {
  it("blurs an emptied MathLive field before removing its node", () => {
    const schema = new Schema({
      nodes: {
        doc: { content: "paragraph+" },
        paragraph: { content: "inline*", group: "block" },
        text: { group: "inline" },
        mathLive: {
          group: "inline",
          inline: true,
          atom: true,
          attrs: { asciiMath: { default: "" } },
        },
      },
    });
    const state = EditorState.create({
      doc: schema.node("doc", null, [
        schema.node("paragraph", null, [
          schema.node("mathLive", { asciiMath: "2+2=4" }),
        ]),
      ]),
    });
    const events = [];
    const nodeView = createMathLiveNodeView({
      node: {
        attrs: { asciiMath: "2+2=4" },
        nodeSize: 1,
      },
      view: {
        state,
        dispatch: () => events.push("delete"),
        focus: () => events.push("editor focus"),
      },
      getPos: () => 1,
    });
    const field = nodeView.dom.querySelector("math-field");
    field.value = "";
    field.getValue = () => "";
    field.blur = () => events.push("field blur");

    field.dispatchEvent(new InputEvent("input", {
      inputType: "deleteContentBackward",
      data: null,
      bubbles: true,
    }));

    expect(events).toEqual(["field blur", "delete", "editor focus"]);
    nodeView.destroy();
  });

  it.each([
    ["root(3)(x)", "\\sqrt[3]{x}"],
    ["root(4)(x)", "\\sqrt[4]{x}"],
    ["root(3)(8)=2", "\\sqrt[3]{8}=2"],
    ["root(3)(x+root(4)(y))", "\\sqrt[3]{x+\\sqrt[4]{y}}"],
    ["root(3)(abs(x))", "\\sqrt[3]{\\left|x\\right|}"],
  ])("restores indexed roots in %s", (asciiMath, expected) => {
    const nodeView = createMathLiveNodeView({
      node: { attrs: { asciiMath }, nodeSize: 1 },
      view: {},
      getPos: () => 1,
    });
    expect(nodeView.dom.querySelector("math-field").value.replace(/\s+/gu, "")).toBe(expected);
    nodeView.destroy();
  });

  it.each([
    ["1/s^2", "\\frac{1}{s^{2}}"],
    ["x/s^2", "\\frac{x}{s^{2}}"],
    ["int_0^oo dz/(z^2+s^2)", "\\infty"],
    ["hat(r)", "\\hat{r}"],
    ["|x|", "\\left|x\\right|"],
  ])("loads %s through asciimath2tex", (asciiMath, expected) => {
    const nodeView = createMathLiveNodeView({
      node: { attrs: { asciiMath }, nodeSize: 1 },
      view: {},
      getPos: () => 1,
    });
    const value = nodeView.dom.querySelector("math-field").value.replace(/\s+/gu, "");
    expect(value).toContain(expected);
    expect(value).not.toContain("lvert");
    nodeView.destroy();
  });

  it("keeps the stored source when the field has content with no ASCIIMath form", () => {
    const events = [];
    const nodeView = createMathLiveNodeView({
      node: { attrs: { asciiMath: "x" }, nodeSize: 1 },
      view: { dispatch: () => events.push("dispatch"), focus: () => events.push("focus") },
      getPos: () => 1,
    });
    const field = nodeView.dom.querySelector("math-field");
    field.getValue = () => "";

    field.dispatchEvent(new InputEvent("input", { inputType: "insertText", data: "x", bubbles: true }));

    expect(events).toEqual([]);
    nodeView.destroy();
  });

  it.each(["sqrt(2*2", "sqrt(2*2)"])("renders multiplication in %s as a dot", (asciiMath) => {
    const nodeView = createMathLiveNodeView({
      node: { attrs: { asciiMath }, nodeSize: 1 },
      view: {},
      getPos: () => 1,
    });
    const field = nodeView.dom.querySelector("math-field");

    expect(field.value).toContain("\\cdot");
    expect(field.value).not.toContain("*");
    expect(field.getAttribute("aria-label")).toBe(`Formula: ${asciiMath}`);
    nodeView.destroy();
  });

  it.each([
    ["2+2=", "4"],
    [" 2+2=", "4"],
    [" sum  _(i=0)^2i=", "3"],
  ])("selects an automatically calculated result for %s", (input, result) => {
    const transactions = [];
    const nodeView = createMathLiveNodeView({
      node: {
        attrs: { asciiMath: "2+2" },
        nodeSize: 1,
      },
      view: {
        state: {
          tr: {
            setNodeMarkup: () => ({
              setMeta() {
                return this;
              },
            }),
          },
        },
        dispatch: (transaction) => transactions.push(transaction),
      },
      getPos: () => 1,
    });
    const field = nodeView.dom.querySelector("math-field");
    field.value = input;
    field.getValue = () => input;
    let position = 4;
    let selection = null;
    Object.defineProperties(field, {
      position: {
        get: () => position,
        set: (nextPosition) => {
          position = nextPosition === -1 && field.value.endsWith(result) ? 5 : 4;
        },
      },
      selection: {
        get: () => selection,
        set: (nextSelection) => {
          selection = nextSelection;
        },
      },
    });

    field.dispatchEvent(new InputEvent("input", {
      inputType: "insertText",
      data: "=",
      bubbles: true,
    }));

    expect(field.selection).toEqual({
      ranges: [[4, 5]],
      direction: "forward",
    });
    expect(field.value.replace(/\s+/gu, "")).toContain(`=${result}`);
    expect(transactions).toHaveLength(1);
    nodeView.destroy();
  });

  it("copies a selected calculation without math delimiters", () => {
    const nodeView = createMathLiveNodeView({
      node: {
        attrs: { asciiMath: "2+2=4" },
        nodeSize: 1,
      },
      view: {},
      getPos: () => 1,
    });
    const field = nodeView.dom.querySelector("math-field");
    field.selectionIsCollapsed = false;
    field.selection = { ranges: [[4, 5]], direction: "forward" };
    field.getValue = (selection, format) => (
      selection === field.selection && format === "ascii-math" ? "4" : "2+2=4"
    );
    const clipboard = new Map();
    const event = new Event("copy", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        setData: (format, value) => clipboard.set(format, value),
      },
    });

    field.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(clipboard.get("text/plain")).toBe("4");
    nodeView.destroy();
  });

  it("exits the math node when ArrowRight follows an autocalculation", () => {
    const nodeView = createMathLiveNodeView({
      node: {
        attrs: { asciiMath: "2+2=4" },
        nodeSize: 1,
      },
      view: {},
      getPos: () => null,
    });
    const field = nodeView.dom.querySelector("math-field");
    field.dataset.autocalcResultSelected = "true";
    const commands = [];
    field.executeCommand = (command) => commands.push(command);
    const event = new KeyboardEvent("keydown", {
      key: "ArrowRight",
      bubbles: true,
      cancelable: true,
    });

    field.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(commands).toEqual([]);
    expect(field.dataset.autocalcResultSelected).toBeUndefined();
    nodeView.destroy();
  });

  it("moves the document caret just after the math node when Enter is pressed", () => {
    const schema = new Schema({
      nodes: {
        doc: { content: "paragraph+" },
        paragraph: { content: "inline*", group: "block" },
        text: { group: "inline" },
        mathLive: {
          group: "inline",
          inline: true,
          atom: true,
          attrs: { asciiMath: { default: "" } },
        },
      },
    });
    let state = EditorState.create({
      doc: schema.node("doc", null, [
        schema.node("paragraph", null, [
          schema.node("mathLive", { asciiMath: "abc" }),
          schema.text("after"),
        ]),
      ]),
    });
    const nodeView = createMathLiveNodeView({
      node: { attrs: { asciiMath: "abc" }, nodeSize: 1 },
      view: {
        get state() {
          return state;
        },
        dispatch: (transaction) => {
          state = state.apply(transaction);
        },
        focus: () => {},
      },
      getPos: () => 1,
    });
    const field = nodeView.dom.querySelector("math-field");
    const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });

    field.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(true);
    expect(state.selection.empty).toBe(true);
    expect(state.selection.from).toBe(2);
    nodeView.destroy();
  });

  describe("Space at the visual end of the formula", () => {
    const spaceTestView = () => {
      const schema = new Schema({
        nodes: {
          doc: { content: "paragraph+" },
          paragraph: { content: "inline*", group: "block" },
          text: { group: "inline" },
          mathLive: { group: "inline", inline: true, atom: true, attrs: { asciiMath: { default: "" } } },
        },
      });
      let state = EditorState.create({
        doc: schema.node("doc", null, [
          schema.node("paragraph", null, [schema.node("mathLive", { asciiMath: "x^2" }), schema.text("after")]),
        ]),
      });
      const nodeView = createMathLiveNodeView({
        node: { attrs: { asciiMath: "x^2" }, nodeSize: 1 },
        view: {
          get state() {
            return state;
          },
          dispatch: (transaction) => {
            state = state.apply(transaction);
          },
          focus: () => {},
        },
        getPos: () => 1,
      });
      const field = nodeView.dom.querySelector("math-field");
      field.selectionIsCollapsed = true;
      field.lastOffset = 3;
      return { nodeView, field, getState: () => state };
    };
    const pressSpace = (field) => {
      const event = new KeyboardEvent("keydown", { key: " ", bubbles: true, cancelable: true });
      field.dispatchEvent(event);
      return event;
    };

    it("leaves the node and inserts a space after it", () => {
      const { nodeView, field, getState } = spaceTestView();
      field.position = 3;

      const event = pressSpace(field);

      expect(event.defaultPrevented).toBe(true);
      expect(getState().doc.textContent).toBe(" after");
      expect(getState().selection.from).toBe(3);
      nodeView.destroy();
    });

    it("leaves Space to MathLive when the caret is not at the end", () => {
      const { nodeView, field, getState } = spaceTestView();
      field.position = 1;

      const event = pressSpace(field);

      expect(event.defaultPrevented).toBe(false);
      expect(getState().doc.textContent).toBe("after");
      nodeView.destroy();
    });
  });

  it.each(["ArrowLeft", "ArrowRight"])("leaves Shift+%s selection to MathLive", (key) => {
    const nodeView = createMathLiveNodeView({
      node: {
        attrs: { asciiMath: "abc" },
        nodeSize: 1,
      },
      view: {},
      getPos: () => 1,
    });
    const field = nodeView.dom.querySelector("math-field");
    const commands = [];
    field.executeCommand = (command) => commands.push(command);
    const event = new KeyboardEvent("keydown", {
      key,
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });

    field.dispatchEvent(event);

    expect(event.defaultPrevented).toBe(false);
    expect(commands).toEqual([]);
    nodeView.destroy();
  });
});
