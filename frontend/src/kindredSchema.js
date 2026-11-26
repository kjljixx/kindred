/**
 * Shared TipTap content schema + HTML ↔ PM JSON bridge (DocIR).
 * Used by the live editor, headless merge/review, and Diff — one schema only.
 */
import { Extension, Mark, Node as TiptapNode, generateHTML, generateJSON } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Paragraph from "@tiptap/extension-paragraph";
import { TextAlign } from "@tiptap/extension-text-align";
import { TextStyle } from "@tiptap/extension-text-style";
import Color from "@tiptap/extension-color";
import FontFamily from "@tiptap/extension-font-family";
import { CONFIG } from "./config.js";
import { fontNameFromCssValue } from "./fontCatalog.js";
import { Table, TableRow, TableCell, TableHeader, createTable } from "@tiptap/extension-table";
import { TextSelection } from "@tiptap/pm/state";
import { BulletList, OrderedList, ListItem } from "@tiptap/extension-list";

function safeLinkHref(value) {
  const href = String(value || "").trim();
  return /^(https?:|mailto:|#|\/)/i.test(href) ? href : null;
}

function safeImageSrc(value) {
  const src = String(value || "").trim();
  return /^(https?:|data:image\/|kindred-image:assets\/)/i.test(src) ? src : null;
}

const isGoogleDocsDefaultFont = (family) =>
  CONFIG.googleDocs.compatibility.treatArialAsDefaultFont
  && fontNameFromCssValue(family).toLowerCase() === "arial";

const KindredFontFamily = FontFamily.extend({
  addGlobalAttributes() {
    return this.parent().map((group) => {
      const { fontFamily } = group.attributes;
      return {
        ...group,
        attributes: {
          fontFamily: {
            ...fontFamily,
            parseHTML: (element) => {
              const family = fontFamily.parseHTML(element);
              return isGoogleDocsDefaultFont(family) ? null : family;
            },
          },
        },
      };
    });
  },
  addCommands() {
    const { setFontFamily, unsetFontFamily } = this.parent();
    return {
      setFontFamily: (family) => (isGoogleDocsDefaultFont(family) ? unsetFontFamily() : setFontFamily(family)),
      unsetFontFamily,
    };
  },
});

const Highlight = Mark.create({
  name: "highlight",
  addAttributes() {
    return {
      color: {
        default: null,
        parseHTML: (element) => element.style.backgroundColor || null,
        renderHTML: (attributes) => {
          if (!attributes.color) return {};
          return { style: `background-color: ${attributes.color}` };
        },
      },
    };
  },
  parseHTML() {
    return [
      {
        tag: "mark",
      },
      {
        tag: "span",
        getAttrs: (element) => {
          const bg = element.style?.backgroundColor;
          return bg ? {} : false;
        },
      },
    ];
  },
  renderHTML({ HTMLAttributes }) {
    return ["mark", HTMLAttributes, 0];
  },
  addCommands() {
    return {
      setHighlight:
        (attributes) =>
        ({ commands }) =>
          commands.setMark(this.name, attributes),
      toggleHighlight:
        (attributes) =>
        ({ commands }) =>
          commands.toggleMark(this.name, attributes),
      unsetHighlight:
        () =>
        ({ commands }) =>
          commands.unsetMark(this.name),
    };
  },
});

const Image = TiptapNode.create({
  name: "image",
  group: "block",
  atom: true,
  draggable: true,
  selectable: true,
  addAttributes() {
    return {
      src: { default: null },
      alt: { default: "" },
      title: { default: null },
    };
  },
  parseHTML() {
    return [{
      tag: "img[src]",
      getAttrs: (element) => {
        const src = safeImageSrc(element.getAttribute("src"));
        return src
          ? {
              src,
              alt: element.getAttribute("alt") || "",
              title: element.getAttribute("title"),
            }
          : false;
      },
    }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["img", HTMLAttributes];
  },
  addCommands() {
    return {
      setImage: (attrs) => ({ commands }) => commands.insertContent({ type: this.name, attrs }),
    };
  },
});

/** Atomic inline formula. Canonical content is ASCIIMath, not MathLive markup. */
export const MathLiveNode = TiptapNode.create({
  name: "mathLive",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addOptions() {
    return { createNodeView: null };
  },
  addAttributes() {
    return {
      asciiMath: {
        default: "",
        parseHTML: (element) => element.getAttribute("data-kindred-math") || "",
        renderHTML: (attrs) => ({ "data-kindred-math": attrs.asciiMath }),
      },
    };
  },
  parseHTML() {
    return [{ tag: "span[data-kindred-math]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["span", { class: "render-latex", ...HTMLAttributes }, HTMLAttributes["data-kindred-math"]];
  },
  renderText({ node }) {
    return node.attrs.asciiMath;
  },
  addNodeView() {
    return this.options.createNodeView || undefined;
  },
});

/** TipTap v2 has no official FontSize package; mirror Color on textStyle. */
const FontSize = Extension.create({
  name: "fontSize",
  addOptions() {
    return { types: ["textStyle"] };
  },
  addGlobalAttributes() {
    return [
      {
        types: this.options.types,
        attributes: {
          fontSize: {
            default: null,
            parseHTML: (element) => element.style.fontSize || null,
            renderHTML: (attributes) => {
              if (!attributes.fontSize) return {};
              return { style: `font-size: ${attributes.fontSize}` };
            },
          },
        },
      },
    ];
  },
  addCommands() {
    return {
      setFontSize:
        (fontSize) =>
        ({ chain }) =>
          chain().setMark("textStyle", { fontSize }).run(),
      unsetFontSize:
        () =>
        ({ chain }) =>
          chain()
            .setMark("textStyle", { fontSize: null })
            .removeEmptyTextStyle()
            .run(),
    };
  },
});

function attrOrNull(el, name) {
  const v = el.getAttribute(name);
  return v == null || v === "" ? null : v;
}

/** Paragraph with optional Review align-conflict attrs. */
const KindredParagraph = Paragraph.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      alignOurs: {
        default: null,
        parseHTML: (el) => attrOrNull(el, "data-kindred-align-ours"),
        renderHTML: (attrs) =>
          attrs.alignOurs ? { "data-kindred-align-ours": attrs.alignOurs } : {},
      },
      alignTheirs: {
        default: null,
        parseHTML: (el) => attrOrNull(el, "data-kindred-align-theirs"),
        renderHTML: (attrs) =>
          attrs.alignTheirs
            ? { "data-kindred-align-theirs": attrs.alignTheirs }
            : {},
      },
      alignLabelOurs: {
        default: null,
        parseHTML: (el) => attrOrNull(el, "data-kindred-align-label-ours"),
        renderHTML: (attrs) =>
          attrs.alignLabelOurs
            ? { "data-kindred-align-label-ours": attrs.alignLabelOurs }
            : {},
      },
      alignLabelTheirs: {
        default: null,
        parseHTML: (el) => attrOrNull(el, "data-kindred-align-label-theirs"),
        renderHTML: (attrs) =>
          attrs.alignLabelTheirs
            ? { "data-kindred-align-label-theirs": attrs.alignLabelTheirs }
            : {},
      },
    };
  },
});

/** List item with optional review/merge row index for conflict resolution. */
const KindredListItem = ListItem.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      kindredListItemIndex: {
        default: null,
        parseHTML: (el) => attrOrNull(el, "data-kindred-list-item-index"),
        renderHTML: (attrs) =>
          attrs.kindredListItemIndex
            ? { "data-kindred-list-item-index": attrs.kindredListItemIndex }
            : {},
      },
    };
  },
});

function listConflictAttributes() {
  return {
    listConflicts: {
      default: null,
      parseHTML: (el) => attrOrNull(el, "data-kindred-list-conflicts"),
      renderHTML: (attrs) =>
        attrs.listConflicts
          ? { "data-kindred-list-conflicts": attrs.listConflicts }
          : {},
    },
    listOurs: {
      default: null,
      parseHTML: (el) => attrOrNull(el, "data-kindred-list-ours"),
      renderHTML: (attrs) =>
        attrs.listOurs ? { "data-kindred-list-ours": attrs.listOurs } : {},
    },
    listTheirs: {
      default: null,
      parseHTML: (el) => attrOrNull(el, "data-kindred-list-theirs"),
      renderHTML: (attrs) =>
        attrs.listTheirs ? { "data-kindred-list-theirs": attrs.listTheirs } : {},
    },
    listLabelOurs: {
      default: null,
      parseHTML: (el) => attrOrNull(el, "data-kindred-list-label-ours"),
      renderHTML: (attrs) =>
        attrs.listLabelOurs
          ? { "data-kindred-list-label-ours": attrs.listLabelOurs }
          : {},
    },
    listLabelTheirs: {
      default: null,
      parseHTML: (el) => attrOrNull(el, "data-kindred-list-label-theirs"),
      renderHTML: (attrs) =>
        attrs.listLabelTheirs
          ? { "data-kindred-list-label-theirs": attrs.listLabelTheirs }
          : {},
    },
  };
}

/** Bullet list with optional 3-way/review conflict attrs. */
const KindredBulletList = BulletList.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...listConflictAttributes(),
    };
  },
});

/** Ordered list with optional 3-way/review conflict attrs. */
const KindredOrderedList = OrderedList.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      ...listConflictAttributes(),
    };
  },
});

/** Position right after the outermost list containing $pos, or null outside lists. */
export function positionAfterOutermostList($pos) {
  let listDepth = 0;
  for (let depth = $pos.depth; depth > 0; depth -= 1) {
    if (isListNode($pos.node(depth))) {
      listDepth = depth;
      while (listDepth > 2 && $pos.node(listDepth - 1).type.name === "listItem") listDepth -= 2;
      break;
    }
  }
  return listDepth ? $pos.after(listDepth) : null;
}

function isListNode(node) {
  return node.type.name === "bulletList" || node.type.name === "orderedList";
}

/** Table node with optional 3-way/review conflict attrs. */
const KindredTable = Table.extend({
  addOptions() {
    return {
      ...this.parent?.(),
      keepOutOfLists: () => false,
    };
  },
  addCommands() {
    const parentCommands = this.parent?.();
    return {
      ...parentCommands,
      insertTable:
        (options = {}) =>
          (props) => {
            const { tr, dispatch, editor } = props;
            const insertionPosition = this.options.keepOutOfLists?.() === true
              ? positionAfterOutermostList(tr.selection.$from)
              : null;
            if (insertionPosition === null) return parentCommands.insertTable(options)(props);
            if (dispatch) {
              const { rows = 3, cols = 3, withHeaderRow = true } = options;
              const table = createTable(editor.schema, rows, cols, withHeaderRow);
              tr.insert(insertionPosition, table)
                .setSelection(TextSelection.near(tr.doc.resolve(insertionPosition + 1)))
                .scrollIntoView();
            }
            return true;
          },
    };
  },
  addAttributes() {
    return {
      ...this.parent?.(),
      tableConflicts: {
        default: null,
        parseHTML: (el) => attrOrNull(el, "data-kindred-table-conflicts"),
        renderHTML: (attrs) =>
          attrs.tableConflicts
            ? { "data-kindred-table-conflicts": attrs.tableConflicts }
            : {},
      },
      tableOurs: {
        default: null,
        parseHTML: (el) => attrOrNull(el, "data-kindred-table-ours"),
        renderHTML: (attrs) =>
          attrs.tableOurs ? { "data-kindred-table-ours": attrs.tableOurs } : {},
      },
      tableTheirs: {
        default: null,
        parseHTML: (el) => attrOrNull(el, "data-kindred-table-theirs"),
        renderHTML: (attrs) =>
          attrs.tableTheirs
            ? { "data-kindred-table-theirs": attrs.tableTheirs }
            : {},
      },
      tableLabelOurs: {
        default: null,
        parseHTML: (el) => attrOrNull(el, "data-kindred-table-label-ours"),
        renderHTML: (attrs) =>
          attrs.tableLabelOurs
            ? { "data-kindred-table-label-ours": attrs.tableLabelOurs }
            : {},
      },
      tableLabelTheirs: {
        default: null,
        parseHTML: (el) => attrOrNull(el, "data-kindred-table-label-theirs"),
        renderHTML: (attrs) =>
          attrs.tableLabelTheirs
            ? { "data-kindred-table-label-theirs": attrs.tableLabelTheirs }
            : {},
      },
    };
  },
  addNodeView() {
    return ({ node, getPos, editor }) => {
      const View = this.options.View;
      const safeGetPos = typeof getPos === "function" ? getPos : () => 0;
      return new View(node, this.options.cellMinWidth, editor.view, safeGetPos);
    };
  },
});

/**
 * Pretty-print with newlines only between sibling blocks.
 * Never injects \n before closing tags (that would sit inside paragraph text).
 */
export function prettyPrintHtml(html) {
  const raw = String(html || "").trim();
  if (!raw) return "";
  const root = new DOMParser().parseFromString(raw, "text/html").body;
  const blockTags = new Set([
    "P", "H1", "H2", "H3", "H4", "H5", "H6", "UL", "OL", "LI",
    "BLOCKQUOTE", "PRE", "HR", "DIV", "TABLE", "TR", "TD", "TH",
  ]);
  const walker = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const separators = [];
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (
      /^\s+$/.test(node.nodeValue)
      && node.previousSibling?.nodeType === Node.ELEMENT_NODE
      && node.nextSibling?.nodeType === Node.ELEMENT_NODE
      && blockTags.has(node.previousSibling.tagName)
      && blockTags.has(node.nextSibling.tagName)
    ) separators.push(node);
  }
  separators.forEach((node) => node.remove());
  const compact = root.innerHTML.trim();
  if (!compact) return "";
  return compact
    .replace(
      /><(p|h[1-6]|ul|ol|li|blockquote|pre|hr|div|table|tr|td|th|img)(\s[^>]*)?>/gi,
      ">\n<$1$2>"
    )
    .trim();
}

function preserveTrailingSpaces(el) {
  const last = el.lastChild;
  if (!last) return;
  if (last.nodeType === Node.TEXT_NODE) {
    last.nodeValue = (last.nodeValue || "").replace(
      /[ \u00a0]+$/g,
      (spaces) => "\u00a0".repeat(spaces.length),
    );
    return;
  }
  if (last.nodeType === Node.ELEMENT_NODE && last.tagName === "BR") {
    el.removeChild(last);
    preserveTrailingSpaces(el);
    return;
  }
  if (last.nodeType === Node.ELEMENT_NODE) {
    preserveTrailingSpaces(last);
  }
}

function canonicalizeStyleAttr(style) {
  return String(style || "")
    .split(";")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((decl) => {
      const i = decl.indexOf(":");
      if (i < 0) return decl.replace(/\s+/g, " ");
      const prop = decl.slice(0, i).trim().toLowerCase();
      const val = decl.slice(i + 1).trim().replace(/\s+/g, " ");
      return `${prop}: ${val}`;
    })
    .sort()
    .join("; ");
}

/** Mark-preserving HTML normalize for save + dirty compare. */
export function canonicalizeTextHtml(html) {
  const raw = String(html || "").trim();
  if (!raw) return "";
  const doc = new DOMParser().parseFromString(raw, "text/html");
  const root = doc.body;
  for (const el of root.querySelectorAll(
    "p, h1, h2, h3, h4, h5, h6, ul, ol, li, blockquote, pre, div, td, th"
  )) {
    preserveTrailingSpaces(el);
  }
  for (const el of root.querySelectorAll("[style]")) {
    const next = canonicalizeStyleAttr(el.getAttribute("style"));
    if (next) el.setAttribute("style", next);
    else el.removeAttribute("style");
  }
  return prettyPrintHtml(root.innerHTML);
}

/** Content extensions shared by editor and headless HTML↔JSON (no UI plugins). */
export function kindredContentExtensions({
  mathLiveNodeView = null,
  disableTrailingNode = false,
  keepTablesOutOfLists = () => false,
} = {}) {
  return [
    StarterKit.configure({
      heading: false,
      blockquote: false,
      codeBlock: false,
      code: false,
      horizontalRule: false,
      paragraph: false,
      bulletList: false,
      orderedList: false,
      listItem: false,
      trailingNode: disableTrailingNode ? false : {},

      link: {
        autolink: true,
        linkOnPaste: true,
        openOnClick: false,
        defaultProtocol: "https",
        HTMLAttributes: {
          target: "_blank",
          rel: "noopener noreferrer nofollow",
        },
        validate: (href) => Boolean(safeLinkHref(href)),
      },
    
      underline: {},
    }),
    KindredParagraph,
    KindredListItem,
    KindredBulletList,
    KindredOrderedList,
    Highlight,
    Image,
    MathLiveNode.configure({ createNodeView: mathLiveNodeView }),
    KindredTable.configure({
      resizable: true,
      lastColumnResizable: false,
      keepOutOfLists: keepTablesOutOfLists,
    }),
    TableRow,
    TableCell,
    TableHeader,
    TextStyle,
    Color,
    FontSize,
    KindredFontFamily,
    TextAlign.configure({ types: ["paragraph"] }),
  ];
}

const EMPTY_DOC = { type: "doc", content: [{ type: "paragraph" }] };

export function isTableBlock(node) {
  return node?.type === "table" || node?.type?.name === "table";
}

export function isListBlock(node) {
  const type = node?.type?.name || node?.type;
  return type === "bulletList" || type === "orderedList";
}

export function isStructuralBlock(node) {
  return isTableBlock(node) || isListBlock(node);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function pmNodeChildren(node) {
  if (node.content?.content) return node.content.content;
  if (Array.isArray(node.content)) return node.content;
  if (!node.forEach) return [];
  const kids = [];
  node.forEach((child) => kids.push(child));
  return kids;
}

/** Canonical plain text for PM JSON nodes and live ProseMirror docs. */
function nodePlainText(node) {
  if (!node) return "";
  if (node.type === "text" || node.isText) {
    return String(node.text || "").replace(/\u00a0/g, " ");
  }

  const kids = pmNodeChildren(node);
  const type = node.type?.name || node.type;

  if (type === "mathLive") {
    return String(node.attrs?.asciiMath || "");
  }

  if (type === "paragraph") {
    return kids.map(nodePlainText).join("");
  }
  if (type === "listItem") {
    return kids.map(nodePlainText).join("");
  }
  if (type === "bulletList" || type === "orderedList") {
    return kids.map(nodePlainText).join("\n");
  }
  if (type === "table") {
    return kids.map(nodePlainText).join("\n");
  }
  if (type === "tableRow") {
    return kids.map(nodePlainText).join("\t");
  }
  if (type === "tableCell" || type === "tableHeader") {
    return kids.map(nodePlainText).join(" ");
  }

  return kids.map(nodePlainText).filter(Boolean).join("\n\n");
}

function nodeTypeName(node) {
  return node?.type?.name || node?.type || "";
}

function nodeMarks(node) {
  return Array.isArray(node?.marks) ? node.marks : [];
}

function markName(mark) {
  return mark?.type?.name || mark?.type || "";
}

function markAttrs(mark) {
  return mark?.attrs || {};
}

/**
 * Canonical offset projection shared by diffs, formatting, and editor chrome.
 * Empty top-level blocks do not consume text offsets.
 */
export function projectDocument(doc) {
  let text = "";
  const marks = [];
  const blocks = [];
  const blockAligns = [];
  const plainToPm = [];
  if (!doc) {
    return { text, marks, blocks, blockAligns, plainToPm, plainLen: 0 };
  }

  function appendSeparator(separator, pmPos) {
    for (let i = 0; i < separator.length; i++) {
      if (plainToPm[text.length + i] == null && pmPos != null) {
        plainToPm[text.length + i] = pmPos;
      }
    }
    text += separator;
  }

  function appendContent(value, node, pmPos, nodeSize = null) {
    const normalized = String(value || "").replace(/\u00a0/g, " ");
    const from = text.length;
    text += normalized;
    const to = text.length;
    if (pmPos != null) {
      for (let i = 0; i <= normalized.length; i++) {
        plainToPm[from + i] =
          nodeSize == null || i === 0 ? pmPos + i : pmPos + nodeSize;
      }
    }
    for (const mark of nodeMarks(node)) {
      if (to > from) {
        marks.push({
          from,
          to,
          type: markName(mark),
          attrs: { ...markAttrs(mark) },
        });
      }
    }
  }

  function childEntries(node, pmPos) {
    if (typeof node?.forEach === "function") {
      const entries = [];
      const isDoc = nodeTypeName(node) === "doc";
      node.forEach((child, offset) => {
        entries.push({
          child,
          pmPos: isDoc ? offset : pmPos + 1 + offset,
        });
      });
      return entries;
    }
    return pmNodeChildren(node).map((child) => ({ child, pmPos: null }));
  }

  function walkChildren(node, pmPos, separator, filterEmpty = false) {
    const entries = childEntries(node, pmPos);
    const included = filterEmpty
      ? entries.filter(({ child }) => nodePlainText(child))
      : entries;
    included.forEach(({ child, pmPos: childPm }, index) => {
      if (index) appendSeparator(separator, childPm);
      walk(child, childPm);
    });
  }

  function walk(node, pmPos) {
    const type = nodeTypeName(node);
    if (type === "text" || node?.isText) {
      appendContent(node.text, node, pmPos);
      return;
    }
    if (type === "mathLive") {
      appendContent(node.attrs?.asciiMath, node, pmPos, node.nodeSize);
      return;
    }
    if (type === "paragraph" || type === "listItem") {
      walkChildren(node, pmPos, "");
    } else if (type === "bulletList" || type === "orderedList" || type === "table") {
      walkChildren(node, pmPos, "\n");
    } else if (type === "tableRow") {
      walkChildren(node, pmPos, "\t");
    } else if (type === "tableCell" || type === "tableHeader") {
      walkChildren(node, pmPos, " ");
    } else {
      const entries = childEntries(node, pmPos).filter(({ child }) => nodePlainText(child));
      entries.forEach(({ child, pmPos: childPm }, index) => {
        if (index) appendSeparator("\n\n", childPm);
        const from = text.length;
        walk(child, childPm);
        blocks.push({ from, to: text.length, node: child });
        blockAligns.push(child?.attrs?.textAlign || "left");
      });
    }
  }

  walk(doc, 0);
  plainToPm[text.length] ??= doc?.content?.size ?? 0;
  return { text, marks, blocks, blockAligns, plainToPm, plainLen: text.length };
}

export function docToPlainText(node) {
  return projectDocument(node).text;
}

function stripConflictMarkersFromHtml(html) {
  const raw = String(html ?? "");
  if (!raw.includes("data-kindred-")) return raw;
  const doc = new DOMParser().parseFromString(raw, "text/html");
  const root = doc.body;
  root.querySelectorAll("[data-kindred-text-conflict]").forEach((el) => el.remove());
  root.querySelectorAll("[data-kindred-conflict]").forEach((el) => el.remove());
  return root.innerHTML;
}

export function htmlToPlainText(html) {
  const doc = htmlToDoc(stripConflictMarkersFromHtml(html));
  return docToPlainText(doc);
}

/** Family key for block LCS (lists/tables plug in here later). */
export function blockFamily(node) {
  if (!node) return "";
  if (node.type === "paragraph") return "p";
  if (node.type === "bulletList") return "ul";
  if (node.type === "orderedList") return "ol";
  if (node.type === "table") return "table";
  return `other:${node.type}`;
}

/**
 * Content signature for LCS. Paragraphs use plain text; lists/tables will use
 * item/row signatures when those nodes are in the schema again.
 */
export function blockSignature(node) {
  if (!node) return "";
  const fam = blockFamily(node);
  if (fam === "p") return `p:${docToPlainText(node)}`;
  return `${fam}:${JSON.stringify(node)}`;
}

export function significantBlocks(doc) {
  const blocks = doc?.content || [];
  return blocks;
}

/** Join consecutive top-level lists of the same type (TipTap may split on item delete). */
export function mergeAdjacentTopLevelLists(doc) {
  const raw = doc && doc.type === "doc" ? cloneJson(doc) : cloneJson(EMPTY_DOC);
  const content = Array.isArray(raw.content) ? raw.content : [];
  if (content.length < 2) return raw;
  const merged = [];
  for (const node of content) {
    const prev = merged[merged.length - 1];
    if (
      prev &&
      isListBlock(prev) &&
      isListBlock(node) &&
      prev.type === node.type
    ) {
      prev.content = [...(prev.content || []), ...(node.content || [])];
      continue;
    }
    merged.push(cloneJson(node));
  }
  raw.content = merged.length ? merged : content;
  return raw;
}

export function normalizeDoc(doc) {
  const raw = doc && doc.type === "doc" ? cloneJson(doc) : cloneJson(EMPTY_DOC);
  const content = Array.isArray(raw.content) ? raw.content : [];
  raw.content = content.length ? content : [{ type: "paragraph" }];
  return raw;
}

export function htmlToDoc(html) {
  const raw = String(html || "").replace(/^[ \t\n\r\f]+|[ \t\n\r\f]+$/g, "") || "<p></p>";
  try {
    const json = generateJSON(raw, kindredContentExtensions());
    return normalizeDoc(json);
  } catch {
    return normalizeDoc(EMPTY_DOC);
  }
}

function docToHtml(doc) {
  const normalized = normalizeDoc(doc);
  try {
    return canonicalizeTextHtml(generateHTML(normalized, kindredContentExtensions()));
  } catch {
    return "<p></p>";
  }
}

/** Serialize one top-level block node to HTML. */
export function blockToHtml(node) {
  if (!node) return "<p></p>";
  return docToHtml({ type: "doc", content: [cloneJson(node)] });
}

/**
 * Strip Kindred merge protocol from HTML (import / non-merge loads).
 * Replaces text-conflict nodes with theirs-free ours HTML; drops align protocol attrs.
 */
export function stripKindredProtocol(html) {
  const raw = String(html || "");
  if (!raw) return "";
  if (!raw.includes("data-kindred-")) return raw;
  const doc = new DOMParser().parseFromString(
    `<div id="__kindred_root">${raw}</div>`,
    "text/html"
  );
  const root = doc.getElementById("__kindred_root");
  if (!root) return raw;
  root.querySelectorAll("[data-kindred-text-conflict]").forEach((el) => {
    const ours = el.getAttribute("data-kindred-ours") || "";
    if (!ours) {
      el.remove();
      return;
    }
    const wrap = doc.createElement("div");
    wrap.innerHTML = ours;
    const frag = doc.createDocumentFragment();
    while (wrap.firstChild) frag.appendChild(wrap.firstChild);
    el.replaceWith(frag);
  });
  root.querySelectorAll("[data-kindred-conflict]").forEach((el) => {
    el.remove();
  });
  root.querySelectorAll("[data-kindred-align-ours]").forEach((el) => {
    el.removeAttribute("data-kindred-align-ours");
    el.removeAttribute("data-kindred-align-theirs");
    el.removeAttribute("data-kindred-align-label-ours");
    el.removeAttribute("data-kindred-align-label-theirs");
  });
  root.querySelectorAll("[data-kindred-table-ours]").forEach((el) => {
    el.removeAttribute("data-kindred-table-ours");
    el.removeAttribute("data-kindred-table-theirs");
    el.removeAttribute("data-kindred-table-label-ours");
    el.removeAttribute("data-kindred-table-label-theirs");
  });
  root.querySelectorAll("[data-kindred-table-conflicts]").forEach((el) => {
    el.removeAttribute("data-kindred-table-conflicts");
  });
  root.querySelectorAll("[data-kindred-list-ours]").forEach((el) => {
    el.removeAttribute("data-kindred-list-ours");
    el.removeAttribute("data-kindred-list-theirs");
    el.removeAttribute("data-kindred-list-label-ours");
    el.removeAttribute("data-kindred-list-label-theirs");
  });
  root.querySelectorAll("[data-kindred-list-conflicts]").forEach((el) => {
    el.removeAttribute("data-kindred-list-conflicts");
  });
  return root.innerHTML;
}
