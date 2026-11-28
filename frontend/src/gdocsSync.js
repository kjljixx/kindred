import DOMPurify from "dompurify";
import { toHast } from "@googleworkspace/google-docs-hast";
import { unified } from "unified";
import rehypeStringify from "rehype-stringify";
import { blockToHtml, htmlToDoc, normalizeDoc } from "./kindredSchema.js";
import { EditorState } from "@tiptap/pm/state";
import { debugEvent } from "./debug.js";
import { invertColor, invertColorForRoundTrip, invertStyleDeclaration, parseColor } from "./colorInvert.js";

export function googleDocumentIdFromUrl(value) {
  const match = /^https:\/\/docs\.google\.com\/document\/d\/([a-zA-Z0-9_-]+)/.exec(
    String(value || "").trim(),
  );
  return match?.[1] || null;
}

function summarizeProseMirrorDocument(document) {
  const json = document?.toJSON?.() || document || {};
  const content = json.content || [];
  return {
    topLevelTypes: content.map((node) => node.type),
    textLength: JSON.stringify(json).match(/"text":"([^"]*)"/g)
      ?.reduce((length, entry) => length + entry.length, 0) || 0,
  };
}

function summarizeGoogleDocument(document) {
  const content = document?.body?.content || [];
  return {
    blockCount: content.length,
    paragraphTexts: content
      .filter((block) => block.paragraph)
      .map((block) => block.paragraph.elements
        .map((element) => element.textRun?.content || "")
        .join("").trim())
      .filter(Boolean)
      .slice(0, 12),
    tableCount: content.filter((block) => block.table).length,
  };
}

function linkedGoogleTextStyles(value, styles = []) {
  if (Array.isArray(value)) {
    value.forEach((item) => linkedGoogleTextStyles(item, styles));
  } else if (value && typeof value === "object") {
    if (value.textRun?.textStyle?.link) styles.push(value.textRun.textStyle);
    Object.values(value).forEach((item) => linkedGoogleTextStyles(item, styles));
  }
  return styles;
}

function addEditorFontFallback(source) {
  source.body.querySelectorAll("[style]").forEach((element) => {
    const family = element.style.fontFamily;
    if (!family || family.includes("var(--font-content)")) return;
    element.style.fontFamily = `${family}, var(--font-content)`;
  });
}

function invertGoogleDocumentColors(source) {
  source.body.querySelectorAll("[style]").forEach((element) => {
    element.setAttribute("style", invertStyleDeclaration(element.getAttribute("style")));
  });
}

function normalizeGoogleParagraphAlignment(source) {
  const editorAlignments = { start: "left", end: "right" };
  source.body.querySelectorAll("[style]").forEach((element) => {
    const alignment = editorAlignments[element.style.textAlign];
    if (alignment) element.style.textAlign = alignment;
  });
}

function restoreGoogleRepeatedSpaces(source) {
  const walker = source.createTreeWalker(source.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    walker.currentNode.data = walker.currentNode.data.replaceAll("  ", "  ");
  }
}

function restoreGoogleLineBreaks(source) {
  const walker = source.createTreeWalker(source.body, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  while (walker.nextNode()) {
    if (walker.currentNode.data.includes(GOOGLE_DOCS_LINE_BREAK)) textNodes.push(walker.currentNode);
  }
  textNodes.forEach((textNode) => {
    const parts = textNode.data.split(GOOGLE_DOCS_LINE_BREAK);
    const fragment = source.createDocumentFragment();
    parts.forEach((part, index) => {
      if (index > 0) fragment.append(source.createElement("br"));
      if (part) fragment.append(source.createTextNode(part));
    });
    textNode.replaceWith(fragment);
  });
}

const GOOGLE_ALIGNMENT_TO_EDITOR_CSS = { CENTER: "center", END: "right", JUSTIFIED: "justify" };

function bulletParagraphs(value, paragraphs = []) {
  if (Array.isArray(value)) {
    value.forEach((item) => bulletParagraphs(item, paragraphs));
  } else if (value && typeof value === "object") {
    if (value.paragraph?.bullet) paragraphs.push(value.paragraph);
    Object.values(value).forEach((item) => bulletParagraphs(item, paragraphs));
  }
  return paragraphs;
}

/** google-docs-hast drops the paragraph style of bullet paragraphs, so the alignment of list items is restored from the Google document. */
function restoreListItemAlignments(source, document) {
  const paragraphs = bulletParagraphs(document);
  const items = [...source.body.querySelectorAll("li")];
  if (paragraphs.length !== items.length) {
    debugEvent("gdocsSync", "list-item-alignment-skipped", { bulletParagraphs: paragraphs.length, listItems: items.length });
    return;
  }
  let restoredCount = 0;
  items.forEach((item, index) => {
    const alignment = GOOGLE_ALIGNMENT_TO_EDITOR_CSS[paragraphs[index].paragraphStyle?.alignment];
    const content = [...item.childNodes].filter((node, position, nodes) =>
      !nodes.slice(0, position + 1).some((earlier) => earlier.nodeType === 1 && earlier.matches("ul, ol")));
    if (!alignment || !content.length) return;
    const paragraph = source.createElement("p");
    paragraph.style.textAlign = alignment;
    content[0].before(paragraph);
    paragraph.append(...content);
    restoredCount += 1;
  });
  if (restoredCount) debugEvent("gdocsSync", "list-item-alignments-restored", { restoredCount });
}

function giveNestedOnlyListItemsAParagraph(source) {
  source.body.querySelectorAll("li").forEach((item) => {
    if (!item.firstElementChild?.matches("ul, ol") || item.firstChild !== item.firstElementChild) return;
    item.prepend(source.createElement("p"));
  });
}

function matchNestedListTagsToOutermostList(source) {
  let changedCount = 0;
  source.body.querySelectorAll("li > ul, li > ol").forEach((nestedList) => {
    const outerTag = nestedList.parentElement.parentElement.tagName;
    if (nestedList.tagName === outerTag) return;
    const replacement = source.createElement(outerTag);
    for (const attribute of nestedList.attributes) replacement.setAttribute(attribute.name, attribute.value);
    replacement.append(...nestedList.childNodes);
    nestedList.replaceWith(replacement);
    changedCount += 1;
  });
  if (changedCount) debugEvent("gdocsSync", "nested-list-types-matched-to-parent", { changedCount });
}

function preserveWhitespaceRuns(root) {
  root.querySelectorAll("p, li, td, th").forEach((block) => {
    if (block.querySelector("p, li, td, th") || !/\t| {2}/.test(block.textContent)) return;
    block.style.whiteSpace = "pre-wrap";
  });
}

const GOOGLE_DOCS_DEFAULT_LINK_COLOR = [17, 85, 204];

/** Google reports its default link blue on every link; any other color was chosen by the author. */
function chosenGoogleLinkColor(textStyle) {
  const rgbColor = textStyle.foregroundColor?.color?.rgbColor;
  if (!rgbColor) return null;
  const channels = [rgbColor.red, rgbColor.green, rgbColor.blue].map((channel) => Math.round((channel ?? 0) * 255));
  if (channels.every((channel, index) => channel === GOOGLE_DOCS_DEFAULT_LINK_COLOR[index])) return null;
  return invertColor(`rgb(${channels.join(", ")})`);
}

function restoreLinkedGoogleTextStyles(source, document) {
  const styles = linkedGoogleTextStyles(document);
  source.body.querySelectorAll("a").forEach((link, index) => {
    const textStyle = styles[index];
    if (!textStyle) return;

    const css = {};
    const color = chosenGoogleLinkColor(textStyle);
    if (color) css.color = color;
    if (textStyle.fontSize) {
      css.fontSize = `${textStyle.fontSize.magnitude}${String(textStyle.fontSize.unit).toLowerCase()}`;
    }
    if (textStyle.weightedFontFamily?.fontFamily) {
      css.fontFamily = textStyle.weightedFontFamily.fontFamily;
    }
    if (textStyle.weightedFontFamily?.weight) {
      css.fontWeight = String(textStyle.weightedFontFamily.weight);
    }
    if (Object.keys(css).length) {
      const span = source.createElement("span");
      Object.assign(span.style, css);
      link.replaceWith(span);
      span.append(link);
    }

    const wrappers = [
      [textStyle.bold, "strong"],
      [textStyle.italic, "i"],
      [textStyle.strikethrough, "s"],
      [textStyle.baselineOffset === "SUPERSCRIPT", "sup"],
      [textStyle.baselineOffset === "SUBSCRIPT", "sub"],
    ];
    let outermost = link.parentElement?.tagName === "SPAN" ? link.parentElement : link;
    wrappers.forEach(([enabled, tagName]) => {
      if (!enabled) return;
      const wrapper = source.createElement(tagName);
      outermost.replaceWith(wrapper);
      wrapper.append(outermost);
      outermost = wrapper;
    });
  });
}

/**
 * google-docs-hast keeps a level-0 item in the open list when the nested item before it has the same Google list id,
 * even if that id differs from the open list's. Such an item and the rest of its Google list get a list id of their own.
 */
function separateTopLevelListsSharedWithNestedItems(document) {
  const content = document.body?.content;
  if (!content) return document;
  const lists = { ...document.lists };
  let separatedCount = 0;
  let openListId = null;
  let previousListId = null;
  let previousNestingLevel = 0;
  let separation = null;
  const separated = content.map((element) => {
    const bullet = element.paragraph?.bullet;
    if (!bullet) {
      openListId = null;
      previousListId = null;
      separation = null;
      return element;
    }
    const nestingLevel = bullet.nestingLevel ?? 0;
    const sharesNestedItemList = !nestingLevel && previousNestingLevel && previousListId === bullet.listId;
    if (sharesNestedItemList && openListId !== null && openListId !== bullet.listId && separation?.from !== bullet.listId) {
      separation = { from: bullet.listId, to: `${bullet.listId}+separate` };
      lists[separation.to] = lists[bullet.listId];
      separatedCount += 1;
    }
    previousListId = bullet.listId;
    previousNestingLevel = nestingLevel;
    if (!nestingLevel) openListId = bullet.listId;
    if (separation?.from !== bullet.listId) return element;
    return { ...element, paragraph: { ...element.paragraph, bullet: { ...bullet, listId: separation.to } } };
  });
  if (!separatedCount) return document;
  debugEvent("gdocsSync", "separated-lists-sharing-nested-items", { separatedCount });
  return { ...document, lists, body: { ...document.body, content: separated } };
}

/**
 * google-docs-hast starts a new top-level list when a level-0 item follows an item of another Google list.
 * That happens after a nested item whose list type differs from its parent's, so such items are moved
 * onto one synthetic list that keeps each item's own glyphs.
 */
export function joinListsAroundNestedLists(source) {
  const document = separateTopLevelListsSharedWithNestedItems(source);
  const content = document.body?.content;
  if (!content) return document;
  const lists = { ...document.lists };
  const joined = [...content];
  let joinedCount = 0;
  const bulletOf = (index) => joined[index]?.paragraph?.bullet;
  const setListId = (index, listId) => {
    const element = joined[index];
    joined[index] = { ...element, paragraph: { ...element.paragraph, bullet: { ...element.paragraph.bullet, listId } } };
  };
  let groupListId = null;
  content.forEach((element, index) => {
    const bullet = element.paragraph?.bullet;
    if (!bullet) {
      groupListId = null;
      return;
    }
    if (bullet.nestingLevel) return;
    const previous = bulletOf(index - 1);
    if (groupListId === bullet.listId && previous.listId !== bullet.listId) {
      if (previous.nestingLevel) {
        const syntheticListId = `${previous.listId}+${bullet.listId}`;
        const previousLevels = lists[previous.listId].listProperties.nestingLevels;
        const [firstLevel] = lists[bullet.listId].listProperties.nestingLevels;
        lists[syntheticListId] = {
          ...lists[previous.listId],
          listProperties: { ...lists[previous.listId].listProperties, nestingLevels: [firstLevel, ...previousLevels.slice(1)] },
        };
        setListId(index - 1, syntheticListId);
        setListId(index, syntheticListId);
      } else {
        setListId(index, previous.listId);
      }
      joinedCount += 1;
    }
    groupListId = bullet.listId;
  });
  if (!joinedCount) return document;
  debugEvent("gdocsSync", "joined-lists-around-nested-lists", { joinedCount });
  return { ...document, lists, body: { ...document.body, content: joined } };
}

const CELL_LIST_SENTINEL_TEXT = "kindred-cell-list-sentinel";

/**
 * google-docs-hast reads the element before every list item, and a cell's first paragraph has none.
 * Cells that open with a list item get a sentinel paragraph in front, removed again after conversion.
 */
function precedeCellListsWithSentinelParagraph(document) {
  let sentinelCount = 0;
  const sentinel = () => ({
    paragraph: {
      paragraphStyle: { namedStyleType: "NORMAL_TEXT" },
      elements: [{ textRun: { content: `${CELL_LIST_SENTINEL_TEXT}
`, textStyle: {} } }],
    },
  });
  const withSentinels = (content) => content?.map((element) => {
    const cells = element.table?.tableRows.map((row) => ({
      ...row,
      tableCells: row.tableCells.map((cell) => {
        const content = withSentinels(cell.content);
        const opensWithListItem = Boolean(cell.content?.[0]?.paragraph?.bullet);
        if (opensWithListItem) sentinelCount += 1;
        return { ...cell, content: opensWithListItem ? [sentinel(), ...content] : content };
      }),
    }));
    return cells ? { ...element, table: { ...element.table, tableRows: cells } } : element;
  });
  const content = withSentinels(document.body?.content);
  if (!sentinelCount) return document;
  debugEvent("gdocsSync", "cell-list-sentinels-added", { sentinelCount });
  return { ...document, body: { ...document.body, content } };
}

function removeCellListSentinels(source) {
  source.body.querySelectorAll("td > p").forEach((paragraph) => {
    if (paragraph.textContent === CELL_LIST_SENTINEL_TEXT) paragraph.remove();
  });
}

export function googleDocumentToKindredHtml(document) {
  const hast = toHast(precedeCellListsWithSentinelParagraph(joinListsAroundNestedLists(document)));
  const sourceHtml = unified().use(rehypeStringify).stringify(hast);
  const source = new DOMParser().parseFromString(sourceHtml, "text/html");
  removeCellListSentinels(source);
  invertGoogleDocumentColors(source);
  normalizeGoogleParagraphAlignment(source);
  restoreListItemAlignments(source, document);
  restoreGoogleRepeatedSpaces(source);
  restoreGoogleLineBreaks(source);
  restoreLinkedGoogleTextStyles(source, document);
  giveNestedOnlyListItemsAParagraph(source);
  matchNestedListTagsToOutermostList(source);
  addEditorFontFallback(source);
  source.body.querySelectorAll("h1, h2, h3, h4, h5, h6").forEach((heading) => {
    const paragraph = source.createElement("p");
    for (const attribute of heading.attributes) paragraph.setAttribute(attribute.name, attribute.value);
    paragraph.innerHTML = heading.innerHTML;
    heading.replaceWith(paragraph);
  });
  source.body.querySelectorAll("strong [style]").forEach((element) => {
    if (["400", "normal"].includes(element.style.fontWeight)) {
      element.style.removeProperty("font-weight");
    }
  });
  source.body.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6").forEach((block) => {
    const walker = source.createTreeWalker(block, NodeFilter.SHOW_TEXT, {
      acceptNode: (text) => text.parentElement.closest("p, li, h1, h2, h3, h4, h5, h6") === block
        ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT,
    });
    let firstText = null;
    let finalText = null;
    while (walker.nextNode()) {
      firstText ??= walker.currentNode;
      finalText = walker.currentNode;
    }
    const toNbsp = (spaces) => "\u00a0".repeat(spaces.length);
    if (firstText) firstText.data = firstText.data.replace(/^ +/, toNbsp);
    if (finalText) finalText.data = finalText.data.replace(/ +$/, toNbsp);
  });
  preserveWhitespaceRuns(source.body);
  const documentJson = htmlToDoc(DOMPurify.sanitize(source.body.innerHTML));
  const html = documentJson.content.map((block) => blockToHtml(block)).join("") || "<p></p>";
  if (!/\t| (?:<[^>]*>)* /.test(html)) return html;
  const output = new DOMParser().parseFromString(html, "text/html");
  preserveWhitespaceRuns(output.body);
  return output.body.innerHTML;
}

const MAX_REPORTED_BLOCK_MISMATCHES = 5;
const GOOGLE_DOCS_DEFAULT_FONT_FAMILY = "arial";

function comparableTextStyleAttrs(attrs) {
  const fontSize = cssFontSizeToGoogleSize(attrs.fontSize);
  const fontFamily = String(attrs.fontFamily || "").split(",")[0].replace(/["']/g, "").trim().toLowerCase();
  return {
    ...attrs,
    fontSize: fontSize ? `${fontSize.magnitude}pt` : attrs.fontSize,
    fontFamily: fontFamily === GOOGLE_DOCS_DEFAULT_FONT_FAMILY ? "" : fontFamily,
  };
}

function comparableMarks(marks = []) {
  const comparable = marks
    .map((mark) => (mark.type === "textStyle" ? { ...mark, attrs: comparableTextStyleAttrs(mark.attrs) } : mark))
    .filter((mark) => mark.type !== "textStyle" || Object.values(mark.attrs).some(Boolean));
  return comparable.length ? comparable : undefined;
}

function mergeAdjacentText(nodes, node) {
  const previous = nodes.at(-1);
  if (previous?.type === "text" && node.type === "text" && JSON.stringify(previous.marks) === JSON.stringify(node.marks)) {
    previous.text += node.text;
  } else {
    nodes.push(node);
  }
  return nodes;
}

/** Hides differences that Google Docs and the pull introduce on their own: edge whitespace encodings, font size units, font fallbacks, the default font, explicit left alignment (Google's default). */
export function comparableNode(source) {
  const node = source.type === "paragraph" && source.attrs?.textAlign === "left"
    ? { ...source, attrs: { ...source.attrs, textAlign: null } }
    : source;
  if (node.type === "text") return { ...node, marks: comparableMarks(node.marks) };
  if (!node.content) return node;
  const content = node.content.map(comparableNode).reduce(mergeAdjacentText, []);
  const toNbsp = (run) => "\u00a0".repeat(run.length);
  if (content[0]?.type === "text") content[0].text = content[0].text.replace(/^[ \u00a0\u2002]+/, toNbsp);
  if (content.at(-1)?.type === "text") content.at(-1).text = content.at(-1).text.replace(/[ \u00a0\u2002]+$/, toNbsp);
  return { ...node, content };
}

const comparableBlockHtml = (block) => blockToHtml(comparableNode(block));

const COLOR_TOLERANCE_PER_CHANNEL = 3;
const CSS_COLOR_PATTERN = /#[0-9a-f]{8}\b|#[0-9a-f]{6}\b|#[0-9a-f]{3}\b|rgba?\([^)]*\)|hsla?\([^)]*\)/gi;

function colorsWithinTolerance(first, second) {
  const a = parseColor(first);
  const b = parseColor(second);
  if (!a || !b) return first === second;
  return ["r", "g", "b"].every((channel) => Math.abs(a[channel] - b[channel]) <= COLOR_TOLERANCE_PER_CHANNEL);
}

/** Google's lossy light/dark color inversion can shift each channel by a few levels, so colors compare within a tolerance. */
function blocksMatchWithColorTolerance(actual, expected) {
  if (actual === expected) return true;
  if (actual == null || expected == null) return false;
  const actualColors = actual.match(CSS_COLOR_PATTERN) ?? [];
  const expectedColors = expected.match(CSS_COLOR_PATTERN) ?? [];
  return actualColors.length > 0 &&
    actualColors.length === expectedColors.length &&
    actual.replace(CSS_COLOR_PATTERN, "<color>") === expected.replace(CSS_COLOR_PATTERN, "<color>") &&
    actualColors.every((color, index) => colorsWithinTolerance(color, expectedColors[index]));
}

function googleDocumentContentText(elements = []) {
  return elements.map((element) => {
    if (element.paragraph) return (element.paragraph.elements ?? []).map((part) => part.textRun?.content ?? "").join("");
    if (!element.table) return "";
    return element.table.tableRows.flatMap((row) => row.tableCells.map((cell) => googleDocumentContentText(cell.content))).join("");
  }).join("");
}

/** Text of a Google document without whitespace; equals editorDocumentTextDigest of the editor document that Google mirrors. */
export function googleDocumentTextDigest(document) {
  return googleDocumentContentText(document?.body?.content).replace(/\s+/g, "");
}

export function editorDocumentTextDigest(doc) {
  return googleDocsPlainText(doc.content).replace(/\s+/g, "");
}

/** Compares a Google Docs readback with the editor document, block by block, in the form a pull would produce. */
export function compareGoogleDocumentToEditorDoc(googleDocument, expectedDoc) {
  const actualBlocks = htmlToDoc(googleDocumentToKindredHtml(googleDocument)).content.map(comparableBlockHtml);
  const expectedBlocks = normalizeDoc(expectedDoc.toJSON()).content.map(comparableBlockHtml);
  const mismatches = [];
  for (let index = 0; index < Math.max(actualBlocks.length, expectedBlocks.length); index += 1) {
    if (blocksMatchWithColorTolerance(actualBlocks[index], expectedBlocks[index])) continue;
    mismatches.push({
      index,
      expected: expectedBlocks[index] ?? null,
      actual: actualBlocks[index] ?? null,
    });
  }
  return {
    matches: mismatches.length === 0,
    expectedBlockCount: expectedBlocks.length,
    actualBlockCount: actualBlocks.length,
    mismatchCount: mismatches.length,
    mismatches: mismatches.slice(0, MAX_REPORTED_BLOCK_MISMATCHES),
  };
}

export async function pullGoogleDocument(documentId) {
  const query = documentId ? `?documentId=${encodeURIComponent(documentId)}` : "";
  const response = await fetch(`/api/google-docs/document${query}`);
  const payload = await response.json();
  if (!response.ok) {
    const error = new Error(payload.detail || "Google Docs pull failed");
    error.status = response.status;
    throw error;
  }
  return {
    html: googleDocumentToKindredHtml(payload.document),
    revisionId: payload.revisionId,
  };
}

export async function createGoogleDocument(title) {
  const response = await fetch("/api/google-docs/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title }),
  });
  const payload = await response.json();
  if (!response.ok) {
    const error = new Error(payload.detail || "Google Docs create failed");
    error.status = response.status;
    throw error;
  }
  return payload;
}

export async function fetchGoogleDocumentRevision(documentId, { tabId, background, idleSeconds }) {
  const query = new URLSearchParams({
    documentId,
    tabId,
    background: String(background),
    idleSeconds: String(idleSeconds),
  });
  const response = await fetch(`/api/google-docs/revision?${query}`);
  const payload = await response.json();
  if (!response.ok) throw new Error(payload.detail || "Google Docs revision check failed");
  return payload;
}

export function needsGoogleDocsAuthentication(error) {
  return error?.status === 401 ||
    error?.status === 403 ||
    /\b(401|403)\b/.test(String(error?.message || error));
}

function nodeType(node) {
  return node?.type?.name || node?.type;
}

function nodeSize(node) {
  if (node?.nodeSize != null) return node.nodeSize;
  if (nodeType(node) === "text") return String(node.text || "").length;
  if (!node?.content?.length) return 1;
  return 2 + node.content.reduce((size, child) => size + nodeSize(child), 0);
}

function nodeChildren(node) {
  if (Array.isArray(node?.content)) return node.content;
  const children = [];
  node?.forEach?.((child) => children.push(child));
  return children;
}

const GOOGLE_DOCS_LINE_BREAK = "\u000b";

function googleDocsLeafText(node) {
  return nodeType(node) === "mathLive" ? String(node.attrs?.asciiMath || "")
    : nodeType(node) === "hardBreak" ? GOOGLE_DOCS_LINE_BREAK : "";
}

function googleDocsPlainText(content) {
  return content.textBetween(0, content.size, "\n", googleDocsLeafText);
}

export function googleDocsTransactionsFromEditorEvent({
  transaction,
  appendedTransactions = [],
}) {
  const expectedDoc = (appendedTransactions.at(-1) ?? transaction).doc;
  return [transaction, ...appendedTransactions].map((currentTransaction) => ({
    transaction: currentTransaction,
    before: currentTransaction.before,
    expectedDoc,
  }));
}

function isGoogleDocsPlainTextContent(content) {
  return nodeChildren(content).every((node) => ["text", "mathLive", "hardBreak"].includes(nodeType(node)));
}

/**
 * Map PM positions to Google Docs indexes using only PM document structure.
 * Google Docs and JavaScript both use UTF-16 offsets. Lists/styles/links add
 * no Docs index space; paragraphs add one newline; tables add one cell start.
 * Math atoms are represented in Docs by their raw ASCIIMath text.
 */
export function buildProseMirrorToGoogleDocsPositionMap(proseMirrorDoc) {
  const points = new Map();

  function visit(node, pmPosition, googlePosition) {
    const type = nodeType(node);
    points.set(pmPosition, googlePosition);
    if (type === "text") {
      const length = String(node.text || "").length;
      for (let offset = 1; offset <= length; offset += 1) {
        points.set(pmPosition + offset, googlePosition + offset);
      }
      return googlePosition + length;
    }
    if (type === "mathLive") {
      const rawTextLength = String(node.attrs?.asciiMath || "").length;
      points.set(pmPosition + nodeSize(node), googlePosition + rawTextLength);
      return googlePosition + rawTextLength;
    }
    if (type === "image" || type === "hardBreak") {
      points.set(pmPosition + 1, googlePosition + 1);
      return googlePosition + 1;
    }
    if (type === "table") {
      let rowPmPosition = pmPosition + 1;
      let tableGooglePosition = googlePosition + 3;
      const rows = nodeChildren(node);
      for (const [rowIndex, row] of rows.entries()) {
        points.set(rowPmPosition, tableGooglePosition);
        let cellPmPosition = rowPmPosition + 1;
        for (const cell of nodeChildren(row)) {
          tableGooglePosition = visit(cell, cellPmPosition, tableGooglePosition) + 1;
          cellPmPosition += nodeSize(cell);
        }
        points.set(rowPmPosition + nodeSize(row), tableGooglePosition);
        rowPmPosition += nodeSize(row);
        if (rowIndex < rows.length - 1) tableGooglePosition += 1;
      }
      points.set(pmPosition + nodeSize(node), tableGooglePosition);
      return tableGooglePosition;
    }

    let childPmPosition = pmPosition + (type === "doc" ? 0 : 1);
    let childGooglePosition = googlePosition;
    for (const child of nodeChildren(node)) {
      childGooglePosition = visit(child, childPmPosition, childGooglePosition);
      childPmPosition += nodeSize(child);
    }
    if (type === "paragraph") childGooglePosition += 1;
    points.set(pmPosition + nodeSize(node), childGooglePosition);
    return childGooglePosition;
  }

  visit(proseMirrorDoc, 0, 1);
  const positions = [...points.keys()].sort((a, b) => a - b);
  const mapPosition = (position) => {
    const target = Math.max(0, Number(position) || 0);
    let nearest = positions[0] ?? 0;
    for (const candidate of positions) {
      if (candidate > target) break;
      nearest = candidate;
    }
    return points.get(nearest) ?? 1;
  };
  return { mapPosition, points, entries: positions.map((position) => ({ position, index: points.get(position) })) };
}

export function mapProseMirrorPositionToGoogleDocsPosition(proseMirrorDoc, position) {
  return buildProseMirrorToGoogleDocsPositionMap(proseMirrorDoc).mapPosition(position);
}

export function insertedStepText(doc, from, to) {
  const pieces = [];
  doc.nodesBetween(from, to, (node, position) => {
    const closePosition = position + node.nodeSize - 1;
    if (node.isText) {
      pieces.push([Math.max(from, position), node.text.slice(Math.max(from, position) - position, to - position)]);
    } else if (node.isLeaf) {
      pieces.push([position, googleDocsLeafText(node)]);
    } else if (node.isTextblock && closePosition >= from && closePosition < to) {
      pieces.push([closePosition, "\n"]);
    }
  });
  return pieces.sort(([a], [b]) => a - b).map(([, piece]) => piece).join("");
}

export function filterGoogleDocsTransactionSteps(transaction, positionMap) {
  return transaction.steps.filter((step) => {
    const json = step.toJSON();
    const isDeleteOnlyReplace =
      json.stepType === "replace" &&
      json.from < json.to &&
      !json.slice?.content?.length;
    if (!isDeleteOnlyReplace) return true;
    const stepIndex = transaction.steps.indexOf(step);
    const stepDocument = transaction.docs?.[stepIndex];
    if (stepDocument && isAdjacentListJoin(stepDocument, json)) return true;
    const stepPositionMap = stepIndex > 0 && stepDocument ? buildProseMirrorToGoogleDocsPositionMap(stepDocument) : positionMap;
    const mappedStart = stepPositionMap.mapPosition(json.from);
    const mappedEnd = stepPositionMap.mapPosition(json.to);
    if (mappedStart < mappedEnd) return true;
    debugEvent("gdocsSync", "transaction-path", {
      branch: "skipped-empty-delete",
      stepType: json.stepType,
      from: json.from,
      to: json.to,
      mappedStart,
      mappedEnd,
      requestTypes: [],
    });
    return false;
  });
}

function googleWeightedFontFamily(fontFamily, bold) {
  return {
    fontFamily: String(fontFamily).split(",")[0].trim().replace(/^['"]|['"]$/g, ""),
    ...(bold && { weight: 700 }),
  };
}

function isEntirelyBold(doc, from, to) {
  let hasBold = false;
  let hasPlain = false;
  doc.nodesBetween(from, to, (node) => {
    if (!node.isText) return;
    if (node.marks.some((mark) => mark.type.name === "bold")) hasBold = true;
    else hasPlain = true;
  });
  return hasBold && !hasPlain;
}

function isPartlyBold(doc, from, to) {
  let hasBold = false;
  let hasPlain = false;
  doc.nodesBetween(from, to, (node) => {
    if (!node.isText) return;
    if (node.marks.some((mark) => mark.type.name === "bold")) hasBold = true;
    else hasPlain = true;
  });
  return hasBold && hasPlain;
}

/** Google keeps bold as the weight of the font family, so a family set over partly bold text needs the weight chosen per text run. */
function perRunFontFamilyRequests(nextDoc, json, existingTextStyle) {
  const positionMap = buildProseMirrorToGoogleDocsPositionMap(nextDoc);
  const requests = [];
  nextDoc.nodesBetween(json.from, json.to, (node, position) => {
    if (!node.isText) return;
    const startIndex = positionMap.mapPosition(Math.max(position, json.from));
    const endIndex = positionMap.mapPosition(Math.min(position + node.nodeSize, json.to));
    if (startIndex >= endIndex) return;
    const bold = node.marks.some((mark) => mark.type.name === "bold");
    requests.push({ updateTextStyle: {
      range: { startIndex, endIndex },
      ...googleTextStyleForMark(json.mark, true, existingTextStyle, bold),
    } });
  });
  return requests;
}

function googleTextStyleForMark(mark, enabled = true, existingMark = null, bold = false) {
  if (mark?.type === "link") return { textStyle: { link: enabled ? { url: mark.attrs?.href } : null }, fields: "link" };
  if (["bold", "italic", "underline", "strike"].includes(mark?.type)) {
    const field = mark.type === "strike" ? "strikethrough" : mark.type;
    return { textStyle: { [field]: enabled }, fields: field };
  }
  if (mark?.type === "highlight") {
    const color = enabled ? cssColorToGoogleColor(mark.attrs?.color) : null;
    return { textStyle: { backgroundColor: color }, fields: "backgroundColor" };
  }
  if (mark?.type === "textStyle") {
    const attrs = enabled ? (mark.attrs || {}) : (existingMark?.attrs || mark.attrs || {});
    const textStyle = {};
    const fields = [];
    if (attrs.color) {
      textStyle.foregroundColor = enabled ? cssColorToGoogleColor(attrs.color) : null;
      fields.push("foregroundColor");
    }
    if (attrs.fontFamily) {
      textStyle.weightedFontFamily = enabled && attrs.fontFamily
        ? googleWeightedFontFamily(attrs.fontFamily, bold)
        : null;
      fields.push("weightedFontFamily");
    }
    if (attrs.fontSize) {
      textStyle.fontSize = enabled ? cssFontSizeToGoogleSize(attrs.fontSize) : null;
      fields.push("fontSize");
    }
    if (fields.length) return { textStyle, fields: fields.join(",") };
  }
  return null;
}

function completeGoogleTextStyle(insertedMarks) {
  const markByType = new Map(insertedMarks.map((mark) => [mark.type, mark]));
  const textStyleMark = markByType.get("textStyle");
  return {
    bold: markByType.has("bold"),
    italic: markByType.has("italic"),
    underline: markByType.has("underline"),
    strikethrough: markByType.has("strike"),
    link: markByType.has("link") ? { url: markByType.get("link").attrs?.href } : null,
    foregroundColor: textStyleMark?.attrs?.color
      ? cssColorToGoogleColor(textStyleMark.attrs.color)
      : null,
    backgroundColor: markByType.has("highlight")
      ? cssColorToGoogleColor(markByType.get("highlight").attrs?.color)
      : null,
    weightedFontFamily: textStyleMark?.attrs?.fontFamily
      ? googleWeightedFontFamily(textStyleMark.attrs.fontFamily, markByType.has("bold"))
      : null,
    fontSize: textStyleMark?.attrs?.fontSize
      ? cssFontSizeToGoogleSize(textStyleMark.attrs.fontSize)
      : null,
  };
}

function completeGoogleTextStyleRequest(startIndex, endIndex, marks) {
  const textStyle = completeGoogleTextStyle(marks);
  return { updateTextStyle: {
    range: { startIndex, endIndex },
    textStyle,
    fields: Object.keys(textStyle).join(","),
  } };
}

function insertedTextStyleRequests(json, startIndex) {
  const requests = [];
  let currentIndex = startIndex;
  for (const node of json.slice?.content || []) {
    const length = node.type === "mathLive"
      ? String(node.attrs?.asciiMath || "").length
      : node.type === "hardBreak" ? GOOGLE_DOCS_LINE_BREAK.length : String(node.text || "").length;
    if (!length) continue;
    const endIndex = currentIndex + length;
    requests.push(completeGoogleTextStyleRequest(currentIndex, endIndex, node.marks || []));
    currentIndex = endIndex;
  }
  return requests;
}

function documentTextStyleRequests(document, positionMap, from, to, clampToRange = false) {
  const requests = [];
  document.nodesBetween(from, to, (node, position) => {
    if (!node.isText) return;
    const startIndex = positionMap.mapPosition(clampToRange ? Math.max(position, from) : position);
    const endIndex = positionMap.mapPosition(clampToRange ? Math.min(position + node.nodeSize, to) : position + node.nodeSize);
    if (startIndex >= endIndex) return;
    requests.push(completeGoogleTextStyleRequest(
      startIndex,
      endIndex,
      node.marks.map((mark) => mark.toJSON()),
    ));
  });
  return requests;
}

function cssColorToGoogleColor(value) {
  if (typeof value !== "string") return null;
  const input = invertColorForRoundTrip(value.trim()).toLowerCase();
  let channels = null;
  if (input.startsWith("#")) {
    const hex = input.slice(1);
    const expanded = hex.length === 3 || hex.length === 4
      ? [...hex].map((channel) => channel + channel).join("")
      : hex;
    if (/^[0-9a-f]{6,8}$/.test(expanded)) {
      channels = [expanded.slice(0, 2), expanded.slice(2, 4), expanded.slice(4, 6)].map((channel) => parseInt(channel, 16) / 255);
    }
  } else {
    const match = input.match(/^rgba?\(\s*([\d.]+)(%?)\s*,\s*([\d.]+)(%?)\s*,\s*([\d.]+)(%?)(?:\s*,\s*[\d.]+%?)?\s*\)$/);
    if (match) {
      channels = [1, 3, 5].map((index) => {
        const channel = Number(match[index]);
        return Math.max(0, Math.min(255, match[index + 1] ? channel * 2.55 : channel)) / 255;
      });
    }
  }
  return channels ? { color: { rgbColor: { red: channels[0], green: channels[1], blue: channels[2] } } } : null;
}

function cssFontSizeToGoogleSize(value) {
  const match = String(value || "").trim().match(/^([\d.]+)\s*(pt|px)?$/i);
  if (!match) return null;
  const magnitude = Number(match[1]) * (match[2]?.toLowerCase() === "px" ? 0.75 : 1);
  return Number.isFinite(magnitude) ? { magnitude, unit: "PT" } : null;
}

const googleParagraphAlignment = {
  left: "START",
  center: "CENTER",
  right: "END",
  justify: "JUSTIFIED",
};

function paragraphAlignmentStyleRequests(document, positionMap, from, to) {
  const requests = [];
  document.nodesBetween(from, to, (node, position) => {
    if (node.type.name !== "paragraph") return true;
    requests.push({ updateParagraphStyle: {
      range: {
        startIndex: positionMap.mapPosition(position),
        endIndex: positionMap.mapPosition(position + node.nodeSize),
      },
      paragraphStyle: { alignment: googleParagraphAlignment[node.attrs.textAlign] || "START" },
      fields: "alignment",
    } });
    return false;
  });
  return requests;
}

function hasAlignedParagraph(document, from, to) {
  let aligned = false;
  document.nodesBetween(from, to, (node) => {
    if (node.type.name === "paragraph" && node.attrs.textAlign) aligned = true;
    return !aligned;
  });
  return aligned;
}

function alignmentOf(node) {
  return node?.type.name === "paragraph" ? googleParagraphAlignment[node.attrs.textAlign] || "START" : "START";
}

/** Google gives paragraphs created by an insertion the alignment of the paragraph it was inserted into; the editor decides its own. */
function insertedParagraphAlignmentRequests(nextDoc, from, to, inheritedAlignment) {
  const positionMap = buildProseMirrorToGoogleDocsPositionMap(nextDoc);
  return paragraphAlignmentStyleRequests(nextDoc, positionMap, from, to)
    .filter(({ updateParagraphStyle }) => updateParagraphStyle.paragraphStyle.alignment !== inheritedAlignment);
}

function insertedTextRangeStyleRequests(nextDoc, from, to) {
  return documentTextStyleRequests(nextDoc, buildProseMirrorToGoogleDocsPositionMap(nextDoc), from, to, true);
}

/** Google styles inserted text like the text beside it, so plain text next to marked text must be restyled explicitly. */
function neighbourAwareTextStyleRequests(nextDoc, from, to) {
  const hasMarks = (node) => node?.isText && node.marks.length > 0;
  const edgeText = (node, edge) => (node?.isText ? node : node?.[edge]);
  let insertedMarked = false;
  nextDoc.nodesBetween(from, to, (node) => {
    insertedMarked ||= hasMarks(node);
    return !insertedMarked;
  });
  const neighbourMarked = hasMarks(edgeText(nextDoc.resolve(from).nodeBefore, "lastChild"))
    || hasMarks(edgeText(nextDoc.resolve(to).nodeAfter, "firstChild"));
  return insertedMarked || neighbourMarked ? insertedTextRangeStyleRequests(nextDoc, from, to) : [];
}

/** Google replaces the color of text that receives a link with the link color, so the editor's colors are sent again after the link. */
function linkedTextColorRequests(nextDoc, from, to) {
  const positionMap = buildProseMirrorToGoogleDocsPositionMap(nextDoc);
  const requests = [];
  nextDoc.nodesBetween(from, to, (node, position) => {
    if (!node.isText) return;
    const color = node.marks.find((mark) => mark.type.name === "textStyle")?.attrs.color;
    const foregroundColor = color && cssColorToGoogleColor(color);
    const startIndex = positionMap.mapPosition(Math.max(position, from));
    const endIndex = positionMap.mapPosition(Math.min(position + node.nodeSize, to));
    if (!foregroundColor || startIndex >= endIndex) return;
    requests.push({ updateTextStyle: {
      range: { startIndex, endIndex },
      textStyle: { foregroundColor },
      fields: "foregroundColor",
    } });
  });
  return requests;
}

/** Google also drops the color and underline of text that loses its link and mixes up neighbouring runs, so a range with either mark gets the editor's complete style for every text run. */
function unlinkedTextStyleRequests(nextDoc, from, to) {
  const positionMap = buildProseMirrorToGoogleDocsPositionMap(nextDoc);
  const runs = [];
  nextDoc.nodesBetween(from, to, (node, position) => {
    if (!node.isText) return;
    const startIndex = positionMap.mapPosition(Math.max(position, from));
    const endIndex = positionMap.mapPosition(Math.min(position + node.nodeSize, to));
    if (startIndex < endIndex) runs.push({ startIndex, endIndex, marks: node.marks });
  });
  const hasLinkLostStyle = runs.some(({ marks }) => marks.some((mark) => (
    mark.type.name === "underline" || (mark.type.name === "textStyle" && mark.attrs.color)
  )));
  if (!hasLinkLostStyle) return [];
  return runs.map(({ startIndex, endIndex, marks }) => (
    completeGoogleTextStyleRequest(startIndex, endIndex, marks.map((mark) => mark.toJSON()))
  ));
}

const graphemeSegmenter = new Intl.Segmenter();

function graphemeClusterAroundPosition(document, position) {
  const resolved = document.resolve(position);
  const paragraph = resolved.parent;
  if (!paragraph.isTextblock || !nodeChildren(paragraph.content).every((node) => nodeType(node) === "text")) return null;
  const text = paragraph.textContent;
  const offset = resolved.parentOffset;
  for (const { segment, index } of graphemeSegmenter.segment(text)) {
    if (index < offset && offset < index + segment.length) {
      return { segment, startOffset: index, offset, from: position - (offset - index), to: position + (index + segment.length - offset) };
    }
  }
  return null;
}

/** Google rejects ranges that split a grapheme cluster, so the clusters cut by a deletion or replacement are rewritten whole. */
function graphemeAlignedEdit(document, from, to) {
  const startCluster = graphemeClusterAroundPosition(document, from);
  const endCluster = graphemeClusterAroundPosition(document, to);
  if (!startCluster && !endCluster) return null;
  return {
    from: startCluster?.from ?? from,
    to: endCluster?.to ?? to,
    prefix: startCluster ? startCluster.segment.slice(0, startCluster.offset - startCluster.startOffset) : "",
    suffix: endCluster ? endCluster.segment.slice(endCluster.offset - endCluster.startOffset) : "",
  };
}

/** Deleting or replacing a paragraph break leaves the merged paragraph with the style Google chooses, so the alignment the editor kept is sent again. */
function mergedParagraphAlignmentRequests(stepDocument, nextDoc, from, to) {
  const $from = stepDocument.resolve(from);
  const $to = stepDocument.resolve(to);
  const joinsParagraphs = $from.parent.type.name === "paragraph" && $to.parent.type.name === "paragraph" && $from.parent !== $to.parent;
  if (!joinsParagraphs || (alignmentOf($from.parent) === "START" && alignmentOf($to.parent) === "START")) return [];
  const $merged = nextDoc.resolve(from);
  if ($merged.parent.type.name !== "paragraph") return [];
  const positionMap = buildProseMirrorToGoogleDocsPositionMap(nextDoc);
  return [{ updateParagraphStyle: {
    range: { startIndex: positionMap.mapPosition($merged.before()), endIndex: positionMap.mapPosition($merged.after()) },
    paragraphStyle: { alignment: alignmentOf($merged.parent) },
    fields: "alignment",
  } }];
}

function tableInfos(document) {
  const tables = [];
  document.descendants((node, pos) => {
    if (node.type.name !== "table") return;
    const rows = node.content.content;
    let rowPosition = pos + 1;
    const rowInfos = rows.map((row, rowIndex) => {
      let cellPosition = rowPosition + 1;
      const cells = row.content.content.map((cell, columnIndex) => {
        const info = { node: cell, rowIndex, columnIndex, pos: cellPosition, end: cellPosition + cell.nodeSize };
        cellPosition += cell.nodeSize;
        return info;
      });
      const info = { node: row, rowIndex, pos: rowPosition, end: rowPosition + row.nodeSize, cells };
      rowPosition += row.nodeSize;
      return info;
    });
    tables.push({
      node,
      pos,
      end: pos + node.nodeSize,
      rows,
      rowInfos,
      rowCount: rows.length,
      columnCounts: rowInfos.map((row) => row.cells.length),
      columnCount: rowInfos[0]?.cells.length || 0,
    });
  });
  return tables;
}

function rowIndexAtPosition(table, position) {
  let rowPosition = table.pos + 1;
  for (let index = 0; index < table.rows.length; index += 1) {
    const row = table.rows[index];
    if (position <= rowPosition + row.nodeSize) return index;
    rowPosition += row.nodeSize;
  }
  return Math.max(0, table.rows.length - 1);
}

function columnIndexAtPosition(table, position) {
  const rowIndex = rowIndexAtPosition(table, position);
  const row = table.rows[rowIndex];
  if (!row) return 0;
  let cellPosition = table.pos + 2;
  for (let index = 0; index < row.content.content.length; index += 1) {
    const cell = row.content.content[index];
    if (position <= cellPosition + cell.nodeSize) return index;
    cellPosition += cell.nodeSize;
  }
  return Math.max(0, row.content.content.length - 1);
}

function topologyChanged(before, after) {
  return before.rowCount !== after.rowCount || before.columnCounts.join(",") !== after.columnCounts.join(",");
}

function tableAtMappedPosition(tables, position) {
  return tables.find((table) => table.pos === position)
    || tables.find((table) => position >= table.pos && position <= table.end)
    || null;
}

function changedTableCoordinates(table, start, end, kind) {
  const entries = [];
  for (const row of table.rowInfos) {
    if (kind === "row") {
      if (start <= row.pos && end >= row.end) entries.push(row.rowIndex);
      continue;
    }
    for (const cell of row.cells) {
      if (start <= cell.pos && end >= cell.end) {
        entries.push(kind === "cell-row" ? cell.rowIndex : cell.columnIndex);
      }
    }
  }
  return entries;
}

function changedRanges(step) {
  const ranges = [];
  step.getMap().forEach((oldStart, oldEnd, newStart, newEnd) => {
    ranges.push({ oldStart, oldEnd, newStart, newEnd });
  });
  return ranges;
}

function tableRequestForOperation(operation) {
  if (operation.type === "delete-table") {
    return { deleteContentRange: { range: {
      startIndex: operation.googleTableStart,
      endIndex: operation.googleTableEnd,
    } } };
  }
  const location = {
    tableStartLocation: { index: operation.googleTableStart },
    rowIndex: operation.rowIndex,
    columnIndex: operation.columnIndex,
  };
  if (operation.type === "insert-row") return { insertTableRow: { tableCellLocation: location, insertBelow: operation.insertAfter } };
  if (operation.type === "delete-row") return { deleteTableRow: { tableCellLocation: location } };
  if (operation.type === "insert-column") return { insertTableColumn: { tableCellLocation: location, insertRight: operation.insertAfter } };
  return { deleteTableColumn: { tableCellLocation: location } };
}

function tableCellTextRequests(table, document, includeCell) {
  const positionMap = buildProseMirrorToGoogleDocsPositionMap(document);
  const insertions = [];
  const styleRequests = [];

  for (const row of table.rowInfos) {
    for (const cell of row.cells) {
      if (!includeCell(cell)) continue;
      const text = googleDocsPlainText(cell.node.content);
      if (!text) continue;
      insertions.push({
        index: positionMap.mapPosition(cell.pos + 1),
        request: { insertText: {
          location: { index: positionMap.mapPosition(cell.pos + 1) },
          text,
        } },
      });
      cell.node.descendants((node, position) => {
        if (!node.isText) return;
        const startIndex = positionMap.mapPosition(cell.pos + 1 + position);
        const endIndex = positionMap.mapPosition(cell.pos + 1 + position + node.nodeSize);
        for (const mark of node.marks) {
          const textStyle = googleTextStyleForMark(mark.toJSON());
          if (!textStyle || startIndex >= endIndex) continue;
          styleRequests.push({ updateTextStyle: {
            range: { startIndex, endIndex },
            ...textStyle,
          } });
        }
      });
    }
  }

  return insertions
    .sort((a, b) => a.index - b.index)
    .map(({ request }) => request)
    .concat(styleRequests);
}

const TABLE_CELL_TYPE_NAMES = new Set(["tableCell", "tableHeader"]);

function endsAtTableCellContent(document, position) {
  const $position = document.resolve(position);
  return TABLE_CELL_TYPE_NAMES.has($position.parent.type.name)
    && $position.parentOffset === $position.parent.content.size;
}

function wholeTableCellsBetween(document, from, to) {
  const $from = document.resolve(from);
  if ($from.parent.type.name !== "tableRow" || !$from.sameParent(document.resolve(to))) return null;
  const cells = [];
  $from.parent.forEach((node, offset) => {
    const pos = $from.start() + offset;
    if (pos >= from && pos + node.nodeSize <= to) cells.push({ node, pos });
  });
  const coversRange = cells.reduce((size, { node }) => size + node.nodeSize, 0) === to - from;
  return cells.length && coversRange ? cells : null;
}

function tableCellsInSlice(slice) {
  const cells = nodeChildren(slice.content);
  const isCellRun = slice.openStart === 0 && slice.openEnd === 0
    && cells.every((cell) => TABLE_CELL_TYPE_NAMES.has(nodeType(cell)));
  return isCellRun ? cells : null;
}

function insertedTableCellTextRequests(operation, document) {
  if (!operation.type.startsWith("insert-")) return [];
  const table = tableAtMappedPosition(tableInfos(document), operation.finalTableStart);
  if (!table) return [];
  if (operation.type === "insert-row") {
    return tableCellTextRequests(table, document, (cell) => cell.rowIndex === operation.insertedRowIndex);
  }
  return tableCellTextRequests(table, document, (cell) => cell.columnIndex === operation.insertedColumnIndex);
}

/**
 * PM table commands compile to generic replace steps. Interpret their complete
 * stepped-through document sequence before emitting any Docs request, so cell
 * cleanup steps never become independent deleteContentRange requests.
 */
export function analyzeTableStructureChanges(transaction) {
  const trackers = tableInfos(transaction.docs?.[0] || transaction.before || transaction.doc)
    .map((table, id) => ({ id, currentStart: table.pos, fragments: [], stepIndexes: new Set(), unsupported: false }));
  const suppressedStepIndexes = new Set();
  const unsupportedStepIndexes = new Set();
  const operations = [];

  for (let stepIndex = 0; stepIndex < transaction.steps.length; stepIndex += 1) {
    const step = transaction.steps[stepIndex];
    const before = transaction.docs?.[stepIndex] || transaction.before;
    const after = transaction.docs?.[stepIndex + 1] || transaction.doc;
    if (!before || !after) continue;
    const beforeTables = tableInfos(before);
    const afterTables = tableInfos(after);
    const ranges = changedRanges(step);

    for (const tracker of trackers) {
      const beforeTable = tableAtMappedPosition(beforeTables, tracker.currentStart);
      const mappedStart = step.getMap().map(tracker.currentStart, 1);
      const afterTable = tableAtMappedPosition(afterTables, mappedStart);
      tracker.currentStart = mappedStart;
      if (!beforeTable) continue;
      if (!afterTable) {
        const exactTableDeletion = ranges.some((range) =>
          range.oldStart === beforeTable.pos
          && range.oldEnd === beforeTable.end
          && range.newStart === range.newEnd,
        );
        if (exactTableDeletion) {
          tracker.fragments.push({
            type: "delete-table",
            stepIndex,
            tableStart: beforeTable.pos,
            tableEnd: beforeTable.end,
          });
          tracker.stepIndexes.add(stepIndex);
        } else if (ranges.some((range) => range.oldEnd > beforeTable.pos && range.oldStart < beforeTable.end)) {
          tracker.unsupported = true;
          tracker.stepIndexes.add(stepIndex);
        }
        continue;
      }
      if (!topologyChanged(beforeTable, afterTable)) continue;

      const rowDelta = afterTable.rowCount - beforeTable.rowCount;
      const changedRows = new Set();
      const changedColumns = new Set();
      for (const range of ranges) {
        const oldRows = changedTableCoordinates(beforeTable, range.oldStart, range.oldEnd, "row");
        const newRows = changedTableCoordinates(afterTable, range.newStart, range.newEnd, "row");
        oldRows.concat(newRows,
          changedTableCoordinates(beforeTable, range.oldStart, range.oldEnd, "cell-row"),
          changedTableCoordinates(afterTable, range.newStart, range.newEnd, "cell-row")
        ).forEach((row) => changedRows.add(row));
        changedTableCoordinates(beforeTable, range.oldStart, range.oldEnd, "cell").forEach((column) => changedColumns.add(column));
        changedTableCoordinates(afterTable, range.newStart, range.newEnd, "cell").forEach((column) => changedColumns.add(column));
      }
      const changedRow = changedRows.values().next().value
        ?? rowIndexAtPosition(beforeTable, step.from ?? beforeTable.pos + 1);
      const changedColumn = changedColumns.values().next().value
        ?? columnIndexAtPosition(beforeTable, step.from ?? beforeTable.pos + 2);
      const rowWidthsChanged = beforeTable.columnCounts.join(",") !== afterTable.columnCounts.join(",");
      const commonRowCount = Math.min(beforeTable.rowCount, afterTable.rowCount);
      const commonWidthsChanged = beforeTable.columnCounts.slice(0, commonRowCount).join(",")
        !== afterTable.columnCounts.slice(0, commonRowCount).join(",");
      const columnDeltas = afterTable.columnCounts.map((count, index) => count - (beforeTable.columnCounts[index] ?? 0));
      const columnDelta = columnDeltas.find((delta) => delta !== 0) || 0;
      const type = rowDelta > 0 ? "insert-row"
        : rowDelta < 0 ? "delete-row"
          : rowWidthsChanged && columnDelta > 0 ? "insert-column"
            : rowWidthsChanged && columnDelta < 0 ? "delete-column"
              : null;
      if (!type || (rowDelta && commonWidthsChanged)) {
        tracker.unsupported = true;
        tracker.stepIndexes.add(stepIndex);
        continue;
      }
      tracker.fragments.push({
        type,
        stepIndex,
        tableStart: beforeTable.pos,
        rowIndex: changedRow,
        columnIndex: changedColumn,
        insertedRowIndex: type === "insert-row" ? changedRow : null,
        insertedColumnIndex: type === "insert-column" ? changedColumn : null,
        rowDelta,
        columnDeltas,
      });
      tracker.stepIndexes.add(stepIndex);
    }
  }

  for (const tracker of trackers) {
    if (tracker.unsupported) {
      tracker.stepIndexes.forEach((index) => unsupportedStepIndexes.add(index));
      debugEvent("gdocsSync", "unsupported-table-structure", {
        tableId: tracker.id,
        stepIndexes: [...tracker.stepIndexes],
      });
      continue;
    }
    const groups = new Map();
    for (const fragment of tracker.fragments) {
      const key = fragment.type.endsWith("column")
        ? `${fragment.type}:${fragment.columnIndex}`
        : `${fragment.type}:${fragment.rowIndex}`;
      const group = groups.get(key) || { ...fragment, fragments: [] };
      group.fragments.push(fragment);
      groups.set(key, group);
    }
    for (const operation of groups.values()) {
      const first = operation.fragments[0];
      const operationDocument = transaction.docs?.[first.stepIndex] || transaction.before;
      if (!operationDocument) continue;
      operation.googleTableStart = buildProseMirrorToGoogleDocsPositionMap(operationDocument)
        .mapPosition(first.tableStart);
      if (operation.type === "delete-table") {
        operation.googleTableEnd = buildProseMirrorToGoogleDocsPositionMap(operationDocument)
          .mapPosition(first.tableEnd);
      }
      if (operation.type === "insert-row") {
        operation.insertAfter = operation.rowIndex > 0;
        operation.rowIndex = Math.max(0, operation.rowIndex - 1);
      }
      if (operation.type === "insert-column") {
        operation.insertAfter = operation.columnIndex > 0;
        operation.columnIndex = Math.max(0, operation.columnIndex - 1);
      }
      operation.finalTableStart = tracker.currentStart;
      operations.push(operation);
      operation.fragments.forEach((fragment) => suppressedStepIndexes.add(fragment.stepIndex));
    }
  }
  return { operations, suppressedStepIndexes, unsupportedStepIndexes };
}

function withoutRejectedEmptyRequests(requests) {
  const dropped = [];
  const kept = requests.filter((request) => {
    const [type, body] = Object.entries(request)[0];
    const emptyRange = body?.range && body.range.startIndex >= body.range.endIndex;
    const emptyText = type === "insertText" && !body.text;
    if (emptyRange || emptyText) dropped.push(type);
    return !(emptyRange || emptyText);
  });
  if (dropped.length) debugEvent("gdocsSync", "dropped-empty-requests", { dropped });
  return kept;
}

function listAncestorTypes(doc, position) {
  const resolved = doc.resolve(position);
  const types = [];
  for (let depth = 0; depth <= resolved.depth; depth += 1) {
    if (isGoogleDocsListNode(resolved.node(depth))) types.push(resolved.node(depth).type.name);
  }
  return types;
}

/** True when the text range ending at `to` merges two textblocks whose list nesting differs, so Google's paragraph merge cannot be trusted to keep the right bullets. */
function mergesDifferentListLayouts(doc, from, to) {
  const $from = doc.resolve(from);
  const $to = doc.resolve(to);
  return $from.parent.isTextblock && $to.parent.isTextblock && $from.parent !== $to.parent
    && listAncestorTypes(doc, from).join() !== listAncestorTypes(doc, to).join();
}

function precedingParagraphEndsAt(doc, position, positionMap) {
  let previous = null;
  doc.nodesBetween(0, position, (node, start) => {
    if (node.isTextblock && start + node.nodeSize <= position) previous = { node, start };
    return !node.isTextblock;
  });
  if (!previous) return null;
  const $start = doc.resolve(previous.start);
  const inTable = Array.from({ length: $start.depth + 1 }, (_, depth) => $start.node(depth)).some((node) => node.type.name === "table");
  const endsAtPosition = positionMap.mapPosition(previous.start + previous.node.nodeSize) === positionMap.mapPosition(position);
  return !inTable && endsAtPosition ? previous : null;
}

/** The merge that removes trailing blocks lets the preceding list item end with the removed block's paragraph, so its bullets are rebuilt when the two differ. */
function precedingListBulletRequests(stepDocument, nextDoc, previousStart, deletedFrom, deletedTo) {
  let deletedStart = null;
  stepDocument.nodesBetween(deletedFrom, deletedTo, (node, start) => {
    if (deletedStart === null && node.isTextblock) deletedStart = start;
    return deletedStart === null;
  });
  const previousTypes = listAncestorTypes(stepDocument, previousStart);
  if (!previousTypes.length || previousTypes.join() === listAncestorTypes(stepDocument, deletedStart ?? deletedFrom).join()) return [];
  const $previous = stepDocument.resolve(previousStart);
  const paragraphs = layoutParagraphs(nextDoc, $previous.before(1), $previous.after(1));
  return paragraphs
    ? paragraphBulletRequests(nextDoc, buildProseMirrorToGoogleDocsPositionMap(nextDoc), $previous.before(1), $previous.after(1), paragraphs)
    : [];
}

function containsGoogleDocsList(doc, from, to) {
  let found = false;
  doc.slice(from, to).content.descendants((node) => {
    found ||= isGoogleDocsListNode(node);
    return !found;
  });
  return found;
}

/**
 * The content the layout fallback rebuilds: the document, or the table cell that holds the change. A change may
 * reach past the cell only through the closing tokens of the cell, its row and its table (a pasted list does);
 * a change that reaches into other content has no cell to rebuild and gives null.
 */
function layoutContentOf(doc, from, to) {
  const $from = doc.resolve(from);
  for (let depth = $from.depth; depth > 0; depth -= 1) {
    if (!TABLE_CELL_TYPE_NAMES.has($from.node(depth).type.name)) continue;
    const content = { depth, start: $from.start(depth), end: $from.end(depth) };
    let reachesOtherContent = false;
    doc.nodesBetween(content.end, Math.max(to, content.end), (node, position) => {
      reachesOtherContent ||= position >= content.end;
      return false;
    });
    return reachesOtherContent ? null : content;
  }
  return { depth: 0, start: 0, end: doc.content.size };
}

function layoutParagraphs(doc, from, to, contentStart = 0) {
  const paragraphs = [];
  let supported = true;
  let listIndex = -1;
  const collect = (node, position, depth, listType) => {
    if (node.type.name === "paragraph") {
      node.descendants((child) => { if (child.type.name === "image") supported = false; });
      paragraphs.push({ node, position, depth, listType, listIndex });
    } else if (isGoogleDocsListNode(node)) {
      node.forEach((item, itemOffset) => item.forEach((child, childOffset) => collect(
        child,
        position + itemOffset + childOffset + 2,
        depth + (isGoogleDocsListNode(child) ? 1 : 0),
        listType || node.type.name,
      )));
    } else {
      supported = false;
    }
  };
  doc.resolve(contentStart).parent.forEach((node, offset) => {
    const position = contentStart + offset;
    if (position < from || position + node.nodeSize > to) return;
    if (isGoogleDocsListNode(node)) listIndex += 1;
    collect(node, position, 0, null);
  });
  return supported ? paragraphs : null;
}

function paragraphBulletRequests(doc, positionMap, from, to, paragraphs, contentStart = 0) {
  const range = { startIndex: positionMap.mapPosition(from), endIndex: positionMap.mapPosition(to) };
  const requests = [
    { deleteParagraphBullets: { range } },
    { updateParagraphStyle: {
      range,
      paragraphStyle: { indentStart: null, indentFirstLine: null },
      fields: "indentStart,indentFirstLine",
    } },
  ];
  const lists = [];
  doc.resolve(contentStart).parent.forEach((node, offset) => {
    const position = contentStart + offset;
    if (position >= from && position < to && isGoogleDocsListNode(node)) lists.push({ node, position });
  });
  for (const { node, position } of lists.reverse()) {
    const tabs = paragraphs
      .filter((paragraph) => paragraph.depth && paragraph.position > position && paragraph.position < position + node.nodeSize)
      .map((paragraph) => ({ index: positionMap.mapPosition(paragraph.position + 1), text: "\t".repeat(paragraph.depth) }));
    const tabLength = tabs.reduce((total, tab) => total + tab.text.length, 0);
    requests.push(
      ...tabs.reverse().map(({ index, text }) => ({ insertText: { location: { index }, text } })),
      { createParagraphBullets: {
        range: {
          startIndex: positionMap.mapPosition(position),
          endIndex: positionMap.mapPosition(position + node.nodeSize) + tabLength,
        },
        bulletPreset: GOOGLE_DOCS_LIST_PRESETS[node.type.name],
      } },
    );
  }
  return requests;
}

/**
 * Generic fallback for steps no specific branch understands: compare the
 * top-level blocks around the step before and after it, then rebuild their text
 * and bullets in Google Docs from the after-document. Returns null when the
 * blocks hold something it cannot represent (tables, images).
 */
function blockLayoutFallbackRequests(step, stepDocument, nextDoc) {
  const stepMap = step.getMap();
  const changed = changedRanges(step);
  if (!changed.length) return null;
  const changeStart = Math.min(...changed.map((range) => range.oldStart));
  const changeEnd = Math.max(...changed.map((range) => range.oldEnd));
  const content = layoutContentOf(stepDocument, changeStart, changeEnd);
  if (!content) return null;
  const $start = stepDocument.resolve(changeStart);
  const $end = stepDocument.resolve(Math.min(changeEnd, content.end));
  let from = $start.depth > content.depth ? $start.before(content.depth + 1) : $start.pos;
  let to = $end.depth > content.depth ? $end.after(content.depth + 1) : $end.pos;
  const mapToNextDoc = (position) => (content.depth && position >= content.end
    ? nextDoc.resolve(content.start).end()
    : stepMap.map(position, 1));
  const layoutBetween = () => ({
    before: layoutParagraphs(stepDocument, from, to, content.start),
    after: layoutParagraphs(nextDoc, from, mapToNextDoc(to), content.start),
  });
  let layout = layoutBetween();
  if (!layout.before || !layout.after) return null;
  if ([...layout.before, ...layout.after].some((paragraph) => paragraph.listType)) {
    while (isGoogleDocsListNode(stepDocument.resolve(from).nodeBefore)) from -= stepDocument.resolve(from).nodeBefore.nodeSize;
    while (isGoogleDocsListNode(stepDocument.resolve(to).nodeAfter)) to += stepDocument.resolve(to).nodeAfter.nodeSize;
    layout = layoutBetween();
  }
  const afterEnd = mapToNextDoc(to);
  const summarize = (paragraphs) => paragraphs.map(({ node, depth, listType, listIndex }) => ({
    text: googleDocsPlainText(node.content),
    depth,
    listType,
    listIndex: listType ? listIndex : null,
    textAlign: node.attrs.textAlign || null,
  }));
  const beforeSummary = summarize(layout.before);
  const afterSummary = summarize(layout.after);
  if (JSON.stringify(beforeSummary) === JSON.stringify(afterSummary)) return { branch: "block-layout-unchanged", requests: [] };

  const nextMap = buildProseMirrorToGoogleDocsPositionMap(nextDoc);
  const requests = [];
  const sameText = beforeSummary.length === afterSummary.length
    && beforeSummary.every((paragraph, index) => paragraph.text === afterSummary[index].text);
  let inheritsAlignment = false;
  if (!sameText) {
    const stepPositionMap = buildProseMirrorToGoogleDocsPositionMap(stepDocument);
    const startIndex = stepPositionMap.mapPosition(from);
    const endIndex = stepPositionMap.mapPosition(to);
    const replacesContentEnd = endIndex === stepPositionMap.mapPosition(content.end);
    const insertedText = insertedStepText(nextDoc, from, afterEnd);
    const text = replacesContentEnd ? insertedText.replace(/\n$/, "") : insertedText;
    const deleteEnd = replacesContentEnd ? endIndex - 1 : endIndex;
    inheritsAlignment = !replacesContentEnd && alignmentOf(stepDocument.resolve(to).nodeAfter) !== "START";
    if (startIndex < deleteEnd) requests.push({ deleteContentRange: { range: { startIndex, endIndex: deleteEnd } } });
    if (text) {
      const appendsAfterFinalNewline = replacesContentEnd && startIndex === endIndex;
      requests.push({ insertText: appendsAfterFinalNewline
        ? { location: { index: startIndex - 1 }, text: `\n${text}` }
        : { location: { index: startIndex }, text } });
      requests.push(...documentTextStyleRequests(nextDoc, nextMap, from, afterEnd));
    }
  }
  if (inheritsAlignment || hasAlignedParagraph(stepDocument, from, to) || hasAlignedParagraph(nextDoc, from, afterEnd)) {
    requests.push(...paragraphAlignmentStyleRequests(nextDoc, nextMap, from, afterEnd));
  }
  requests.push(...paragraphBulletRequests(nextDoc, nextMap, from, afterEnd, layout.after, content.start));
  return { branch: sameText ? "block-layout-bullets" : "block-layout-replace", requests };
}

export function transactionToGoogleDocsBatchUpdateRequests(transaction, proseMirrorDoc) {
  const positionMap = buildProseMirrorToGoogleDocsPositionMap(proseMirrorDoc);
  const resultingPositionMap = buildProseMirrorToGoogleDocsPositionMap(transaction.doc);
  const tableStructure = analyzeTableStructureChanges(transaction);
  const tableRequestsByStep = new Map();
  for (const operation of tableStructure.operations) {
    const firstStepIndex = operation.fragments[0].stepIndex;
    const requests = tableRequestsByStep.get(firstStepIndex) || [];
    requests.push(
      tableRequestForOperation(operation),
      ...insertedTableCellTextRequests(operation, transaction.doc),
    );
    tableRequestsByStep.set(firstStepIndex, requests);
  }
  const filteredSteps = new Set(filterGoogleDocsTransactionSteps(transaction, positionMap));
  const requests = transaction.steps.flatMap((step, stepIndex) => {
    if (!filteredSteps.has(step)) return [];
    const stepDocument = transaction.docs?.[stepIndex] || proseMirrorDoc;
    const stepPositionMap = buildProseMirrorToGoogleDocsPositionMap(stepDocument);
    const json = step.toJSON();
    const nextDoc = step.apply(stepDocument).doc;
    const mappedStart = stepPositionMap.mapPosition(json.from);
    const mappedEnd = stepPositionMap.mapPosition(json.to);
    const mappedDocumentEnd = stepPositionMap.mapPosition(stepDocument.content.size);
    const deletesAllContent =
      nextDoc.childCount === 1 &&
      nextDoc.firstChild?.type?.name === "paragraph" &&
      nextDoc.firstChild.content.size === 0;
    let deletesListContent = false;
    if (deletesAllContent) {
      stepDocument.descendants((node) => {
        if (["bulletList", "orderedList"].includes(node.type.name)) {
          deletesListContent = true;
          return false;
        }
        return true;
      });
    }
    const mappedCellContentEnd = endsAtTableCellContent(stepDocument, json.to) ? mappedEnd : null;
    const deleteContentRequest = (startIndex, endIndex) => {
      const preservesFinalNewline = endIndex === mappedDocumentEnd || endIndex === mappedCellContentEnd;
      const safeEndIndex = preservesFinalNewline ? endIndex - 1 : endIndex;
      if (startIndex >= safeEndIndex) return null;
      return { deleteContentRange: { range: { startIndex, endIndex: safeEndIndex } } };
    };
    const deleteContentRequests = (startIndex, endIndex) => {
      const deletionRequest = deleteContentRequest(startIndex, endIndex);
      if (!deletionRequest) return [];
      return [
        ...(deletesListContent ? [{
          deleteParagraphBullets: { range: { startIndex, endIndex } },
        }] : []),
        deletionRequest,
      ];
    };
    const finish = (branch, requests, extra = {}) => {
      debugEvent("gdocsSync", "transaction-path", {
        branch,
        stepType: json.stepType,
        from: json.from,
        to: json.to,
        mappedStart,
        mappedEnd,
        requestTypes: requests.map((request) => Object.keys(request)[0]),
        ...extra,
      });
      return requests;
    };
    const graphemeEditRequests = ({ from, to, prefix, suffix }, replacement) => {
      const startIndex = stepPositionMap.mapPosition(from);
      const rewrittenText = prefix + replacement + suffix;
      return [
        ...deleteContentRequests(startIndex, stepPositionMap.mapPosition(to)),
        ...(rewrittenText ? [
          { insertText: { location: { index: startIndex }, text: rewrittenText } },
          ...insertedTextRangeStyleRequests(nextDoc, from, json.from + step.slice.size + suffix.length),
        ] : []),
      ];
    };
    const finishWithBlockLayoutFallback = (unsupportedBranch) => {
      const fallback = blockLayoutFallbackRequests(step, stepDocument, nextDoc);
      if (fallback) return finish(fallback.branch, fallback.requests);
      debugEvent("gdocsSync", "unsupported-block-layout", { branch: unsupportedBranch, stepType: json.stepType, from: json.from, to: json.to });
      return finish(unsupportedBranch, []);
    };
    const insertedNode = json.slice?.content?.[0];
    const insertedContent = step.slice?.content;
    const text = insertedContent && isGoogleDocsPlainTextContent(insertedContent)
      ? googleDocsPlainText(insertedContent)
      : null;
    const existingTextStyle = stepDocument.resolve(json.from).marks()
      .find((mark) => mark.type?.name === "textStyle");
    const textStyle = ["addMark", "removeMark"].includes(json.stepType)
      ? googleTextStyleForMark(
        json.mark,
        json.stepType === "addMark",
        existingTextStyle,
        isEntirelyBold(nextDoc, json.from, json.to),
      )
      : null;
    const deletedTables = tableInfos(stepDocument);
    if (json.stepType === "replace" && deletesAllContent && deletedTables.length) {
      const blocks = [];
      stepDocument.forEach((node, position) => {
        blocks.push({
          node,
          startIndex: stepPositionMap.mapPosition(position),
          endIndex: stepPositionMap.mapPosition(position + node.nodeSize),
        });
      });
      const requests = deletesListContent ? [{
        deleteParagraphBullets: {
          range: { startIndex: mappedStart, endIndex: mappedEnd },
        },
      }] : [];
      blocks.reverse().forEach(({ node, startIndex, endIndex }, reverseIndex) => {
        const preservesFinalNewline =
          reverseIndex === 0 &&
          node.type.name !== "table";
        const safeEndIndex = preservesFinalNewline ? endIndex - 1 : endIndex;
        if (startIndex >= safeEndIndex) return;
        requests.push({
          deleteContentRange: {
            range: { startIndex, endIndex: safeEndIndex },
          },
        });
      });
      return finish("delete-all-with-tables", requests, {
        tableCount: deletedTables.length,
      });
    }
    const tableRequests = tableRequestsByStep.get(stepIndex);
    if (tableRequests?.length) {
      return finish("table-structure", tableRequests, {
        operations: tableStructure.operations
          .filter((operation) => operation.fragments[0].stepIndex === stepIndex)
          .map((operation) => operation.type),
      });
    }
    if (tableStructure.suppressedStepIndexes.has(stepIndex)) {
      return finish("table-structure-fragment", []);
    }
    const replacedCells = json.stepType === "replace" ? wholeTableCellsBetween(stepDocument, json.from, json.to) : null;
    const replacementCells = replacedCells && tableCellsInSlice(step.slice);
    if (replacedCells && replacementCells?.length === replacedCells.length) {
      const cellRequests = [];
      for (let index = replacedCells.length - 1; index >= 0; index -= 1) {
        const { node, pos } = replacedCells[index];
        const contentStart = stepPositionMap.mapPosition(pos + 1);
        const contentEnd = stepPositionMap.mapPosition(pos + node.nodeSize - 1);
        const replacementText = googleDocsPlainText(replacementCells[index].content);
        if (contentStart < contentEnd - 1) {
          cellRequests.push({ deleteContentRange: { range: { startIndex: contentStart, endIndex: contentEnd - 1 } } });
        }
        if (replacementText) cellRequests.push({ insertText: { location: { index: contentStart }, text: replacementText } });
      }
      cellRequests.push(...documentTextStyleRequests(
        nextDoc,
        buildProseMirrorToGoogleDocsPositionMap(nextDoc),
        json.from,
        json.from + step.slice.size,
      ));
      return finish("replace-table-cells", cellRequests, { cellCount: replacedCells.length });
    }
    if (isAdjacentListJoin(stepDocument, json)) {
      return finish("merge-adjacent-lists", googleDocsListRebuildRequests(
        nextDoc,
        stepDocument.resolve(json.from).before(),
      ));
    }
    if (textStyle) {
      const isLinkStep = json.mark?.type === "link";
      const addsLink = isLinkStep && json.stepType === "addMark";
      const removesLink = isLinkStep && json.stepType === "removeMark";
      const setsFamilyOverPartlyBold = json.stepType === "addMark" && json.mark.attrs?.fontFamily
        && isPartlyBold(nextDoc, json.from, json.to);
      return finish("text-style", [
        ...(setsFamilyOverPartlyBold
          ? perRunFontFamilyRequests(nextDoc, json, existingTextStyle)
          : [{ updateTextStyle: {
            range: { startIndex: mappedStart, endIndex: mappedEnd },
            ...textStyle,
          } }]),
        ...(addsLink ? linkedTextColorRequests(nextDoc, json.from, json.to) : []),
        ...(removesLink ? unlinkedTextStyleRequests(nextDoc, json.from, json.to) : []),
      ], { fields: textStyle.fields });
    }
    const liftsNestedItems = json.stepType === "replaceAround" && containsGoogleDocsList(stepDocument, json.gapFrom, json.gapTo);
    if (
      json.stepType === "replaceAround" &&
      json.insert === 1 &&
      json.slice?.content?.length === 2 &&
      json.slice.content.every((node) => ["bulletList", "orderedList"].includes(node.type))
    ) {
      const liftedIntoParentList = listAncestorTypes(nextDoc, step.getMap().map(json.gapFrom + 1, 1)).length > 0;
      if (liftsNestedItems) return finishWithBlockLayoutFallback("exit-list-with-nested-items");
      if (liftedIntoParentList) return finishWithBlockLayoutFallback("lift-item-into-parent-list");
      return finish("exit-list", [{ deleteParagraphBullets: {
        range: { startIndex: mappedStart, endIndex: mappedEnd },
      } }]);
    }
    if (
      json.stepType === "replaceAround" &&
      json.insert === 0 &&
      json.slice?.content?.length &&
      mappedStart < stepPositionMap.mapPosition(json.gapFrom)
    ) {
      return finishWithBlockLayoutFallback("delete-across-blocks");
    }
    if (json.stepType === "replaceAround" && json.insert === 0 && json.gapFrom > json.from) {
      if (liftsNestedItems) return finishWithBlockLayoutFallback("remove-list-with-nested-items");
      if (listAncestorTypes(nextDoc, json.from + 1).length) return finishWithBlockLayoutFallback("remove-list-into-list-item");
      return finish("remove-list", [{ deleteParagraphBullets: {
        range: { startIndex: mappedStart, endIndex: mappedEnd },
      } }]);
    }
    if (
      json.stepType === "replaceAround" &&
      [1, 2].includes(json.insert) &&
      insertedNode?.type === "listItem"
    ) {
      const affectedStart = json.from;
      const affectedEnd = json.to;
      const resolvedStart = stepDocument.resolve(affectedStart + 1);
      let listDepth = 0;
      for (let depth = 1; depth <= resolvedStart.depth; depth += 1) {
        if (["bulletList", "orderedList"].includes(resolvedStart.node(depth).type.name)) {
          listDepth = depth;
          break;
        }
      }
      if (!listDepth) return finishWithBlockLayoutFallback("adjacent-list-normalization");
      const listStart = resolvedStart.before(listDepth);
      const list = resolvedStart.node(listDepth);
      const listEnd = listStart + list.nodeSize;
      const nestingDelta = json.gapTo === json.to ? 1 : -1;
      const range = {
        startIndex: stepPositionMap.mapPosition(listStart),
        endIndex: stepPositionMap.mapPosition(listEnd),
      };
      const tabInsertions = [];
      stepDocument.nodesBetween(listStart, listEnd, (node, position) => {
        if (node.type.name !== "paragraph") return;
        let paragraphListDepth = 0;
        const resolved = stepDocument.resolve(position + 1);
        for (let depth = 0; depth <= resolved.depth; depth += 1) {
          if (["bulletList", "orderedList"].includes(resolved.node(depth).type.name)) paragraphListDepth += 1;
        }
        const isAffected = position >= affectedStart && position < affectedEnd;
        const tabCount = paragraphListDepth - 1 + (isAffected ? nestingDelta : 0);
        if (!tabCount) return;
        tabInsertions.push({
          index: stepPositionMap.mapPosition(position + 1),
          text: "\t".repeat(tabCount),
        });
      });
      return finish(nestingDelta > 0 ? "indent-list-item" : "outdent-list-item", [
        { deleteParagraphBullets: { range } },
        { updateParagraphStyle: {
          range,
          paragraphStyle: { indentStart: null, indentFirstLine: null },
          fields: "indentStart,indentFirstLine",
        } },
        ...tabInsertions.reverse().map(({ index, text }) => ({ insertText: {
          location: { index },
          text,
        } })),
        { createParagraphBullets: {
          range: { startIndex: range.startIndex, endIndex: range.endIndex + tabInsertions.reduce((total, insertion) => total + insertion.text.length, 0) },
          bulletPreset: list.type.name === "orderedList"
            ? "NUMBERED_DECIMAL_ALPHA_ROMAN"
            : "BULLET_DISC_CIRCLE_SQUARE",
        } },
      ]);
    }
    if (
      json.stepType === "replaceAround" &&
      json.insert === 1 &&
      json.slice?.openStart === 1 &&
      ["bulletList", "orderedList"].includes(insertedNode?.type) &&
      insertedNode.content?.[0]?.type === "listItem"
    ) {
      return finishWithBlockLayoutFallback("join-into-list");
    }
    if (
      json.stepType === "replaceAround" &&
      json.insert === 1 &&
      json.slice?.openStart === 1 &&
      ["bulletList", "orderedList"].includes(insertedNode?.type)
    ) {
      if (liftsNestedItems) return finishWithBlockLayoutFallback("remove-list-item-with-nested-items");
      return finish("remove-list-item", [{ deleteParagraphBullets: {
        range: { startIndex: mappedStart, endIndex: mappedEnd },
      } }]);
    }
    if (json.stepType === "replaceAround" && ["bulletList", "orderedList"].includes(insertedNode?.type)) {
      const bulletPreset = insertedNode.type === "orderedList"
        ? "NUMBERED_DECIMAL_ALPHA_ROMAN"
        : "BULLET_DISC_CIRCLE_SQUARE";
      if (json.insert === 1) {
        return finish("switch-list", googleDocsListRebuildRequests(nextDoc, json.from));
      }
      if (step.slice.content.textBetween(0, step.slice.content.size)) return finishWithBlockLayoutFallback("create-list-with-pasted-text");
      const createdList = nextDoc.nodeAt(json.from);
      const absorbsFollowingItems = isGoogleDocsListNode(createdList)
        && json.from + createdList.nodeSize > step.getMap().map(json.to, 1);
      if (absorbsFollowingItems) return finish("create-list-joining-following-items", googleDocsListRebuildRequests(nextDoc, json.from));
      const range = { startIndex: mappedStart, endIndex: mappedEnd };
      return finish("create-list", [{ createParagraphBullets: {
        range,
        bulletPreset,
      } }]);
    }
    const replacedParagraph = json.stepType === "replaceAround" && insertedNode?.type === "paragraph"
      ? stepDocument.nodeAt(json.from)
      : null;
    const alignment = json.stepType === "replaceAround" && insertedNode?.type === "paragraph"
      ? googleParagraphAlignment[insertedNode.attrs?.textAlign]
        || (replacedParagraph?.type.name === "paragraph" && replacedParagraph.attrs.textAlign ? "START" : null)
      : null;
    if (alignment) {
      return finish("paragraph-alignment", [{ updateParagraphStyle: {
        range: { startIndex: mappedStart, endIndex: mappedEnd },
        paragraphStyle: { alignment },
        fields: "alignment",
      } }], { alignment });
    }
    if (
      json.stepType === "replace" &&
      json.from === json.to &&
      json.slice?.content?.length === 1 &&
      insertedNode?.type === "paragraph"
    ) {
      const paragraphText = googleDocsPlainText(step.slice.content);
      const appendsAfterFinalNewline = mappedStart === mappedDocumentEnd;
      const $insertion = stepDocument.resolve(json.from);
      const inheritsListBullet = $insertion.depth === 0
        && isGoogleDocsListNode(appendsAfterFinalNewline ? $insertion.nodeBefore : $insertion.nodeAfter);
      const insertsIntoListItem = $insertion.parent.type.name === "listItem";
      return finish("insert-paragraph", [
        { insertText: appendsAfterFinalNewline
          ? { location: { index: mappedStart - 1 }, text: `\n${paragraphText}` }
          : { location: { index: mappedStart }, text: `${paragraphText}\n` } },
        ...(inheritsListBullet ? [{ deleteParagraphBullets: {
          range: { startIndex: mappedStart, endIndex: mappedStart + paragraphText.length + 1 },
        } }] : []),
        ...neighbourAwareTextStyleRequests(nextDoc, json.from, json.from + step.slice.size),
        ...insertedParagraphAlignmentRequests(
          nextDoc,
          json.from,
          json.from + step.slice.size,
          alignmentOf(appendsAfterFinalNewline ? $insertion.nodeBefore : $insertion.nodeAfter),
        ),
        ...(insertsIntoListItem ? outermostListRebuildRequests(nextDoc, json.from) : []),
      ], { appendsAfterFinalNewline, inheritsListBullet, insertsIntoListItem });
    }
    if (
      json.stepType === "replace" &&
      json.from < json.to &&
      json.slice?.content?.length &&
      json.slice?.content?.every((node) => node.type === "paragraph")
    ) {
      const insertedText = insertedStepText(nextDoc, json.from, json.from + step.slice.size);
      const replacesSegmentEnd = mappedEnd === mappedDocumentEnd || mappedEnd === mappedCellContentEnd;
      const replacementText = replacesSegmentEnd ? insertedText.replace(/\n$/, "") : insertedText;
      const replacementRequests = deleteContentRequests(mappedStart, mappedEnd);
      if (replacementText) {
        replacementRequests.push({
          insertText: { location: { index: mappedStart }, text: replacementText },
        });
        replacementRequests.push(...insertedTextRangeStyleRequests(nextDoc, json.from, json.from + step.slice.size));
        if (hasAlignedParagraph(stepDocument, json.from, json.to) || hasAlignedParagraph(nextDoc, json.from, json.from + step.slice.size)) {
          replacementRequests.push(...paragraphAlignmentStyleRequests(
            nextDoc,
            buildProseMirrorToGoogleDocsPositionMap(nextDoc),
            json.from,
            json.from + step.slice.size,
          ));
        }
      }
      return finish("replace-paragraphs", [
        ...replacementRequests,
      ]);
    }
    if (
      json.stepType === "replace" &&
      json.from === json.to &&
      json.slice?.content?.length >= 2 &&
      json.slice.openStart === 2 &&
      json.slice.openEnd === 2 &&
      json.slice.content.every((node) => node.type === "listItem")
    ) {
      const insertedEnd = step.getMap().map(json.from, 1);
      const restoredText = insertedStepText(nextDoc, json.from, insertedEnd);
      return finish(restoredText === "\n" ? "split-list-item" : "restore-list-items", [
        { insertText: {
          location: { index: mappedStart },
          text: restoredText || "\n",
        } },
        ...(restoredText && restoredText !== "\n" ? neighbourAwareTextStyleRequests(nextDoc, json.from, insertedEnd) : []),
      ], { restoredText });
    }
    if (
      json.stepType === "replace" &&
      json.from === json.to &&
      json.slice?.content?.length >= 2 &&
      json.slice.content.every((node) => node.type === "paragraph")
    ) {
      const restoredText = insertedStepText(nextDoc, json.from, step.getMap().map(json.from, 1));
      const paragraphRequests = [{
        insertText: {
          location: { index: mappedStart },
          text: restoredText || "\n",
        },
      }];
      const insertedEnd = step.getMap().map(json.from, 1);
      if (restoredText && restoredText !== "\n") {
        paragraphRequests.push(...neighbourAwareTextStyleRequests(nextDoc, json.from, insertedEnd));
      }
      const $insertion = stepDocument.resolve(json.from);
      const inheritingParagraph = $insertion.parent.type.name === "paragraph"
        ? $insertion.parent
        : $insertion.nodeAfter ?? $insertion.nodeBefore;
      paragraphRequests.push(...insertedParagraphAlignmentRequests(nextDoc, json.from, insertedEnd, alignmentOf(inheritingParagraph)));
      return finish(restoredText === "\n" ? "paragraph-break" : "insert-paragraphs", paragraphRequests, { restoredText });
    }
    if (json.stepType === "replace" && json.from === json.to && insertedNode?.type === "hardBreak") {
      return finish("hard-break", [{ insertText: { location: { index: mappedStart }, text: GOOGLE_DOCS_LINE_BREAK } }]);
    }
    if (json.stepType === "replace" && json.from === json.to && insertedNode?.type === "image") {
      return finish("inline-image", [{ insertInlineImage: {
        location: { index: mappedStart },
        uri: json.slice.content[0].attrs?.src,
      } }]);
    }
    const splitsParagraphAroundTable =
      json.stepType === "replace"
      && json.from === json.to
      && stepDocument.resolve(json.from).depth === 1
      && json.slice?.content?.length === 3
      && json.slice.content[0].type === "paragraph"
      && json.slice.content[1].type === "table"
      && json.slice.content[2].type === "paragraph";
    const insertedTable = splitsParagraphAroundTable ? json.slice.content[1]
      : insertedNode?.type === "table" ? insertedNode : null;
    if (json.stepType === "replace" && insertedTable) {
      const tablePosition = json.from + (splitsParagraphAroundTable ? 1 : 0);
      const table = transaction.doc.nodeAt(tablePosition);
      const tableInfo = tableAtMappedPosition(tableInfos(transaction.doc), tablePosition);
      const $insertion = stepDocument.resolve(json.from);
      const blockBefore = $insertion.depth === 0 ? $insertion.nodeBefore : null;
      const replacedBlock = stepDocument.nodeAt(json.from);
      const replacesEmptyParagraph =
        replacedBlock?.type?.name === "paragraph"
        && replacedBlock.content.size === 0;
      const insertsAtBlockBoundary = $insertion.depth === 0 && mappedStart > 1;
      const replacesTerminalParagraph =
        replacedBlock?.type?.name === "paragraph"
        && Math.max(mappedStart, mappedEnd) === stepPositionMap.mapPosition(stepDocument.content.size);
      const followsTable = blockBefore?.type.name === "table";
      const insertsBetweenBlocks = insertsAtBlockBoundary && json.from === json.to && !replacesEmptyParagraph;
      const touchesList = isGoogleDocsListNode(blockBefore) || isGoogleDocsListNode(replacedBlock);
      const mergesIntoPrecedingParagraph =
        insertsBetweenBlocks
        && touchesList
        && ["paragraph", "bulletList", "orderedList"].includes(replacedBlock?.type?.name);
      const splitsListItemEnd =
        insertsBetweenBlocks
        && isGoogleDocsListNode(blockBefore)
        && !mergesIntoPrecedingParagraph;
      const canReplaceParagraphSeparator =
        insertsAtBlockBoundary
        && replacedBlock?.type?.name === "paragraph"
        && !replacesEmptyParagraph
        && !replacesTerminalParagraph
        && !mergesIntoPrecedingParagraph
        && !followsTable;
      const tableInsertionIndex = replacesEmptyParagraph || followsTable || mergesIntoPrecedingParagraph
        ? mappedStart
        : insertsAtBlockBoundary && !replacesTerminalParagraph
          ? mappedStart - 1
          : mappedStart;
      const requests = [];
      if (canReplaceParagraphSeparator) {
        requests.push({ deleteContentRange: {
          range: { startIndex: tableInsertionIndex, endIndex: Math.max(mappedStart, mappedEnd) },
        } });
      }
      requests.push({ insertTable: {
        location: { index: tableInsertionIndex },
        rows: insertedTable.content.length,
        columns: insertedTable.content[0]?.content?.length || 0,
      } });
      if (
        (replacesEmptyParagraph && tableInsertionIndex > 1 && !followsTable)
        || mergesIntoPrecedingParagraph
      ) {
        requests.push({ deleteContentRange: {
          range: { startIndex: mappedStart - 1, endIndex: mappedStart },
        } });
      }
      const keepsLeftHalfOfSplitParagraph = followsTable || tableInsertionIndex <= 1;
      const nodeAfterReplacedParagraph = stepDocument.resolve(json.to).nodeAfter;
      const leavesRedundantRightHalf =
        replacesEmptyParagraph
        && json.to === json.from + replacedBlock.nodeSize
        && $insertion.depth === 0
        && ["paragraph", "bulletList", "orderedList"].includes(nodeAfterReplacedParagraph?.type?.name);
      if (leavesRedundantRightHalf && table?.type.name === "table") {
        const rightHalfStart = resultingPositionMap.mapPosition(tablePosition + table.nodeSize)
          + (keepsLeftHalfOfSplitParagraph ? 1 : 0);
        requests.push({ deleteContentRange: {
          range: { startIndex: rightHalfStart, endIndex: rightHalfStart + 1 },
        } });
      }
      if (table?.type.name === "table" && tableInfo) {
        requests.push(...tableCellTextRequests(tableInfo, transaction.doc, () => true));
      }
      if (splitsListItemEnd && table?.type.name === "table") {
        const remainderStart = resultingPositionMap.mapPosition(tablePosition + table.nodeSize);
        requests.push({ deleteParagraphBullets: {
          range: { startIndex: remainderStart, endIndex: remainderStart + 1 },
        } });
      }
      return finish("table-insert", requests, {
        splitsParagraphAroundTable,
        followsTable,
        mergesIntoPrecedingParagraph,
        splitsListItemEnd,
      });
    }
    if (json.stepType !== "replace") return finishWithBlockLayoutFallback("skipped-non-replace");
    if (json.from < json.to && !json.slice?.content?.length) {
      if (mergesDifferentListLayouts(stepDocument, json.from, json.to)) {
        return finishWithBlockLayoutFallback("delete-content");
      }
      const previousParagraph = mappedEnd === mappedDocumentEnd
        ? precedingParagraphEndsAt(stepDocument, json.from, stepPositionMap)
        : null;
      if (previousParagraph) {
        return finish("delete-final-blocks", [
          { deleteContentRange: { range: { startIndex: mappedStart - 1, endIndex: mappedEnd - 1 } } },
          ...precedingListBulletRequests(stepDocument, nextDoc, previousParagraph.start, json.from, json.to),
        ]);
      }
      const $deleteStart = stepDocument.resolve(json.from);
      const $deleteEnd = stepDocument.resolve(json.to);
      const deletesBlocksBeforeTable =
        $deleteStart.depth === 0
        && $deleteEnd.depth === 0
        && $deleteEnd.nodeAfter?.type.name === "table"
        && ["paragraph", "bulletList", "orderedList"].includes($deleteStart.nodeBefore?.type.name);
      if (deletesBlocksBeforeTable) {
        return finish("delete-blocks-before-table", deleteContentRequests(mappedStart - 1, mappedEnd - 1));
      }
      const clusterEdit = graphemeAlignedEdit(stepDocument, json.from, json.to);
      if (clusterEdit) return finish("delete-inside-grapheme-cluster", graphemeEditRequests(clusterEdit, ""), { clusterPrefix: clusterEdit.prefix, clusterSuffix: clusterEdit.suffix });
      return finish("delete-content", [
        ...deleteContentRequests(mappedStart, mappedEnd),
        ...mergedParagraphAlignmentRequests(stepDocument, nextDoc, json.from, json.to),
      ]);
    }
    if (json.from !== json.to && text !== null) {
      const clusterEdit = graphemeAlignedEdit(stepDocument, json.from, json.to);
      if (clusterEdit) return finish("replace-inside-grapheme-cluster", graphemeEditRequests(clusterEdit, text), { clusterPrefix: clusterEdit.prefix, clusterSuffix: clusterEdit.suffix });
      const requests = deleteContentRequests(mappedStart, mappedEnd);
      if (text) {
        requests.push({ insertText: { location: { index: mappedStart }, text } });
        requests.push(...insertedTextRangeStyleRequests(nextDoc, json.from, json.from + step.slice.size));
      }
      requests.push(...mergedParagraphAlignmentRequests(stepDocument, nextDoc, json.from, json.to));
      return finish("replace-plain-text", requests);
    }
    if (json.from !== json.to || !text) return finishWithBlockLayoutFallback("skipped-noop");
    const cluster = graphemeClusterAroundPosition(stepDocument, json.from);
    if (cluster) {
      const clusterStart = stepPositionMap.mapPosition(cluster.from);
      const splitOffset = cluster.offset - cluster.startOffset;
      return finish("insert-inside-grapheme-cluster", [
        { deleteContentRange: { range: { startIndex: clusterStart, endIndex: stepPositionMap.mapPosition(cluster.to) } } },
        { insertText: {
          location: { index: clusterStart },
          text: cluster.segment.slice(0, splitOffset) + text + cluster.segment.slice(splitOffset),
        } },
        ...documentTextStyleRequests(nextDoc, buildProseMirrorToGoogleDocsPositionMap(nextDoc), cluster.from, cluster.to + step.slice.size, true),
      ], { cluster: cluster.segment });
    }
    return finish("insert-text", [
      { insertText: { location: { index: mappedStart }, text } },
      ...insertedTextStyleRequests(json, mappedStart),
    ]);
  });
  const calculatedTextRequests = (transaction.getMeta?.("googleDocsTextInsertions") || [])
    .map(({ position, text }) => ({
      insertText: {
        location: { index: resultingPositionMap.mapPosition(position) },
        text,
      },
    }));
  return withoutRejectedEmptyRequests([
    ...requests,
    ...calculatedTextRequests,
    ...joinedAdjacentListRequests(proseMirrorDoc, transaction.doc),
  ]);
}

export function transactionsToGoogleDocsBatchUpdateRequests(transactions) {
  return transactions.flatMap(({ transaction, before }) =>
    transactionToGoogleDocsBatchUpdateRequests(transaction, before),
  );
}

const GOOGLE_DOCS_STRUCTURE_INSERT_REQUESTS = new Set([
  "insertTable",
  "insertTableRow",
  "insertTableColumn",
]);

export function transactionsToGoogleDocsBatchUpdatePhases(transactions) {
  return transactionsToGoogleDocsPushPlan(transactions).phases.map(({ requests }) => requests);
}

/**
 * Splits the requests of each transaction into batchUpdate phases (structural inserts end a phase).
 * `completesThrough` is the number of leading transactions fully applied once that phase succeeds.
 * `initiallyComplete` counts leading transactions that need no request at all.
 */
export function transactionsToGoogleDocsPushPlan(transactions) {
  const requestGroups = transactions.map(
    ({ transaction, before }) => transactionToGoogleDocsBatchUpdateRequests(transaction, before),
  );
  return {
    ...planGoogleDocsBatchUpdatePhases(requestGroups),
    requestCounts: requestGroups.map((requests) => requests.length),
  };
}

function requestGroupsToGoogleDocsBatchUpdatePhases(requestGroups) {
  return planGoogleDocsBatchUpdatePhases(requestGroups).phases.map(({ requests }) => requests);
}

export function planGoogleDocsBatchUpdatePhases(requestGroups) {
  const phases = [];
  const groupLastPhases = [];
  let currentPhase = [];
  for (const requests of requestGroups) {
    let lastStructureInsert = requests.reduce((lastIndex, request, index) => (
      GOOGLE_DOCS_STRUCTURE_INSERT_REQUESTS.has(Object.keys(request)[0]) ? index : lastIndex
    ), -1);
    if (
      requests[lastStructureInsert]?.insertTable
      && requests[lastStructureInsert + 1]?.deleteContentRange
    ) {
      lastStructureInsert += 1;
    }
    if (lastStructureInsert < 0) {
      currentPhase.push(...requests);
      groupLastPhases.push(requests.length ? phases.length : null);
      continue;
    }

    currentPhase.push(...requests.slice(0, lastStructureInsert + 1));
    if (currentPhase.length) phases.push(currentPhase);
    currentPhase = requests.slice(lastStructureInsert + 1);
    groupLastPhases.push(currentPhase.length ? phases.length : phases.length - 1);
  }
  if (currentPhase.length) phases.push(currentPhase);

  let latestPhase = -1;
  const completionPhases = groupLastPhases.map((phase) => {
    latestPhase = Math.max(latestPhase, phase ?? -1);
    return latestPhase;
  });
  const completedBy = (phaseIndex) => completionPhases.filter((phase) => phase <= phaseIndex).length;
  return {
    phases: phases.map((requests, index) => ({ requests, completesThrough: completedBy(index) })),
    initiallyComplete: completedBy(-1),
  };
}

export async function pushGoogleDocsTransactions(transactions, syncState, { onReadback } = {}) {
  const phases = transactionsToGoogleDocsBatchUpdatePhases(transactions);
  debugEvent("gdocsSync", "push-start", {
    transactions: transactions.map(({ transaction, before }) => ({
      previousDocument: summarizeProseMirrorDocument(before),
      nextDocument: summarizeProseMirrorDocument(transaction.doc),
    })),
    phases,
  });
  return pushGoogleDocsPhases(phases, syncState, onReadback);
}

function googleDocsRequestError(payload, fallbackMessage, status) {
  const error = new Error(payload?.detail || fallbackMessage);
  error.status = status;
  return error;
}

export async function postGoogleDocsBatchUpdate({ documentId, targetRevisionId, requests }) {
  window.dispatchEvent(new CustomEvent("kindred:google-docs-push", { detail: { requests } }));
  const response = await fetch("/api/google-docs/batch-update", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ documentId, targetRevisionId, requests }),
  });
  const payload = await response.json();
  if (!response.ok) throw googleDocsRequestError(payload, "Google Docs push failed", response.status);
  return payload;
}

export async function readGoogleDocument(documentId) {
  const response = await fetch(`/api/google-docs/document?documentId=${encodeURIComponent(documentId)}`);
  const payload = await response.json();
  if (!response.ok) throw googleDocsRequestError(payload, "Google Docs readback failed", response.status);
  debugEvent("gdocsSync", "push-readback", {
    document: summarizeGoogleDocument(payload.document),
    revisionId: payload.revisionId,
  });
  return payload;
}

/** Revision of the document right after a batchUpdate; `targetRevisionId` in the response only echoes the request. */
export function googleDocsRevisionFromBatchUpdate(payload) {
  return payload?.writeControl?.requiredRevisionId ?? null;
}

async function pushGoogleDocsPhases(phases, syncState, onReadback) {
  let nextSyncState = syncState;
  for (const requests of phases) {
    await postGoogleDocsBatchUpdate({
      documentId: nextSyncState.documentId,
      targetRevisionId: nextSyncState.revisionId,
      requests,
    });
    const documentPayload = await readGoogleDocument(nextSyncState.documentId);
    nextSyncState = { ...nextSyncState, revisionId: documentPayload.revisionId };
    onReadback?.(documentPayload.document);
  }
  return nextSyncState;
}

export async function pushGoogleDocsTransaction(transaction, proseMirrorDoc, syncState) {
  return pushGoogleDocsTransactions([{ transaction, before: proseMirrorDoc }], syncState);
}

const INITIAL_PUSH_BLOCK_TYPES = new Set(["paragraph", "bulletList", "orderedList", "table"]);
const INITIAL_PUSH_INLINE_TYPES = new Set(["text", "mathLive", "hardBreak"]);
const GOOGLE_DOCS_LIST_PRESETS = {
  bulletList: "BULLET_DISC_CIRCLE_SQUARE",
  orderedList: "NUMBERED_DECIMAL_ALPHA_ROMAN",
};

function isGoogleDocsListNode(node) {
  return nodeType(node) in GOOGLE_DOCS_LIST_PRESETS;
}

/** Returns reasons why a document cannot be copied into a blank Google Doc. */
export function initialGoogleDocsPushProblems(doc) {
  const problems = new Set();
  doc.descendants((node) => {
    const type = nodeType(node);
    if (node.isInline && !INITIAL_PUSH_INLINE_TYPES.has(type)) problems.add(type);
    if (node.isTextblock && type !== "paragraph") problems.add(type);
  });
  const blocks = nodeChildren(doc);
  blocks.forEach((block, index) => {
    const type = nodeType(block);
    if (!INITIAL_PUSH_BLOCK_TYPES.has(type)) problems.add(type);
    const isSeparated = nodeType(blocks[index - 1]) === "paragraph"
      && nodeType(blocks[index + 1]) === "paragraph";
    if (type === "table" && !isSeparated) problems.add("table without a paragraph before and after");
  });
  return [...problems];
}

function googleDocsListLines(list, depth = 0) {
  const lines = [];
  list.forEach((item) => {
    item.forEach((child) => {
      if (isGoogleDocsListNode(child)) lines.push(...googleDocsListLines(child, depth + 1));
      else lines.push({ depth, paragraph: child });
    });
  });
  return lines;
}

function googleDocsListInsertionRequests(list, startIndex, replacesTerminalParagraph) {
  const lines = googleDocsListLines(list);
  const lineTexts = lines.map(({ depth, paragraph }) =>
    `${"\t".repeat(depth)}${googleDocsPlainText(paragraph.content)}`);
  const text = lineTexts.join("\n") + (replacesTerminalParagraph ? "" : "\n");
  const styleRequests = [];
  let lineStart = startIndex;
  lines.forEach(({ depth, paragraph }, lineIndex) => {
    let inlineIndex = lineStart + depth;
    paragraph.forEach((child) => {
      const length = child.isText ? child.text.length : googleDocsLeafText(child).length;
      if (child.isText) {
        styleRequests.push(completeGoogleTextStyleRequest(
          inlineIndex,
          inlineIndex + length,
          child.marks.map((mark) => mark.toJSON()),
        ));
      }
      inlineIndex += length;
    });
    lineStart += lineTexts[lineIndex].length + 1;
  });
  return [
    { insertText: { location: { index: startIndex }, text } },
    ...styleRequests,
    { createParagraphBullets: {
      range: { startIndex, endIndex: startIndex + text.length + (replacesTerminalParagraph ? 1 : 0) },
      bulletPreset: GOOGLE_DOCS_LIST_PRESETS[nodeType(list)],
    } },
  ];
}

function isAdjacentListJoin(doc, json) {
  if (json.stepType !== "replace" || json.from >= json.to || json.slice?.content?.length) return false;
  const $from = doc.resolve(json.from);
  const $to = doc.resolve(json.to);
  return isGoogleDocsListNode($from.parent)
    && isGoogleDocsListNode($to.parent)
    && $from.before() !== $to.before();
}

/**
 * Google Docs drops a paragraph's nesting level when its bullet is deleted, so the level is restored with leading tabs.
 * A run that starts nested needs a temporary empty paragraph before it: without one, Google makes a new list whose
 * first level is shifted right and the item loses its nesting level.
 */
function googleDocsBulletRunRequests(paragraphs, bulletPreset) {
  if (!paragraphs.length) return [];
  const range = { startIndex: paragraphs[0].startIndex, endIndex: paragraphs.at(-1).endIndex };
  const tabParagraphs = paragraphs.filter(({ tabCount }) => tabCount);
  const tabTotal = tabParagraphs.reduce((total, { tabCount }) => total + tabCount, 0);
  const needsAnchor = paragraphs[0].tabCount > 0;
  return [
    { deleteParagraphBullets: { range } },
    ...(tabTotal ? [{ updateParagraphStyle: {
      range,
      paragraphStyle: { indentStart: null, indentFirstLine: null },
      fields: "indentStart,indentFirstLine",
    } }] : []),
    ...tabParagraphs.reverse().map(({ textIndex, tabCount }) => ({
      insertText: { location: { index: textIndex }, text: "\t".repeat(tabCount) },
    })),
    ...(needsAnchor ? [{ insertText: { location: { index: range.startIndex }, text: "\n" } }] : []),
    { createParagraphBullets: {
      range: { startIndex: range.startIndex, endIndex: range.endIndex + tabTotal + (needsAnchor ? 1 : 0) },
      bulletPreset,
    } },
    ...(needsAnchor ? [{ deleteContentRange: { range: { startIndex: range.startIndex, endIndex: range.startIndex + 1 } } }] : []),
  ];
}

function adjacentListRuns(doc) {
  const runs = [];
  let run = null;
  doc.forEach((node, position) => {
    if (isGoogleDocsListNode(node) && run?.type === node.type.name) {
      run.to = position + node.nodeSize;
      run.count += 1;
      return;
    }
    run = isGoogleDocsListNode(node) ? { from: position, to: position + node.nodeSize, type: node.type.name, count: 1 } : null;
    if (run) runs.push(run);
  });
  return runs.filter(({ count }) => count > 1);
}

/** Google keeps a list per run of bullets, so lists the editor now shows as one are rebuilt as a single Google list. */
function joinedAdjacentListRequests(before, after) {
  const joinCount = (doc) => adjacentListRuns(doc).reduce((total, { count }) => total + count - 1, 0);
  if (joinCount(after) <= joinCount(before)) return [];
  const runs = adjacentListRuns(after);
  debugEvent("gdocsSync", "adjacent-lists-joined", { runs });
  return runs.flatMap(({ from, to }) => googleDocsListRebuildRequests(after, from, to));
}

/**
 * Rebuilds the Google bullets of one list, nested items included, as a single Google list so numbering
 * continues across nested items. Google gives nested items the glyph type of the outermost list.
 */
function outermostListRebuildRequests(doc, position) {
  const $position = doc.resolve(position);
  for (let depth = 0; depth <= $position.depth; depth += 1) {
    if (isGoogleDocsListNode($position.node(depth))) return googleDocsListRebuildRequests(doc, $position.before(depth));
  }
  return [];
}

function googleDocsListRebuildRequests(doc, listPosition, listEnd = listPosition + doc.nodeAt(listPosition).nodeSize) {
  const positionMap = buildProseMirrorToGoogleDocsPositionMap(doc);
  const paragraphs = [];
  let outermostListPreset = null;
  doc.nodesBetween(listPosition, listEnd, (node, position) => {
    if (node.type.name !== "paragraph") return;
    const resolved = doc.resolve(position + 1);
    const listAncestors = [];
    for (let depth = 0; depth <= resolved.depth; depth += 1) {
      if (isGoogleDocsListNode(resolved.node(depth))) listAncestors.push(resolved.node(depth));
    }
    if (!listAncestors.length) return;
    outermostListPreset ??= GOOGLE_DOCS_LIST_PRESETS[nodeType(listAncestors[0])];
    paragraphs.push({
      startIndex: positionMap.mapPosition(position),
      endIndex: positionMap.mapPosition(position + node.nodeSize),
      textIndex: positionMap.mapPosition(position + 1),
      tabCount: listAncestors.length - 1,
    });
  });
  return googleDocsBulletRunRequests(paragraphs, outermostListPreset);
}

/**
 * Replays a document into a blank Google Doc one top-level block at a time, so each
 * block goes through the same request builders as live editing. The blank document is
 * one empty paragraph; each block replaces that trailing paragraph and re-adds it
 * while more blocks follow.
 */
export function initialGoogleDocsPushPhases(finalDoc) {
  const problems = initialGoogleDocsPushProblems(finalDoc);
  if (problems.length) throw new Error(`Cannot copy ${problems.join(", ")} to a new Google Doc yet`);
  const schema = finalDoc.type.schema;
  const blocks = nodeChildren(finalDoc);
  const emptyParagraph = () => schema.nodes.paragraph.create();
  let state = EditorState.create({ doc: schema.topNodeType.create(null, [emptyParagraph()]) });
  const requestGroups = [];

  function replaceTerminalParagraph(nodes, buildRequests) {
    const before = state.doc;
    const transaction = state.tr;
    transaction.replaceWith(before.content.size - before.lastChild.nodeSize, before.content.size, nodes);
    const terminalStart = before.content.size - before.lastChild.nodeSize;
    const startIndex = buildProseMirrorToGoogleDocsPositionMap(before).mapPosition(terminalStart);
    requestGroups.push(buildRequests
      ? buildRequests(startIndex)
      : transactionToGoogleDocsBatchUpdateRequests(transaction, before));
    state = state.apply(transaction);
    return terminalStart;
  }

  function alignParagraphs(paragraphs, firstPosition) {
    let position = firstPosition;
    for (const paragraph of paragraphs) {
      const plain = paragraph.type.create(null, paragraph.content, paragraph.marks);
      if (paragraph.attrs.textAlign && paragraph.attrs.textAlign !== plain.attrs.textAlign) {
        const before = state.doc;
        const transaction = state.tr.setNodeMarkup(position, null, paragraph.attrs);
        requestGroups.push(transactionToGoogleDocsBatchUpdateRequests(transaction, before));
        state = state.apply(transaction);
      }
      position += paragraph.nodeSize;
    }
  }

  let index = 0;
  while (index < blocks.length) {
    const hasMoreAfter = (lastIndex) => lastIndex < blocks.length - 1;
    const type = nodeType(blocks[index]);
    if (type === "paragraph") {
      const run = [];
      while (index < blocks.length && nodeType(blocks[index]) === "paragraph") run.push(blocks[index++]);
      const plainRun = run.map((paragraph) => paragraph.type.create(null, paragraph.content, paragraph.marks));
      const runStart = replaceTerminalParagraph(
        hasMoreAfter(index - 1) ? [...plainRun, emptyParagraph()] : plainRun,
      );
      alignParagraphs(run, runStart);
    } else if (type === "table") {
      replaceTerminalParagraph(
        hasMoreAfter(index) ? [blocks[index], emptyParagraph()] : [blocks[index]],
      );
      index += 1;
    } else {
      const list = blocks[index];
      const isLast = !hasMoreAfter(index);
      replaceTerminalParagraph(
        isLast ? [list] : [list, emptyParagraph()],
        (startIndex) => googleDocsListInsertionRequests(list, startIndex, isLast),
      );
      index += 1;
    }
  }

  debugEvent("gdocsSync", "initial-push-built", {
    topLevelTypes: blocks.map(nodeType),
    requestGroups: requestGroups.length,
    replayedDocumentMatches: state.doc.eq(finalDoc),
  });
  return requestGroupsToGoogleDocsBatchUpdatePhases(requestGroups);
}

export async function pushGoogleDocument(doc, syncState) {
  const phases = initialGoogleDocsPushPhases(doc);
  debugEvent("gdocsSync", "initial-push-start", {
    documentId: syncState.documentId,
    document: summarizeProseMirrorDocument(doc),
    phases: phases.length,
  });
  return pushGoogleDocsPhases(phases, syncState);
}
