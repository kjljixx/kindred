import { describe, expect, it } from "vitest";
import { classifyMath } from "../src/mathTextDetector.js";

describe("classifyMath", () => {
  it("detects sin(x) + x^2 as a math run", () => {
    const result = classifyMath("The answer is sin(x) + x^2.");
    expect(result.runs.length).toBeGreaterThan(0);
    const runText = result.runs.map((run) => run.map((t) => t.text).join(" ")).join(" ");
    expect(runText).toContain("sin(");
    expect(runText).toContain("x^");
  });

  it("keeps Greek-word formulas in one range", () => {
    const text = "Then E = lambda/(2 pi epsilon_0 r) holds.";
    const [range] = classifyMath(text).ranges;
    expect(text.slice(range.start, range.end)).toBe("E = lambda/(2 pi epsilon_0 r)");
  });

  it.each([
    "epsilon", "varepsilon", "zeta", "vartheta", "kappa", "mu", "nu", "xi", "rho", "tau",
    "upsilon", "varphi", "chi", "psi", "omega", "Xi", "Psi", "Omega",
  ])("detects %s as a math word", (word) => {
    const { ranges } = classifyMath(`so ${word} here`);
    expect(ranges).toHaveLength(1);
  });

  it.each(["eta", "iota", "omicron", "hbar", "infty"])("leaves %s as prose", (word) => {
    expect(classifyMath(`so ${word} here`).ranges).toHaveLength(0);
  });

  it("does not treat lone numbers as math runs", () => {
    const result = classifyMath("I have 3 apples.");
    expect(result.runs).toHaveLength(0);
  });

  it("wraps math ranges in render-latex spans", () => {
    const result = classifyMath("sin(x)");
    expect(result.html).toContain('class="render-latex"');
    expect(result.html).toContain("sin(x)");
  });

  it("detects differentials like dx as math", () => {
    const result = classifyMath("integrate dx over dt.");
    expect(result.runs.length).toBeGreaterThan(0);
    const runText = result.runs.map((run) => run.map((t) => t.text).join(" ")).join(" ");
    expect(runText).toContain("dx");
    expect(runText).toContain("dt");
  });

  it("does not treat URLs containing math-like text as math", () => {
    for (const url of ["https://example.com/x^2", "example.com/x^2"]) {
      const result = classifyMath(`See ${url} for details.`);
      expect(result.ranges).toHaveLength(0);
      expect(result.html).not.toContain('class="render-latex"');
    }
  });

  it("does not treat emails containing math-like text as math", () => {
    const result = classifyMath("winston.r.cai@gmail.com");

    expect(result.ranges).toHaveLength(0);
    expect(result.html).not.toContain('class="render-latex"');
  });

  it("does not treat punctuation-wrapped URLs as math", () => {
    const result = classifyMath(
      "(https://community.wolfram.com/groups/-/m/t/3503047).",
    );

    expect(result.ranges).toHaveLength(0);
    expect(result.html).not.toContain('class="render-latex"');
  });

  it("does not treat punctuation-wrapped emails as math", () => {
    const result = classifyMath("(winston.r.cai@gmail.com).");

    expect(result.ranges).toHaveLength(0);
    expect(result.html).not.toContain('class="render-latex"');
  });

  it("does not treat phone numbers as math", () => {
    for (const phoneNumber of [
      "+1 123 456 7890",
      "(123) 456-7890",
      "123-456-7890",
      "123.456.7890",
    ]) {
      const result = classifyMath(`Call ${phoneNumber}.`);

      expect(result.ranges).toHaveLength(0);
      expect(result.html).not.toContain('class="render-latex"');
    }
  });

  it("does not send pasted HTML markup from console logs to the math parser", () => {
    const text = `html: '<p>Eee</p><p><span style="color: rgb(0, 0, 0); font-size: 11pt; font-family: Arial, sans-serif;"><mark style="background-color: transparent;">1</mark></span></p>'`;

    expect(classifyMath(text).candidates).toHaveLength(0);
    expect(classifyMath('x<y and x^2').candidates).toEqual(
      expect.arrayContaining([expect.objectContaining({ confidence: "definite" })]),
    );
  });

  it("does not expand a math range across text punctuation", () => {
    const result = classifyMath("x.");

    expect(result.ranges).toEqual([{ start: 0, end: 1 }]);
    expect(result.html).toBe('<span class="render-latex">x</span>.');
  });

  it("keeps decimal points between digits in math without including sentence punctuation", () => {
    expect(classifyMath("14/11.8=").html).toBe(
      '<span class="render-latex">14/11.8=</span>',
    );
    expect(classifyMath("14/11.8=.").html).toBe(
      '<span class="render-latex">14/11.8=</span>.',
    );
    expect(classifyMath("x=1.25 ").html).toBe(
      '<span class="render-latex">x=1.25</span> ',
    );
  });

  it("marks strong math syntax as definite", () => {
    for (const text of ["sin(x)", "sqrt(x)", "x^2", "x=3", "v=a*t", "x'+y", "pi", "dx"]) {
      expect(classifyMath(`${text}.`).candidates).toEqual([
        expect.objectContaining({ confidence: "definite" }),
      ]);
    }
  });

  it("marks common abbreviations like W/O and N/A as potential, not definite", () => {
    for (const text of ["W/O", "w/o", "B/C", "n/b", "C/O", "A/C", "T/F"]) {
      expect(classifyMath(`Price: ${text}.`).candidates).toEqual([
        expect.objectContaining({ confidence: "potential", reason: "common-abbreviation" }),
      ]);
    }
    expect(classifyMath("Price: N/A.").candidates).toHaveLength(0);
    expect(classifyMath("x/y.").candidates).toEqual([
      expect.objectContaining({ confidence: "definite" }),
    ]);
    expect(classifyMath("x = N/A.").candidates).toEqual([
      expect.objectContaining({ confidence: "definite" }),
    ]);
  });

  it("marks context-dependent candidates as potential", () => {
    for (const text of [
      "School year 2026-2027.",
      "About 3,500 characters",
      "SAT - 1560 (790 Math, 770 Reading)",
      "AP Physics C: Mechanics - 5",
    ]) {
      expect(classifyMath(text).candidates).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ confidence: "potential" }),
        ]),
      );
    }
  });
});

describe("classifyMath with spaced function limits", () => {
  it("keeps 'int _(-oo)^(oo)E' as one definite math range", () => {
    for (const text of ["int _(-oo)^(oo)E", "sum _(n=1)^(oo)1/n^2", "lim _(x->0)sin(x)/x"]) {
      expect(classifyMath(text).candidates).toEqual([
        expect.objectContaining({ start: 0, end: text.length, confidence: "definite" }),
      ]);
    }
  });

  it("does not treat a function word followed by prose as math", () => {
    expect(classifyMath("the int and the sum are 3").candidates).toEqual([]);
  });
});
