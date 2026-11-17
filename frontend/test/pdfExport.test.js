import { describe, it, expect, vi, beforeEach } from "vitest";

const html2pdfCalls = vi.hoisted(() => ({ container: null, paginated: null }));

vi.mock("../src/pdfPagination.js", () => ({
  decodeImages: async () => {},
  keepInlineObjectsOffPageBreaks: (root, pageHeightPx) => {
    html2pdfCalls.paginated = { root, pageHeightPx };
  },
}));

vi.mock("html2pdf.js", () => ({
  default: () => ({
    set: () => ({
      from: (container) => {
        html2pdfCalls.container = container;
        const worker = {
          prop: { container, pageSize: { inner: { px: { height: 1000 } } } },
          toContainer: () => worker,
          then: (callback) => {
            const pending = callback.call(worker);
            return { outputPdf: async () => (await pending, new Blob(["pdf"])) };
          },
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
});
