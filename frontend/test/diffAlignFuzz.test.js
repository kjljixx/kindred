import { describe, it, expect, vi } from "vitest";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { getSchema } from "@tiptap/core";
import { canSplit } from "@tiptap/pm/transform";
import { TableMap } from "@tiptap/pm/tables";
import { alignDocs, alignTwoWay } from "../src/docAlign.js";
import {
  createListReviewConflict,
  flattenItems,
  listDiffsFromAlignOps,
  mergeListWithAlign,
} from "../src/listAlign.js";
import { mergeHtmlViaAst } from "../src/docMerge.js";
import {
  createDiffs,
  diffsFromAstOps,
  imageDiffsFromOps,
  tableDiffsFromOps,
  DIFF_DELETE,
} from "../src/diffProjection.js";
import { wordDiffParts } from "../src/wordDiff.js";
import {
  blockToHtml,
  docToPlainText,
  htmlToDoc,
  htmlToPlainText,
  isListBlock,
  kindredContentExtensions,
  normalizeDoc,
} from "../src/kindredSchema.js";
import {
  createKindredEditor,
  expandMathNodesToText,
  getHtml,
  getPlain,
  refreshOverlay,
} from "../src/tiptapEditor.js";

console.debug = () => {};
vi.stubGlobal("fetch", async () => ({ ok: true, json: async () => ({ ranges: [] }) }));
vi.mock("@isomorphic-git/lightning-fs", () => ({ default: class { promises = {}; } }));
const { default: store } = await import("../src/gitStore.js");

const env = process.env;
const START_SEED = Number(env.KINDRED_DIFF_FUZZ_SEED || 1);
const COUNT = Number(env.KINDRED_DIFF_FUZZ_COUNT || 30);
const REPLAY_FILE = env.KINDRED_DIFF_FUZZ_REPLAY || "";
const FORCED_PROFILE = env.KINDRED_DIFF_FUZZ_PROFILE || "";
const LAYERS = new Set((env.KINDRED_DIFF_FUZZ_LAYERS || "align,merge,view").split(","));
const SHRINK = env.KINDRED_DIFF_FUZZ_SHRINK === "1";
const SHRINK_BUDGET = Number(env.KINDRED_DIFF_FUZZ_SHRINK_BUDGET || 150);
const MAX_REPORTED = Number(env.KINDRED_DIFF_FUZZ_MAX_REPORTED || 5);
const FAILURE_DIR = resolve(process.cwd(), "..", "tests", "stress");

const schema = getSchema(kindredContentExtensions());

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

class Random {
  constructor(seed) {
    this.next = mulberry32(seed);
  }
  int(maxExclusive) {
    return Math.floor(this.next() * maxExclusive);
  }
  between(min, max) {
    return min + this.int(max - min + 1);
  }
  chance(probability) {
    return this.next() < probability;
  }
  pick(items) {
    return items[this.int(items.length)];
  }
}

const PROFILES = {
  prose: { lists: 0.1, tables: 0.05, images: 0, marks: 0.2, unicode: 0.1, repeats: 0.2, empties: 0.1, math: 0, blocks: [2, 8], edits: [1, 4] },
  lists: { lists: 0.8, tables: 0, images: 0, marks: 0.2, unicode: 0.1, repeats: 0.3, empties: 0.1, math: 0, blocks: [1, 5], edits: [1, 6] },
  tables: { lists: 0.1, tables: 0.7, images: 0, marks: 0.1, unicode: 0.1, repeats: 0.3, empties: 0.2, math: 0, merges: 0.2, blocks: [1, 5], edits: [1, 6] },
  mixed: { lists: 0.35, tables: 0.25, images: 0.1, marks: 0.3, unicode: 0.15, repeats: 0.3, empties: 0.15, math: 0.05, merges: 0.15, blocks: [3, 10], edits: [2, 8] },
  similar: { lists: 0.1, tables: 0.1, images: 0, marks: 0.1, unicode: 0, repeats: 0.8, empties: 0.2, math: 0, blocks: [4, 12], edits: [2, 10] },
  big: { lists: 0.3, tables: 0.2, images: 0.05, marks: 0.2, unicode: 0.1, repeats: 0.4, empties: 0.15, math: 0.05, blocks: [10, 24], edits: [4, 14] },
  tiny: { lists: 0.2, tables: 0.1, images: 0.1, marks: 0.1, unicode: 0.2, repeats: 0.5, empties: 0.5, math: 0.05, blocks: [0, 3], edits: [1, 3] },
  markup: { lists: 0.3, tables: 0.2, images: 0, marks: 0.2, unicode: 0.1, repeats: 0.3, empties: 0.1, math: 0, special: 0.5, blocks: [2, 7], edits: [2, 6] },
  long: { lists: 0.15, tables: 0.1, images: 0, marks: 0.3, unicode: 0.1, repeats: 0.3, empties: 0.05, math: 0, maxWords: 120, trailing: 0.5, blocks: [1, 4], edits: [2, 8] },
  trailing: { lists: 0.4, tables: 0.4, merges: 0.1, images: 0.1, marks: 0.2, unicode: 0.1, repeats: 0.3, empties: 0.3, math: 0, trailing: 0.8, blocks: [1, 6], edits: [2, 8] },
};
const PROFILE_NAMES = Object.keys(PROFILES);

const WORDS = [
  "alpha", "beta", "gamma", "delta", "epsilon", "the", "of", "and", "a", "to",
  "report", "budget", "Q1", "Q2", "item", "plan", "note", "draft", "final", "list",
  "1.", "-", "x", "10%", "a/b", "it's", "end.", "(see", "below)", "\"quoted\"",
];
const UNICODE_WORDS = ["café", "naïve", "日本語", "😀", "éclair", "ß", "Ω", "a b", "​z", "العربية", "👨‍👩‍👧"];
const MARKS = ["bold", "italic", "strike", "underline", "highlight", "link", "textStyle"];

const SPECIAL_WORDS = [
  "<b>", "a<b", "x>y", "&amp;", "&", "&lt;", "<<", "AT&T", "<div class=\"x\">", "</p>", "<!--", "-->", "&#39;", "&nbsp;",
  "  ", "a  b", " lead", "trail ", "tab	here", " ", "  ", "<", ">", "\"", "'", "`", "\\", "%s", "{{x}}", "${y}",
];

function makeWord(random, profile) {
  if (random.chance(profile.special || 0)) return random.pick(SPECIAL_WORDS);
  if (random.chance(profile.unicode)) return random.pick(UNICODE_WORDS);
  return random.pick(WORDS);
}

function makeText(random, profile, minWords = 0, maxWords = profile.maxWords || 10) {
  const count = random.between(minWords, maxWords);
  const words = [];
  for (let index = 0; index < count; index++) {
    words.push(index && profile.repeats > 0 && random.chance(profile.repeats) ? words[index - 1] : makeWord(random, profile));
  }
  return words.join(" ");
}

function makeMark(random, name) {
  if (name === "link") return { type: "link", attrs: { href: `https://example.com/${random.int(4)}` } };
  if (name === "highlight") return { type: "highlight", attrs: { color: random.pick(["#ff0", "#0f0"]) } };
  if (name === "textStyle") return { type: "textStyle", attrs: { color: random.pick(["#f00", "#00f"]) } };
  return { type: name };
}

function makeInline(random, profile, text) {
  const nodes = [];
  if (text) {
    const pieces = random.chance(profile.marks) ? random.between(1, 3) : 1;
    const words = text.split(" ");
    const size = Math.max(1, Math.ceil(words.length / pieces));
    for (let index = 0; index < words.length; index += size) {
      const piece = words.slice(index, index + size).join(" ");
      const spaced = index === 0 ? piece : ` ${piece}`;
      const node = { type: "text", text: spaced };
      if (random.chance(profile.marks)) node.marks = [makeMark(random, random.pick(MARKS))];
      nodes.push(node);
    }
  }
  if (random.chance(profile.math)) {
    nodes.push({ type: "mathLive", attrs: { asciiMath: random.pick(["x^2", "a/b", "sqrt(2)", ""]) } });
  }
  if (nodes.length > 1 && random.chance(0.1)) nodes.splice(random.between(1, nodes.length - 1), 0, { type: "hardBreak" });
  return mergeAdjacentText(nodes);
}

function sameMarks(left, right) {
  return JSON.stringify(left.marks || []) === JSON.stringify(right.marks || []);
}

function mergeAdjacentText(nodes) {
  const out = [];
  for (const node of nodes) {
    const previous = out[out.length - 1];
    if (previous?.type === "text" && node.type === "text" && sameMarks(previous, node)) {
      previous.text += node.text;
    } else {
      out.push({ ...node });
    }
  }
  return out.filter((node) => node.type !== "text" || node.text);
}

function makeParagraph(random, profile, text = null) {
  const value = text ?? (random.chance(profile.empties) ? "" : makeText(random, profile, 1));
  const paragraph = { type: "paragraph", content: makeInline(random, profile, value) };
  if (!paragraph.content.length) delete paragraph.content;
  if (random.chance(0.05)) paragraph.attrs = { textAlign: random.pick(["center", "right"]) };
  return paragraph;
}

function makeListItem(random, profile, depth) {
  const content = [makeParagraph(random, profile)];
  if (random.chance(0.08)) content.push(makeParagraph(random, profile));
  if (depth < 3 && random.chance(0.3)) content.push(makeList(random, profile, depth + 1, random.between(1, 3)));
  return { type: "listItem", content };
}

function makeList(random, profile, depth = 0, items = random.between(1, 6)) {
  const content = [];
  for (let index = 0; index < items; index++) content.push(makeListItem(random, profile, depth));
  return { type: random.chance(0.7) ? "bulletList" : "orderedList", content };
}

function makeCell(random, profile, header, span = {}) {
  const content = [makeParagraph(random, profile)];
  if (random.chance(0.05)) content.push(makeList(random, profile, 1, 2));
  const attrs = {};
  if (span.colspan > 1) attrs.colspan = span.colspan;
  if (span.rowspan > 1) attrs.rowspan = span.rowspan;
  return { type: header ? "tableHeader" : "tableCell", attrs, content };
}

function makeTable(random, profile, rows = random.between(1, 4), columns = random.between(1, 4), mergeChance = 0) {
  const occupied = Array.from({ length: rows }, () => new Array(columns).fill(false));
  const content = [];
  for (let row = 0; row < rows; row++) {
    const cells = [];
    for (let column = 0; column < columns; column++) {
      if (occupied[row][column]) continue;
      let colspan = 1;
      let rowspan = 1;
      if (random.chance(mergeChance)) {
        while (column + colspan < columns && !occupied[row][column + colspan] && colspan < 3 && random.chance(0.5)) colspan++;
        while (row + rowspan < rows && rowspan < 3 && random.chance(0.5)
          && Array.from({ length: colspan }, (_, offset) => !occupied[row + rowspan][column + offset]).every(Boolean)) rowspan++;
      }
      for (let r = row; r < row + rowspan; r++) for (let c = column; c < column + colspan; c++) occupied[r][c] = true;
      cells.push(makeCell(random, profile, row === 0 && random.chance(0.4), { colspan, rowspan }));
    }
    content.push({ type: "tableRow", content: cells });
  }
  return { type: "table", content };
}

function makeImage(random) {
  return { type: "image", attrs: { src: `data:image/png;base64,AAAA${random.int(4)}`, alt: random.pick(["", "logo", "chart"]) } };
}

function makeBlock(random, profile) {
  if (random.chance(profile.lists)) return makeList(random, profile);
  if (random.chance(profile.tables)) return makeTable(random, profile, undefined, undefined, profile.merges || 0);
  if (random.chance(profile.images)) return makeImage(random);
  return makeParagraph(random, profile);
}

function canonicalDoc(content) {
  const doc = { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
  const node = schema.nodeFromJSON(doc);
  node.check();
  if (!tablesAreRectangular(doc)) throw new Error("generator produced a non-rectangular table");
  return JSON.parse(JSON.stringify(node.toJSON()));
}

function makeDoc(random, profile) {
  const count = random.between(...profile.blocks);
  const content = [];
  for (let index = 0; index < count; index++) content.push(makeBlock(random, profile));
  if (random.chance(profile.trailing || 0)) content.push({ type: "paragraph" });
  return canonicalDoc(content);
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function visitNodes(node, visit, parent = null, index = -1) {
  visit(node, parent, index);
  (node.content || []).forEach((child, childIndex) => visitNodes(child, visit, node, childIndex));
}

function collect(doc, predicate) {
  const found = [];
  visitNodes(doc, (node, parent, index) => {
    if (predicate(node)) found.push({ node, parent, index });
  });
  return found;
}

function mutateParagraphText(random, profile, paragraph) {
  const text = (paragraph.content || [])
    .filter((node) => node.type === "text")
    .map((node) => node.text)
    .join("");
  const words = text ? text.split(" ") : [];
  const action = random.int(7);
  if (action === 0 && words.length) words.splice(random.int(words.length), 1);
  else if (action === 1) words.splice(random.int(words.length + 1), 0, makeWord(random, profile));
  else if (action === 2 && words.length) words[random.int(words.length)] = makeWord(random, profile);
  else if (action === 3) words.push(".");
  else if (action === 4 && words.length) words[0] = words[0].toUpperCase();
  else if (action === 5) words.splice(0, words.length, ...makeText(random, profile, 0, 8).split(" ").filter(Boolean));
  else if (words.length > 1) words.length = Math.ceil(words.length / 2);
  const next = makeInline(random, { ...profile, marks: 0, math: 0 }, words.join(" "));
  if (next.length) paragraph.content = next;
  else delete paragraph.content;
}

function toggleMark(random, paragraph) {
  const textNodes = (paragraph.content || []).filter((node) => node.type === "text");
  if (!textNodes.length) return;
  const node = random.pick(textNodes);
  const name = random.pick(MARKS);
  const marks = node.marks || [];
  node.marks = marks.some((mark) => mark.type === name)
    ? marks.filter((mark) => mark.type !== name)
    : [...marks, makeMark(random, name)];
  if (!node.marks.length) delete node.marks;
  paragraph.content = mergeAdjacentText(paragraph.content);
}

function splitParagraph(random, paragraph, parentContent, index) {
  const text = (paragraph.content || []).filter((node) => node.type === "text").map((node) => node.text).join("");
  if (!text) return;
  const cut = random.between(0, text.length);
  const left = { type: "paragraph", ...(cut ? { content: [{ type: "text", text: text.slice(0, cut) }] } : {}) };
  const right = { type: "paragraph", ...(cut < text.length ? { content: [{ type: "text", text: text.slice(cut) }] } : {}) };
  parentContent.splice(index, 1, left, right);
}

function mutateList(random, profile, list) {
  const items = list.content;
  const action = random.int(8);
  if (action === 0) items.splice(random.int(items.length + 1), 0, makeListItem(random, profile, 0));
  else if (action === 1 && items.length > 1) items.splice(random.int(items.length), 1);
  else if (action === 2) {
    const item = random.pick(items);
    mutateParagraphText(random, profile, item.content[0]);
  } else if (action === 3 && items.length > 1) {
    const index = random.between(1, items.length - 1);
    const [item] = items.splice(index, 1);
    const previous = items[index - 1];
    const nested = previous.content.find((child) => isListBlock(child));
    if (nested) nested.content.push(item);
    else previous.content.push({ type: list.type, content: [item] });
  } else if (action === 4) {
    const parents = collect(list, (node) => node.type === "listItem" && node.content.some(isListBlock));
    if (parents.length) {
      const { node: parent } = random.pick(parents);
      const nestedIndex = parent.content.findIndex(isListBlock);
      const nested = parent.content[nestedIndex];
      const [lifted] = nested.content.splice(0, 1);
      if (!nested.content.length) parent.content.splice(nestedIndex, 1);
      const position = items.indexOf(parent);
      if (position >= 0) items.splice(position + 1, 0, lifted);
      else items.push(lifted);
    }
  } else if (action === 5) {
    list.type = list.type === "bulletList" ? "orderedList" : "bulletList";
  } else if (action === 6 && items.length > 1) {
    const from = random.int(items.length);
    const [item] = items.splice(from, 1);
    items.splice(random.int(items.length + 1), 0, item);
  } else if (action === 7) {
    toggleMark(random, random.pick(items).content[0]);
  }
}

function hasMergedCells(table) {
  return collect(table, (node) => node.attrs?.colspan > 1 || node.attrs?.rowspan > 1).length > 0;
}

function mutateTable(random, profile, table) {
  const rows = table.content;
  const columns = rows[0]?.content.length || 1;
  const structural = !hasMergedCells(table);
  const action = random.int(structural ? 7 : 7);
  if (!structural && action < 4) return;
  if (action === 0) rows.splice(random.int(rows.length + 1), 0, makeTable(random, profile, 1, columns).content[0]);
  else if (action === 1 && rows.length > 1) rows.splice(random.int(rows.length), 1);
  else if (action === 2) for (const row of rows) row.content.splice(random.int(row.content.length + 1), 0, makeCell(random, profile, false));
  else if (action === 3 && columns > 1) {
    const at = random.int(columns);
    for (const row of rows) if (row.content.length > at) row.content.splice(at, 1);
  } else if (action === 4) {
    const cells = collect(table, (node) => node.type === "paragraph");
    if (cells.length) mutateParagraphText(random, profile, random.pick(cells).node);
  } else if (action === 5) {
    const cells = collect(table, (node) => node.type === "tableCell" || node.type === "tableHeader");
    if (cells.length) {
      const { node } = random.pick(cells);
      node.type = node.type === "tableCell" ? "tableHeader" : "tableCell";
    }
  } else if (action === 6) {
    const cells = collect(table, (node) => node.type === "paragraph");
    if (cells.length) toggleMark(random, random.pick(cells).node);
  }
}

function applyEdit(random, profile, doc) {
  const blocks = doc.content;
  const action = random.int(12);
  if (action === 0) blocks.splice(random.int(blocks.length + 1), 0, makeBlock(random, profile));
  else if (action === 1 && blocks.length) blocks.splice(random.int(blocks.length), 1);
  else if (action === 2 && blocks.length > 1) {
    const [block] = blocks.splice(random.int(blocks.length), 1);
    blocks.splice(random.int(blocks.length + 1), 0, block);
  } else if (action === 3 && blocks.length) {
    const index = random.int(blocks.length);
    blocks.splice(index + 1, 0, clone(blocks[index]));
  } else if (action === 4) {
    const paragraphs = blocks.map((block, index) => ({ block, index })).filter(({ block }) => block.type === "paragraph");
    if (paragraphs.length) {
      const { block, index } = random.pick(paragraphs);
      splitParagraph(random, block, blocks, index);
    }
  } else if (action === 5) {
    const index = blocks.findIndex((block, at) => block.type === "paragraph" && blocks[at + 1]?.type === "paragraph");
    if (index >= 0) {
      const [first, second] = blocks.splice(index, 2);
      const content = mergeAdjacentText([...(first.content || []), ...(second.content || [])]);
      blocks.splice(index, 0, { type: "paragraph", ...(content.length ? { content } : {}) });
    }
  } else if (action === 6 || action === 7) {
    const paragraphs = collect(doc, (node) => node.type === "paragraph");
    if (paragraphs.length) mutateParagraphText(random, profile, random.pick(paragraphs).node);
  } else if (action === 8) {
    const lists = blocks.filter(isListBlock);
    if (lists.length) mutateList(random, profile, random.pick(lists));
  } else if (action === 9) {
    const tables = blocks.filter((block) => block.type === "table");
    if (tables.length) mutateTable(random, profile, random.pick(tables));
  } else if (action === 10) {
    const paragraphs = collect(doc, (node) => node.type === "paragraph");
    if (paragraphs.length) toggleMark(random, random.pick(paragraphs).node);
  } else if (action === 11 && blocks.length) {
    const index = random.int(blocks.length);
    if (blocks[index].type === "paragraph" && random.chance(0.5)) {
      blocks[index] = { type: random.chance(0.5) ? "bulletList" : "orderedList", content: [{ type: "listItem", content: [blocks[index]] }] };
    } else if (isListBlock(blocks[index])) {
      blocks.splice(index, 1, ...blocks[index].content.map((item) => item.content[0]));
    }
  }
}

function editDoc(random, profile, doc) {
  const edited = clone(doc);
  const count = random.between(...profile.edits);
  for (let step = 0; step < count; step++) applyEdit(random, profile, edited);
  return canonicalDoc(edited.content);
}

function makePair(seed) {
  const random = new Random(seed);
  const profileName = FORCED_PROFILE || PROFILE_NAMES[seed % PROFILE_NAMES.length];
  const profile = PROFILES[profileName];
  const shape = random.int(20);
  const head = makeDoc(random, profile);
  let dirty;
  if (shape === 0) dirty = clone(head);
  else if (shape === 1) dirty = makeDoc(random, profile);
  else if (shape === 2) dirty = canonicalDoc([]);
  else if (shape === 3) return { profileName, head: canonicalDoc([]), dirty: head };
  else dirty = editDoc(random, profile, head);
  return { profileName, head, dirty };
}

const NORMALIZE_NBSP = (text) => text.replace(/ /g, " ");

function hasUndefined(value, path = "") {
  if (value === undefined) return path || "(root)";
  if (value === null || typeof value !== "object") {
    return typeof value === "number" && Number.isNaN(value) ? `${path}=NaN` : null;
  }
  for (const [key, child] of Object.entries(value)) {
    const found = hasUndefined(child, `${path}.${key}`);
    if (found) return found;
  }
  return null;
}

const OP_SIDES = new Set(["ours", "theirs", "both"]);

function validateOpShapes(ops) {
  const problems = [];
  ops.forEach((op, index) => {
    const label = `op[${index}]:${op.type}`;
    if (!["equal", "replace", "insert", "delete"].includes(op.type)) problems.push(`${label} unknown type`);
    if (typeof op.path !== "string") problems.push(`${label} missing path`);
    if (op.type === "insert" || op.type === "delete") {
      if (!OP_SIDES.has(op.side)) problems.push(`${label} bad side ${op.side}`);
    }
    if (op.type === "equal" && !op.node) problems.push(`${label} missing node`);
    if (op.type === "replace" && (!op.ours || !op.theirs)) problems.push(`${label} missing ours/theirs`);
    if (op.type === "insert" && !op.node) problems.push(`${label} missing node`);
    if (op.type === "delete" && !op.base) problems.push(`${label} missing base`);
    for (const field of ["node", "base", "ours", "theirs"]) {
      const bad = op[field] === undefined ? null : hasUndefined(op[field], `${label}.${field}`);
      if (bad) problems.push(`${label} undefined/NaN at ${bad}`);
    }
  });
  return problems;
}

function sequenceOf(ops, side) {
  const out = [];
  for (const op of ops) {
    let node = null;
    if (side === "base") {
      node = op.type === "equal" || op.type === "replace" ? op.base || op.node : op.type === "delete" ? op.base : null;
      if (op.type === "replace" && !op.base) node = null;
    } else if (side === "ours") {
      if (op.type === "equal" || op.type === "replace") node = op.ours;
      else if (op.type === "insert") node = op.side === "theirs" ? null : op.ours || op.node;
      else if (op.type === "delete") node = op.side === "theirs" ? op.ours : null;
    } else {
      if (op.type === "equal" || op.type === "replace") node = op.theirs;
      else if (op.type === "insert") node = op.side === "ours" ? null : op.theirs || op.node;
      else if (op.type === "delete") node = op.side === "ours" ? op.theirs : null;
    }
    if (node) out.push(node);
  }
  return out;
}

function coverageProblem(label, actual, expected) {
  const actualJson = actual.map((node) => JSON.stringify(node));
  const expectedJson = expected.map((node) => JSON.stringify(node));
  if (actualJson.join("\n") === expectedJson.join("\n")) return null;
  const missing = expectedJson.filter((json) => !actualJson.includes(json)).length;
  const extra = actualJson.filter((json) => !expectedJson.includes(json)).length;
  const kind = actualJson.length < expectedJson.length
    ? "lost"
    : actualJson.length > expectedJson.length
      ? "duplicated"
      : missing || extra
        ? "wrong"
        : "reordered";
  return `${label} ${kind} blocks (got ${actual.length}, want ${expected.length})`;
}

globalThis.HtmlDiff = new Function(`${readFileSync(resolve(process.cwd(), "public/htmldiff.js"), "utf8")}; return HtmlDiff;`)();

function guarded(violations, kind, run) {
  try {
    return run();
  } catch (error) {
    violations.push({ kind: `throw:${kind}`, detail: env.KINDRED_DIFF_FUZZ_STACK ? String(error?.stack || error).split("\n").slice(0, 7).join(" | ") : String(error?.message || error).slice(0, 200) });
    return undefined;
  }
}

function itemCoverage(replacement, label) {
  const problems = [];
  const items = replacement.items;
  const oldIndexes = items.filter((item) => item.action !== "insert").map((item) => item.oldIndex);
  const newIndexes = items.filter((item) => item.action !== "delete").map((item) => item.newIndex);
  const ascending = (list) => list.every((value, index) => !index || value > list[index - 1]);
  if (!ascending(oldIndexes)) problems.push(`${label} oldIndex not ascending`);
  if (!ascending(newIndexes)) problems.push(`${label} newIndex not ascending`);
  const bad = hasUndefined(items, "items");
  if (bad) problems.push(`${label} undefined/NaN at ${bad}`);
  return problems;
}

function checkListDiffs(ops, violations) {
  const diffs = guarded(violations, "listDiffsFromAlignOps", () => listDiffsFromAlignOps(ops));
  if (!diffs) return;
  diffs.replacements.forEach((replacement, index) => {
    for (const problem of itemCoverage(replacement, `listDiff[${index}]`)) {
      violations.push({ kind: "list-diff-items", detail: problem });
    }
  });
}

function checkListMerges(base, ours, theirs, violations) {
  const baseList = base.content.find(isListBlock);
  const oursList = ours.content.find(isListBlock);
  const theirsList = theirs.content.find(isListBlock);
  if (!baseList || !oursList || !theirsList) return;
  const html = (node) => blockToHtml(node);
  const leafMerge = (baseHtml, oursHtml) => ({ cleanMerge: true, mergedText: oursHtml });
  guarded(violations, "createListReviewConflict", () =>
    createListReviewConflict(html(oursList), html(theirsList), "ours", "theirs", leafMerge));
  guarded(violations, "createListReviewConflict:noLeaf", () =>
    createListReviewConflict(html(oursList), html(theirsList), "ours", "theirs"));
  guarded(violations, "mergeListWithAlign", () =>
    mergeListWithAlign(html(baseList), html(oursList), html(theirsList), "ours", "theirs", leafMerge));
  guarded(violations, "flattenItems", () => flattenItems(baseList));
}

function docHtml(doc) {
  return doc.content.map(blockToHtml).join("\n");
}

export function checkPair(head, dirty, { threeWay = LAYERS.has("merge"), view = LAYERS.has("view") || LAYERS.has("typing"), seed = 0 } = {}) {
  const violations = [];
  const push = (kind, detail) => violations.push({ kind, detail });

  const ops = guarded(violations, "alignTwoWay", () => alignTwoWay(head, dirty));
  if (ops) {
    for (const problem of validateOpShapes(ops)) push("op-shape", problem);
    const baseProblem = coverageProblem("two-way base", sequenceOf(ops, "base"), head.content);
    const theirsProblem = coverageProblem("two-way theirs", sequenceOf(ops, "theirs"), dirty.content);
    if (baseProblem) push("coverage-base", baseProblem);
    if (theirsProblem) push("coverage-dirty", theirsProblem);

    const parts = guarded(violations, "diffsFromAstOps", () => diffsFromAstOps(ops, wordDiffParts));
    if (parts) {
      const projected = NORMALIZE_NBSP(parts.filter(([op]) => op !== DIFF_DELETE).map(([, text]) => text).join(""));
      const expected = NORMALIZE_NBSP(docToPlainText(dirty));
      if (projected !== expected) {
        push("projection-mismatch", `projected ${JSON.stringify(projected).slice(0, 120)} want ${JSON.stringify(expected).slice(0, 120)}`);
      }
    }

    if (JSON.stringify(head) === JSON.stringify(dirty) && ops.some((op) => op.type !== "equal")) {
      push("identical-not-equal", ops.filter((op) => op.type !== "equal").map((op) => op.type).join(","));
    }

    const again = guarded(violations, "alignTwoWay:repeat", () => alignTwoWay(clone(head), clone(dirty)));
    if (again && JSON.stringify(again) !== JSON.stringify(ops)) push("nondeterministic", "alignTwoWay differs on repeat");

    checkListDiffs(ops, violations);
  }

  const reverse = guarded(violations, "alignTwoWay:reverse", () => alignTwoWay(dirty, head));
  if (reverse) {
    const problem = coverageProblem("reverse theirs", sequenceOf(reverse, "theirs"), head.content);
    if (problem) push("coverage-reverse", problem);
  }

  if (threeWay) {
    const threeOps = guarded(violations, "alignDocs", () => alignDocs(head, dirty, head));
    if (threeOps) {
      for (const [side, doc] of [["base", head], ["ours", dirty], ["theirs", head]]) {
        const problem = coverageProblem(`three-way ${side}`, sequenceOf(threeOps, side), doc.content);
        if (problem) push(`coverage-3way-${side}`, problem);
      }
    }
    checkListMerges(head, dirty, head, violations);
    checkListMerges(head, head, dirty, violations);
    const leafMerge = (baseHtml, oursHtml) => ({ cleanMerge: true, mergedText: oursHtml });
    for (const review of [false, true]) {
      guarded(violations, `mergeHtmlViaAst:review=${review}`, () =>
        mergeHtmlViaAst(docHtml(head), docHtml(dirty), docHtml(head), "ours", "theirs", { review }, leafMerge));
      guarded(violations, `mergeHtmlViaAst:review=${review}:swapped`, () =>
        mergeHtmlViaAst(docHtml(head), docHtml(head), docHtml(dirty), "ours", "theirs", { review }, leafMerge));
    }
  }
  if (view) violations.push(...checkDiffView(head, dirty, seed));
  return violations;
}

function charCounts(text) {
  const counts = new Map();
  for (const char of text.replace(/[\s ​]/g, "")) counts.set(char, (counts.get(char) || 0) + 1);
  return counts;
}

function missingChars(wanted, available) {
  const have = charCounts(available);
  const missing = [];
  for (const [char, count] of charCounts(wanted)) {
    if ((have.get(char) || 0) < count) missing.push(char);
  }
  return missing;
}

function renderedDiffTexts(dom) {
  const texts = { deletedText: "", insertedText: "", unchangedText: "" };
  const kindOf = (element) => {
    const className = typeof element.className === "string" ? element.className : "";
    if (/(^|\s)diff-[a-z-]*del[a-z-]*(\s|$)/.test(className)) return "deletedText";
    if (/(^|\s)diff-[a-z-]*ins[a-z-]*(\s|$)/.test(className)) return "insertedText";
    return null;
  };
  const walk = (node, inherited) => {
    if (node.nodeType === 3) {
      texts[inherited] += node.nodeValue;
      return;
    }
    const kind = node.nodeType === 1 ? kindOf(node) : null;
    const next = kind === "deletedText" || (inherited === "unchangedText" && kind) ? kind : inherited;
    for (const child of node.childNodes) walk(child, next);
  };
  walk(dom, "unchangedText");
  return texts;
}

const viewDebug = { edits: [], html: "", currentText: "", rendered: null, ops: [], currentDoc: "" };
const viewStats = { cases: 0, decorated: 0, mergedTables: 0 };
let sharedEditor = null;
let sharedDiffs = null;
const sharedStatuses = [];

function viewEditor() {
  if (sharedEditor) return sharedEditor;
  const element = document.createElement("div");
  document.body.append(element);
  sharedDiffs = createDiffs({ wordDiffParts, setStatus: (message) => sharedStatuses.push(message) });
  sharedEditor = createKindredEditor({ element, content: "", diffsFn: (a, b) => sharedDiffs(a, b) });
  return sharedEditor;
}

function syncDiffView(editor, headHtml, baseDoc, basePlain, violations, step) {
  const currentDoc = normalizeDoc(editor.getJSON());
  const currentText = getPlain(editor);
  const label = (name) => `${name}${step ? `@${step}` : ""}`;
  const ops = guarded(violations, label("view:alignTwoWay"), () => alignTwoWay(baseDoc, currentDoc));
  const parts = guarded(violations, label("view:diffs"), () => sharedDiffs(basePlain, currentText, baseDoc, currentDoc));
  if (sharedStatuses.length) violations.push({ kind: "view-status", detail: sharedStatuses.join("|") });
  if (!ops || !parts) return;
  const formatHunks = guarded(violations, label("view:formatHunksFromDiff"), () =>
    store.formatHunksFromDiff(headHtml, getHtml(editor), parts));
  const overlay = {
    baseline: basePlain,
    currentPlain: currentText,
    highlight: null,
    markedHtml: "",
    conflictMode: "merge",
    showConflictChrome: false,
    formatHunks: formatHunks || [],
    imageDiffs: imageDiffsFromOps(ops),
    tableDiffs: tableDiffsFromOps(ops),
    listDiffs: listDiffsFromAlignOps(ops),
  };
  guarded(violations, label("view:refreshOverlay"), () => refreshOverlay(editor, overlay));
  viewStats.cases += 1;
  viewDebug.html = editor.view.dom.innerHTML;
  viewDebug.currentText = currentText;
  const rendered = renderedDiffTexts(editor.view.dom);
  viewDebug.rendered = rendered;
  viewDebug.ops = ops.map((op) => `${op.type}/${op.side ?? ""} base=${op.base ? JSON.stringify(docToPlainText(op.base).slice(0, 25)) : null} theirs=${op.theirs ? JSON.stringify(docToPlainText(op.theirs).slice(0, 25)) : null} ti=${op.theirsIndex}`);
  viewDebug.currentDoc = JSON.stringify(currentDoc);
  const lostHead = basePlain === currentText ? [] : missingChars(basePlain, rendered.unchangedText + rendered.deletedText);
  if (lostHead.length) {
    violations.push({ kind: "diff-lost-head-text", detail: `head chars not shown at step ${step}: ${lostHead.join("").slice(0, 40)}` });
  }
  const lostCurrent = missingChars(currentText, rendered.unchangedText + rendered.insertedText);
  if (lostCurrent.length) {
    violations.push({ kind: "diff-lost-current-text", detail: `current chars not shown at step ${step}: ${lostCurrent.join("").slice(0, 40)}` });
  }
  if (editor.view.dom.querySelector("[class*='diff-']")) viewStats.decorated += 1;
  if (collect(currentDoc, (node) => node.attrs?.colspan > 1 || node.attrs?.rowspan > 1).length) viewStats.mergedTables += 1;
}

function typingPositions(doc) {
  const positions = [];
  doc.descendants((node, pos) => {
    if (!node.isTextblock) return true;
    const text = node.textBetween(0, node.content.size, undefined, "￼");
    for (let offset = 0; offset <= node.content.size; offset++) {
      const insideEmoji = /[\uD800-\uDBFF]/.test(text[offset - 1] || "") && /[\uDC00-\uDFFF]/.test(text[offset] || "");
      if (!insideEmoji) positions.push({ pos: pos + 1 + offset, end: pos + 1 + node.content.size });
    }
    return false;
  });
  return positions;
}

function typeIntoEditor(random, editor) {
  const positions = typingPositions(editor.state.doc);
  if (!positions.length) return "none";
  const at = random.pick(positions);
  const action = random.int(3);
  if (action === 0) {
    const text = random.pick(["x", "new words ", "\u{1F600}", "&", "<b>"]);
    viewDebug.edits.push({ insert: text, at: at.pos });
    editor.view.dispatch(editor.state.tr.insertText(text, at.pos));
    return "insert";
  }
  if (action === 1 && at.pos < at.end) {
    const candidates = positions.filter((candidate) => candidate.end === at.end && candidate.pos > at.pos && candidate.pos <= at.pos + 4);
    const to = candidates.length ? random.pick(candidates).pos : at.end;
    viewDebug.edits.push({ delete: [at.pos, to] });
    editor.view.dispatch(editor.state.tr.delete(at.pos, to));
    return "delete";
  }
  if (canSplit(editor.state.doc, at.pos)) {
    viewDebug.edits.push({ split: at.pos });
    editor.view.dispatch(editor.state.tr.split(at.pos));
    return "split";
  }
  return "none";
}

export function checkDiffView(head, dirty, seed = 0) {
  const violations = [];
  sharedStatuses.length = 0;
  viewDebug.edits = [];
  try {
    const headHtml = docHtml(head);
    const dirtyHtml = docHtml(dirty);
    const editor = viewEditor();
    sharedDiffs = createDiffs({ wordDiffParts, setStatus: (message) => sharedStatuses.push(message) });
    refreshOverlay(editor, { baseline: "", currentPlain: "" });
    editor.commands.setContent(dirtyHtml, false);
    guarded(violations, "expandMathNodesToText", () => expandMathNodesToText(editor));
    const baseDoc = htmlToDoc(headHtml);
    const basePlain = htmlToPlainText(headHtml);
    syncDiffView(editor, headHtml, baseDoc, basePlain, violations, 0);
    if (!LAYERS.has("typing") || violations.length) return violations;

    const random = new Random(seed ^ 0x5eed);
    const edits = random.between(1, 3);
    for (let step = 1; step <= edits; step++) {
      const done = guarded(violations, `view:edit@${step}`, () => typeIntoEditor(random, editor));
      if (violations.length) break;
      if (done && done !== "none") syncDiffView(editor, headHtml, baseDoc, basePlain, violations, step);
      if (violations.length) break;
    }
  } catch (error) {
    violations.push({ kind: "throw:view", detail: String(error?.message || error).slice(0, 200) });
  }
  return violations;
}

function tablesAreRectangular(doc) {
  return collect(doc, (node) => node.type === "table").every(({ node }) => {
    const map = TableMap.get(schema.nodeFromJSON(node));
    return map.width > 0 && map.height > 0 && !map.problems;
  });
}

function isValidDoc(doc) {
  try {
    schema.nodeFromJSON(doc).check();
    return tablesAreRectangular(doc);
  } catch {
    return false;
  }
}

function* reductions(node, path = []) {
  const content = node.content || [];
  for (let index = 0; index < content.length; index++) {
    const reduced = clone(node);
    reduced.content.splice(index, 1);
    yield reduced;
  }
  for (let index = 0; index < content.length; index++) {
    for (const child of reductions(content[index])) {
      const reduced = clone(node);
      reduced.content[index] = child;
      yield reduced;
    }
  }
  if (node.type === "text" && node.text.length > 1) {
    const words = node.text.split(" ");
    if (words.length > 1) yield { ...node, text: words.slice(0, -1).join(" ") };
    yield { ...node, text: node.text.slice(0, Math.ceil(node.text.length / 2)) };
  }
  if (node.marks?.length) {
    const { marks, ...rest } = node;
    yield rest;
  }
}

function layersForKind(kind) {
  if (/^(throw:view|view-|diff-)/.test(kind)) return { threeWay: false, view: true };
  if (/^(throw:(alignDocs|createListReviewConflict|mergeListWithAlign|mergeHtmlViaAst|flattenItems)|coverage-3way)/.test(kind)) {
    return { threeWay: true, view: false };
  }
  return { threeWay: false, view: false };
}

export function shrinkPair(head, dirty, kind, seed = 0, options = { ...layersForKind(kind), seed }) {
  const stillFails = (nextHead, nextDirty) =>
    isValidDoc(nextHead) && isValidDoc(nextDirty) &&
    checkPair(nextHead, nextDirty, options).some((violation) => violation.kind === kind);
  let current = { head, dirty };
  let progressed = true;
  let checks = 0;
  while (progressed && checks < SHRINK_BUDGET) {
    progressed = false;
    for (const side of ["head", "dirty"]) {
      for (const candidate of reductions(current[side])) {
        const next = { ...current, [side]: candidate };
        checks += 1;
        if (stillFails(next.head, next.dirty)) {
          current = next;
          progressed = true;
          break;
        }
      }
      if (progressed) break;
    }
  }
  console.info("kindred diff fuzz shrink", { kind, checks, budget: SHRINK_BUDGET });
  return current;
}

function compact(doc) {
  return JSON.stringify(doc, (key, value) => (key === "attrs" && value && Object.values(value).every((v) => v == null) ? undefined : value));
}

function saveFailure(seed, kind, pair, detail) {
  if (!existsSync(FAILURE_DIR)) mkdirSync(FAILURE_DIR, { recursive: true });
  const file = resolve(FAILURE_DIR, `diff_fuzz_${SHRINK ? "min" : "raw"}_${seed}_${kind.replace(/[^a-z0-9]+/gi, "_")}.json`);
  writeFileSync(file, JSON.stringify({ seed, kind, detail, head: pair.head, dirty: pair.dirty }, null, 2));
  return file;
}

describe("diff/align fuzz", () => {
  console.info("kindred diff fuzz config", {
    startSeed: START_SEED,
    count: COUNT,
    profile: FORCED_PROFILE || "cycle",
    layers: [...LAYERS],
    replay: REPLAY_FILE || null,
  });

  if (REPLAY_FILE) {
    it(`replays ${REPLAY_FILE}`, () => {
      const saved = JSON.parse(readFileSync(resolve(REPLAY_FILE), "utf8"));
      const violations = checkPair(saved.head, saved.dirty, { seed: Number(saved.seed) || 0 });
      console.info("replay violations", violations);
      if (env.KINDRED_DIFF_FUZZ_DUMP) {
        console.info(`ops\n${viewDebug.ops.join("\n")}\ncurrentDoc ${viewDebug.currentDoc}\nrendered ${JSON.stringify(viewDebug.rendered)}\nedits ${JSON.stringify(viewDebug.edits)}\nDOM ${viewDebug.html}`);
      }
      if (SHRINK && violations.length) {
        const minimal = shrinkPair(saved.head, saved.dirty, saved.kind || violations[0].kind, Number(saved.seed) || 0);
        const file = saveFailure(`${saved.seed || "replay"}`, saved.kind || violations[0].kind, minimal, violations[0].detail);
        console.info(`shrunk to ${file}
head : ${compact(minimal.head)}
dirty: ${compact(minimal.dirty)}`);
      }
      expect(violations).toEqual([]);
    });
    return;
  }

  it(`aligns random document pairs without errors (seeds ${START_SEED}..${START_SEED + COUNT - 1})`, async () => {
    const failures = [];
    const kindCounts = new Map();
    const profileCounts = new Map();
    for (let seed = START_SEED; seed < START_SEED + COUNT; seed++) {
      if (seed % 25 === 0) await new Promise((done) => setImmediate(done));
      const pair = makePair(seed);
      if (env.KINDRED_DIFF_FUZZ_TRACE) {
        const heapMb = Math.round(process.memoryUsage().heapUsed / 1e6);
        appendFileSync(env.KINDRED_DIFF_FUZZ_TRACE, `seed ${seed} profile=${pair.profileName} heap=${heapMb}MB\n`);
      }
      profileCounts.set(pair.profileName, (profileCounts.get(pair.profileName) || 0) + 1);
      const violations = checkPair(pair.head, pair.dirty, { seed });
      if (!violations.length) continue;
      for (const violation of violations) kindCounts.set(violation.kind, (kindCounts.get(violation.kind) || 0) + 1);
      failures.push({ seed, profileName: pair.profileName, pair, violations });
    }
    console.info("kindred diff fuzz summary", {
      cases: COUNT,
      failingCases: failures.length,
      profiles: Object.fromEntries(profileCounts),
      violationKinds: Object.fromEntries(kindCounts),
      viewStats,
    });

    const reports = failures.slice(0, MAX_REPORTED).map(({ seed, profileName, pair, violations }) => {
      const first = violations[0];
      const minimal = SHRINK ? shrinkPair(pair.head, pair.dirty, first.kind, seed) : pair;
      const file = saveFailure(seed, first.kind, minimal, first.detail);
      return [
        `seed ${seed} (${profileName}) ${first.kind}: ${first.detail}`,
        `  all kinds: ${[...new Set(violations.map((violation) => violation.kind))].join(", ")}`,
        `  head : ${compact(minimal.head)}`,
        `  dirty: ${compact(minimal.dirty)}`,
        `  saved: ${file}`,
      ].join("\n");
    });
    if (env.KINDRED_DIFF_FUZZ_RESULT) {
      writeFileSync(env.KINDRED_DIFF_FUZZ_RESULT, JSON.stringify({
        startSeed: START_SEED,
        count: COUNT,
        layers: [...LAYERS],
        failingCases: failures.length,
        violationKinds: Object.fromEntries(kindCounts),
        viewStats,
        reports,
      }, null, 2));
    }
    expect(failures.length, reports.join("\n")).toBe(0);
  }, 600000);
});
