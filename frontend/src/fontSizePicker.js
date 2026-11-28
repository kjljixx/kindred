import { debugEvent } from "./debug.js";
import { overlayScroll } from "./scrollbars.js";

export const FONT_SIZE_PRESETS = [8, 9, 10, 11, 12, 14, 18, 24, 30, 36, 48, 60, 72, 96];

/**
 * Wraps a toolbar number input with a preset dropdown that opens on focus.
 * Picking a preset sets the input value and fires "change", the same path as typing.
 */
export function mountFontSizePicker(inputEl, { onPick } = {}) {
  if (!inputEl || inputEl.dataset.fontSizePickerMounted === "1") return null;
  inputEl.dataset.fontSizePickerMounted = "1";
  debugEvent("toolbar", "fontSizePicker.mount", { presets: FONT_SIZE_PRESETS.length });

  const picker = document.createElement("div");
  picker.className = "font-size-picker";

  const panel = document.createElement("div");
  panel.className = "menu menu-list font-size-menu";
  panel.dataset.fontSizePanel = "";
  panel.hidden = true;
  panel.setAttribute("role", "listbox");
  panel.setAttribute("aria-label", "Font size presets");

  const viewport = document.createElement("div");
  viewport.className = "menu-viewport";
  const options = FONT_SIZE_PRESETS.map((size) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.role = "option";
    btn.dataset.size = String(size);
    btn.textContent = String(size);
    btn.setAttribute("aria-selected", "false");
    viewport.appendChild(btn);
    return btn;
  });
  panel.appendChild(viewport);

  inputEl.setAttribute("aria-haspopup", "listbox");
  inputEl.setAttribute("aria-expanded", "false");
  inputEl.parentNode.insertBefore(picker, inputEl);
  picker.append(inputEl, panel);
  const scrollbar = overlayScroll(panel, viewport);

  let highlighted = -1;
  let suppressOpenOnFocus = false;
  const isOpen = () => !panel.hidden;

  const syncSelected = () => {
    const current = Number(inputEl.value);
    for (const btn of options) {
      btn.setAttribute("aria-selected", String(Number(btn.dataset.size) === current));
    }
  };

  const setHighlight = (index) => {
    highlighted = index;
    options.forEach((btn, i) => btn.classList.toggle("is-highlighted", i === index));
    if (index >= 0) options[index].scrollIntoView({ block: "nearest" });
  };

  const setOpen = (open) => {
    if (open === isOpen()) return;
    panel.hidden = !open;
    inputEl.setAttribute("aria-expanded", String(open));
    setHighlight(-1);
    if (!open) return;
    syncSelected();
    panel.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  };

  const pick = (size) => {
    debugEvent("toolbar", "fontSizePicker.pick", { size });
    inputEl.value = String(size);
    setOpen(false);
    inputEl.dispatchEvent(new Event("change", { bubbles: true }));
    onPick?.(size);
  };

  const onFocus = () => {
    if (suppressOpenOnFocus) return;
    setOpen(true);
  };
  const onClick = () => setOpen(true);
  const onInput = () => {
    syncSelected();
    setHighlight(-1);
  };

  const onKeydown = (event) => {
    if (event.key === "Escape" && isOpen()) {
      event.preventDefault();
      setOpen(false);
      if (document.activeElement !== inputEl) {
        suppressOpenOnFocus = true;
        inputEl.focus();
        suppressOpenOnFocus = false;
      }
      return;
    }
    if (!isOpen()) return;
    if (event.key === "Enter" && event.target === inputEl && highlighted >= 0) {
      event.preventDefault();
      event.stopPropagation();
      pick(FONT_SIZE_PRESETS[highlighted]);
      return;
    }
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    const from = highlighted >= 0
      ? highlighted
      : options.findIndex((btn) => btn.getAttribute("aria-selected") === "true");
    const last = options.length - 1;
    if (event.key === "ArrowDown") setHighlight(Math.min(last, from + 1));
    else setHighlight(Math.max(0, (from < 0 ? options.length : from) - 1));
  };

  const onPanelClick = (event) => {
    const btn = event.target.closest("button[data-size]");
    if (!btn) return;
    event.preventDefault();
    pick(Number(btn.dataset.size));
  };

  const onPickerFocusOut = (event) => {
    if (!picker.contains(event.relatedTarget)) setOpen(false);
  };

  const onDocPointerDown = (event) => {
    if (!picker.contains(event.target)) setOpen(false);
  };

  inputEl.addEventListener("focus", onFocus);
  inputEl.addEventListener("click", onClick);
  inputEl.addEventListener("input", onInput);
  picker.addEventListener("keydown", onKeydown, true);
  picker.addEventListener("focusout", onPickerFocusOut);
  panel.addEventListener("click", onPanelClick);
  document.addEventListener("pointerdown", onDocPointerDown);

  return {
    picker,
    panel,
    destroy() {
      inputEl.removeEventListener("focus", onFocus);
      inputEl.removeEventListener("click", onClick);
      inputEl.removeEventListener("input", onInput);
      picker.removeEventListener("keydown", onKeydown, true);
      picker.removeEventListener("focusout", onPickerFocusOut);
      panel.removeEventListener("click", onPanelClick);
      document.removeEventListener("pointerdown", onDocPointerDown);
      scrollbar?.destroy();
      inputEl.removeAttribute("aria-haspopup");
      inputEl.removeAttribute("aria-expanded");
      delete inputEl.dataset.fontSizePickerMounted;
      picker.replaceWith(inputEl);
    },
  };
}
