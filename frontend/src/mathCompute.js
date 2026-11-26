import { ComputeEngine } from "@cortex-js/compute-engine";
import { asciiMathToLatex } from "./mathRender.js";

const MAX_CALC_TIME_MS = 250;
const computeEngine = new ComputeEngine();
computeEngine.timeLimit = MAX_CALC_TIME_MS;
console.info(`Math auto-calc time limit: ${MAX_CALC_TIME_MS}ms`);
const MAX_DOUBLE_EXPONENT = 308;
const MAX_CALC_DECIMAL_PLACES = 6;
const MIN_FIXED_ABSOLUTE_VALUE = 10 ** -MAX_CALC_DECIMAL_PLACES;
const MAX_FIXED_ABSOLUTE_VALUE = 1e21;

function exceedsDoubleRange(numericValue) {
  const exponent = Number(/e([+-]\d+)$/u.exec(String(numericValue))?.[1]);
  return Math.abs(exponent) > MAX_DOUBLE_EXPONENT;
}

function formatCalculationResult(numericValue) {
  if (exceedsDoubleRange(numericValue)) {
    console.warn(`Math auto-calc result out of range: ${String(numericValue).slice(0, 40)}`);
    return null;
  }
  const value = Number(numericValue);
  if (!Number.isFinite(value)) return null;

  const absoluteValue = Math.abs(value);
  if (absoluteValue > 0 && (
    absoluteValue < MIN_FIXED_ABSOLUTE_VALUE
    || absoluteValue >= MAX_FIXED_ABSOLUTE_VALUE
  )) {
    const [coefficient, exponent] = value.toExponential(MAX_CALC_DECIMAL_PLACES).split("e");
    const trimmedCoefficient = coefficient.replace(/\.?0+$/, "");
    return `${trimmedCoefficient}*10^${Number(exponent)}`;
  }

  return String(Number(value.toFixed(MAX_CALC_DECIMAL_PLACES)));
}

export function isMathLiveEqualsInput(event) {
  return event?.inputType === "insertText" && event.data === "=";
}

const RELATION_OPERATORS = ["<=", ">=", "!=", "-=", "~=", ":=", "="];
const ARROW_OPERATORS = ["<=>", "=>"];
const OPENING_BRACKETS = "([{";
const CLOSING_BRACKETS = ")]}";

/** Split at top-level relations (=, <=, ...). Arrows and bracketed relations stay inside a segment. */
export function splitTopLevelRelations(source) {
  const segments = [];
  let segmentStart = 0;
  let depth = 0;
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (OPENING_BRACKETS.includes(character)) depth += 1;
    else if (CLOSING_BRACKETS.includes(character)) depth = Math.max(0, depth - 1);
    else if (depth === 0) {
      const rest = source.slice(index);
      const arrow = ARROW_OPERATORS.find((operator) => rest.startsWith(operator));
      if (arrow) {
        index += arrow.length;
        continue;
      }
      const relation = RELATION_OPERATORS.find((operator) => rest.startsWith(operator));
      if (relation) {
        segments.push(source.slice(segmentStart, index));
        index += relation.length;
        segmentStart = index;
        continue;
      }
    }
    index += 1;
  }
  segments.push(source.slice(segmentStart));
  return segments;
}

function collectVariables(json, variables = new Set(), bound = new Set()) {
  if (typeof json === "string") {
    if (/^\p{Ll}/u.test(json)) variables.add(json);
    return { variables, bound };
  }
  if (!Array.isArray(json)) return { variables, bound };
  const [head, ...args] = json;
  if (head === "Limits" && typeof args[0] === "string") bound.add(args[0]);
  if (head === "Limit" && Array.isArray(args[0]) && args[0][0] === "Function") {
    args[0].slice(2).forEach((name) => typeof name === "string" && bound.add(name));
  }
  args.forEach((arg) => collectVariables(arg, variables, bound));
  return { variables, bound };
}

/** Variables in the parsed JSON, minus integral/sum/limit variables. Independent of engine state. */
function unboundVariables(parsed) {
  const { variables, bound } = collectVariables(parsed.json);
  return [...variables].filter((name) => !bound.has(name));
}

/** Return the numeric result for a formula ending in "=", or null. */
export function calculateTrailingEquals(asciiMath) {
  const source = String(asciiMath || "").trim();
  if (!source.endsWith("=")) return null;

  const segments = splitTopLevelRelations(source.slice(0, -1));
  const expressionSource = segments.at(-1).trim();
  if (!expressionSource) return null;

  const startTime = performance.now();
  try {
    const parsed = computeEngine.parse(asciiMathToLatex(expressionSource));
    const unbound = unboundVariables(parsed);
    if (unbound.length > 0) {
      console.info(`Math auto-calc skipped free variables [${unbound}] in "${expressionSource.slice(0, 60)}"`);
      return null;
    }
    if (segments.length > 1) {
      console.info(`Math auto-calc evaluating last of ${segments.length} segments "${expressionSource.slice(0, 60)}"`);
    }
    const result = parsed.evaluate().N();
    if (!result.isNumberLiteral || result.isNaN || result.isInfinity) return null;

    const numericValue = result.numericValue;
    if (numericValue == null) return null;
    const formattedValue = formatCalculationResult(numericValue);
    if (formattedValue == null) return null;
    if (segments.length > 1 && formattedValue === expressionSource.replace(/\s+/gu, "")) {
      console.info(`Math auto-calc skipped repeated value "${formattedValue}"`);
      return null;
    }
    return formattedValue;
  } catch (error) {
    console.warn(
      `Math auto-calc abandoned "${expressionSource}" after ${Math.round(performance.now() - startTime)}ms:`,
      error?.message ?? error,
    );
    return null;
  }
}
