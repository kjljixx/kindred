import { Schema } from "@tiptap/pm/model";
import { EditorState, Plugin, TextSelection } from "@tiptap/pm/state";
import { describe, expect, it } from "vitest";
import { convertAsciiMathToLatex, convertLatexToAsciiMath } from "mathlive";
import AsciiMathParser from "asciimath2tex";
import {
  calculateTrailingEquals,
  isMathLiveEqualsInput,
  splitTopLevelRelations,
} from "../src/mathCompute.js";
import { overlayKey } from "../src/editorKeys.js";
import {
  continuesAtFormulaEnd,
  mathNodeTransaction,
  userInsertedEquals,
  userInsertedMathDelimiter,
  expandMathNodesToText,
} from "../src/mathTextExtension.js";
import { plainOffsetsToPmRange } from "../src/tiptapEditor.js";

const schema = new Schema({
  nodes: {
    doc: { content: "text*" },
    text: { inline: true },
  },
});

function transactionInserting(text, insert) {
  const doc = schema.node("doc", null, [schema.text(text)]);
  const state = EditorState.create({ doc });
  return state.tr.insertText(insert, state.doc.content.size);
}

function transactionDeleting(text, fromOffset, toOffset) {
  const doc = schema.node("doc", null, [schema.text(text)]);
  const state = EditorState.create({ doc });
  return state.tr.delete(fromOffset, toOffset);
}

describe("userInsertedEquals", () => {
  it("returns true when the user inserts =", () => {
    const tr = transactionInserting("2+2", "=");
    expect(userInsertedEquals([tr])).toBe(true);
  });

  it("returns false when the user deletes text", () => {
    const tr = transactionDeleting("2+2=4", 4, 5);
    expect(userInsertedEquals([tr])).toBe(false);
  });

});

describe("userInsertedMathDelimiter", () => {
  it("recognizes user-inserted whitespace and math operators", () => {
    expect(userInsertedMathDelimiter([transactionInserting("x", " ")])).toBe(true);
    expect(userInsertedMathDelimiter([transactionInserting("x", "+")])).toBe(true);
  });

  it("does not treat letters or deletions as explicit completion", () => {
    expect(userInsertedMathDelimiter([transactionInserting("a", "x")])).toBe(false);
    expect(userInsertedMathDelimiter([transactionDeleting("x ", 1, 2)])).toBe(false);
  });
});
describe("calculateTrailingEquals", () => {
  it("uses Compute Engine to return a numeric result", () => {
    expect(calculateTrailingEquals("2+2=")).toBe("4");
    expect(calculateTrailingEquals("1/3=")).toBe("0.333333");
    expect(calculateTrailingEquals("|-4|=")).toBe("4");
    expect(calculateTrailingEquals(" 2+2=")).toBe("4");
  });

  it("uses readable scientific notation for very small and large results", () => {
    expect(calculateTrailingEquals("1/10000000=")).toBe("1*10^-7");
    expect(calculateTrailingEquals("10^30=")).toBe("1*10^30");
    expect(calculateTrailingEquals("1/30000000=")).toBe("3.333333*10^-8");
  });

  it("returns quickly for expressions that need huge exact arithmetic", () => {
    const startTime = performance.now();
    expect(calculateTrailingEquals("10^1000000=")).toBeNull();
    expect(calculateTrailingEquals("99999!=")).toBeNull();
    expect(performance.now() - startTime).toBeLessThan(2000);
  });

  it("evaluates integrals exactly and gives up quickly on unsolvable ones", () => {
    const startTime = performance.now();
    expect(calculateTrailingEquals("int_0^1 x dx=")).toBe("0.5");
    expect(calculateTrailingEquals("int _(-oo)^(oo)f(x)d x=")).toBeNull();
    expect(performance.now() - startTime).toBeLessThan(500);
  });

  it("skips chained equations without evaluating their integrals", () => {
    const startTime = performance.now();
    expect(calculateTrailingEquals(
      "r int  _(-oo)^(oo)(k_e lambda)/((r^2+r^2tan ^2(theta))^(3/2))d x=r int  _(-(pi)/(2))^((pi)/(2))(k_e lambda)/(r^3sec ^3(theta))r sec ^2(theta)d theta=",
    )).toBeNull();
    expect(performance.now() - startTime).toBeLessThan(500);
  });

  it("does not assign values to symbols after a chained equation", () => {
    calculateTrailingEquals("r int _(-oo)^(oo)(k_e lambda)/(r^2+x^2)d x=(2k_e lambda)/(r)=");
    expect(calculateTrailingEquals("(2k_e lambda)/(r)=")).toBeNull();
  });

  it("leaves symbolic expressions and equations alone", () => {
    expect(calculateTrailingEquals("x+x=")).toBeNull();
    expect(calculateTrailingEquals("x^2=4=")).toBeNull();
  });
});

describe("calculateTrailingEquals with chained relations", () => {
  it.each([
    ["a = 2+3 =", "5"],
    ["F = k q/r^2 = 9*2*3/4 =", "13.5"],
    ["a <= 3+4 =", "7"],
    ["a >= 3+4 =", "7"],
    ["a != 3+4 =", "7"],
    ["a := 2+3 =", "5"],
    ["a -= 2+3 =", "5"],
    ["a ~= 2+3 =", "5"],
    ["sum_(n=1)^3 n =", "6"],
  ])("evaluates the last segment of %s", (source, expected) => {
    expect(calculateTrailingEquals(source)).toBe(expected);
  });

  it("does not split inside arrows or evaluate across them", () => {
    expect(calculateTrailingEquals("x=2 => 3+4 =")).toBeNull();
    expect(calculateTrailingEquals("p <=> 3+4 =")).toBeNull();
  });

  it("skips free variables and repeated values", () => {
    expect(calculateTrailingEquals("F = k q/r^2 =")).toBeNull();
    expect(calculateTrailingEquals("x^2 = 4 =")).toBeNull();
    expect(calculateTrailingEquals("a = 2+3 = x+1 =")).toBeNull();
  });

  it("does not leak values between calls", () => {
    calculateTrailingEquals("a = 2+3 =");
    expect(calculateTrailingEquals("a+1=")).toBeNull();
  });
});

describe("splitTopLevelRelations", () => {
  it("splits on relations and keeps arrows and bracketed relations whole", () => {
    expect(splitTopLevelRelations("a=b<=c")).toEqual(["a", "b", "c"]);
    expect(splitTopLevelRelations("x=2 => y")).toEqual(["x", "2 => y"]);
    expect(splitTopLevelRelations("sum_(n=1)^3 n")).toEqual(["sum_(n=1)^3 n"]);
    expect(splitTopLevelRelations("p <=> q")).toEqual(["p <=> q"]);
  });
});

describe("isMathLiveEqualsInput", () => {
  it("only calculates after an equals sign is inserted", () => {
    expect(isMathLiveEqualsInput({ inputType: "insertText", data: "=" })).toBe(true);
    expect(isMathLiveEqualsInput({ inputType: "deleteContentBackward", data: "" })).toBe(false);
  });
});

describe("MathLive abs-value latex roundtrip", () => {
  it("keeps |…| as pipes so ascii-math does not leak \\lvert", () => {
    const ascii = "|-4|=4";
    const fromAsciimath2tex = new AsciiMathParser().parse(ascii);
    const fromMathLive = convertAsciiMathToLatex(ascii);

    expect(convertLatexToAsciiMath(fromAsciimath2tex)).toContain("lvert");
    expect(convertLatexToAsciiMath(fromMathLive)).toBe(ascii);
  });
});

describe("continuesAtFormulaEnd", () => {
  it.each([
    "x +", "a =", "a <=", "2 *", "x -", "x ->", "p =>", "a <=>", "sin", "x cos",
    "int_0^1", "sum_(n=1)^oo", "lim_(x->0)", "int", "int_(-(pi)/(2))^((pi)/(2))", "prod_(i=1)^n",
    "x+y^", "x^", "E_", "a/", "1/s^",
  ])("continues at the end of %s", (source) => {
    expect(continuesAtFormulaEnd(source)).toBe(true);
  });

  it.each([
    "x", "pi", "lambda", "42", "E_x", "sin(x)", "f(x) = (a+b)", "|x|", "x^2", "E = mc^2",
    "a/b", "5!", "x'", "dx", "int_0^1 x dx", "sum_(n=1)^3 n", "a, b", "int_0^1 x",
    "E = lambda/(2 pi epsilon_0 r)", "",
    "sqrt", "x sqrt", "f(", "f(x, ", "(a + b", "sum_(n=1",
  ])("does not continue at the end of %s", (source) => {
    expect(continuesAtFormulaEnd(source)).toBe(false);
  });
});

describe("mathNodeTransaction", () => {
  const mathSchema = new Schema({
    nodes: {
      doc: { content: "paragraph+" },
      paragraph: { content: "inline*", group: "block" },
      text: { group: "inline" },
      hardBreak: { group: "inline", inline: true },
      mathLive: {
        group: "inline",
        inline: true,
        atom: true,
        attrs: { asciiMath: { default: "" } },
      },
    },
  });

  function paragraphOf(...content) {
    return mathSchema.nodes.paragraph.create(null, content);
  }

  function stateOf(...paragraphs) {
    return EditorState.create({
      doc: mathSchema.nodes.doc.create(null, paragraphs),
    });
  }

  it("treats a hard break after a word as completing it", () => {
    const state = stateOf(
      paragraphOf(mathSchema.text("x"), mathSchema.nodes.hardBreak.create(), mathSchema.text("hello")),
    );

    expect(mathNodeTransaction(state).doc.firstChild.firstChild).toMatchObject({
      type: { name: "mathLive" },
      attrs: { asciiMath: "x" },
    });
  });

  it("treats a following paragraph as completing the last word", () => {
    const state = stateOf(
      paragraphOf(mathSchema.text("x")),
      paragraphOf(mathSchema.text("hello")),
    );

    expect(mathNodeTransaction(state).doc.firstChild.firstChild).toMatchObject({
      type: { name: "mathLive" },
      attrs: { asciiMath: "x" },
    });
  });

  it("keeps the last word of the last paragraph unfinished", () => {
    expect(mathNodeTransaction(stateOf(paragraphOf(mathSchema.text("x"))))).toBeNull();
  });

  it("recognizes inserting a hard break or splitting a paragraph as a delimiter", () => {
    const state = stateOf(paragraphOf(mathSchema.text("x")));

    expect(userInsertedMathDelimiter([
      state.tr.insert(2, mathSchema.nodes.hardBreak.create()),
    ])).toBe(true);
    expect(userInsertedMathDelimiter([state.tr.split(2)])).toBe(true);
  });

  function stateWithOverlay(doc, overlay) {
    return EditorState.create({
      doc,
      plugins: [
        new Plugin({
          key: overlayKey,
          state: {
            init: () => overlay,
            apply: (_tr, value) => value,
          },
        }),
      ],
    });
  }

  it("rebuilds a formula when plain text continues an adjacent math node", () => {
    const formula = mathSchema.nodes.mathLive.create({ asciiMath: "a^2" });
    const paragraph = mathSchema.nodes.paragraph.create(null, [
      formula,
      mathSchema.text("+b^2=c^2 "),
    ]);
    const state = EditorState.create({
      doc: mathSchema.nodes.doc.create(null, [paragraph]),
    });

    const transaction = mathNodeTransaction(state);

    expect(transaction).not.toBeNull();
    expect(transaction.doc.firstChild.firstChild).toMatchObject({
      type: { name: "mathLive" },
      attrs: { asciiMath: "a^2+b^2=c^2" },
    });
  });

  it("does not replace the MathLive node currently being edited", () => {
    const formula = mathSchema.nodes.mathLive.create({ asciiMath: "a^2" });
    const paragraph = mathSchema.nodes.paragraph.create(null, [formula]);
    const state = EditorState.create({
      doc: mathSchema.nodes.doc.create(null, [paragraph]),
    });

    expect(mathNodeTransaction(state, 1)).toBeNull();
  });

  it("calculates when an equals sign converts text into a math node", () => {
    const paragraph = mathSchema.nodes.paragraph.create(null, [
      mathSchema.text("2+2="),
    ]);
    const state = EditorState.create({
      doc: mathSchema.nodes.doc.create(null, [paragraph]),
    });

    const transaction = mathNodeTransaction(state, null, true);

    expect(transaction.doc.firstChild.firstChild).toMatchObject({
      type: { name: "mathLive" },
      attrs: { asciiMath: "2+2=4" },
    });
    expect(transaction.getMeta("googleDocsTextInsertions")).toBeUndefined();
    expect(transaction.getMeta("selectCalculatedSuffix")).toEqual({
      pos: 1,
      expression: "2+2=",
      calculation: "4",
    });
  });

  describe("caret focus for unfinished formulas", () => {
    function typedState(text, caretOffset = text.length) {
      const state = stateOf(paragraphOf(mathSchema.text(text)));
      return state.apply(state.tr.setSelection(TextSelection.create(state.doc, 1 + caretOffset)));
    }

    function focusMeta(state, focusWhenUnfinished = true) {
      return mathNodeTransaction(state, null, false, null, null, focusWhenUnfinished)
        ?.getMeta("focusMathNodeEnd");
    }

    it("focuses the node when the caret follows an unfinished formula", () => {
      expect(focusMeta(typedState("int_0^1 "))).toEqual({ pos: 1, asciiMath: "int_0^1" });
      expect(focusMeta(typedState("Let int_0^1 "))).toEqual({ pos: 5, asciiMath: "int_0^1" });
      expect(focusMeta(typedState("y = x^2+ "))).toBeDefined();
    });

    it("leaves complete formulas alone", () => {
      expect(focusMeta(typedState("x^2 "))).toBeUndefined();
    });

    it("needs the flag and a caret at the end of the converted range", () => {
      expect(focusMeta(typedState("int_0^1 "), false)).toBeUndefined();
      expect(focusMeta(typedState("int_0^1 hello", 0))).toBeUndefined();
    });

    it("keeps calculator behavior when a result was appended", () => {
      const transaction = mathNodeTransaction(typedState("2+2="), null, true, null, null, true);
      expect(transaction.getMeta("focusMathNodeEnd")).toBeUndefined();
      expect(transaction.getMeta("selectCalculatedSuffix")).toBeDefined();
    });

    it("maps the position when an earlier formula is also converted", () => {
      expect(focusMeta(typedState("x^2 and int_0^1 "))).toEqual({ pos: 7, asciiMath: "int_0^1" });
    });
  });

  it("skips conversion while Diff overlay is active", () => {
    const paragraph = mathSchema.nodes.paragraph.create(null, [
      mathSchema.text("sin(x) "),
    ]);
    const state = stateWithOverlay(mathSchema.nodes.doc.create(null, [paragraph]), {
      showDiffs: true,
      conflicts: null,
    });

    expect(mathNodeTransaction(state)).toBeNull();
  });

  it("still converts while conflict Review overlay is active", () => {
    const paragraph = mathSchema.nodes.paragraph.create(null, [
      mathSchema.text("sin(x) "),
    ]);
    const state = stateWithOverlay(mathSchema.nodes.doc.create(null, [paragraph]), {
      showDiffs: true,
      conflicts: [{ type: "conflict" }],
    });

    const transaction = mathNodeTransaction(state);
    expect(transaction).not.toBeNull();
    expect(transaction.doc.firstChild.firstChild).toMatchObject({
      type: { name: "mathLive" },
      attrs: { asciiMath: "sin(x)" },
    });
  });
});

describe("expandMathNodesToText", () => {
  const mathSchema = new Schema({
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

  it("replaces mathLive atoms with asciiMath text", () => {
    const formula = mathSchema.nodes.mathLive.create({ asciiMath: "a^2+b^2=c^2" });
    const paragraph = mathSchema.nodes.paragraph.create(null, [
      formula,
      mathSchema.text("eeeeeeeeee"),
    ]);
    const state = EditorState.create({
      doc: mathSchema.nodes.doc.create(null, [paragraph]),
    });
    const dispatches = [];
    const editor = {
      state,
      view: {
        dispatch(tr) {
          dispatches.push(tr);
        },
      },
    };

    expect(expandMathNodesToText(editor)).toBe(true);
    expect(dispatches).toHaveLength(1);
    const next = state.apply(dispatches[0]);
    expect(next.doc.firstChild.textContent).toBe("a^2+b^2=c^2eeeeeeeeee");
    expect(next.doc.firstChild.childCount).toBe(1);
    expect(next.doc.firstChild.firstChild.isText).toBe(true);
  });
});

describe("plainOffsetsToPmRange", () => {
  const mathSchema = new Schema({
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

  it("keeps text offsets aligned after an inline math atom", () => {
    const paragraph = mathSchema.nodes.paragraph.create(null, [
      mathSchema.text("Getting a "),
      mathSchema.nodes.mathLive.create({ asciiMath: "D" }),
      mathSchema.text(" acted as a wake-up call."),
    ]);
    const doc = mathSchema.nodes.doc.create(null, [paragraph]);
    const plainText = "Getting a D acted as a wake-up call.";
    const start = plainText.indexOf("acted");
    const range = plainOffsetsToPmRange(doc, start, start + "acted".length);

    expect(doc.textBetween(range.from, range.to)).toBe("acted");
  });
});

describe("calculateTrailingEquals bound variables", () => {
  it("evaluates limits whose variable is bound", () => {
    expect(calculateTrailingEquals("lim_(x->0) sin(x)/x =")).toBe("1");
  });
});
