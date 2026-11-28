import * as markdown from "streaming-markdown";

const SAFE_URL = /^(https?:|mailto:|\/(?!\/)|#)/i;
const OPEN_TAGS = ["<mention", "<suggestion"];
const MAX_ANCHOR_LENGTH = 65536;
const MARKER_END = "\uE001";

export class UnsupportedAnchorContext extends Error {}

function appendDiffParts(parent, parts) {
  for (const { type, text } of parts) {
    if (type === "equal") {
      parent.append(document.createTextNode(text));
      continue;
    }
    const element = document.createElement(type === "insert" ? "ins" : "del");
    element.textContent = text;
    parent.append(element);
  }
}

function appendStaticSuggestion(wrapper, original, replacement, diffParts) {
  wrapper.classList.add("chat-suggestion-replaced");
  const parts = diffParts?.(original, replacement);
  if (parts) {
    wrapper.classList.add("chat-suggestion-diff");
    const diff = document.createElement("span");
    diff.className = "suggestion-static suggestion-diff";
    appendDiffParts(diff, parts);
    wrapper.append(diff);
    return;
  }
  const currentText = document.createElement("span");
  currentText.className = "suggestion-static suggestion-current";
  currentText.textContent = original;
  const replacementText = document.createElement("span");
  replacementText.className = "suggestion-static suggestion-replacement";
  replacementText.textContent = replacement;
  wrapper.append(currentText, replacementText);
}

export function renderReplacedSuggestion(original, replacement, diffParts) {
  const wrapper = document.createElement("span");
  wrapper.className = "chat-suggestion";
  wrapper.setAttribute("contenteditable", "false");
  appendStaticSuggestion(wrapper, original, replacement, diffParts);
  return wrapper;
}

export function renderChatAnchor({ anchor, kind, token }, msgIndex, resolveAnchor, diffParts) {
  const location = resolveAnchor(anchor);
  const suggestion = kind === "suggestion";
  const wrapper = document.createElement("span");
  wrapper.className = suggestion ? "chat-suggestion" : "chat-mention";
  wrapper.dataset.chatAnchorInfo = encodeURIComponent(JSON.stringify({ anchor, kind, token }));
  wrapper.dataset.msgIndex = String(msgIndex);
  wrapper.setAttribute("contenteditable", "false");
  if (!location) {
    wrapper.classList.add("suggestion-static");
    if (suggestion) {
      appendStaticSuggestion(wrapper, anchor.original || "", anchor.replacement || "", diffParts);
    } else {
      const original = document.createElement("span");
      original.textContent = anchor.original || "";
      wrapper.append(original);
    }
    return wrapper;
  }
  wrapper.dataset.anchorStart = String(location.start);
  wrapper.dataset.anchorEnd = String(location.end);
  const button = (action, label, extraClass = "") => {
    const element = document.createElement("span");
    element.setAttribute("role", "button");
    element.className = `btn btn-tertiary ${extraClass}`.trim();
    element.dataset.chatAction = action;
    element.dataset.preview = action === "suggest" ? "replacement" : "current";
    element.dataset.start = String(location.start);
    element.dataset.end = String(location.end);
    element.dataset.anchor = encodeURIComponent(JSON.stringify(anchor));
    element.dataset.suggestionToken = encodeURIComponent(token);
    element.textContent = label;
    return element;
  };
  if (!suggestion) {
    wrapper.append(button("mention", location.original));
    return wrapper;
  }
  const deletion = anchor.replacement === "";
  const parts = deletion ? null : diffParts?.(location.original, anchor.replacement);
  const replacement = deletion
    ? button("suggest", location.original, "suggestion-current")
    : button("suggest", parts ? "" : anchor.replacement, parts ? "suggestion-diff" : "");
  replacement.dataset.msgIndex = String(msgIndex);
  replacement.dataset.replacement = anchor.replacement;
  if (parts) {
    wrapper.classList.add("chat-suggestion-diff");
    appendDiffParts(replacement, parts);
  } else if (!deletion) {
    wrapper.append(button("current", location.original, "suggestion-current"));
  }
  wrapper.append(replacement);
  return wrapper;
}

const PLACEHOLDER_START = "kindredchip";
const PLACEHOLDER_PATTERN = /kindredchip(\d+)/;

export function createAnchorPlaceholders() {
  const chips = [];
  return {
    stash(element, token) {
      chips.push({ element, token });
      return `${PLACEHOLDER_START}${chips.length - 1}${MARKER_END}`;
    },
    restore(html) {
      const template = document.createElement("template");
      template.innerHTML = html;
      const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT);
      const textNodes = [];
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (node.data.includes(PLACEHOLDER_START)) textNodes.push(node);
      }
      let restored = 0;
      let literal = 0;
      for (const node of textNodes) {
        const inLiteralContext = Boolean(node.parentElement?.closest("a, code, pre"));
        const fragment = document.createDocumentFragment();
        node.data.split(new RegExp(PLACEHOLDER_PATTERN, "g")).forEach((part, index) => {
          if (index % 2 === 0) {
            fragment.append(part);
            return;
          }
          const chip = chips[Number(part)];
          if (!chip) {
            console.warn("kindred: unknown anchor placeholder", part);
          } else if (inLiteralContext) {
            literal++;
            fragment.append(chip.token);
          } else {
            restored++;
            fragment.append(chip.element);
          }
        });
        node.replaceWith(fragment);
      }
      if (chips.length) {
        console.debug(`kindred: anchor placeholders stashed=${chips.length} restored=${restored} literal=${literal}`);
      }
      return template.innerHTML;
    },
  };
}

export function refreshChatAnchors(container, resolveAnchor, diffParts) {
  const wrappers = container.querySelectorAll("[data-chat-anchor-info]");
  let changed = 0;
  for (const wrapper of wrappers) {
    const info = JSON.parse(decodeURIComponent(wrapper.dataset.chatAnchorInfo));
    const location = resolveAnchor(info.anchor);
    if (location
      ? wrapper.dataset.anchorStart === String(location.start)
        && wrapper.dataset.anchorEnd === String(location.end)
      : !wrapper.hasAttribute("data-anchor-start")) {
      continue;
    }
    wrapper.replaceWith(renderChatAnchor(info, Number(wrapper.dataset.msgIndex), () => location, diffParts));
    changed++;
  }
  return { scanned: wrappers.length, changed };
}

export function createChatMarkdownStream(container, { parseAnchor, renderAnchor } = {}) {
  const renderer = markdown.default_renderer(container);
  const setAttribute = renderer.set_attr;
  const addToken = renderer.add_token;
  const endToken = renderer.end_token;
  const anchors = [];
  const markerStart = `\uE000kindred${crypto.randomUUID().replaceAll("-", "")}`;
  const marker = new RegExp(`${markerStart}(\\d+)${MARKER_END}`, "g");
  let pending = "";
  let pendingMarker = "";

  const emitText = (text) => {
    if (text) markdown.parser_write(parser, text);
  };
  const flushMarkerBoundary = () => {
    if (pendingMarker) throw new UnsupportedAnchorContext("Anchor marker crossed a Markdown boundary");
  };
  renderer.add_token = (data, type) => {
    flushMarkerBoundary();
    addToken(data, type);
  };
  renderer.end_token = (data) => {
    flushMarkerBoundary();
    endToken(data);
  };
  renderer.add_text = (data, text) => {
    const parent = data.nodes[data.index];
    const combined = pendingMarker + text;
    pendingMarker = "";
    let cursor = 0;
    for (const match of combined.matchAll(marker)) {
      parent.append(document.createTextNode(combined.slice(cursor, match.index)));
      if (parent.closest("a, code, pre")) {
        throw new UnsupportedAnchorContext("Anchor inside a link or code span");
      }
      const anchor = anchors[Number(match[1])];
      if (!anchor) throw new UnsupportedAnchorContext("Unknown anchor marker");
      parent.append(renderAnchor(anchor));
      cursor = match.index + match[0].length;
    }
    const remaining = combined.slice(cursor);
    const unfinishedMarker = remaining.lastIndexOf(markerStart);
    let keepFrom = unfinishedMarker;
    if (keepFrom === -1) {
      for (let length = Math.min(markerStart.length - 1, remaining.length); length > 0; length--) {
        if (remaining.endsWith(markerStart.slice(0, length))) {
          keepFrom = remaining.length - length;
          break;
        }
      }
    }
    parent.append(document.createTextNode(keepFrom === -1 ? remaining : remaining.slice(0, keepFrom)));
    if (keepFrom !== -1) pendingMarker = remaining.slice(keepFrom);
  };
  renderer.set_attr = (data, type, value) => {
    if ((type === markdown.HREF || type === markdown.SRC) && !SAFE_URL.test(value.trim())) {
      return;
    }
    setAttribute(data, type, value);
  };
  const parser = markdown.parser(renderer);

  const scan = () => {
    while (pending) {
      const start = pending.indexOf("<");
      if (start < 0) {
        emitText(pending);
        pending = "";
        return;
      }
      if (start > 0) {
        emitText(pending.slice(0, start));
        pending = pending.slice(start);
      }
      const lower = pending.toLowerCase();
      const tag = OPEN_TAGS.find((name) => lower.startsWith(name));
      if (!tag) {
        if (OPEN_TAGS.some((name) => name.startsWith(lower))) return;
        emitText("<");
        pending = pending.slice(1);
        continue;
      }
      const next = lower[tag.length];
      if (next === undefined) return;
      if (!/[\s>]/.test(next)) {
        emitText("<");
        pending = pending.slice(1);
        continue;
      }
      const openEnd = lower.indexOf(">");
      const close = `</${tag.slice(1)}>`;
      const closeStart = lower.indexOf(close, openEnd + 1);
      if (openEnd < 0 || closeStart < 0) {
        if (pending.length <= MAX_ANCHOR_LENGTH) return;
        emitText(pending);
        pending = "";
        return;
      }
      const tokenEnd = closeStart + close.length;
      const token = pending.slice(0, tokenEnd);
      if (token.length > MAX_ANCHOR_LENGTH) {
        emitText(token);
        pending = pending.slice(tokenEnd);
        continue;
      }
      const kind = tag.slice(1);
      const anchor = parseAnchor?.(token, kind);
      if (anchor) {
        const id = anchors.push({ anchor, kind, token }) - 1;
        emitText(`${markerStart}${id}${MARKER_END}`);
      } else {
        emitText(token);
      }
      pending = pending.slice(tokenEnd);
    }
  };
  return {
    write(text) {
      pending += text;
      scan();
    },
    end() {
      emitText(pending);
      pending = "";
      markdown.parser_end(parser);
      flushMarkerBoundary();
    },
  };
}
