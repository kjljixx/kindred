import { describe, it, expect } from "vitest";
import { keepInlineObjectsOffPageBreaks } from "../src/pdfPagination.js";

const PAGE_HEIGHT = 1000;

function fakeLayout(root, objectTop, objectHeight) {
  const object = root.querySelector(".render-latex");
  root.getBoundingClientRect = () => ({ top: 0, height: 5000 });
  object.getBoundingClientRect = () => {
    const spacer = object.previousElementSibling;
    const shift = spacer ? parseFloat(spacer.style.height) || 0 : 0;
    const top = objectTop + shift;
    return { top, height: objectHeight, bottom: top + objectHeight };
  };
  return object;
}

function buildRoot() {
  const root = document.createElement("div");
  root.innerHTML = '<p>before <span class="render-latex">x/2</span> after</p>';
  return root;
}

describe("keepInlineObjectsOffPageBreaks", () => {
  it("pushes math that straddles a page break onto the next page", () => {
    const root = buildRoot();
    const object = fakeLayout(root, 980, 40);
    const stats = keepInlineObjectsOffPageBreaks(root, PAGE_HEIGHT);
    expect(stats).toMatchObject({ checked: 1, pushed: 1, unresolved: 0 });
    expect(object.getBoundingClientRect().top).toBeGreaterThanOrEqual(PAGE_HEIGHT);
  });

  it("leaves math that fits on its page untouched", () => {
    const root = buildRoot();
    const object = fakeLayout(root, 500, 40);
    const stats = keepInlineObjectsOffPageBreaks(root, PAGE_HEIGHT);
    expect(stats).toMatchObject({ checked: 1, pushed: 0 });
    expect(object.previousElementSibling).toBeNull();
  });

  it("skips objects taller than a page", () => {
    const root = buildRoot();
    fakeLayout(root, 500, 1200);
    expect(keepInlineObjectsOffPageBreaks(root, PAGE_HEIGHT)).toMatchObject({ oversized: 1, pushed: 0 });
  });

  it("leaves an object at the very top of the first page in place", () => {
    const root = buildRoot();
    const object = fakeLayout(root, 0, 600);
    const stats = keepInlineObjectsOffPageBreaks(root, PAGE_HEIGHT);
    expect(stats).toMatchObject({ checked: 1, pushed: 0 });
    expect(object.previousElementSibling).toBeNull();
  });
});
