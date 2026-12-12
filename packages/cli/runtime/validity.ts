// Constraint validation for text and number fields: the checks HTML's form validation makes on a
// field's value (a type mismatch, the `pattern` attribute, the step a number field keeps and the
// `minlength`/`maxlength` bounds), and the English messages Chrome reports for them. The helpers
// take the field's value and attributes as plain strings, so the element classes stay in dom.ts.
import { URL as NodeURL } from "node:url";

/** The characters an email address's local part may hold besides ASCII letters and digits. */
const EMAIL_LOCAL_SYMBOLS = ".!#$%&'*+/=?^_`{|}~-";

function isAsciiAlnum(c: number): boolean {
  return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
}

/** Whether one domain label is a valid one as HTML's email grammar has it: ASCII letters, digits
 *  and inner hyphens, 1 to 63 long. Any other code unit, a non-ASCII letter or an invisible one
 *  like U+200D ZERO WIDTH JOINER, makes the label invalid, as it does in a browser's field. */
function isDomainLabel(label: string): boolean {
  if (label.length === 0 || label.length > 63) return false;
  for (let i = 0; i < label.length; i++) {
    const c = label.charCodeAt(i);
    if (isAsciiAlnum(c)) continue;
    if (c === 0x2d && i !== 0 && i !== label.length - 1) continue;
    return false;
  }
  return true;
}

/** Whether text is a valid email address as HTML defines one: a local part of letters, digits
 *  and `.!#$%&'*+/=?^_\`{|}~-`, an "@", and a domain of dot-separated labels. */
export function isValidEmailAddress(text: string): boolean {
  const at = text.indexOf("@");
  if (at <= 0 || at !== text.lastIndexOf("@")) return false;
  for (let i = 0; i < at; i++) {
    const c = text.charCodeAt(i);
    if (!isAsciiAlnum(c) && EMAIL_LOCAL_SYMBOLS.indexOf(text[i]) < 0) return false;
  }
  const domain = text.slice(at + 1);
  if (domain.length === 0) return false;
  for (const label of domain.split(".")) if (!isDomainLabel(label)) return false;
  return true;
}

/** Whether an email field's value fails its type: one address, or with `multiple` a
 *  comma-separated list of them (an empty item in the list is a mismatch). */
export function emailTypeMismatch(value: string, multiple: boolean): boolean {
  if (value === "") return false;
  if (!multiple) return !isValidEmailAddress(value);
  for (const a of value.split(",")) if (!isValidEmailAddress(a.trim())) return true;
  return false;
}

/** Whether text is a valid absolute URL: one the URL parser takes with no base. */
export function isValidAbsoluteUrl(text: string): boolean {
  try {
    new NodeURL(text);
    return true;
  } catch {
    return false;
  }
}

/** Whether a url field's value fails its type. */
export function urlTypeMismatch(value: string): boolean {
  return value !== "" && !isValidAbsoluteUrl(value);
}

/** The message Chrome gives an email field whose value isn't an address. */
export function emailTypeMismatchMessage(value: string, multiple: boolean): string {
  const items = multiple ? value.split(",") : [value];
  for (const raw of items) {
    const a = raw.trim();
    if (isValidEmailAddress(a)) continue;
    const at = a.indexOf("@");
    if (at < 0) return `Please include an '@' in the email address. '${a}' is missing an '@'.`;
    if (at === 0) return `Please enter a part followed by '@'. '${a}' is incomplete.`;
    if (at === a.length - 1) return `Please enter a part following '@'. '${a}' is incomplete.`;
    return "Please enter an email address.";
  }
  return "Please enter an email address.";
}

/** The input types the `pattern`, `minlength` and `maxlength` attributes apply to. */
export function isTextLikeType(type: string): boolean {
  return type === "text" || type === "search" || type === "url" || type === "tel" ||
    type === "email" || type === "password";
}

/** The compiled patterns, by attribute text; null for a pattern that doesn't compile. */
const patternCache = new Map<string, RegExp | null>();

/** A pattern attribute compiled as HTML compiles it: anchored at both ends, with the `v` flag.
 *  A pattern that isn't a valid regular expression is null, and the field ignores it. */
export function compilePattern(pattern: string): RegExp | null {
  const cached = patternCache.get(pattern);
  if (cached !== undefined) return cached;
  let re: RegExp | null = null;
  try {
    // The pattern alone must compile, so one like "a)(b" can't close the group around it.
    new RegExp(pattern, "v");
    re = new RegExp("^(?:" + pattern + ")$", "v");
  } catch {
    re = null;
  }
  patternCache.set(pattern, re);
  return re;
}

/** Whether a value fails a pattern attribute: an empty value and an invalid pattern never do,
 *  and with `multiple` (an email field) every address must match. */
export function patternMismatch(value: string, pattern: string | null, multiple: boolean): boolean {
  if (pattern === null || value === "") return false;
  const re = compilePattern(pattern);
  if (re === null) return false;
  if (!multiple) return !re.test(value);
  for (const a of value.split(",")) if (!re.test(a.trim())) return true;
  return false;
}

/** The value's length in UTF-16 code units, as maxlength and minlength count it. */
export function codeUnitLength(value: string): number {
  return value.length;
}

/** Whether a value a user edited is longer than maxlength (-1 for none). */
export function tooLong(value: string, maxLength: number, userEdited: boolean): boolean {
  return userEdited && maxLength >= 0 && codeUnitLength(value) > maxLength;
}

/** Whether a non-empty value a user edited is shorter than minlength (-1 for none). */
export function tooShort(value: string, minLength: number, userEdited: boolean): boolean {
  const n = codeUnitLength(value);
  return userEdited && minLength >= 0 && n > 0 && n < minLength;
}

/** How much of `inserted` fits in a field holding `current`, with `replaced` code units of it
 *  being replaced, when maxlength caps its length: a user's typing stops at the cap. */
export function clipToMaxLength(inserted: string, currentLength: number, replaced: number, maxLength: number): string {
  if (maxLength < 0) return inserted;
  const room = maxLength - (currentLength - replaced);
  if (room >= inserted.length) return inserted;
  if (room <= 0) return "";
  let end = room;
  // Don't split a surrogate pair.
  const c = inserted.charCodeAt(end - 1);
  if (c >= 0xd800 && c <= 0xdbff) end--;
  return inserted.slice(0, end);
}

export function tooLongMessage(maxLength: number, length: number): string {
  return `Please shorten this text to ${maxLength} characters or less (you are currently using ${length} characters).`;
}

export function tooShortMessage(minLength: number, length: number): string {
  return `Please lengthen this text to ${minLength} characters or more (you are currently using ${length} character${length === 1 ? "" : "s"}).`;
}

/**
 * A string parsed as HTML's valid floating-point number: optional "-", digits with an optional
 * fraction, and an optional exponent. NaN for anything else.
 */
export function parseHtmlFloat(text: string): number {
  const s = text;
  let i = 0;
  if (i < s.length && s[i] === "-") i++;
  let digits = 0;
  while (i < s.length && s[i] >= "0" && s[i] <= "9") { i++; digits++; }
  if (i < s.length && s[i] === ".") {
    i++;
    let fraction = 0;
    while (i < s.length && s[i] >= "0" && s[i] <= "9") { i++; fraction++; }
    if (fraction === 0) return NaN;
    digits += fraction;
  }
  if (digits === 0) return NaN;
  if (i < s.length && (s[i] === "e" || s[i] === "E")) {
    i++;
    if (i < s.length && (s[i] === "+" || s[i] === "-")) i++;
    let exponent = 0;
    while (i < s.length && s[i] >= "0" && s[i] <= "9") { i++; exponent++; }
    if (exponent === 0) return NaN;
  }
  if (i !== s.length) return NaN;
  const n = Number(s);
  return isFinite(n) ? n : NaN;
}

/** A number field's step: the attribute's positive number, 1 when it is missing or not one, and
 *  NaN for `any`, which allows every value. */
export function numberStep(attr: string | null): number {
  if (attr === null) return 1;
  if (attr.trim().toLowerCase() === "any") return NaN;
  const n = parseHtmlFloat(attr);
  return isNaN(n) || n <= 0 ? 1 : n;
}

/** Where a number field's steps count from: `min`, else the `value` attribute, else 0. */
export function numberStepBase(min: string | null, defaultValue: string | null): number {
  if (min !== null) {
    const n = parseHtmlFloat(min);
    if (!isNaN(n)) return n;
  }
  if (defaultValue !== null) {
    const n = parseHtmlFloat(defaultValue);
    if (!isNaN(n)) return n;
  }
  return 0;
}

/** The part of a step Chrome forgives as binary drift: the error a single-precision float can't
 *  represent, as a fraction of the step. */
const STEP_ACCEPTABLE = 1 / Math.pow(2, 24);

/** Whether a value lies off the field's steps, with the tolerance Chrome allows: the error a
 *  single-precision float can't represent is forgiven. */
export function stepMismatch(value: number, base: number, step: number): boolean {
  if (isNaN(step) || !isFinite(value)) return false;
  const distance = Math.abs(value - base);
  // Past 2^53 steps the remainder means nothing, so such a value is taken as on a step.
  if (distance / Math.pow(2, 53) > step) return false;
  // The remainder is read in decimal, with the step and the distance scaled by a power of ten
  // until the step is a whole number: rounding the quotient to a whole number first puts a value
  // many steps from the base back onto a step, because the step times a quotient that large
  // rounds to the value itself (17 against steps of 3e-15, where 17 is 5666666666666666.67
  // steps, not a whole number of them).
  let wholeStep = step;
  let scale = 1;
  while (Math.abs(wholeStep - Math.round(wholeStep)) > Math.abs(wholeStep) * 1e-12 && scale < 1e21) {
    wholeStep *= 10;
    scale *= 10;
  }
  wholeStep = Math.round(wholeStep);
  const scaledDistance = distance * scale;
  if (!(wholeStep >= 1) || !isFinite(scaledDistance)) {
    // A step no power of ten makes whole, or a distance that overflows the scale: the product of
    // the rounded quotient is all the precision there is.
    const remainder = Math.abs(distance - step * Math.round(distance / step));
    const acceptable = step * STEP_ACCEPTABLE;
    return acceptable < remainder && remainder < step - acceptable;
  }
  // How much of a step is left over, as a fraction of one.
  const fraction = (scaledDistance % wholeStep) / wholeStep;
  return STEP_ACCEPTABLE < fraction && fraction < 1 - STEP_ACCEPTABLE;
}

/** A number as Chrome writes it in a message: no float noise from the step arithmetic. */
function stepNumberText(n: number): string {
  const rounded = Number(n.toPrecision(15));
  return String(rounded === 0 ? 0 : rounded);
}

/** The message Chrome gives a value off its field's steps: the nearest valid values around it,
 *  or the one nearest value when the other falls past `max`. */
export function stepMismatchMessage(value: number, base: number, step: number, max: number): string {
  const lower = base + Math.floor((value - base) / step) * step;
  const upper = lower + step;
  if (!isNaN(max) && upper > max) {
    return `Please enter a valid value. The nearest valid value is ${stepNumberText(lower)}.`;
  }
  return `Please enter a valid value. The two nearest valid values are ${stepNumberText(lower)} and ${stepNumberText(upper)}.`;
}
