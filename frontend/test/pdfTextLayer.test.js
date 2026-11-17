import { describe, it, expect, vi, afterEach } from "vitest";
import { collectWordBoxes, placeBox, addInvisibleTextLayer } from "../src/pdfTextLayer.js";

const geometry = {
  canvasWidthPx: 1360,
  rootWidthPx: 680,
  innerWidthMm: 180,
  innerHeightMm: 267,
  margin: { top: 15, left: 15 },
};

describe("placeBox", () => {
  it("maps a box on the first page into millimetres including margins", () => {
    const placed = placeBox({ left: 68, top: 100, width: 34, height: 10 }, geometry);
    const mmPerCssPx = 180 / 680;
    expect(placed.page).toBe(0);
    expect(placed.x).toBeCloseTo(15 + 68 * mmPerCssPx, 5);
    expect(placed.top).toBeCloseTo(15 + 100 * mmPerCssPx, 5);
    expect(placed.width).toBeCloseTo(34 * mmPerCssPx, 5);
  });

  it("moves boxes below the page height onto the next page and resets the offset", () => {
    const canvasPageHeight = Math.floor(1360 * (267 / 180));
    const cssPageHeight = canvasPageHeight / 2;
    const placed = placeBox({ left: 0, top: cssPageHeight + 50, width: 10, height: 10 }, geometry);
    expect(placed.page).toBe(1);
    expect(placed.top).toBeCloseTo(15 + 50 * (180 / 680), 5);
  });
});

describe("collectWordBoxes", () => {
  afterEach(() => vi.restoreAllMocks());

  it("collects one box per word, one per math span, and skips style text and math internals", () => {
    const root = document.createElement("div");
    root.innerHTML =
      '<style>p { color: red }</style><p>alpha beta <span class="render-latex"><span class="katex">x</span>' +
      '<annotation encoding="application/x-tex">x^2</annotation></span></p>';
    root.getBoundingClientRect = () => ({ left: 0, top: 0, width: 680, height: 500 });
    vi.spyOn(Range.prototype, "getClientRects").mockReturnValue([{ left: 10, top: 20, width: 50, height: 12 }]);
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue({ left: 100, top: 20, width: 30, height: 14 });
    root.getBoundingClientRect = () => ({ left: 0, top: 0, width: 680, height: 500 });

    const { boxes, rootWidthPx } = collectWordBoxes(root);
    expect(rootWidthPx).toBe(680);
    expect(boxes.map((box) => box.text).sort()).toEqual(["alpha", "beta", "x^2"]);
  });
});

describe("addInvisibleTextLayer", () => {
  it("writes invisible text stretched to the measured width on the right page", () => {
    const pdf = {
      getNumberOfPages: () => 2,
      setPage: vi.fn(),
      setFontSize: vi.fn(),
      getTextWidth: () => 10,
      text: vi.fn(),
    };
    const cssPageHeight = Math.floor(1360 * (267 / 180)) / 2;
    const collected = {
      rootWidthPx: 680,
      boxes: [
        { text: "word", left: 0, top: 10, width: 68, height: 10 },
        { text: "later", left: 0, top: cssPageHeight + 10, width: 68, height: 10 },
        { text: "gone", left: 0, top: cssPageHeight * 5, width: 68, height: 10 },
      ],
    };
    const { rootWidthPx, ...config } = { ...geometry };
    const stats = addInvisibleTextLayer(pdf, collected, config);
    expect(stats).toEqual({ written: 2, offPage: 1, unmeasurable: 0 });
    expect(pdf.setPage).toHaveBeenNthCalledWith(1, 1);
    expect(pdf.setPage).toHaveBeenNthCalledWith(2, 2);
    const [, , , options] = pdf.text.mock.calls[0];
    expect(options.renderingMode).toBe("invisible");
    expect(options.horizontalScale).toBeCloseTo((68 * (180 / 680)) / 10, 5);
  });
});
