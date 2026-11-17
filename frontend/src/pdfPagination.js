const INLINE_OBJECT_SELECTOR = "img, .render-latex";
const LINE_SLACK_PX = 4;
const MAX_PUSH_PASSES = 4;

export async function decodeImages(root) {
  const images = [...root.querySelectorAll("img")];
  const failures = [];
  await Promise.all(
    images.map((img) =>
      Promise.resolve(img.decode?.()).catch((error) => failures.push(error?.message || String(error))),
    ),
  );
  console.info(`[pdf] decoded ${images.length - failures.length}/${images.length} images`);
  if (failures.length) console.warn("[pdf] image decode failures:", failures);
}

function pageSpan(root, element, pageHeightPx) {
  const rect = element.getBoundingClientRect();
  const top = rect.top - root.getBoundingClientRect().top;
  return {
    top,
    height: rect.height,
    straddlesPageBreak:
      Math.floor(top / pageHeightPx) !== Math.floor((top + rect.height - 0.01) / pageHeightPx),
  };
}

function createLineSpacer() {
  const spacer = document.createElement("span");
  spacer.style.cssText = "display:inline-block;width:0;vertical-align:bottom;";
  return spacer;
}

/**
 * Pushes the line holding an image or math span onto the next page when a page break would cut it.
 * A zero-width bottom-aligned spacer grows the line box upward, which shifts the whole line down.
 */
export function keepInlineObjectsOffPageBreaks(root, pageHeightPx) {
  console.info(
    `[pdf] pagination config: pageHeightPx=${pageHeightPx} selector="${INLINE_OBJECT_SELECTOR}" slackPx=${LINE_SLACK_PX}`,
  );
  const stats = { checked: 0, pushed: 0, oversized: 0, unresolved: 0 };

  for (const element of root.querySelectorAll(INLINE_OBJECT_SELECTOR)) {
    stats.checked += 1;
    let span = pageSpan(root, element, pageHeightPx);
    if (!span.straddlesPageBreak) continue;
    if (span.height > pageHeightPx) {
      stats.oversized += 1;
      continue;
    }

    const spacer = createLineSpacer();
    element.before(spacer);
    let spacerHeight = span.height;
    for (let pass = 0; pass < MAX_PUSH_PASSES && span.straddlesPageBreak; pass += 1) {
      spacerHeight += pageHeightPx - (span.top % pageHeightPx) + LINE_SLACK_PX;
      spacer.style.height = `${spacerHeight}px`;
      span = pageSpan(root, element, pageHeightPx);
    }

    if (span.straddlesPageBreak) {
      spacer.remove();
      stats.unresolved += 1;
      console.warn(`[pdf] could not move <${element.tagName.toLowerCase()}> off a page break; top=${span.top}`);
    } else {
      stats.pushed += 1;
    }
  }

  console.info(
    `[pdf] pagination: checked=${stats.checked} pushed=${stats.pushed} oversized=${stats.oversized} unresolved=${stats.unresolved}`,
  );
  return stats;
}
