// The longhand properties a declaration sets. A var() value that turns out to be invalid at
// computed-value time leaves every longhand of its property unset, so the runtime needs to know
// which ones a shorthand covers.

import * as P from "../props.ts";

const SIDE_WIDTH = [P.P_BORDER_TOP_WIDTH, P.P_BORDER_RIGHT_WIDTH, P.P_BORDER_BOTTOM_WIDTH, P.P_BORDER_LEFT_WIDTH];
const SIDE_STYLE = [P.P_BORDER_TOP_STYLE, P.P_BORDER_RIGHT_STYLE, P.P_BORDER_BOTTOM_STYLE, P.P_BORDER_LEFT_STYLE];
const SIDE_COLOR = [P.P_BORDER_TOP_COLOR, P.P_BORDER_RIGHT_COLOR, P.P_BORDER_BOTTOM_COLOR, P.P_BORDER_LEFT_COLOR];
const CORNERS = [P.P_BORDER_TOP_LEFT_RADIUS, P.P_BORDER_TOP_RIGHT_RADIUS, P.P_BORDER_BOTTOM_RIGHT_RADIUS, P.P_BORDER_BOTTOM_LEFT_RADIUS];
const CORNERS_Y = [P.P_BORDER_TOP_LEFT_RADIUS_Y, P.P_BORDER_TOP_RIGHT_RADIUS_Y, P.P_BORDER_BOTTOM_RIGHT_RADIUS_Y, P.P_BORDER_BOTTOM_LEFT_RADIUS_Y];
/** A corner radius's two axes, under the one property name CSS gives the corner. */
const CORNER_AXES: number[][] = [
  [CORNERS[0], CORNERS_Y[0]], [CORNERS[1], CORNERS_Y[1]], [CORNERS[2], CORNERS_Y[2]], [CORNERS[3], CORNERS_Y[3]],
  [P.P_BORDER_START_START_RADIUS, P.P_BORDER_START_START_RADIUS_Y],
  [P.P_BORDER_START_END_RADIUS, P.P_BORDER_START_END_RADIUS_Y],
  [P.P_BORDER_END_START_RADIUS, P.P_BORDER_END_START_RADIUS_Y],
  [P.P_BORDER_END_END_RADIUS, P.P_BORDER_END_END_RADIUS_Y],
];
const CORNER_AXIS_NAMES = [
  "border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius",
  "border-start-start-radius", "border-start-end-radius", "border-end-start-radius", "border-end-end-radius",
];
const SIDES = ["top", "right", "bottom", "left"];

/**
 * The two axis ids a corner name sets — the horizontal radius, and the vertical one that has no
 * property name of its own — or null for a name that isn't a corner. Only these pairs share one
 * declaration's text; every other multi-longhand name is a shorthand whose value is its own.
 */
export function cornerAxisIds(prop: string): number[] | null {
  const corner = CORNER_AXIS_NAMES.indexOf(prop);
  return corner >= 0 ? CORNER_AXES[corner].slice() : null;
}

/** Every id a `border` shorthand sets: width, style and color on each of the four sides. */
function allBorderSides(): number[] {
  const out: number[] = [];
  for (let k = 0; k < 4; k++) out.push(SIDE_WIDTH[k], SIDE_STYLE[k], SIDE_COLOR[k]);
  return out;
}

/**
 * The property ids `prop` sets: one for a longhand, every longhand of a shorthand, or null for a
 * property this build doesn't handle.
 */
// A logical border side's width, style and colour ids, block-start and block-end (or inline-
// start and inline-end) in CSS's side order.
const BORDER_BLOCK_SIDES = [
  [P.P_BORDER_BLOCK_START_WIDTH, P.P_BORDER_BLOCK_START_STYLE, P.P_BORDER_BLOCK_START_COLOR],
  [P.P_BORDER_BLOCK_END_WIDTH, P.P_BORDER_BLOCK_END_STYLE, P.P_BORDER_BLOCK_END_COLOR],
];
const BORDER_INLINE_SIDES = [
  [P.P_BORDER_INLINE_START_WIDTH, P.P_BORDER_INLINE_START_STYLE, P.P_BORDER_INLINE_START_COLOR],
  [P.P_BORDER_INLINE_END_WIDTH, P.P_BORDER_INLINE_END_STYLE, P.P_BORDER_INLINE_END_COLOR],
];

export function longhandIds(prop: string): number[] | null {
  // The old webkit spellings set the same longhands as the standard names.
  if (P.WEBKIT_ALIASES.has(prop)) return longhandIds(prop.slice("-webkit-".length));
  // A name that stands for two ids isn't found by propertyId(), which stops at the first.
  if (prop === "border-spacing") return [P.P_BORDER_SPACING_H, P.P_BORDER_SPACING_V];
  if (prop === "aspect-ratio") return [P.P_ASPECT_RATIO, P.P_ASPECT_RATIO_AUTO];
  // font-synthesis has an id of its own (the bits its kinds pack into), so it answers before the
  // plain id lookup: it sets the three kind longhands, and the bits form beside them.
  if (prop === "font-synthesis") {
    return [P.P_FONT_SYNTHESIS_WEIGHT, P.P_FONT_SYNTHESIS_STYLE, P.P_FONT_SYNTHESIS_SMALL_CAPS];
  }
  // Spellings the value compiler accepts that don't name an id of their own.
  if (prop === "word-wrap") return [P.P_OVERFLOW_WRAP];
  // A corner radius is a shorthand of two axes: the horizontal radius and the vertical one,
  // which has no property name of its own. Both answer for the one corner name.
  const corner = CORNER_AXIS_NAMES.indexOf(prop);
  if (corner >= 0) return CORNER_AXES[corner].slice();
  const one = P.propertyId(prop);
  if (one >= 0) return [one];
  if (prop === "margin") return [P.P_MARGIN_TOP, P.P_MARGIN_RIGHT, P.P_MARGIN_BOTTOM, P.P_MARGIN_LEFT];
  if (prop === "padding") return [P.P_PADDING_TOP, P.P_PADDING_RIGHT, P.P_PADDING_BOTTOM, P.P_PADDING_LEFT];
  if (prop === "gap") return [P.P_ROW_GAP, P.P_COLUMN_GAP];
  if (prop === "transition") {
    return [P.P_TRANSITION_PROPERTY, P.P_TRANSITION_DURATION, P.P_TRANSITION_TIMING_FUNCTION,
      P.P_TRANSITION_DELAY, P.P_TRANSITION_BEHAVIOR];
  }
  // A layer of `animation` writes its duration, timing, delay, iteration count, direction, fill,
  // play state and name: the order a browser serializes them in.
  if (prop === "animation") {
    return [P.P_ANIMATION_DURATION, P.P_ANIMATION_TIMING_FUNCTION, P.P_ANIMATION_DELAY,
      P.P_ANIMATION_ITERATION_COUNT, P.P_ANIMATION_DIRECTION, P.P_ANIMATION_FILL_MODE,
      P.P_ANIMATION_PLAY_STATE, P.P_ANIMATION_NAME];
  }
  if (prop === "inset") return [P.P_TOP, P.P_RIGHT, P.P_BOTTOM, P.P_LEFT];
  if (prop === "scroll-margin") return [P.P_SCROLL_MARGIN_TOP, P.P_SCROLL_MARGIN_RIGHT, P.P_SCROLL_MARGIN_BOTTOM, P.P_SCROLL_MARGIN_LEFT];
  if (prop === "scroll-padding") return [P.P_SCROLL_PADDING_TOP, P.P_SCROLL_PADDING_RIGHT, P.P_SCROLL_PADDING_BOTTOM, P.P_SCROLL_PADDING_LEFT];
  if (prop === "scroll-margin-block") return [P.P_SCROLL_MARGIN_BLOCK_START, P.P_SCROLL_MARGIN_BLOCK_END];
  if (prop === "scroll-margin-inline") return [P.P_SCROLL_MARGIN_INLINE_START, P.P_SCROLL_MARGIN_INLINE_END];
  if (prop === "scroll-padding-block") return [P.P_SCROLL_PADDING_BLOCK_START, P.P_SCROLL_PADDING_BLOCK_END];
  if (prop === "scroll-padding-inline") return [P.P_SCROLL_PADDING_INLINE_START, P.P_SCROLL_PADDING_INLINE_END];
  if (prop === "overscroll-behavior") return [P.P_OVERSCROLL_BEHAVIOR_X, P.P_OVERSCROLL_BEHAVIOR_Y];
  if (prop === "margin-block") return [P.P_MARGIN_BLOCK_START, P.P_MARGIN_BLOCK_END];
  if (prop === "margin-inline") return [P.P_MARGIN_INLINE_START, P.P_MARGIN_INLINE_END];
  if (prop === "padding-block") return [P.P_PADDING_BLOCK_START, P.P_PADDING_BLOCK_END];
  if (prop === "padding-inline") return [P.P_PADDING_INLINE_START, P.P_PADDING_INLINE_END];
  if (prop === "inset-block") return [P.P_INSET_BLOCK_START, P.P_INSET_BLOCK_END];
  if (prop === "inset-inline") return [P.P_INSET_INLINE_START, P.P_INSET_INLINE_END];
  // A logical border side keeps its own ids too: which physical side it lands on is settled by the
  // element's axes at style time (see resolveLogicalSides in runtime/style.ts).
  const logicalBorder = /^border-(inline|block)(?:-(start|end))?(?:-(width|style|color))?$/.exec(prop);
  if (logicalBorder !== null) {
    const axis = logicalBorder[1] === "block" ? BORDER_BLOCK_SIDES : BORDER_INLINE_SIDES;
    const chosen = logicalBorder[2] === "start" ? [axis[0]] : logicalBorder[2] === "end" ? [axis[1]] : axis;
    const part = logicalBorder[3];
    const out: number[] = [];
    for (const side of chosen) {
      if (part === "width") out.push(side[0]);
      else if (part === "style") out.push(side[1]);
      else if (part === "color") out.push(side[2]);
      else out.push(side[0], side[1], side[2]);
    }
    return out;
  }
  if (prop === "border-width") return SIDE_WIDTH;
  if (prop === "border-style") return SIDE_STYLE;
  if (prop === "border-color") return SIDE_COLOR;
  if (prop === "border") return allBorderSides();
  if (prop.startsWith("border-")) {
    const k = SIDES.indexOf(prop.slice(7));
    if (k >= 0) return [SIDE_WIDTH[k], SIDE_STYLE[k], SIDE_COLOR[k]];
    if (prop === "border-radius") return [...CORNERS, ...CORNERS_Y];
  }
  if (prop === "background") {
    return [P.P_BACKGROUND_COLOR, P.P_BACKGROUND_IMAGE, P.P_BACKGROUND_REPEAT, P.P_BACKGROUND_POSITION,
      P.P_BACKGROUND_SIZE, P.P_BACKGROUND_ORIGIN, P.P_BACKGROUND_CLIP, P.P_BACKGROUND_ATTACHMENT,
      P.P_BACKGROUND_POSITION_X, P.P_BACKGROUND_POSITION_Y];
  }
  if (prop === "overflow") return [P.P_OVERFLOW_X, P.P_OVERFLOW_Y];
  if (prop === "overflow-x") return [P.P_OVERFLOW_X];
  if (prop === "overflow-y") return [P.P_OVERFLOW_Y];
  if (prop === "gap" || prop === "grid-gap") return [P.P_ROW_GAP, P.P_COLUMN_GAP];
  if (prop === "place-content") return [P.P_ALIGN_CONTENT, P.P_JUSTIFY_CONTENT];
  if (prop === "place-items") return [P.P_ALIGN_ITEMS, P.P_JUSTIFY_ITEMS];
  if (prop === "place-self") return [P.P_ALIGN_SELF, P.P_JUSTIFY_SELF];
  if (prop === "grid-column") return [P.P_GRID_COLUMN_START, P.P_GRID_COLUMN_END];
  if (prop === "grid-row") return [P.P_GRID_ROW_START, P.P_GRID_ROW_END];
  if (prop === "grid-area") {
    return [P.P_GRID_ROW_START, P.P_GRID_COLUMN_START, P.P_GRID_ROW_END, P.P_GRID_COLUMN_END];
  }
  if (prop === "grid") {
    return [P.P_GRID_TEMPLATE_ROWS, P.P_GRID_TEMPLATE_COLUMNS, P.P_GRID_TEMPLATE_AREAS,
      P.P_GRID_AUTO_ROWS, P.P_GRID_AUTO_COLUMNS, P.P_GRID_AUTO_FLOW];
  }
  if (prop === "grid-template") return [P.P_GRID_TEMPLATE_ROWS, P.P_GRID_TEMPLATE_COLUMNS, P.P_GRID_TEMPLATE_AREAS];
  if (prop === "flex") return [P.P_FLEX_GROW, P.P_FLEX_SHRINK, P.P_FLEX_BASIS];
  if (prop === "flex-flow") return [P.P_FLEX_DIRECTION, P.P_FLEX_WRAP];
  if (prop === "list-style") return [P.P_LIST_STYLE_TYPE, P.P_LIST_STYLE_POSITION, P.P_LIST_STYLE_IMAGE];
  if (prop === "outline") return [P.P_OUTLINE_STYLE, P.P_OUTLINE_WIDTH, P.P_OUTLINE_COLOR];
  if (prop === "text-decoration") {
    return [P.P_TEXT_DECORATION, P.P_TEXT_DECORATION_STYLE, P.P_TEXT_DECORATION_COLOR, P.P_TEXT_DECORATION_THICKNESS];
  }
  if (prop === "text-emphasis") return [P.P_TEXT_EMPHASIS_STYLE, P.P_TEXT_EMPHASIS_COLOR];
  if (prop === "container") return [P.P_CONTAINER_NAME, P.P_CONTAINER_TYPE];
  if (prop === "text-wrap") return [P.P_TEXT_WRAP_MODE, P.P_TEXT_WRAP_STYLE];
  // `font` sets the font longhands, font-stretch among them: its parser writes the stretch (a
  // keyword in the value, or normal), so a CSS-wide keyword reaches it too.
  if (prop === "font") {
    return [P.P_FONT_SIZE, P.P_FONT_WEIGHT, P.P_LINE_HEIGHT, P.P_FONT_STYLE, P.P_FONT_FAMILY, P.P_FONT_STRETCH];
  }
  if (prop === "font-variant") {
    return [P.P_FONT_VARIANT_CAPS, P.P_FONT_VARIANT_LIGATURES, P.P_FONT_VARIANT_NUMERIC,
      P.P_FONT_VARIANT_EAST_ASIAN, P.P_FONT_VARIANT_POSITION, P.P_FONT_VARIANT_ALTERNATES];
  }
  // columns sets the width, the count, and Multicol 2's column height and wrap.
  if (prop === "columns") return [P.P_COLUMN_WIDTH, P.P_COLUMN_COUNT, P.P_COLUMN_HEIGHT, P.P_COLUMN_WRAP];
  if (prop === "column-rule") return [P.P_COLUMN_RULE_WIDTH, P.P_COLUMN_RULE_STYLE, P.P_COLUMN_RULE_COLOR];
  if (prop === "border-image") {
    return [P.P_BORDER_IMAGE_SOURCE, P.P_BORDER_IMAGE_SLICE, P.P_BORDER_IMAGE_WIDTH,
      P.P_BORDER_IMAGE_OUTSET, P.P_BORDER_IMAGE_REPEAT];
  }
  if (prop === "mask") {
    return [P.P_MASK_IMAGE, P.P_MASK_REPEAT, P.P_MASK_POSITION, P.P_MASK_SIZE, P.P_MASK_ORIGIN, P.P_MASK_CLIP];
  }
  return null;
}

/**
 * The shorthands `longhandIds` expands, by their CSS names, for a declaration that has to list
 * the property names it knows. A longhand name is no part of it: those come from the property
 * table.
 */
export const SHORTHAND_NAMES: readonly string[] = [
  "margin", "padding", "gap", "grid-gap", "inset",
  "margin-block", "margin-inline", "padding-block", "padding-inline", "inset-block", "inset-inline",
  "scroll-margin", "scroll-padding", "scroll-margin-block", "scroll-margin-inline",
  "scroll-padding-block", "scroll-padding-inline", "overscroll-behavior",
  "border", "border-width", "border-style", "border-color", "border-radius", "border-spacing",
  "border-top", "border-right", "border-bottom", "border-left",
  "border-block", "border-block-start", "border-block-end",
  "border-block-width", "border-block-style", "border-block-color",
  "border-inline", "border-inline-start", "border-inline-end",
  "border-inline-width", "border-inline-style", "border-inline-color",
  "background", "overflow", "place-content", "place-items", "place-self",
  "grid", "grid-template", "grid-column", "grid-row", "grid-area",
  "flex", "flex-flow", "list-style", "outline", "text-decoration", "text-emphasis",
  "container", "text-wrap", "font", "font-variant", "font-synthesis",
  "columns", "column-rule", "border-image", "mask",
  "transition", "animation", "aspect-ratio",
];

/** Spellings `longhandIds` accepts for one property under another name (`word-wrap`). */
const SPELLING_NAMES: readonly string[] = ["word-wrap"];

/**
 * Every CSS name a declaration answers for that the property table lists under no property of its
 * own: the shorthands it expands, the spellings it maps onto another name, and the prefixed forms
 * of properties it knows unprefixed. A declaration's view enumerates them in camelCase beside the
 * property names, so a name `in` that view is always one of its keys.
 */
export function extraPropertyNames(): string[] {
  return [...SHORTHAND_NAMES, ...SPELLING_NAMES, ...P.PROPERTY_ALIASES.keys(), ...P.WEBKIT_FLEX_ALIASES];
}

/** A key for a set of property ids, independent of the order they arrived in. */
function idsKey(ids: readonly number[]): string {
  const copy = ids.slice();
  copy.sort((a, b) => a - b);
  return copy.join(",");
}

/** The shorthands by the exact longhand set each covers, built on first use. */
let SHORTHAND_SETS: Map<string, string> | null = null;

/**
 * The shorthand whose longhands are exactly `ids`, or null when no shorthand covers that set. A
 * run of declarations spelling a CSS-wide keyword on each of a shorthand's longhands is
 * recognized by the set they add up to, not by how many declarations it took: a corner radius
 * writes one declaration per corner, so two ids arrive at a time.
 */
export function shorthandForLonghands(ids: readonly number[]): string | null {
  if (SHORTHAND_SETS === null) {
    SHORTHAND_SETS = new Map();
    for (const name of SHORTHAND_NAMES) {
      const want = longhandIds(name);
      // A name the property table gives a slot of its own (`overflow`) expands to one id, and a
      // run of that id is already the declaration as written.
      if (want === null || want.length < 2) continue;
      const key = idsKey(want);
      // `gap` and `grid-gap` cover the same pair; the first name in the list is the one a
      // browser prints.
      if (!SHORTHAND_SETS.has(key)) SHORTHAND_SETS.set(key, name);
    }
  }
  return SHORTHAND_SETS.get(idsKey(ids)) ?? null;
}
