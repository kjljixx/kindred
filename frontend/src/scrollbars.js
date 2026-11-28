import "overlayscrollbars/overlayscrollbars.css";
import { OverlayScrollbars } from "overlayscrollbars";
import { debugEvent } from "./debug.js";

const SCROLL_SELECTORS = [".editor", ".feedback", ".draft-list", ".git-pane", ".folder-picker-menu"];

const OPTIONS = { scrollbars: { theme: "os-theme-kindred", autoHide: "leave", autoHideDelay: 100 } };

function wrapScroller(viewport) {
  const host = document.createElement("div");
  host.className = "scroll-host";
  viewport.replaceWith(host);
  host.append(viewport);
  OverlayScrollbars({ target: host, elements: { viewport } }, OPTIONS);
}

/** Overlay scrollbars for a menu: `host` keeps the surface and padding, `viewport` is the child that scrolls. */
export function overlayScroll(host, viewport) {
  try {
    const instance = OverlayScrollbars({ target: host, elements: { viewport } }, { ...OPTIONS, paddingAbsolute: true });
    debugEvent("scrollbars", "attach", { host: host.className });
    return instance;
  } catch (error) {
    console.warn("[scrollbars] OverlayScrollbars failed, falling back to native scrolling", error);
    return null;
  }
}

export function initScrollbars() {
  const viewports = document.querySelectorAll(SCROLL_SELECTORS.join(","));
  viewports.forEach(wrapScroller);
  console.info(`[scrollbars] OverlayScrollbars applied to ${viewports.length} elements`, OPTIONS);
}
