const SKIPPED_TAGS = new Set(["STYLE", "SCRIPT", "NOSCRIPT"]);
const BASELINE_FRACTION = 0.8;
const MM_PER_INCH = 25.4;
const POINTS_PER_INCH = 72;
const MIN_HORIZONTAL_SCALE = 0.05;
const MAX_HORIZONTAL_SCALE = 20;

function isVisibleRect(rect) {
  return rect.width > 0 && rect.height > 0;
}

function mathSourceText(mathElement) {
  const annotation = mathElement.querySelector('annotation[encoding="application/x-tex"]');
  return (annotation?.textContent || mathElement.textContent || "").trim();
}

function rangeRects(textNode, start, end) {
  const range = document.createRange();
  range.setStart(textNode, start);
  range.setEnd(textNode, end);
  return [...range.getClientRects()].filter(isVisibleRect);
}

/** A word that wraps over several lines yields one fragment per line. */
function wordFragments(textNode, start, end, containerTop, containerLeft) {
  const text = textNode.data.slice(start, end);
  const rects = rangeRects(textNode, start, end);
  const toBox = (fragmentText, rect) => ({
    text: fragmentText,
    left: rect.left - containerLeft,
    top: rect.top - containerTop,
    width: rect.width,
    height: rect.height,
  });
  if (rects.length <= 1) return rects.length ? [toBox(text, rects[0])] : [];

  const fragments = [];
  let current = null;
  for (let offset = start; offset < end; offset += 1) {
    const [rect] = rangeRects(textNode, offset, offset + 1);
    if (!rect) continue;
    const char = textNode.data[offset];
    if (current && Math.abs(rect.top - current.rect.top) < rect.height / 2) {
      current.text += char;
      current.rect = {
        left: current.rect.left,
        top: current.rect.top,
        height: current.rect.height,
        width: rect.left + rect.width - current.rect.left,
      };
    } else {
      if (current) fragments.push(toBox(current.text, current.rect));
      current = { text: char, rect };
    }
  }
  if (current) fragments.push(toBox(current.text, current.rect));
  return fragments;
}

/** Reads each visible word's rectangle from the laid-out DOM, in CSS px relative to the root. */
export function collectWordBoxes(root) {
  const rootRect = root.getBoundingClientRect();
  const boxes = [];
  const stats = { words: 0, math: 0, skippedTextNodes: 0 };

  for (const math of root.querySelectorAll(".render-latex")) {
    const rect = math.getBoundingClientRect();
    const text = mathSourceText(math);
    if (!text || !isVisibleRect(rect)) continue;
    boxes.push({
      text,
      left: rect.left - rootRect.left,
      top: rect.top - rootRect.top,
      width: rect.width,
      height: rect.height,
    });
    stats.math += 1;
  }

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || SKIPPED_TAGS.has(parent.tagName) || parent.closest(".render-latex")) {
      stats.skippedTextNodes += 1;
      continue;
    }
    for (const match of node.data.matchAll(/\S+/g)) {
      const fragments = wordFragments(node, match.index, match.index + match[0].length, rootRect.top, rootRect.left);
      boxes.push(...fragments);
      stats.words += fragments.length;
    }
  }

  console.info(
    `[pdf] text layer: collected words=${stats.words} math=${stats.math} skippedTextNodes=${stats.skippedTextNodes} rootWidthPx=${rootRect.width}`,
  );
  return { boxes, rootWidthPx: rootRect.width };
}

/** Maps a DOM box (CSS px in the container) to a PDF page and millimetre rectangle. */
export function placeBox(box, geometry) {
  const { canvasWidthPx, rootWidthPx, innerWidthMm, innerHeightMm, margin } = geometry;
  const canvasPxPerCssPx = canvasWidthPx / rootWidthPx;
  const mmPerCanvasPx = innerWidthMm / canvasWidthPx;
  const canvasPageHeightPx = Math.floor(canvasWidthPx * (innerHeightMm / innerWidthMm));

  const canvasTop = box.top * canvasPxPerCssPx;
  const page = Math.floor(canvasTop / canvasPageHeightPx);
  const topInPagePx = canvasTop - page * canvasPageHeightPx;
  return {
    page,
    x: margin.left + box.left * canvasPxPerCssPx * mmPerCanvasPx,
    top: margin.top + topInPagePx * mmPerCanvasPx,
    width: box.width * canvasPxPerCssPx * mmPerCanvasPx,
    height: box.height * canvasPxPerCssPx * mmPerCanvasPx,
  };
}

/** Writes invisible text over the page bitmaps, stretching each word to its measured width. */
export function addInvisibleTextLayer(pdf, collected, geometry) {
  const pageCount = pdf.getNumberOfPages();
  console.info(
    `[pdf] text layer config: boxes=${collected.boxes.length} pdfPages=${pageCount} geometry=${JSON.stringify(geometry)}`,
  );
  const stats = { written: 0, offPage: 0, unmeasurable: 0 };

  for (const box of collected.boxes) {
    const placed = placeBox(box, { ...geometry, rootWidthPx: collected.rootWidthPx });
    if (placed.page < 0 || placed.page >= pageCount) {
      stats.offPage += 1;
      continue;
    }
    pdf.setPage(placed.page + 1);
    pdf.setFontSize((placed.height * POINTS_PER_INCH) / MM_PER_INCH);
    const naturalWidth = pdf.getTextWidth(box.text);
    if (!(naturalWidth > 0)) {
      stats.unmeasurable += 1;
      continue;
    }
    const horizontalScale = Math.min(MAX_HORIZONTAL_SCALE, Math.max(MIN_HORIZONTAL_SCALE, placed.width / naturalWidth));
    pdf.text(box.text, placed.x, placed.top + placed.height * BASELINE_FRACTION, {
      renderingMode: "invisible",
      horizontalScale,
    });
    stats.written += 1;
  }

  console.info(
    `[pdf] text layer: written=${stats.written} offPage=${stats.offPage} unmeasurable=${stats.unmeasurable}`,
  );
  return stats;
}
