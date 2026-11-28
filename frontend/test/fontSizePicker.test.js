import { afterEach, describe, expect, it, vi } from "vitest";
import { FONT_SIZE_PRESETS, mountFontSizePicker } from "../src/fontSizePicker.js";
import { bindToolbar, createKindredEditor } from "../src/tiptapEditor.js";

const key = (target, name) => {
  const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

describe("font size picker", () => {
  let picker;

  afterEach(() => {
    picker?.destroy();
    picker = null;
    document.body.innerHTML = "";
  });

  const mount = (options) => {
    document.body.innerHTML = '<div><input type="number" data-font-size value="12" /></div>';
    const input = document.querySelector("[data-font-size]");
    picker = mountFontSizePicker(input, options);
    return { input, panel: picker.panel };
  };
  const option = (panel, size) => panel.querySelector(`[data-size="${size}"]`);

  it("wraps the input and renders every preset in a closed listbox", () => {
    const { input, panel } = mount();
    expect(input.parentElement.classList.contains("font-size-picker")).toBe(true);
    expect(panel.hidden).toBe(true);
    expect(panel.classList.contains("menu")).toBe(true);
    expect([...panel.querySelectorAll("button")].map((b) => Number(b.dataset.size))).toEqual(
      FONT_SIZE_PRESETS,
    );
  });

  it("opens on focus and marks the current size as selected", () => {
    const { input, panel } = mount();
    input.focus();
    expect(panel.hidden).toBe(false);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(option(panel, 12).getAttribute("aria-selected")).toBe("true");
    expect(option(panel, 14).getAttribute("aria-selected")).toBe("false");
  });

  it("follows typed values", () => {
    const { input, panel } = mount();
    input.focus();
    input.value = "14";
    input.dispatchEvent(new Event("input", { bubbles: true }));
    expect(option(panel, 14).getAttribute("aria-selected")).toBe("true");
    expect(option(panel, 12).getAttribute("aria-selected")).toBe("false");
  });

  it("picks a preset: sets value, fires one change, closes, calls onPick", () => {
    const onPick = vi.fn();
    const { input, panel } = mount({ onPick });
    const onChange = vi.fn();
    input.addEventListener("change", onChange);
    input.focus();
    option(panel, 18).click();
    expect(input.value).toBe("18");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(18);
    expect(panel.hidden).toBe(true);
  });

  it("closes on Escape without reopening", () => {
    const { input, panel } = mount();
    input.focus();
    key(input, "Escape");
    expect(panel.hidden).toBe(true);
    expect(document.activeElement).toBe(input);
  });

  it("closes on an outside pointerdown", () => {
    const { input, panel } = mount();
    input.focus();
    document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    expect(panel.hidden).toBe(true);
  });

  it("arrow keys highlight presets and Enter picks the highlighted one", () => {
    const onPick = vi.fn();
    const { input, panel } = mount({ onPick });
    const onChange = vi.fn();
    input.addEventListener("change", onChange);
    input.focus();
    key(input, "ArrowDown");
    key(input, "ArrowDown");
    expect(option(panel, 18).classList.contains("is-highlighted")).toBe(true);
    key(input, "Enter");
    expect(input.value).toBe("18");
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(18);
    expect(panel.hidden).toBe(true);
  });

  it("leaves Enter alone when nothing is highlighted", () => {
    const { input } = mount();
    const downstream = vi.fn();
    input.addEventListener("keydown", downstream);
    input.focus();
    key(input, "Enter");
    expect(downstream).toHaveBeenCalledTimes(1);
  });

  it("destroy unwraps the input", () => {
    const { input } = mount();
    picker.destroy();
    picker = null;
    expect(input.parentElement.classList.contains("font-size-picker")).toBe(false);
    expect(input.dataset.fontSizePickerMounted).toBeUndefined();
  });
});

describe("font size picker in the toolbar", () => {
  let editor;
  let binding;

  afterEach(() => {
    binding?.destroy();
    editor?.destroy();
    document.body.innerHTML = "";
  });

  const setup = () => {
    document.body.innerHTML =
      '<div data-editor></div><div data-toolbar><input type="number" data-font-size value="12" /></div>';
    editor = createKindredEditor({
      element: document.querySelector("[data-editor]"),
      content: "<p>abcdef</p>",
    });
    binding = bindToolbar(editor, document.querySelector("[data-toolbar]"));
    editor.commands.setTextSelection({ from: 2, to: 5 });
    return document.querySelector("[data-font-size]");
  };
  const clickPreset = (size) =>
    document.querySelector(`[data-font-size-panel] [data-size="${size}"]`).click();

  it("applies a preset to the kept selection", () => {
    const input = setup();
    input.focus();
    clickPreset(24);
    expect(editor.getHTML()).toContain("24pt");
    expect(editor.state.selection.from).toBe(2);
    expect(editor.state.selection.to).toBe(5);
  });

  it("removes the size mark when the default preset is picked", () => {
    const input = setup();
    input.focus();
    clickPreset(24);
    input.focus();
    clickPreset(12);
    expect(editor.getHTML()).not.toContain("font-size");
  });
});
