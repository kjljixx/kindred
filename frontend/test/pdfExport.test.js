import { describe, it, expect, vi, beforeEach } from "vitest";

const html2pdfCalls = vi.hoisted(() => ({ container: null, paginated: null, textLayer: null }));

vi.mock("../src/pdfPagination.js", () => ({
  decodeImages: async () => {},
  keepInlineObjectsOffPageBreaks: (root, pageHeightPx) => {
    html2pdfCalls.paginated = { root, pageHeightPx };
  },
}));

vi.mock("../src/pdfTextLayer.js", () => ({
  collectWordBoxes: () => ({ boxes: [{ text: "hi" }], rootWidthPx: 680 }),
  addInvisibleTextLayer: (pdf, collected, geometry) => {
    html2pdfCalls.textLayer = { pdf, collected, geometry };
  },
}));

vi.mock("html2pdf.js", () => ({
  default: () => ({
    set: () => ({
      from: (container) => {
        html2pdfCalls.container = container;
        let pending = Promise.resolve();
        const worker = {
          prop: {
            container,
            pdf: { id: "pdf" },
            canvas: { width: 1360 },
            pageSize: { inner: { width: 180, height: 267, px: { height: 1000 } } },
          },
          toContainer: () => worker,
          toPdf: () => worker,
          then: (callback) => {
            pending = pending.then(() => callback.call(worker));
            return worker;
          },
          outputPdf: async () => (await pending, new Blob(["pdf"])),
        };
        return worker;
      },
    }),
  }),
}));

import { htmlToPdfBlob } from "../src/pandocConvert.js";

describe("htmlToPdfBlob image sizing", () => {
  beforeEach(() => {
    html2pdfCalls.container = null;
    html2pdfCalls.paginated = null;
    html2pdfCalls.textLayer = null;
  });

  it("caps images at the page content width so wide images are not clipped", async () => {
    await htmlToPdfBlob('<p><img src="data:image/png;base64,AAAA" width="1600" height="900"></p>');
    const css = html2pdfCalls.container.querySelector("style").textContent;
    expect(css).toMatch(/img\s*\{[^}]*max-width:\s*100%/);
    expect(css).toMatch(/img\s*\{[^}]*height:\s*auto/);
  });

  it("caps image height at one page so tall images are not split", async () => {
    await htmlToPdfBlob('<p><img src="data:image/png;base64,AAAA"></p>');
    const css = html2pdfCalls.container.querySelector("style").textContent;
    expect(css).toMatch(/img\s*\{[^}]*max-height:\s*250mm/);
  });

  it("moves images and math off page breaks using the page height html2pdf reports", async () => {
    await htmlToPdfBlob("<p>text</p>");
    expect(html2pdfCalls.paginated.pageHeightPx).toBe(1000);
  });

  it("adds a selectable text layer sized from the canvas and page geometry", async () => {
    await htmlToPdfBlob("<p>hi</p>");
    expect(html2pdfCalls.textLayer.collected.boxes).toHaveLength(1);
    expect(html2pdfCalls.textLayer.geometry).toEqual({
      canvasWidthPx: 1360,
      innerWidthMm: 180,
      innerHeightMm: 267,
      margin: { top: 15, left: 15 },
    });
  });
});
