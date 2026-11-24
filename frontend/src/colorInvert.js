const LIGHTNESS_INVERSION_GAMMA = 1.6;

function srgbToLinear(c) {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c) {
  const value = c <= 0.0031308 ? 12.92 * c : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(1, value)) * 255);
}

function rgbToOklab(r, g, b) {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  return {
    l: 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s,
  };
}

function oklabToLinearRgb(l, a, b) {
  const lRoot = l + 0.3963377774 * a + 0.2158037573 * b;
  const mRoot = l - 0.1055613458 * a - 0.0638541728 * b;
  const sRoot = l - 0.0894841775 * a - 1.291485548 * b;
  const lr = lRoot ** 3;
  const lg = mRoot ** 3;
  const lb = sRoot ** 3;
  return [
    4.0767416621 * lr - 3.3077115913 * lg + 0.2309699292 * lb,
    -1.2684380046 * lr + 2.6097574011 * lg - 0.3413193965 * lb,
    -0.0041960863 * lr - 0.7034186147 * lg + 1.707614701 * lb,
  ];
}

function oklabToRgb(l, a, b) {
  const [r, g, blue] = oklabToLinearRgb(l, a, b);
  return { r: linearToSrgb(r), g: linearToSrgb(g), b: linearToSrgb(blue) };
}

function maxChromaInGamut(lightness, hue) {
  let low = 0;
  let high = 0.5;
  for (let step = 0; step < 30; step += 1) {
    const chroma = (low + high) / 2;
    const channels = oklabToLinearRgb(lightness, chroma * Math.cos(hue), chroma * Math.sin(hue));
    if (channels.every((channel) => channel >= -1e-6 && channel <= 1 + 1e-6)) low = chroma;
    else high = chroma;
  }
  return low;
}

// Chroma stays relative to the sRGB gamut edge: absolute chroma gets clipped for saturated colors and cannot be restored by a second inversion.
export function invertWordLuminanceWindow(r, g, b) {
  const { l, a, b: oklabB } = rgbToOklab(r, g, b);
  const lightness = Math.max(0, Math.min(1, l));
  const invertedLightness = Math.pow(
    1 - Math.pow(lightness, LIGHTNESS_INVERSION_GAMMA),
    1 / LIGHTNESS_INVERSION_GAMMA,
  );
  const hue = Math.atan2(oklabB, a);
  const maxChroma = maxChromaInGamut(lightness, hue);
  const relativeChroma = maxChroma > 0 ? Math.min(1, Math.hypot(a, oklabB) / maxChroma) : 0;
  const invertedChroma = relativeChroma * maxChromaInGamut(invertedLightness, hue);
  return oklabToRgb(invertedLightness, invertedChroma * Math.cos(hue), invertedChroma * Math.sin(hue));
}

function hslToRgbFloat(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = l - c / 2;
  let r = 0, g = 0, b = 0;
  if (h < 60) { r = c; g = x; }
  else if (h < 120) { r = x; g = c; }
  else if (h < 180) { g = c; b = x; }
  else if (h < 240) { g = x; b = c; }
  else if (h < 300) { r = x; b = c; }
  else { r = c; b = x; }
  return {
    r: (r + m) * 255,
    g: (g + m) * 255,
    b: (b + m) * 255,
  };
}

function hslToRgb(h, s, l) {
  const { r, g, b } = hslToRgbFloat(h, s, l);
  return {
    r: Math.round(Math.max(0, Math.min(255, r))),
    g: Math.round(Math.max(0, Math.min(255, g))),
    b: Math.round(Math.max(0, Math.min(255, b))),
  };
}

function rgbToHsl(r, g, b) {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0, s = 0, l = (max + min) / 2;
  const d = max - min;
  if (d !== 0) {
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = 60 * (((g - b) / d) % 6); break;
      case g: h = 60 * ((b - r) / d + 2); break;
      case b: h = 60 * ((r - g) / d + 4); break;
    }
  }
  return { h: h < 0 ? h + 360 : h, s, l };
}

function parseHsl(hslStr) {
  const m = hslStr.match(/hsla?\(\s*([\d.]+)\s*,\s*([\d.]+)%\s*,\s*([\d.]+)%\s*(?:,\s*([\d.]+))?\s*\)/i);
  if (!m) return null;
  const h = parseFloat(m[1]);
  const s = parseFloat(m[2]) / 100;
  const l = parseFloat(m[3]) / 100;
  const a = m[4] ? parseFloat(m[4]) : 1;
  return { ...hslToRgb(h, s, l), a, original: hslStr };
}

function parseRgb(rgbStr) {
  const m = rgbStr.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+))?\s*\)/i);
  if (!m) return null;
  return { r: parseFloat(m[1]), g: parseFloat(m[2]), b: parseFloat(m[3]), a: m[4] ? parseFloat(m[4]) : 1 };
}

function parseHex(hexStr) {
  const m = hexStr.match(/^#?([a-f\d]{3}|[a-f\d]{6}|[a-f\d]{8})$/i);
  if (!m) return null;
  let hex = m[1];
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  if (hex.length === 6) hex += 'ff';
  const r = parseInt(hex.slice(0, 2), 16);
  const g = parseInt(hex.slice(2, 4), 16);
  const b = parseInt(hex.slice(4, 6), 16);
  const a = parseInt(hex.slice(6, 8), 16) / 255;
  return { r, g, b, a };
}

const NAMED_COLORS = {
  transparent: { r: 0, g: 0, b: 0, a: 0 },
  black: { r: 0, g: 0, b: 0, a: 1 },
  white: { r: 255, g: 255, b: 255, a: 1 },
  red: { r: 255, g: 0, b: 0, a: 1 },
  green: { r: 0, g: 128, b: 0, a: 1 },
  blue: { r: 0, g: 0, b: 255, a: 1 },
  gray: { r: 128, g: 128, b: 128, a: 1 },
  grey: { r: 128, g: 128, b: 128, a: 1 },
};

function parseNamedColor(name) {
  return NAMED_COLORS[name.toLowerCase()] || null;
}

export function parseColor(colorStr) {
  const trimmed = colorStr.trim();
  if (trimmed.startsWith('hsl')) return parseHsl(trimmed);
  if (trimmed.startsWith('rgb')) return parseRgb(trimmed);
  if (trimmed.startsWith('#')) return parseHex(trimmed);
  return parseNamedColor(trimmed);
}

export function formatColor(parsed, originalFormat) {
  const { r, g, b, a } = parsed;
  if (originalFormat.startsWith('hsl')) {
    const { h, s, l } = rgbToHsl(r, g, b);
    const hasAlpha = originalFormat.includes('a') || a < 1;
    if (hasAlpha) return `hsla(${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%, ${a})`;
    return `hsl(${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;
  }
  if (originalFormat.startsWith('rgb')) {
    const hasAlpha = originalFormat.includes('a') || a < 1;
    if (hasAlpha) return `rgba(${r}, ${g}, ${b}, ${a})`;
    return `rgb(${r}, ${g}, ${b})`;
  }
  if (originalFormat.startsWith('#')) {
    const hex = '#' + [r, g, b].map(v => v.toString(16).padStart(2, '0')).join('');
    if (a < 1) {
      const alphaHex = Math.round(a * 255).toString(16).padStart(2, '0');
      return hex + alphaHex;
    }
    return hex;
  }
  return `rgb(${r}, ${g}, ${b})`;
}

export function invertColor(colorStr) {
  const parsed = parseColor(colorStr);
  if (!parsed) return colorStr;
  if (parsed.a === 0) return colorStr;

  const { r, g, b } = parsed;
  const inverted = invertWordLuminanceWindow(r, g, b);
  return formatColor({ ...inverted, a: parsed.a }, parsed.original || colorStr);
}

export function invertColorValue(colorStr) {
  return invertColor(colorStr);
}

const ROUND_TRIP_SEARCH_OFFSETS = [-2, -1, 0, 1, 2];

/** Like invertColor, but picks the nearby 8-bit color whose own inversion lands closest to the input, so a push followed by a pull returns the original. */
export function invertColorForRoundTrip(colorStr) {
  const parsed = parseColor(colorStr);
  if (!parsed || parsed.a === 0) return colorStr;
  const target = [parsed.r, parsed.g, parsed.b].map(Math.round);
  const start = invertWordLuminanceWindow(...target);
  let best = null;
  for (const dr of ROUND_TRIP_SEARCH_OFFSETS) {
    for (const dg of ROUND_TRIP_SEARCH_OFFSETS) {
      for (const db of ROUND_TRIP_SEARCH_OFFSETS) {
        const candidate = [start.r + dr, start.g + dg, start.b + db];
        if (candidate.some((channel) => channel < 0 || channel > 255)) continue;
        const restored = invertWordLuminanceWindow(...candidate);
        const error = Math.abs(restored.r - target[0]) + Math.abs(restored.g - target[1]) + Math.abs(restored.b - target[2]);
        const offset = Math.abs(dr) + Math.abs(dg) + Math.abs(db);
        if (!best || error < best.error || (error === best.error && offset < best.offset)) {
          best = { candidate, error, offset };
        }
      }
    }
  }
  const [r, g, b] = best.candidate;
  return formatColor({ r, g, b, a: parsed.a }, colorStr);
}

export function invertStyleDeclaration(styleStr, invertFn = invertColor) {
  if (!styleStr) return styleStr;

  return styleStr.replace(
    /(--[\w-]+\s*:\s*)([^;]+)(;?)/g,
    (match, prop, value, semi) => {
      const trimmed = value.trim();
      const inverted = invertFn(trimmed);
      return prop + inverted + semi;
    }
  ).replace(
    /(color|background|background-color|border|border-color|outline|outline-color|text-decoration-color|fill|stroke|stop-color|flood-color|lighting-color)\s*:\s*([^;]+)(;?)/gi,
    (match, prop, value, semi) => {
      const trimmed = value.trim();
      if (/^(inherit|initial|unset|revert|currentColor)$/i.test(trimmed)) return match;
      const inverted = invertFn(trimmed);
      return `${prop}: ${inverted}${semi}`;
    }
  ).replace(
    /(box-shadow|text-shadow|filter)\s*:\s*([^;]+)(;?)/gi,
    (match, prop, value, semi) => {
      const inverted = value.replace(
        /(rgb|hsl)a?\([^)]+\)|#[a-f\d]{3,8}/gi,
        (colorMatch) => invertFn(colorMatch)
      );
      return `${prop}: ${inverted}${semi}`;
    }
  ).replace(
    /(linear-gradient|radial-gradient|conic-gradient)\([^)]+\)/gi,
    (match) => {
      return match.replace(
        /(rgb|hsl)a?\([^)]+\)|#[a-f\d]{3,8}/gi,
        (colorMatch) => invertFn(colorMatch)
      );
    }
  );
}

export function colorToHex(colorStr) {
  const parsed = parseColor(colorStr);
  if (!parsed) return colorStr;
  const { r, g, b } = parsed;
  return `#${[r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/** @returns {{ r: number, g: number, b: number } | null} */
export function getEditorSurfaceRgb() {
  if (typeof document === "undefined") return null;
  let el = document.querySelector(".editor .ProseMirror") || document.querySelector(".editor");
  while (el) {
    const parsed = parseColor(getComputedStyle(el).backgroundColor);
    if (parsed && parsed.a > 0) {
      return { r: parsed.r, g: parsed.g, b: parsed.b };
    }
    el = el.parentElement;
  }
  return null;
}

/**
 * @param {string} colorStr
 * @param {{ r: number, g: number, b: number }} surfaceRgb
 */
export function compositeColorOverBackground(colorStr, surfaceRgb) {
  const parsed = parseColor(colorStr);
  if (!parsed || !surfaceRgb) return colorStr;
  const { r, g, b, a } = parsed;
  if (a >= 1) return colorStr;
  const { r: br, g: bg, b: bb } = surfaceRgb;
  return `rgb(${Math.round(r * a + br * (1 - a))}, ${Math.round(g * a + bg * (1 - a))}, ${Math.round(b * a + bb * (1 - a))})`;
}

function blendStyleBackgrounds(styleStr, surfaceRgb) {
  return styleStr.replace(
    /(background-color|background)\s*:\s*([^;]+)(;?)/gi,
    (match, prop, value, semi) => {
      const trimmed = value.trim();
      if (/^(inherit|initial|unset|revert|currentColor)$/i.test(trimmed)) return match;
      const parsed = parseColor(trimmed);
      if (!parsed || parsed.a >= 1) return match;
      return `${prop}: ${compositeColorOverBackground(trimmed, surfaceRgb)}${semi}`;
    },
  );
}

/**
 * @param {string} html
 * @param {{ r: number, g: number, b: number } | null} [surfaceRgb]
 */
export function blendTransparentBackgroundsInHtml(html, surfaceRgb = getEditorSurfaceRgb()) {
  if (!surfaceRgb) return html;
  const doc = new DOMParser().parseFromString(html || "<p></p>", "text/html");
  for (const el of doc.querySelectorAll("[style]")) {
    const style = el.getAttribute("style");
    if (style) {
      el.setAttribute("style", blendStyleBackgrounds(style, surfaceRgb));
    }
  }
  return doc.body.innerHTML;
}

export function normalizeHtmlColorsToHex(html) {
  const doc = new DOMParser().parseFromString(html || "<p></p>", "text/html");
  for (const el of doc.querySelectorAll("[style]")) {
    const style = el.getAttribute("style");
    if (style) {
      el.setAttribute("style", invertStyleDeclaration(style, colorToHex));
    }
  }
  return doc.body.innerHTML;
}

export function normalizeBackgroundForDocx(html) {
  const doc = new DOMParser().parseFromString(html || "<p></p>", "text/html");
  for (const el of doc.querySelectorAll("[style]")) {
    const style = el.getAttribute("style");
    if (!style || !/(^|;)\s*background\s*:/i.test(style)) continue;
    if (/(^|;)\s*background-color\s*:/i.test(style)) continue;
    el.setAttribute(
      "style",
      style.replace(/(^|;)\s*background\s*:/gi, "$1background-color:"),
    );
  }
  return doc.body.innerHTML;
}

export function invertHtmlColors(html) {
  const doc = new DOMParser().parseFromString(html, 'text/html');

  for (const mark of doc.querySelectorAll('mark')) {
    const style = mark.getAttribute('style') || '';
    if (!/color\s*:/i.test(style) || /background-color\s*:/i.test(style)) {
      if (!/(^|;)\s*color\s*:/i.test(style)) {
        mark.setAttribute('style', `color: inherit; ${style}`.trim());
      }
    }
  }

  for (const el of doc.querySelectorAll('*')) {
    const style = el.getAttribute('style');
    if (style) {
      el.setAttribute('style', invertStyleDeclaration(style, invertColorValue));
    }
  }

  return doc.documentElement.outerHTML;
}

export function invertHtmlColorsImport(html, invertFn = invertColor) {
  return invertHtmlColors(html, invertFn);
}