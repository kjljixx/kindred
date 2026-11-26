import { DIFF_DELETE, DIFF_EQUAL, DIFF_INSERT } from "./diffProjection.js";

// HtmlDiff treats "<...>" as tags; shield raw "<" in plain text.
const HTMLDIFF_LT = "\uE000";
const HTMLDIFF_ACTION = { equal: 0, delete: 1, insert: 2, none: 3, replace: 4 };

function protectLt(s) {
  return s.replace(/</g, HTMLDIFF_LT);
}

function unprotectLt(s) {
  return s.replaceAll(HTMLDIFF_LT, "<");
}

function joinWords(words, start, end) {
  return unprotectLt(words.slice(start, end).join(""));
}

/** Glue between word edits: whitespace / punctuation only (no letters or digits). */
function isShortEqual(text) {
  return text.length > 0 && text.length <= 16 && !/[\p{L}\p{N}]/u.test(text);
}

function changeTexts(run) {
  let del = "";
  let ins = "";
  for (const [op, data] of run) {
    if (op === DIFF_DELETE) del += data;
    else if (op === DIFF_INSERT) ins += data;
  }
  return { del, ins };
}

function flattenChangeRun(run) {
  const { del, ins } = changeTexts(run);
  const out = [];
  if (del) out.push([DIFF_DELETE, del]);
  if (ins) out.push([DIFF_INSERT, ins]);
  return out;
}

/** Merge change hunks split only by short equals into one phrase-level replace. */
function coalesceShortEquals(parts) {
  const out = [];
  let i = 0;
  while (i < parts.length) {
    if (parts[i][0] === DIFF_EQUAL) {
      out.push(parts[i]);
      i++;
      continue;
    }

    let run = [];
    while (i < parts.length && parts[i][0] !== DIFF_EQUAL) {
      run.push(parts[i]);
      i++;
    }

    while (
      i < parts.length &&
      parts[i][0] === DIFF_EQUAL &&
      isShortEqual(parts[i][1]) &&
      i + 1 < parts.length &&
      parts[i + 1][0] !== DIFF_EQUAL
    ) {
      const eq = parts[i][1];
      i++;
      const next = [];
      while (i < parts.length && parts[i][0] !== DIFF_EQUAL) {
        next.push(parts[i]);
        i++;
      }
      const L = changeTexts(run);
      const R = changeTexts(next);

      // eq was equal on both sides, so include it in both del (base) and ins (current)
      let del = L.del + eq + R.del;
      let ins = L.ins + eq + R.ins;

      run = [];
      if (del) run.push([DIFF_DELETE, del]);
      if (ins) run.push([DIFF_INSERT, ins]);
    }

    out.push(...flattenChangeRun(run));
  }
  return out;
}

const ASTRAL = /[\u{10000}-\u{10FFFF}]/gu;
const FIRST_PLACEHOLDER = 0xe001;
const LAST_PLACEHOLDER = 0xf8ff;

/**
 * HtmlDiff walks UTF-16 units, so it can cut a surrogate pair in two (for example when two emoji
 * share one half). Each astral character becomes one private-use character for the diff.
 */
function shieldAstral(oldText, newText) {
  const used = new Set([...oldText, ...newText].map((char) => char.codePointAt(0)));
  const placeholders = new Map();
  const originals = new Map();
  let next = FIRST_PLACEHOLDER;
  const shield = (text) =>
    text.replace(ASTRAL, (char) => {
      if (!placeholders.has(char)) {
        while (used.has(next)) next += 1;
        if (next > LAST_PLACEHOLDER) {
          throw new Error("word diff: too many distinct astral characters to shield");
        }
        placeholders.set(char, String.fromCodePoint(next));
        originals.set(String.fromCodePoint(next), char);
        next += 1;
      }
      return placeholders.get(char);
    });
  const restore = (text) => text.replace(/[\uE001-\uF8FF]/g, (char) => originals.get(char) ?? char);
  return { oldShielded: shield(oldText), newShielded: shield(newText), restore };
}

export function wordDiffParts(oldText, newText, HtmlDiff = globalThis.HtmlDiff) {
  if (oldText === newText) {
    return newText ? [[DIFF_EQUAL, newText]] : [];
  }
  const { oldShielded, newShielded, restore } = shieldAstral(oldText, newText);
  const hd = new HtmlDiff(protectLt(oldShielded), protectLt(newShielded));
  hd.splitInputsIntoWords();
  hd.matchGranularity = Math.min(4, hd.oldWords.length, hd.newWords.length);
  const ops = hd.operations();
  const parts = [];
  for (const opp of ops) {
    const action = opp.action;
    if (action === HTMLDIFF_ACTION.none) continue;
    if (action === HTMLDIFF_ACTION.equal) {
      parts.push([
        DIFF_EQUAL,
        joinWords(hd.newWords, opp.startInNew, opp.endInNew),
      ]);
    } else if (action === HTMLDIFF_ACTION.delete) {
      parts.push([
        DIFF_DELETE,
        joinWords(hd.oldWords, opp.startInOld, opp.endInOld),
      ]);
    } else if (action === HTMLDIFF_ACTION.insert) {
      parts.push([
        DIFF_INSERT,
        joinWords(hd.newWords, opp.startInNew, opp.endInNew),
      ]);
    } else if (action === HTMLDIFF_ACTION.replace) {
      parts.push([
        DIFF_DELETE,
        joinWords(hd.oldWords, opp.startInOld, opp.endInOld),
      ]);
      parts.push([
        DIFF_INSERT,
        joinWords(hd.newWords, opp.startInNew, opp.endInNew),
      ]);
    }
  }
  return coalesceShortEquals(parts.map(([op, text]) => [op, restore(text)]));
}
