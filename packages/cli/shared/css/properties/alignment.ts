// CSS Box Alignment values, shared by flex and grid: the position and distribution keywords, the
// `safe`/`unsafe` overflow position that may front a position keyword, and the baseline positions.

import * as P from "../../props.ts";
import { splitValue } from "../fonts.ts";
import type { Decl } from "../types.ts";

/**
 * A box's own alignment keywords (CSS Align 4, <self-position>). native lays pages out left to
 * right, so self-start and left sit on the start edge, self-end and right on the end edge; the
 * ids stay apart so the computed value keeps the keyword the author wrote.
 */
export const SELF_POSITION: Record<string, number> = {
  start: P.A_START, "flex-start": P.A_FLEX_START, "self-start": P.A_SELF_START, left: P.A_LEFT,
  center: P.A_CENTER,
  end: P.A_END, "flex-end": P.A_FLEX_END, "self-end": P.A_SELF_END, right: P.A_RIGHT,
};

/** The positions a track set packs to (CSS Align 5, <content-position>). */
export const CONTENT_POSITION: Record<string, number> = {
  start: P.J_START, "flex-start": P.J_FLEX_START, center: P.J_CENTER, end: P.J_END, "flex-end": P.J_FLEX_END,
};

/** The distributions that spread a track set out (CSS Align 5, <content-distribution>). */
export const CONTENT_DISTRIBUTION: Record<string, number> = {
  "space-between": P.J_SPACE_BETWEEN, "space-around": P.J_SPACE_AROUND, "space-evenly": P.J_SPACE_EVENLY,
};

/** The baseline positions align-content and justify-content take. */
export const CONTENT_BASELINE: Record<string, number> = {
  baseline: P.J_BASELINE, "first baseline": P.J_BASELINE, "last baseline": P.J_LAST_BASELINE,
};

/** The baseline positions: `baseline` and `first baseline` are one value, `last baseline` the
 *  other. `baseline` computes to `baseline`, so the two spellings of the first one share an id. */
export const BASELINE_POSITION: Record<string, number> = {
  baseline: P.A_BASELINE, "first baseline": P.A_BASELINE, "last baseline": P.A_LAST_BASELINE,
};

/** The keywords `align-items` takes; `self` adds `auto`. */
export const ITEMS_WORDS: Record<string, number> = {
  normal: P.A_NORMAL, stretch: P.A_STRETCH, ...SELF_POSITION, ...BASELINE_POSITION,
};

export const SELF_WORDS: Record<string, number> = { ...ITEMS_WORDS, auto: P.A_AUTO };

// What a property rejects even though the keyword exists in the family: `auto` is a self value
// only, and the physical edges belong to the inline axis alone. A browser drops such a
// declaration, which is what an invalid value gets.
export const NO_INVALID: readonly string[] = [];
export const NO_AUTO: readonly string[] = ["auto"];
export const ITEMS_INVALID: readonly string[] = ["auto", "left", "right"];
export const SELF_INVALID: readonly string[] = ["left", "right"];
export const CONTENT_INVALID: readonly string[] = ["auto", "left", "right"];

/**
 * One alignment value. An overflow position may front a position keyword (`safe center`), and it
 * is stored in the value's unit so the computed value keeps it. A value mixing one with anything
 * else is invalid CSS, which a browser drops.
 */
export function alignValue(prop: string, value: string, words: Record<string, number>,
  positions: Record<string, number>, invalid: readonly string[], p: number, out: Decl[], allowLegacy: boolean = false): string | null {
  const invalidValue = `invalid value '${value}' for '${prop}'`;
  const parts = value.trim().split(/\s+/);
  let u = P.U_NONE;
  let at = 0;
  let legacy = false;
  // justify-items also takes the webkit `legacy` keyword (CSS Align 3), before or after the
  // position it carries (`legacy left`, `left legacy`). It is kept in the value's unit so the
  // computed value reports the keyword; `legacy` alone behaves as `normal`, which is the position
  // it records.
  if (allowLegacy && parts[0] === "legacy") {
    legacy = true;
    u = P.U_LEGACY;
    at = 1;
    if (parts.length === 1) {
      out.push({ p, v: P.A_NORMAL, u: P.U_LEGACY });
      return null;
    }
  }
  if (parts[at] === "safe" && u === P.U_NONE) {
    u = P.U_SAFE;
    at++;
  } else if (parts[at] === "unsafe" && u === P.U_NONE) {
    u = P.U_UNSAFE;
    at++;
  }
  // What is left is one keyword, or the two words of a `first baseline` / `last baseline`.
  let rest = parts.slice(at);
  // A trailing `legacy` is the same keyword written after the position it belongs to.
  if (allowLegacy && !legacy && u === P.U_NONE && rest.length === 2 && rest[1] === "legacy") {
    legacy = true;
    u = P.U_LEGACY;
    rest = [rest[0]];
  }
  if (rest.length === 0 || rest.length > 2) return invalidValue;
  if (rest.length === 2 && !(rest[1] === "baseline" && (rest[0] === "first" || rest[0] === "last"))) {
    return invalidValue;
  }
  const word = rest.join(" ");
  // A keyword the property doesn't take is invalid, not a feature native lacks, so it is dropped
  // the way a browser drops it — including an overflow position with no position after it, and a
  // keyword that belongs to a neighbouring property in the family.
  if (word === "safe" || word === "unsafe" || word === "legacy" || invalid.includes(word)) {
    return invalidValue;
  }
  // The baseline positions are two words. The hyphenated spelling some style sheets carry is
  // invalid CSS, not a feature this build lacks, so the declaration is dropped as a browser
  // drops it.
  if (word === "first-baseline" || word === "last-baseline") {
    return invalidValue;
  }
  // `legacy` carries only the physical edges it is written beside (CSS Align 3, `legacy &&
  // [left | right | center]`), so `legacy start` and `legacy flex-start` are invalid.
  if (legacy && word !== "left" && word !== "right" && word !== "center") return invalidValue;
  const v = words[word];
  if (v === undefined) return `unsupported value '${value}' for '${prop}'`;
  if (u !== P.U_NONE && positions[word] === undefined) return invalidValue;
  out.push({ p, v, u });
  return null;
}

/**
 * The one or two values a `place-*` shorthand writes — the block-axis one, then the inline-axis
 * one, which defaults to the first. A single value may carry an overflow position (`safe center`),
 * and so may the first of two (`safe center end`).
 */
export function placeValues(text: string): [string, string] | null {
  const parts = splitValue(text.trim());
  const one = valueAt(parts, 0, false);
  if (one === null) return null;
  if (one.at === parts.length) return [one.value, one.value];
  const two = valueAt(parts, one.at, true);
  if (two === null || two.at !== parts.length) return null;
  return [one.value, two.value];
}

/** The positions justify-items' `legacy` may carry (CSS Align 3, `legacy && [left | right |
 *  center]`). */
const LEGACY_POSITIONS: readonly string[] = ["left", "right", "center"];

function isLegacyPosition(word: string | undefined): boolean {
  return word !== undefined && LEGACY_POSITIONS.indexOf(word) >= 0;
}

/**
 * One alignment value of a `place-*` shorthand: an optional overflow position, then a position
 * keyword — where `first baseline` and `last baseline` make a value of two words. Only the
 * inline-axis value may carry `legacy`, where it groups with the position beside it (`legacy
 * left`, `left legacy`).
 */
function valueAt(parts: string[], at: number, inline: boolean): { value: string; at: number } | null {
  let value = "";
  if (parts[at] === "safe" || parts[at] === "unsafe") {
    value = parts[at] + " ";
    at++;
  }
  if (inline) {
    if (parts[at] === "legacy" && isLegacyPosition(parts[at + 1])) {
      return { value: value + "legacy " + parts[at + 1], at: at + 2 };
    }
    if (isLegacyPosition(parts[at]) && parts[at + 1] === "legacy") {
      return { value: value + parts[at] + " legacy", at: at + 2 };
    }
  }
  if ((parts[at] === "first" || parts[at] === "last") && parts[at + 1] === "baseline") {
    return { value: value + parts[at] + " baseline", at: at + 2 };
  }
  if (parts[at] === undefined) return null;
  return { value: value + parts[at], at: at + 1 };
}
