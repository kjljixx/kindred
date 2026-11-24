import { describe, expect, it } from "vitest";
import { invertColor, invertColorForRoundTrip, invertWordLuminanceWindow } from "../src/colorInvert.js";

describe("color inversion", () => {
  it("swaps black and white", () => {
    expect(invertWordLuminanceWindow(0, 0, 0)).toEqual({ r: 255, g: 255, b: 255 });
    expect(invertWordLuminanceWindow(255, 255, 255)).toEqual({ r: 0, g: 0, b: 0 });
  });

  it("approximately restores colors when applied twice", () => {
    const colors = [{ r: 67, g: 83, b: 96 }, { r: 0, g: 68, b: 204 }, { r: 255, g: 0, b: 0 }];
    for (const original of colors) {
      const once = invertWordLuminanceWindow(original.r, original.g, original.b);
      const twice = invertWordLuminanceWindow(once.r, once.g, once.b);

      expect(Math.abs(twice.r - original.r)).toBeLessThanOrEqual(3);
      expect(Math.abs(twice.g - original.g)).toBeLessThanOrEqual(3);
      expect(Math.abs(twice.b - original.b)).toBeLessThanOrEqual(3);
    }
  });

  it("keeps saturated colors saturated after two inversions", () => {
    const once = invertWordLuminanceWindow(255, 255, 0);
    const twice = invertWordLuminanceWindow(once.r, once.g, once.b);

    expect(twice.r).toBeGreaterThan(250);
    expect(twice.g).toBeGreaterThan(250);
    expect(twice.b).toBeLessThan(50);
  });

  it("picks a push color whose inversion returns the original exactly when one exists", () => {
    for (const color of ["#435360", "#0044cc", "#ff0000", "#808080"]) {
      expect(invertColor(invertColorForRoundTrip(color))).toBe(color);
    }
  });

  it("leaves transparent and unparsable colors alone", () => {
    expect(invertColorForRoundTrip("rgba(0, 0, 0, 0)")).toBe("rgba(0, 0, 0, 0)");
    expect(invertColorForRoundTrip("not-a-color")).toBe("not-a-color");
  });
});
