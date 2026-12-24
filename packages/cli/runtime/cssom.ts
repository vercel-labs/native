// The inline style object (el.style and the style="" attribute) and getComputedStyle, as a
// subset of CSSStyleDeclaration. Values are parsed with the compiler's own value parser
// (shared/css/), so a script-set declaration and a style attribute compile alike.

import { document, Element, Node, ShadowRoot } from "./dom.ts";
import { parseSelector, setStrictListArguments, splitTopLevel } from "../shared/css/selectors.ts";
import { highlights } from "./highlights.ts";
import * as P from "../shared/props.ts";
import { FEATURE_FILE_INPUT } from "@native/features";
import { WC_LIST_AUTO, WC_LIST_CONTENTS, WC_LIST_SCROLL_POSITION, willChangeRows } from "../shared/css/willchange.ts";
import { BORDER_STYLES } from "../shared/css/borders.ts";
import { contentCss } from "../shared/css/content.ts";
import { compileValue, parseDeclarationBlock } from "../shared/css/declarations.ts";
import { canonicalSystemColors, hasDeferredCurrentColor, hasLightDark, hasModernColor, hasTextImage, withSystemColors } from "../shared/css/colors.ts";
import { SHORTHAND_NAMES, cornerAxisIds, extraPropertyNames, longhandIds, shorthandForLonghands } from "../shared/css/shorthands.ts";
import { clipPathText } from "../shared/css/clip-path.ts";
import { parseCounterStyle } from "../shared/css/counter-styles.ts";
import { customPropertyName, hasVar, validDeclarationValue, wideKeyword } from "../shared/css/vars.ts";
import { registerCustomProperty, registeredProperty } from "./registered.ts";
import { GENERIC_FAMILIES } from "../shared/css/types.ts";
import { familyListCss, familyNameCss, fontFamilyPart } from "../shared/css/fonts.ts";
import type { Decl, FontContext } from "../shared/css/types.ts";
import { dirty, invalidateStyle, invalidateStyleOf, noteStyleAttributeChange } from "./invalidation.ts";
import { animationTick } from "./animation.ts";
import { flushLayoutHook } from "./layout-flush-hook.ts";
import { isReplaced, len as boxLen, zeroIfNaN } from "./layout/box-model.ts";
import { containingBlock } from "./layout/positioned.ts";
import {
  computePseudoStyle, computeStyles, computeStylesDetached, featureSpec, logicalPhysicalProp,
  paletteName, registerFeatureSpec, registerPaletteName, registerVariationSpec, sideCompetes, tables,
  variationSpec,
} from "./style.ts";
import { inlineImageId } from "./images.ts";
import { backgroundAxisText, backgroundRowText, maskLonghandText, maskShorthandText, registerGradient, registerRow, rowOfElement, rowOfId } from "./background.ts";
import { borderImageLonghandText, borderImageRowOfElement, borderImageRowOfId, borderImageShorthandText, borderImageSourceText } from "./border-image.ts";
import { clipText } from "../shared/css/clip.ts";
import { positionText } from "../shared/css/position.ts";
import { dashText } from "../shared/css/dasharray.ts";
import { exprText } from "../shared/css/length-exprs.ts";
import { clipMarginRows } from "../shared/css/properties/box.ts";
import { viewport } from "./viewport.ts";
import { rowLength } from "./layout/box-model.ts";
import { registerShadow, shadowList } from "./shadows.ts";
import { areaList, lineNamesText, nameText, placementRow, registerAreaList, registerPlacement, registerTrackList, registerTrackName, trackList } from "./grid.ts";
import type { TrackSize } from "./grid.ts";
import { registerBorderImageRow } from "./border-image.ts";
import { paintUrlAt, registerPaintUrl } from "./svg-paint.ts";
import { paintUrlIndex } from "../shared/svg-paint.ts";
import { filterList, registerFilter } from "./filters.ts";
import { listCss, lengthText as sharedLengthText, originRows, transformRows } from "../shared/css/transforms.ts";
import { hasTransform, individualCss, originCss, transformCss } from "./transform.ts";
import { LAYER_TRANSFORM, willChangeBits } from "./layers.ts";
import { promoteTransformLayer } from "./compositor.ts";
import { getSheetContent, setSheetFonts } from "./sheets.ts";
import { setHintFonts } from "./hints.ts";
import { ANIMATION_LONGHANDS, TRANSITION_LONGHANDS, animRows, animValueText, itemText, valueList } from "../shared/css/anim.ts";

/** One declaration held by el.style: the property it sets, and its value and unit. */
export interface InlineDecl {
  p: number;
  v: number;
  u: number;
  important: boolean;
  /**
   * Set instead of a value for a declaration kept as text: a custom property (--x), or a value
   * that uses var(). `p` is -1 there, and the declaration is compiled when the element's style
   * is computed (see runtime/style.ts).
   */
  prop?: string;
  value?: string;
  /** On a font-family declaration: the family list as it was written, serialized (quotes and
   *  case kept), which the compiled ids — lowercased, an unknown family folded to the system
   *  font — can't spell back. */
  family?: string;
}

/**
 * Font family lookup for a value parsed at runtime: the generic families, then @font-face ones,
 * then the families the build left to the system, which the host opened by name on mount.
 */
class RuntimeFonts {
  family(name: string): number {
    const generic = GENERIC_FAMILIES[name];
    if (generic !== undefined) return generic;
    const i = tables.fontFamilies.indexOf(name);
    if (i >= 0) return P.FF_CUSTOM + i;
    const named = tables.fontInstalledFamilies.indexOf(name);
    if (named >= 0) return P.FF_CUSTOM + tables.fontFamilies.length + named;
    // A family this page never named: it can still be one the system has, but the host has not
    // opened it, so the text falls back to the system font as an unknown family does.
    return P.FF_SYSTEM;
  }

  // A family name the build didn't know may be one the system has, so a list keeps it rather
  // than dropping through to the next one; a missing face falls back when the text is drawn.
  available(name: string): boolean {
    return name !== "";
  }

  /**
   * An image URL is resolved at build time, against the page the style attribute is written in;
   * the runtime has no build directory, so it looks the URL up in the table of URLs the compiler
   * recorded. A URL that isn't there (one a script invented) has no image.
   */
  image(url: string, _line: number, _col: number): number {
    return inlineImageId(url);
  }

  background(kind: number, row: number[]): number {
    return registerRow(kind, row);
  }

  /** A gradient an inline style names is registered with the paint code, like its layer rows,
   *  with its text so CSSOM can read the image back. */
  gradient(encoded: string, source: string = ""): number {
    return registerGradient(encoded, source);
  }

  /**
   * A feature or variation list is registered with the app's font runs, so a value that only
   * comes together when its var() is substituted still reaches the host.
   */
  features(spec: string): number {
    return registerFeatureSpec(spec);
  }

  variations(spec: string): number {
    return registerVariationSpec(spec);
  }

  /** A palette name an inline or script-set value uses; a name with no rule still gets an id. */
  palette(name: string): number {
    return registerPaletteName(name);
  }

  /** The row of a font-family list's ids, registering it like a build-time list. */
  familyList(ids: number[]): number {
    const key = ids.join(",");
    const at = tables.fontFamilyLists.indexOf(key);
    if (at >= 0) return at;
    tables.fontFamilyLists.push(key);
    return tables.fontFamilyLists.length - 1;
  }

  shadow(row: number[]): number {
    return registerShadow(row);
  }

  borderImage(row: number[]): number {
    return registerBorderImageRow(row);
  }

  /** A paint server a fill/stroke names: the table of them grows with each new id. */
  paint(url: string): number {
    return registerPaintUrl(url);
  }

  tracks(row: number[]): number {
    return registerTrackList(row);
  }

  /** A container name list joins the table the build filled, as a runtime sheet's content does. */
  containerNames(list: string): number {
    const i = tables.containerNames.indexOf(list);
    if (i >= 0) return i;
    tables.containerNames.push(list);
    return tables.containerNames.length - 1;
  }

  trackName(name: string): number {
    return registerTrackName(name);
  }

  placement(row: number[]): number {
    return registerPlacement(row);
  }

  areaList(row: number[]): number {
    return registerAreaList(row);
  }

  filter(row: number[]): number {
    return registerFilter(row);
  }
}

const fonts: FontContext = new RuntimeFonts();
// Runtime style sheets and presentation-attribute hints parse their values with the same font and
// image contexts inline styles use.
setSheetFonts(fonts);
setHintFonts(fonts);

// ---------------------------------------------------------------------------
// Serializing a numeric value back to CSS

const DISPLAY_NAMES = ["block", "flex", "none", "inline-block", "inline", "inline-flex", "table", "inline-table",
  "table-row-group", "table-header-group", "table-footer-group", "table-row", "table-cell", "table-column-group",
  "table-column", "table-caption", "list-item", "grid", "inline-grid", "grid-lanes", "inline-grid-lanes",
  "flow-root", "contents"];
const AUTO_FLOW_NAMES = ["row", "column", "row dense", "column dense"];
const OBJECT_FIT_NAMES = ["fill", "contain", "cover", "none", "scale-down"];
const IMAGE_RENDERING_NAMES = ["auto", "pixelated", "crisp-edges"];
const APP_REGION_NAMES = ["none", "drag", "no-drag"];
const IMAGE_ORIENTATION_NAMES = ["from-image", "none"];
const LIST_STYLE_TYPE_NAMES = ["disc", "circle", "square", "decimal", "decimal-leading-zero", "lower-alpha",
  "upper-alpha", "lower-roman", "upper-roman", "none"];
const LIST_STYLE_POSITION_NAMES = ["outside", "inside"];
const OUTLINE_STYLE_NAMES = ["none", "solid", "dotted", "dashed", "double", "groove", "ridge", "inset", "outset", "auto"];
const FLEX_DIRECTION_NAMES = ["row", "column", "row-reverse", "column-reverse"];
const FLEX_WRAP_NAMES = ["nowrap", "wrap", "wrap-reverse"];
// align-content and justify-content share the ids of the packings; the empty slots are the
// keywords that only the other property takes.
const ALIGN_CONTENT_NAMES = ["start", "center", "end", "space-between", "space-around", "space-evenly", "stretch",
  "", "", "flex-start", "flex-end", "", "normal", "baseline", "last baseline"];
const JUSTIFY_NAMES = ["start", "center", "end", "space-between", "space-around", "space-evenly",
  "normal", "left", "right", "flex-start", "flex-end", "stretch", "", "baseline", "last baseline"];
const ALIGN_NAMES = ["stretch", "start", "center", "end", "auto", "normal", "self-start", "self-end",
  "left", "right", "flex-start", "flex-end", "baseline", "last baseline"];
const TEXT_ALIGN_NAMES = ["left", "center", "right", "start", "end", "justify"];
const TEXT_JUSTIFY_NAMES = ["auto", "inter-word", "inter-character", "none"];
const DIRECTION_NAMES = ["ltr", "rtl"];
const TEXT_ORIENTATION_NAMES = ["mixed", "upright", "sideways"];
const LINE_BREAK_NAMES = ["auto", "loose", "normal", "strict", "anywhere"];
const WRITING_MODE_NAMES = ["horizontal-tb", "vertical-rl", "vertical-lr", "sideways-rl", "sideways-lr"];
const CURSOR_NAMES = ["default", "pointer", "text", "context-menu", "help", "progress", "wait", "cell",
  "crosshair", "vertical-text", "alias", "copy", "move", "no-drop", "not-allowed", "grab", "grabbing",
  "all-scroll", "col-resize", "row-resize", "n-resize", "e-resize", "s-resize", "w-resize",
  "ne-resize", "nw-resize", "se-resize", "sw-resize", "ew-resize", "ns-resize", "nesw-resize",
  "nwse-resize", "zoom-in", "zoom-out"];
const OVERFLOW_NAMES = ["visible", "hidden", "auto", "scroll", "clip"];
const OVERSCROLL_NAMES = ["auto", "contain", "none"];
const SCROLLBAR_GUTTER_NAMES = ["auto", "stable", "stable both-edges"];
const SCROLLBAR_WIDTH_NAMES = ["auto", "thin", "none"];
const SNAP_ALIGN_NAMES = ["none", "start", "end", "center"];
const SNAP_STOP_NAMES = ["normal", "always"];
const CONTENT_VISIBILITY_NAMES = ["visible", "auto", "hidden"];
const BOX_DECORATION_BREAK_NAMES = ["slice", "clone"];
const BOX_SIZING_NAMES = ["content-box", "border-box"];
const POSITION_NAMES = ["static", "relative", "absolute", "fixed", "sticky"];
const WHITE_SPACE_NAMES = ["normal", "nowrap", "pre", "pre-wrap", "pre-line", "break-spaces"];
const TEXT_TRANSFORM_NAMES = ["none", "uppercase", "lowercase", "capitalize"];
const TEXT_OVERFLOW_NAMES = ["clip", "ellipsis"];
const OVERFLOW_WRAP_NAMES = ["normal", "break-word", "anywhere"];
const WORD_BREAK_NAMES = ["normal", "break-all", "keep-all", "break-word"];
const SCROLL_BEHAVIOR_NAMES = ["auto", "smooth"];
const HYPHENS_NAMES = ["none", "manual", "auto"];
const TEXT_WRAP_MODE_NAMES = ["wrap", "nowrap"];
const TEXT_WRAP_STYLE_NAMES = ["auto", "balance", "pretty", "stable"];
const DECORATION_STYLE_NAMES = ["solid", "double", "dotted", "dashed", "wavy"];
const EMPHASIS_STYLE_NAMES = ["none", "dot", "open dot", "circle", "open circle", "double-circle",
  "open double-circle", "triangle", "open triangle", "sesame", "open sesame"];
const EMPHASIS_POSITION_NAMES = ["over", "over left", "under", "under left"];
const FONT_STYLE_NAMES = ["normal", "italic"];
const VERTICAL_ALIGN_NAMES = ["baseline", "sub", "super", "text-top", "text-bottom", "middle", "top", "bottom"];
const FLOAT_NAMES = ["none", "left", "right"];
const MIX_BLEND_NAMES = ["normal", "multiply", "screen", "overlay", "darken", "lighten", "color-dodge",
  "color-burn", "hard-light", "soft-light", "difference", "exclusion", "hue", "saturation", "color",
  "luminosity", "plus-lighter"];
const ISOLATION_NAMES = ["auto", "isolate"];
const CLEAR_NAMES = ["none", "left", "right", "both"];
const CONTAINER_TYPE_NAMES = ["normal", "size", "inline-size"];

// A corner's horizontal and vertical radius ids, in CSS's corner order, and their property
// names. `border-radius` writes each corner as a pair: "10px" or "10px 20px".
const RADIUS_CORNERS: number[][] = [
  [P.P_BORDER_TOP_LEFT_RADIUS, P.P_BORDER_TOP_LEFT_RADIUS_Y],
  [P.P_BORDER_TOP_RIGHT_RADIUS, P.P_BORDER_TOP_RIGHT_RADIUS_Y],
  [P.P_BORDER_BOTTOM_RIGHT_RADIUS, P.P_BORDER_BOTTOM_RIGHT_RADIUS_Y],
  [P.P_BORDER_BOTTOM_LEFT_RADIUS, P.P_BORDER_BOTTOM_LEFT_RADIUS_Y],
];
// The logical corner names, by the corner formula's index: 0 block-start/inline-start,
// 1 block-start/inline-end, 2 block-end/inline-start, 3 block-end/inline-end.
const LOGICAL_CORNER_NAMES = ["border-start-start-radius", "border-start-end-radius", "border-end-start-radius", "border-end-end-radius"];

const RADIUS_NAMES = ["border-top-left-radius", "border-top-right-radius", "border-bottom-right-radius", "border-bottom-left-radius"];

/** Which corner a radius property belongs to, or -1 when it isn't one. */
function cornerOf(p: number): number {
  for (let k = 0; k < RADIUS_CORNERS.length; k++) {
    if (RADIUS_CORNERS[k][0] === p || RADIUS_CORNERS[k][1] === p) return k;
  }
  return -1;
}

/** Whether a property is a corner's vertical radius, which serializes with its horizontal one. */
function isRadiusY(p: number): boolean {
  for (let k = 0; k < RADIUS_CORNERS.length; k++) if (RADIUS_CORNERS[k][1] === p) return true;
  return false;
}

const VISIBILITY_NAMES = ["visible", "hidden", "collapse"];
const BREAK_NAMES = ["auto", "avoid", "avoid-page", "avoid-column", "avoid-region", "page", "column",
  "region", "left", "right", "recto", "verso"];
const COLUMN_FILL_NAMES = ["auto", "balance", "balance-all"];

/** touch-action's canonical text: the keyword when one stands alone, else the gestures in the
 *  order browsers print them. */
function touchActionText(v: number): string {
  if (v === P.TA_AUTO) return "auto";
  if (v === P.TA_NONE) return "none";
  const pan = P.TA_PAN_LEFT | P.TA_PAN_RIGHT | P.TA_PAN_UP | P.TA_PAN_DOWN;
  if ((v & pan) === pan && (v & P.TA_PINCH_ZOOM) !== 0) return "manipulation";
  const parts: string[] = [];
  const x = v & (P.TA_PAN_LEFT | P.TA_PAN_RIGHT);
  if (x === (P.TA_PAN_LEFT | P.TA_PAN_RIGHT)) parts.push("pan-x");
  else if (x !== 0) parts.push(x === P.TA_PAN_LEFT ? "pan-left" : "pan-right");
  const y = v & (P.TA_PAN_UP | P.TA_PAN_DOWN);
  if (y === (P.TA_PAN_UP | P.TA_PAN_DOWN)) parts.push("pan-y");
  else if (y !== 0) parts.push(y === P.TA_PAN_UP ? "pan-up" : "pan-down");
  if ((v & P.TA_PINCH_ZOOM) !== 0) parts.push("pinch-zoom");
  return parts.join(" ");
}

function keyword(names: string[], v: number): string {
  return v >= 0 && v < names.length ? names[v] : "";
}

/**
 * A font-feature-settings value as CSS writes it: `"liga" 0, "smcp", "tnum"`.
 */
function featureText(id: number): string {
  return listText(featureSpec(id));
}

/** A tag list as CSS writes it: `"wdth" 80, "wght" 700`; `normal` for an empty one. The tags come
 *  back in the alphabet's order, and a value of 1 is the one a tag alone stands for. The list is
 *  stored as `tag=value` pairs joined by semicolons, which the host parses as well. */
function listText(spec: string): string {
  if (spec === "") return "normal";
  const tags: string[] = [];
  const values: string[] = [];
  for (const pair of spec.split(";")) {
    const eq = pair.indexOf("=");
    if (eq <= 0) continue;
    tags.push(pair.slice(0, eq));
    values.push(pair.slice(eq + 1));
  }
  if (tags.length === 0) return "normal";
  const order: number[] = [];
  for (let i = 0; i < tags.length; i++) order.push(i);
  order.sort((a, b) => (tags[a] < tags[b] ? -1 : tags[a] > tags[b] ? 1 : 0));
  const out: string[] = [];
  for (const i of order) {
    out.push(values[i] === "1" ? '"' + tags[i] + '"' : '"' + tags[i] + '" ' + values[i]);
  }
  return out.join(", ");
}

/** A font-variation-settings value as CSS writes it, from the list the compile stored. */
function variationText(id: number): string {
  return listText(variationSpec(id));
}

/** font-synthesis: the kinds of face the family may draw in, in the order browsers write them. */
function synthesisText(mask: number): string {
  if (mask === 0) return "none";
  if (mask === P.FSYNTH_ALL) return "weight style small-caps";
  const out: string[] = [];
  if ((mask & P.FSYNTH_WEIGHT) !== 0) out.push("weight");
  if ((mask & P.FSYNTH_STYLE) !== 0) out.push("style");
  if ((mask & P.FSYNTH_SMALL_CAPS) !== 0) out.push("small-caps");
  return out.join(" ");
}

const VARIANT_CAPS_NAMES = ["normal", "small-caps", "all-small-caps", "petite-caps", "all-petite-caps", "unicase", "titling-caps"];
const VARIANT_POSITION_NAMES = ["normal", "sub", "super"];
const VARIANT_ALTERNATES_NAMES = ["normal", "historical-forms"];

/** font-variant-ligatures: the keywords the mask names, in CSS's order. */
function variantLigaturesText(mask: number): string {
  if (mask === 0) return "normal";
  if (mask === P.FVL_NONE) return "none";
  const out: string[] = [];
  if ((mask & P.FVL_COMMON_ON) !== 0) out.push("common-ligatures");
  else if ((mask & P.FVL_COMMON_OFF) !== 0) out.push("no-common-ligatures");
  if ((mask & P.FVL_DISCRETIONARY_ON) !== 0) out.push("discretionary-ligatures");
  else if ((mask & P.FVL_DISCRETIONARY_OFF) !== 0) out.push("no-discretionary-ligatures");
  if ((mask & P.FVL_HISTORICAL_ON) !== 0) out.push("historical-ligatures");
  else if ((mask & P.FVL_HISTORICAL_OFF) !== 0) out.push("no-historical-ligatures");
  if ((mask & P.FVL_CONTEXTUAL_ON) !== 0) out.push("contextual");
  else if ((mask & P.FVL_CONTEXTUAL_OFF) !== 0) out.push("no-contextual");
  return out.length === 0 ? "normal" : out.join(" ");
}

/** font-variant-numeric: the keywords the mask names, in CSS's order. */
function variantNumericText(mask: number): string {
  if (mask === 0) return "normal";
  const out: string[] = [];
  if ((mask & P.FVN_LINING) !== 0) out.push("lining-nums");
  else if ((mask & P.FVN_OLDSTYLE) !== 0) out.push("oldstyle-nums");
  if ((mask & P.FVN_PROPORTIONAL) !== 0) out.push("proportional-nums");
  else if ((mask & P.FVN_TABULAR) !== 0) out.push("tabular-nums");
  if ((mask & P.FVN_DIAGONAL_FRACTIONS) !== 0) out.push("diagonal-fractions");
  else if ((mask & P.FVN_STACKED_FRACTIONS) !== 0) out.push("stacked-fractions");
  if ((mask & P.FVN_ORDINAL) !== 0) out.push("ordinal");
  if ((mask & P.FVN_SLASHED_ZERO) !== 0) out.push("slashed-zero");
  return out.length === 0 ? "normal" : out.join(" ");
}

/** font-variant-east-asian: the keywords the mask names, in CSS's order. */
function variantEastAsianText(mask: number): string {
  if (mask === 0) return "normal";
  const out: string[] = [];
  if ((mask & P.FVE_JIS78) !== 0) out.push("jis78");
  else if ((mask & P.FVE_JIS83) !== 0) out.push("jis83");
  else if ((mask & P.FVE_JIS90) !== 0) out.push("jis90");
  else if ((mask & P.FVE_JIS04) !== 0) out.push("jis04");
  else if ((mask & P.FVE_SIMPLIFIED) !== 0) out.push("simplified");
  else if ((mask & P.FVE_TRADITIONAL) !== 0) out.push("traditional");
  if ((mask & P.FVE_FULL_WIDTH) !== 0) out.push("full-width");
  else if ((mask & P.FVE_PROPORTIONAL_WIDTH) !== 0) out.push("proportional-width");
  if ((mask & P.FVE_RUBY) !== 0) out.push("ruby");
  return out.length === 0 ? "normal" : out.join(" ");
}

/** The font-stretch keyword a percentage stands for, or the percentage's own text. */
function stretchKeyword(pct: number): string {
  const names: [number, string][] = [
    [50, "ultra-condensed"], [62.5, "extra-condensed"], [75, "condensed"], [87.5, "semi-condensed"],
    [100, "normal"], [112.5, "semi-expanded"], [125, "expanded"], [150, "extra-expanded"], [200, "ultra-expanded"],
  ];
  for (const [v, name] of names) if (v === pct) return name;
  return numberText(pct) + "%";
}

/** A number as CSS writes it: no exponent, and no trailing zeros. */
function numberText(n: number): string {
  const r = Math.round(n * 1000) / 1000;
  return r === 0 ? "0" : String(r);
}

function lengthText(v: number, u: number): string {
  if (u === P.U_PCT) return numberText(v) + "%";
  if (u === P.U_VW) return numberText(v) + "vw";
  if (u === P.U_VH) return numberText(v) + "vh";
  if (u === P.U_EM) return numberText(v) + "em";
  if (u === P.U_REM) return numberText(v) + "rem";
  if (u === P.U_NONE) return numberText(v);
  return numberText(v) + "px";
}

/**
 * overflow-clip-margin as CSS: the visual box, which a padding box leaves out, then the length,
 * which a zero leaves out. With neither to say it is "0px". A computed value resolves em, vw,
 * vh and calc() against the element; a specified one reads as it was written.
 */
function clipMarginCss(el: Node, v: number, u: number, computed: boolean): string {
  let box = P.OCM_PADDING_BOX;
  let lv = 0;
  let lu = P.U_PX;
  if (u === P.U_LIST && v >= 0) {
    const row = clipMarginRows.row(v);
    if (row !== null && row.length >= 3) {
      box = row[0];
      lv = row[1];
      lu = row[2];
    }
  }
  let text = box === P.OCM_CONTENT_BOX ? "content-box" : box === P.OCM_BORDER_BOX ? "border-box" : "";
  if (lv !== 0) {
    let len: string;
    if (!computed) len = sharedLengthText(lv, lu);
    else {
      // em, the viewport units, the cq units and calc() all resolve against this element.
      const px = rowLength(el, lv, lu);
      len = Number.isNaN(px) ? sharedLengthText(lv, P.U_PX) : sharedLengthText(px, P.U_PX);
    }
    text = text === "" ? len : text + " " + len;
  }
  return text === "" ? "0px" : text;
}

/** A packed 0xRRGGBBAA color, as rgb() or rgba(), the way browsers serialize colors. */
export function colorText(c: number): string {
  const r = (c >>> 24) & 255;
  const g = (c >>> 16) & 255;
  const b = (c >>> 8) & 255;
  const a = c & 255;
  if (a === 255) return "rgb(" + String(r) + ", " + String(g) + ", " + String(b) + ")";
  return "rgba(" + String(r) + ", " + String(g) + ", " + String(b) + ", " + numberText(a / 255) + ")";
}

/**
 * A box-alignment keyword. `flex-start` and `flex-end` are flow-relative, so their computed value
 * is the flow one: browsers serialize it as flow-start and flow-end, and keep the flex spelling
 * only in a specified value (CSS Box Alignment 4, CSSOM).
 */
function alignKeyword(names: string[], v: number, flexStart: number, flexEnd: number, computed: boolean): string {
  if (computed && v === flexStart) return "flow-start";
  if (computed && v === flexEnd) return "flow-end";
  return keyword(names, v);
}

function familyText(id: number): string {
  if (id >= P.FF_CUSTOM) {
    // An @font-face family, then a family the system has installed, as the ids number them.
    const i = id - P.FF_CUSTOM;
    if (i < tables.fontFamilies.length) return familyNameCss(tables.fontFamilies[i], false);
    const installed = i - tables.fontFamilies.length;
    if (installed < tables.fontInstalledFamilies.length) return familyNameCss(tables.fontInstalledFamilies[installed], false);
  }
  if (id === P.FF_MONO) return "monospace";
  if (id === P.FF_SERIF) return "serif";
  if (id === P.FF_UI_SERIF) return "ui-serif";
  if (id === P.FF_UI_ROUNDED) return "ui-rounded";
  if (id === P.FF_UI_MONOSPACE) return "ui-monospace";
  if (id === P.FF_SANS) return "sans-serif";
  return "sans-serif";
}

/**
 * A family declaration's whole list as CSS writes it: every family of the list row it registered
 * (`listId`, stored + 1, 0 for a one-family list), or the one family `first` names.
 */
function familyListText(listId: number, first: number): string {
  if (listId > 0) {
    const row = tables.fontFamilyLists[listId - 1];
    if (row !== undefined && row !== "") return row.split(",").map((id) => familyText(Number(id))).join(", ");
  }
  return familyText(first);
}

/** The runtime's own slots a family declaration writes beside font-family: the family list's row
 *  and whether the list is a fixed-pitch one. They are no CSS property of their own. */
function internalFontSlot(p: number): boolean {
  return p === P.P_FONT_FAMILY_LIST || p === P.P_FIXED_FONT;
}

/**
 * A numeric declaration as CSS text. `currentColor` resolves the border color sentinel (-1);
 * pass -1 to serialize it as the keyword, as an inline declaration does.
 */
/** The runtime's reader of a background layer list's text, registered by the mount that brings the
 *  painter and this module together (they can't import each other: style.ts closes the cycle). */
let bgTextHook: ((el: Node, p: number) => string | null) | null = null;

export function setBgTextHook(fn: (el: Node, p: number) => string | null): void {
  bgTextHook = fn;
}

/**
 * Whether the element generates a box whose margins and paddings are used. CSSOM reports a
 * margin's or padding's resolved value only then; an element with no box keeps the percentage it
 * was computed with, as Chrome does. A block, an inline-block or other atomic inline, and a
 * replaced inline all generate a box; a non-replaced inline, display:none (and anything inside it)
 * and display:contents do not.
 */
function hasLayoutBox(el: Node): boolean {
  const display = el.sv[P.P_DISPLAY];
  if (display === P.D_NONE || display === P.D_CONTENTS) return false;
  for (let a = el.parentElement; a !== null; a = a.parentElement) {
    if (a.sv[P.P_DISPLAY] === P.D_NONE) return false;
  }
  if (display === P.D_INLINE) return isReplaced(el);
  return true;
}

/**
 * The inline size a percentage margin resolves against, per CSS 2.1 10.2 and 8.3: the containing
 * block. For an in-flow box that is the parent's content box; for an absolutely positioned box the
 * padding box of its nearest positioned ancestor; for a fixed box the initial containing block.
 */
function containingInlineSize(el: Node): number {
  const pos = el.sv[P.P_POSITION];
  if (pos === P.POS_FIXED || pos === P.POS_ABSOLUTE) {
    // A grid's out-of-flow box whose containing block the grid is takes the grid area it was
    // placed in (CSS Grid 9.1), not the container's content box.
    if (el.gridCbValid) return el.gridCbW;
    // The containing block of a fixed or absolute box is the padding box of the nearest ancestor
    // that establishes one: a positioned ancestor for absolute boxes, and a transformed,
    // filtered, clipped or masked one for both (CSS Transform, Filter Effects, Masking). Layout
    // already works that out; null is the initial containing block, the viewport.
    const cb = containingBlock(el);
    return cb instanceof Element ? cb.clientWidth : viewport.w;
  }
  // A `display: contents` ancestor generates no box: its children are the items of the nearest
  // ancestor above it that does, so that box — not the contents wrapper — is their containing
  // block.
  let parent = el.parentElement;
  while (parent !== null && parent.sv[P.P_DISPLAY] === P.D_CONTENTS) parent = parent.parentElement;
  if (parent !== null) {
    const d = parent.sv[P.P_DISPLAY];
    // A grid item's containing block is the grid area it was placed in, not the container's
    // content box; layout records that area's inline size on the item.
    if ((d === P.D_GRID || d === P.D_INLINE_GRID || d === P.D_GRID_LANES ||
        d === P.D_INLINE_GRID_LANES) && el.gridAreaW >= 0) {
      return el.gridAreaW;
    }
  }
  return parent === null ? viewport.w : contentInlineSize(parent);
}

/**
 * The inline size of a box's content box: its padding box less its used padding. A percentage
 * padding resolves against *its own* containing block, not against the box's own width, so a
 * 300px-wide box with 10% padding inside a 600px block has 60px of padding a side and 300px of
 * content.
 */
function contentInlineSize(el: Element): number {
  const w = el.clientWidth;
  if (!(w > 0)) return 0;
  const base = containingInlineSize(el);
  const l = zeroIfNaN(boxLen(el, P.P_PADDING_LEFT, base));
  const r = zeroIfNaN(boxLen(el, P.P_PADDING_RIGHT, base));
  return Math.max(0, w - l - r);
}

export function valueText(p: number, v: number, u: number, currentColor: number, computed: boolean = false): string {
  if (u === P.U_NORMAL) {
    // Chrome reports word-spacing's `normal` as 0px in the computed value; letter-spacing keeps
    // the keyword.
    if (computed && p === P.P_WORD_SPACING) return "0px";
    return "normal";
  }
  if (u === P.U_AUTO) {
    // The initial max-width, max-height and list-style-image are `none`, which the compiler
    // also stores as auto.
    if (p === P.P_MAX_WIDTH || p === P.P_MAX_HEIGHT || p === P.P_MAX_INLINE_SIZE || p === P.P_MAX_BLOCK_SIZE ||
      p === P.P_LIST_STYLE_IMAGE) return "none";
    if (p === P.P_GRID_LANES_DIRECTION) return "normal";
    return "auto";
  }
  if (u === P.U_FROM_FONT) return "from-font";
  if (u === P.U_STRETCH) return "stretch";
  // An overflow position keeps its keyword in front of the position it modifies, and so does
  // justify-items' `legacy`, which stands alone when it carries no position.
  if (u === P.U_SAFE) return "safe " + valueText(p, v, P.U_NONE, currentColor, computed);
  if (u === P.U_UNSAFE) return "unsafe " + valueText(p, v, P.U_NONE, currentColor, computed);
  if (u === P.U_LEGACY) {
    // `legacy` alone is no computed value: it only switches on the box's legacy alignment, so a
    // computed justify-items reports `normal`, while a position it carries keeps both words
    // (`legacy left`), as a browser serializes it.
    if (v === P.A_NORMAL) return computed ? "normal" : "legacy";
    return "legacy " + valueText(p, v, P.U_NONE, currentColor, computed);
  }
  const anim = animValueText(p, v, u);
  if (anim !== null) return anim;
  switch (p) {
    case P.P_DISPLAY: return keyword(DISPLAY_NAMES, v);
    case P.P_VISIBILITY: return keyword(VISIBILITY_NAMES, v);
    case P.P_GRID_LANES_DIRECTION: {
      let t = v & P.GL_ROW ? "row" : "column";
      if (v & P.GL_FILL_REVERSE) t += " fill-reverse";
      if (v & P.GL_TRACK_REVERSE) t += " track-reverse";
      return t;
    }
    case P.P_GRID_LANES_PACK: return v !== 0 ? "dense" : "normal";
    case P.P_BREAK_BEFORE:
    case P.P_BREAK_AFTER: return keyword(BREAK_NAMES, v);
    case P.P_COLUMN_COUNT: return numberText(v);
    case P.P_COLUMN_FILL: return keyword(COLUMN_FILL_NAMES, v);
    case P.P_COLUMN_SPAN: return v === P.CS_ALL ? "all" : "none";
    case P.P_COLUMN_WRAP: return v === P.CW_WRAP ? "wrap" : v === P.CW_NOWRAP ? "nowrap" : "auto";
    case P.P_COLUMN_RULE_STYLE: return keyword(BORDER_STYLES, v);
    case P.P_COLUMN_RULE_WIDTH:
      // A width written as `medium` (the initial), `thin` or `thick` reads back as that keyword
      // inline; the computed value is px, since the style pass resolves the keyword.
      return u === P.U_MEDIUM ? "medium" : u === P.U_THIN ? "thin" : u === P.U_THICK ? "thick" : lengthText(v, u);
    case P.P_BREAK_INSIDE: {
      const k = keyword(BREAK_NAMES, v);
      return k.startsWith("avoid") || k === "auto" ? k : "auto";
    }
    case P.P_ORPHANS:
    case P.P_WIDOWS: return numberText(v);
    case P.P_PRINT_COLOR_ADJUST: return v === P.PCA_EXACT ? "exact" : "economy";
    case P.P_PAGE: return v < 0 || v >= tables.containerNames.length ? "auto" : tables.containerNames[v];
    case P.P_FLEX_DIRECTION: return keyword(FLEX_DIRECTION_NAMES, v);
    case P.P_FLEX_WRAP: return keyword(FLEX_WRAP_NAMES, v);
    case P.P_COLOR_SCHEME:
      // `color-scheme` keeps its keywords in a bit set; the computed value is the words again.
      return v === P.CS_LIGHT ? "light" : v === P.CS_DARK ? "dark" : v === 0 ? "normal" : "light dark";
    case P.P_ALIGN_CONTENT: return alignKeyword(ALIGN_CONTENT_NAMES, v, P.J_FLEX_START, P.J_FLEX_END, computed);
    case P.P_JUSTIFY_CONTENT: return alignKeyword(JUSTIFY_NAMES, v, P.J_FLEX_START, P.J_FLEX_END, computed);
    case P.P_ALIGN_ITEMS: return alignKeyword(ALIGN_NAMES, v, P.A_FLEX_START, P.A_FLEX_END, computed);
    case P.P_ALIGN_SELF:
      return v === P.A_AUTO ? "auto" : alignKeyword(ALIGN_NAMES, v, P.A_FLEX_START, P.A_FLEX_END, computed);
    case P.P_JUSTIFY_ITEMS:
      return alignKeyword(ALIGN_NAMES, v === P.A_STRETCH ? P.A_STRETCH : v, P.A_FLEX_START, P.A_FLEX_END, computed);
    case P.P_JUSTIFY_SELF:
      return v === P.A_AUTO ? "auto" : alignKeyword(ALIGN_NAMES, v, P.A_FLEX_START, P.A_FLEX_END, computed);
    case P.P_GRID_AUTO_FLOW: return keyword(AUTO_FLOW_NAMES, v);
    case P.P_GRID_TEMPLATE_COLUMNS:
    case P.P_GRID_TEMPLATE_ROWS:
    case P.P_GRID_AUTO_COLUMNS:
    case P.P_GRID_AUTO_ROWS:
      // `subgrid` adopts the parent's tracks in that axis; it has no track list of its own, and
      // the names it writes line up with the parent's lines.
      if (u === P.U_SUBGRID) {
        const names = lineNamesText(v);
        return names === "" ? "subgrid" : "subgrid " + names;
      }
      return u === P.U_LIST ? trackText(v) : "none";
    case P.P_OVERSCROLL_BEHAVIOR_X:
    case P.P_OVERSCROLL_BEHAVIOR_Y:
    case P.P_OVERSCROLL_BEHAVIOR_BLOCK:
    case P.P_OVERSCROLL_BEHAVIOR_INLINE: return keyword(OVERSCROLL_NAMES, v);
    case P.P_SCROLLBAR_GUTTER: return keyword(SCROLLBAR_GUTTER_NAMES, v);
    case P.P_SCROLLBAR_WIDTH: return keyword(SCROLLBAR_WIDTH_NAMES, v);
    case P.P_SCROLLBAR_COLOR:
    case P.P_SCROLLBAR_COLOR_TRACK: return v < 0 ? "auto" : colorText(v);
    case P.P_SCROLL_SNAP_ALIGN:
    case P.P_SCROLL_SNAP_ALIGN_INLINE: return keyword(SNAP_ALIGN_NAMES, v);
    case P.P_SCROLL_SNAP_STOP: return keyword(SNAP_STOP_NAMES, v);
    case P.P_CONTENT_VISIBILITY: return keyword(CONTENT_VISIBILITY_NAMES, v);
    case P.P_BOX_DECORATION_BREAK: return keyword(BOX_DECORATION_BREAK_NAMES, v);
    case P.P_MARGIN_TRIM: {
      // The keywords are bits, and print in the order the grammar lists them.
      if (v === P.MT_NONE) return "none";
      const names: string[] = [];
      if ((v & P.MT_BLOCK) !== 0) names.push("block");
      if ((v & P.MT_INLINE) !== 0) names.push("inline");
      if ((v & P.MT_BLOCK_START) !== 0) names.push("block-start");
      if ((v & P.MT_BLOCK_END) !== 0) names.push("block-end");
      if ((v & P.MT_INLINE_START) !== 0) names.push("inline-start");
      if ((v & P.MT_INLINE_END) !== 0) names.push("inline-end");
      return names.join(" ");
    }
    case P.P_GRID_TEMPLATE_AREAS: {
      if (u !== P.U_LIST) return "none";
      const list = areaList(v);
      if (list === null) return "none";
      let rows = 0, cols = 0;
      for (const a of list) {
        rows = Math.max(rows, a.rowEnd - 1);
        cols = Math.max(cols, a.colEnd - 1);
      }
      const cells: string[][] = [];
      for (let r = 0; r < rows; r++) {
        const line: string[] = [];
        for (let c = 0; c < cols; c++) line.push(".");
        cells.push(line);
      }
      for (const a of list) {
        for (let r = a.rowStart - 1; r < a.rowEnd - 1; r++) {
          for (let c = a.colStart - 1; c < a.colEnd - 1; c++) cells[r][c] = a.name;
        }
      }
      const parts: string[] = [];
      for (const line of cells) parts.push('"' + line.join(" ") + '"');
      return parts.join(" ");
    }
    case P.P_GRID_COLUMN_START:
    case P.P_GRID_COLUMN_END:
    case P.P_GRID_ROW_START:
    case P.P_GRID_ROW_END:
      if (u === P.U_SPAN) return "span " + numberText(v);
      if (u === P.U_AUTO) return "auto";
      if (u === P.U_NAME) {
        const ref = placementRow(v);
        if (ref === null) return "auto";
        // The count comes first, and a count of one is what a name on its own means.
        if (ref.span) return ref.count > 1 ? `span ${ref.count} ${ref.name}` : "span " + ref.name;
        return ref.count === 0 ? ref.name : `${ref.count} ${ref.name}`;
      }
      return numberText(v);
    case P.P_TEXT_ALIGN: return keyword(TEXT_ALIGN_NAMES, v);
    case P.P_TEXT_JUSTIFY: return keyword(TEXT_JUSTIFY_NAMES, v);
    case P.P_DIRECTION: return keyword(DIRECTION_NAMES, v);
    case P.P_UNICODE_BIDI: return keyword(P.UNICODE_BIDI_NAMES, v);
    case P.P_TEXT_ORIENTATION: return keyword(TEXT_ORIENTATION_NAMES, v);
    case P.P_TEXT_ALIGN_LAST: return v === 0 ? "auto" : keyword(TEXT_ALIGN_NAMES, v - 1);
    case P.P_FONT_PALETTE:
      if (v === P.PALETTE_LIGHT) return "light";
      if (v === P.PALETTE_DARK) return "dark";
      if (v >= P.PALETTE_NAME) return paletteName(v - P.PALETTE_NAME) || "normal";
      return "normal";
    case P.P_LINE_BREAK: return keyword(LINE_BREAK_NAMES, v);
    case P.P_WRITING_MODE: return keyword(WRITING_MODE_NAMES, v);
    case P.P_CURSOR: return keyword(CURSOR_NAMES, v);
    case P.P_OVERFLOW:
    case P.P_OVERFLOW_X:
    case P.P_OVERFLOW_Y:
      return keyword(OVERFLOW_NAMES, v);
    case P.P_BOX_SIZING: return keyword(BOX_SIZING_NAMES, v);
    case P.P_POSITION: return keyword(POSITION_NAMES, v);
    case P.P_FLOAT: return keyword(FLOAT_NAMES, v);
    case P.P_CLEAR: return keyword(CLEAR_NAMES, v);
    case P.P_WHITE_SPACE: return keyword(WHITE_SPACE_NAMES, v);
    case P.P_TEXT_TRANSFORM: return keyword(TEXT_TRANSFORM_NAMES, v);
    case P.P_TEXT_OVERFLOW: return keyword(TEXT_OVERFLOW_NAMES, v);
    case P.P_OVERFLOW_WRAP: return keyword(OVERFLOW_WRAP_NAMES, v);
    case P.P_WORD_BREAK: return keyword(WORD_BREAK_NAMES, v);
    case P.P_SCROLL_BEHAVIOR: return keyword(SCROLL_BEHAVIOR_NAMES, v);
    case P.P_SCROLL_SNAP_TYPE: return keyword(P.SCROLL_SNAP_TYPE_NAMES, v);
    case P.P_APPEARANCE: return keyword(P.APPEARANCE_NAMES, v);
    case P.P_ACCENT_COLOR: return v < 0 ? "auto" : colorText(v);
    case P.P_CARET_COLOR: return v === -1 ? "auto" : colorText(v === -2 ? currentColor : v);
    case P.P_CARET_SHAPE:
      return v === P.CSP_BAR ? "bar" : v === P.CSP_BLOCK ? "block" : v === P.CSP_UNDERSCORE ? "underscore" : "auto";
    case P.P_RESIZE:
      return v === 0 ? "none"
        : v === (P.RESIZE_H | P.RESIZE_V) ? "both"
        : v === P.RESIZE_H ? "horizontal" : "vertical";
    case P.P_INTERACTIVITY: return v === P.IA_INERT ? "inert" : "auto";
    case P.P_TOUCH_ACTION: return touchActionText(v);
    case P.P_POINTER_EVENTS: return keyword(P.POINTER_EVENTS_NAMES, v);
    case P.P_USER_SELECT: return keyword(P.USER_SELECT_NAMES, v);
    case P.P_HYPHENS: return keyword(HYPHENS_NAMES, v);
    case P.P_TEXT_WRAP_MODE: return keyword(TEXT_WRAP_MODE_NAMES, v);
    case P.P_TEXT_WRAP_STYLE: return keyword(TEXT_WRAP_STYLE_NAMES, v);
    case P.P_TEXT_DECORATION: {
      if (v === P.TD_NONE) return "none";
      const lines: string[] = [];
      if (v & P.TD_UNDERLINE) lines.push("underline");
      if (v & P.TD_OVERLINE) lines.push("overline");
      if (v & P.TD_LINE_THROUGH) lines.push("line-through");
      return lines.join(" ");
    }
    case P.P_TEXT_DECORATION_STYLE: return keyword(DECORATION_STYLE_NAMES, v);
    case P.P_TEXT_EMPHASIS_STYLE: return keyword(EMPHASIS_STYLE_NAMES, v);
    case P.P_TEXT_EMPHASIS_POSITION: return keyword(EMPHASIS_POSITION_NAMES, v);
    case P.P_FONT_STYLE: return keyword(FONT_STYLE_NAMES, v);
    case P.P_FONT_FAMILY: return familyText(v);
    case P.P_VERTICAL_ALIGN:
      if (u === P.U_NONE) return keyword(VERTICAL_ALIGN_NAMES, v);
      return u === P.U_EXPR ? exprText(v) : lengthText(v, u);
    case P.P_LIST_STYLE_TYPE:
      // A negative value is -2 - the index of an @counter-style rule's name.
      if (v < -1) {
        const at = -2 - v;
        return at >= 0 && at < tables.counterStyleNames.length ? tables.counterStyleNames[at] : "decimal";
      }
      return keyword(LIST_STYLE_TYPE_NAMES, v);
    case P.P_SHAPE_OUTSIDE: return u === P.U_LIST ? clipPathText(v) : "none";
    case P.P_SHAPE_MARGIN: return lengthText(v, u);
    case P.P_COLOR_INTERPOLATION_FILTERS: return ["auto", "sRGB", "linearRGB"][v] ?? "auto";
    case P.P_FLOOD_COLOR:
    case P.P_LIGHTING_COLOR: return colorText(v);
    case P.P_FLOOD_OPACITY: return numberText(v);
    case P.P_SHAPE_IMAGE_THRESHOLD: return numberText(v);
    case P.P_BACKGROUND_BLEND_MODE: return keyword(MIX_BLEND_NAMES, v);
    case P.P_PERSPECTIVE: return v < 0 ? "none" : lengthText(v, u);
    case P.P_PERSPECTIVE_ORIGIN: return u === P.U_LIST && v >= 0 ? positionText(v) : "50% 50%";
    case P.P_BACKFACE_VISIBILITY: return v === P.BFV_HIDDEN ? "hidden" : "visible";
    case P.P_WILL_CHANGE: return u === P.U_LIST ? willChangeText(v) : "auto";
    case P.P_LIST_STYLE_POSITION: return keyword(LIST_STYLE_POSITION_NAMES, v);
    case P.P_OUTLINE_STYLE: return keyword(OUTLINE_STYLE_NAMES, v);
    case P.P_BORDER_TOP_STYLE:
    case P.P_BORDER_RIGHT_STYLE:
    case P.P_BORDER_BOTTOM_STYLE:
    case P.P_BORDER_LEFT_STYLE:
    case P.P_BORDER_BLOCK_START_STYLE:
    case P.P_BORDER_BLOCK_END_STYLE:
    case P.P_BORDER_INLINE_START_STYLE:
    case P.P_BORDER_INLINE_END_STYLE:
      return keyword(BORDER_STYLES, v);
    case P.P_FONT_WEIGHT:
    case P.P_OPACITY:
    case P.P_FLEX_GROW:
    case P.P_FLEX_SHRINK:
    case P.P_Z_INDEX:
    case P.P_ORDER:
      return numberText(v);
    case P.P_LINE_HEIGHT: return u === P.U_NONE ? numberText(v) : lengthText(v, u);
    case P.P_TAB_SIZE: return numberText(v);
    case P.P_LINE_CLAMP: return v > 0 ? numberText(v) : "none";
    case P.P_BLOCK_ELLIPSIS: return v === P.BE_NO_ELLIPSIS ? "no-ellipsis" : "auto";
    case P.P_TRANSFORM_BOX: return ["content-box", "border-box", "fill-box", "stroke-box", "view-box"][v] ?? "border-box";
    case P.P_FONT_FEATURE_SETTINGS: return featureText(v);
    case P.P_FONT_VARIATION_SETTINGS: return variationText(v);
    case P.P_FONT_SYNTHESIS: return synthesisText(v);
    case P.P_FONT_KERNING: return ["auto", "normal", "none"][v] ?? "auto";
    case P.P_FONT_OPTICAL_SIZING: return v === P.FOPSZ_NONE ? "none" : "auto";
    case P.P_FONT_LANGUAGE_OVERRIDE: {
      if (v === 0) return "normal";
      let tag = "";
      for (let i = 3; i >= 0; i--) tag = String.fromCharCode(Math.floor(v / Math.pow(256, i)) % 256) + tag;
      return '"' + tag + '"';
    }
    case P.P_FONT_SIZE_ADJUST: return v < 0 ? "none" : numberText(v);
    case P.P_FONT_SYNTHESIS_WEIGHT:
    case P.P_FONT_SYNTHESIS_STYLE:
    case P.P_FONT_SYNTHESIS_SMALL_CAPS:
    case P.P_FONT_VARIANT_EMOJI:
      if (p === P.P_FONT_VARIANT_EMOJI) return ["normal", "text", "emoji", "unicode"][v] ?? "normal";
      return v !== 0 ? "auto" : "none";
    case P.P_FONT_SIZE:
      if (u === P.U_MEDIUM) return "medium";
      if (u === P.U_SMALLER) return "smaller";
      if (u === P.U_LARGER) return "larger";
      return lengthText(v, u);
    case P.P_FONT_STRETCH:
      return u === P.U_PCT ? numberText(v) + "%" : stretchKeyword(v);
    case P.P_TEXT_UNDERLINE_POSITION: return ["auto", "under", "left", "right", "from-font"][v] ?? "auto";
    case P.P_TEXT_DECORATION_SKIP_INK: return ["auto", "none", "all"][v] ?? "auto";
    case P.P_TEXT_BOX_TRIM: return ["none", "trim-start", "trim-end", "trim-both"][v] ?? "none";
    case P.P_TEXT_BOX_EDGE: {
      const names = ["text", "cap", "ex", "alphabetic", "ideographic", "leading", "auto"];
      const over = names[Math.floor(v / 16)] ?? "auto";
      const under = names[v % 16] ?? "auto";
      if (over === "auto" && under === "auto") return "auto";
      return over === under ? over : over + " " + under;
    }
    case P.P_INITIAL_LETTER: {
      if (v === 0) return "normal";
      const sink = v % 10000;
      const size = (v - sink) / 10000;
      return numberText(size) + (sink !== 1 ? " " + sink : "");
    }
    case P.P_ALIGNMENT_BASELINE:
    case P.P_DOMINANT_BASELINE:
      return ["auto", "baseline", "text-bottom", "alphabetic", "ideographic", "middle", "central",
        "mathematical", "hanging"][v] ?? "auto";
    case P.P_BASELINE_SHIFT:
      if (v === P.BS_SUB) return "sub";
      if (v === P.BS_SUPER) return "super";
      if (v === 0 && u === P.U_NONE) return "baseline";
      return lengthText(v, u);
    case P.P_WHITE_SPACE_COLLAPSE:
      return ["collapse", "preserve", "preserve-breaks", "preserve-spaces", "break-spaces"][v] ?? "collapse";
    case P.P_FONT_VARIANT_CAPS: return keyword(VARIANT_CAPS_NAMES, v);
    case P.P_FONT_VARIANT_LIGATURES: return variantLigaturesText(v);
    case P.P_FONT_VARIANT_NUMERIC: return variantNumericText(v);
    case P.P_FONT_VARIANT_EAST_ASIAN: return variantEastAsianText(v);
    case P.P_FONT_VARIANT_POSITION: return keyword(VARIANT_POSITION_NAMES, v);
    case P.P_FONT_VARIANT_ALTERNATES: return keyword(VARIANT_ALTERNATES_NAMES, v);
    case P.P_CLIP: return u === P.U_LIST ? clipText(v) : "auto";
    case P.P_TRANSFORM:
    case P.P_TRANSLATE:
    case P.P_ROTATE:
    case P.P_SCALE: {
      if (v < 0) return "none";
      const row = transformRows.row(v);
      return row === null ? "none" : listCss(row);
    }
    case P.P_TRANSFORM_ORIGIN: {
      const row = v < 0 ? null : originRows.row(v);
      return row === null || row.length < 4
        ? "50% 50%"
        : sharedLengthText(row[0], row[1]) + " " + sharedLengthText(row[2], row[3]);
    }
    case P.P_OBJECT_FIT: return keyword(OBJECT_FIT_NAMES, v);
    case P.P_OBJECT_POSITION: return u === P.U_LIST && v >= 0 ? positionText(v) : "50% 50%";
    // The x and y longhands hold a position row list too; the id is not a length.
    case P.P_BACKGROUND_POSITION_X:
    case P.P_BACKGROUND_POSITION_Y:
      return u === P.U_LIST && v >= 0 ? backgroundAxisText(v, p === P.P_BACKGROUND_POSITION_Y) : "";
    case P.P_IMAGE_RENDERING: return keyword(IMAGE_RENDERING_NAMES, v);
    case P.P_APP_REGION: return keyword(APP_REGION_NAMES, v);
    case P.P_IMAGE_ORIENTATION: return keyword(IMAGE_ORIENTATION_NAMES, v);
    case P.P_CONTAINER_TYPE: return keyword(CONTAINER_TYPE_NAMES, v);
    case P.P_CONTAINER_NAME: return containerNameText(v);
    case P.P_MIX_BLEND_MODE: return keyword(MIX_BLEND_NAMES, v);
    case P.P_ISOLATION: return keyword(ISOLATION_NAMES, v);
    case P.P_CLIP_PATH: return u === P.U_LIST && v >= 0 ? clipPathText(v) : "none";
    // A mask image is held in its encoded form, which this text can't rebuild; the value is
    // there for the paint code. `none` is the initial value and serializes as itself.
    // A mask image list has no computed text yet; an unset one is `none`. The value is a row id
    // when there is a list, and -1 with U_NONE when there is none (see runtime/mask.ts).
    case P.P_MASK_IMAGE: return u === P.U_LIST ? "" : "none";
    // A filter list is serialized against the element, since drop-shadow resolves currentColor;
    // see filterText.
    case P.P_FILTER:
    case P.P_BACKDROP_FILTER:
      return v < 0 ? "none" : "";
    case P.P_COLOR:
    case P.P_BACKGROUND_COLOR:
    case P.P_BORDER_TOP_COLOR:
    case P.P_BORDER_RIGHT_COLOR:
    case P.P_BORDER_BOTTOM_COLOR:
    case P.P_BORDER_LEFT_COLOR:
    case P.P_BORDER_BLOCK_START_COLOR:
    case P.P_BORDER_BLOCK_END_COLOR:
    case P.P_BORDER_INLINE_START_COLOR:
    case P.P_BORDER_INLINE_END_COLOR:
    case P.P_OUTLINE_COLOR:
    case P.P_COLUMN_RULE_COLOR:
    case P.P_TEXT_DECORATION_COLOR:
    case P.P_TEXT_EMPHASIS_COLOR:
      return v < 0 ? colorText(currentColor < 0 ? 0 : currentColor) : colorText(v);
    case P.P_STROKE_DASHARRAY: return u === P.U_LIST ? dashText(v) : "none";
    case P.P_STROKE_DASHOFFSET: return lengthText(v, u);
    case P.P_FILL:
    case P.P_STROKE: {
      if (v === P.PAINT_NONE) return "none";
      if (v === P.PAINT_CURRENT) return "currentColor";
      // A paint server keeps its url(#id) text: a script reading the computed value back gets the
      // reference it wrote, as a browser answers, rather than the colour that url happens to use.
      if (v <= P.PAINT_URL) {
        const id = paintUrlAt(paintUrlIndex(v));
        return id === null ? "none" : 'url("#' + id + '")';
      }
      return v < 0 ? colorText(currentColor < 0 ? 0 : currentColor) : colorText(v);
    }
    // A background longhand with no layer list keeps its initial value, which CSS names in words;
    // a list's own text isn't rebuilt here yet.
    case P.P_BACKGROUND_IMAGE:
    case P.P_BACKGROUND_POSITION:
    case P.P_BACKGROUND_SIZE:
    case P.P_BACKGROUND_REPEAT:
    case P.P_BACKGROUND_ORIGIN:
    case P.P_BACKGROUND_CLIP:
    case P.P_BACKGROUND_ATTACHMENT:
      if (v < 0) {
        return p === P.P_BACKGROUND_IMAGE ? "none"
          : p === P.P_BACKGROUND_POSITION ? "0% 0%"
            : p === P.P_BACKGROUND_SIZE ? "auto"
              : p === P.P_BACKGROUND_REPEAT ? "repeat"
                : p === P.P_BACKGROUND_ORIGIN ? "padding-box"
                  : p === P.P_BACKGROUND_CLIP ? "border-box" : "scroll";
      }
      // A layer list the painter's tables couldn't rebuild has no text here: its value is a row
      // id, not a length.
      if (u === P.U_LIST) return "";
      return lengthText(v, u);
    // The mask longhands besides the image: a list's text comes from the painter's tables (see
    // backgroundLonghandText); without one, each is its initial value.
    case P.P_MASK_REPEAT:
    case P.P_MASK_POSITION:
    case P.P_MASK_SIZE:
    case P.P_MASK_ORIGIN:
    case P.P_MASK_CLIP:
      if (u === P.U_LIST) return "";
      return p === P.P_MASK_REPEAT ? "repeat" : p === P.P_MASK_POSITION ? "0% 0%"
        : p === P.P_MASK_SIZE ? "auto" : "border-box";
    default:
      return u === P.U_EXPR ? exprText(v) : lengthText(v, u);
  }
}

/** One side of a track's minmax() as CSS text. */
/** One will-change row as CSS text; the keywords print before the property names. */
function willChangeText(id: number): string {
  const row = willChangeRows.row(id);
  if (row === null) return "auto";
  const parts: string[] = [];
  for (const entry of row) {
    if (entry === WC_LIST_AUTO) parts.push("auto");
    else if (entry === WC_LIST_CONTENTS) parts.push("contents");
    else if (entry === WC_LIST_SCROLL_POSITION) parts.push("scroll-position");
    else parts.push(P.propCssName(entry));
  }
  return parts.length === 0 ? "auto" : parts.join(", ");
}

function trackSizeText(s: TrackSize): string {
  if (s.kind === P.GT_LEN) return lengthText(s.v, s.u);
  if (s.kind === P.GT_AUTO) return "auto";
  if (s.kind === P.GT_FR) return numberText(s.v) + "fr";
  if (s.kind === P.GT_MIN_CONTENT) return "min-content";
  if (s.kind === P.GT_MAX_CONTENT) return "max-content";
  return s.u === P.U_AUTO ? "fit-content(auto)" : "fit-content(" + lengthText(s.v, s.u) + ")";
}

/** A grid track list as CSS text: `none`, or each track, a plain size standing for its own
 * minmax() (the way browsers print one). */
function trackText(id: number): string {
  const tracks = trackList(id);
  if (tracks === null) return "none";
  let out = "";
  for (const t of tracks) {
    // A bare `<flex>` is minmax(auto, <flex>), which browsers print as the factor alone.
    const a = t.min.kind === P.GT_AUTO && t.max.kind === P.GT_FR ? trackSizeText(t.max) : trackSizeText(t.min);
    const b = trackSizeText(t.max);
    if (out !== "") out += " ";
    out += a === b ? a : "minmax(" + a + ", " + b + ")";
  }
  return out;
}

/** A `box-shadow` value as CSS text: `none`, or the shadows as color, offsets, blur, spread and
 * `inset`, in the order browsers serialize them. */
function shadowText(el: Node, id: number): string {
  const list = shadowList(el, id);
  if (list.length === 0) return "none";
  let s = "";
  for (const sh of list) {
    if (s !== "") s += ", ";
    const color = sh.color < 0 ? el.sv[P.P_COLOR] : sh.color;
    s += colorText(color) + " " + lengthText(sh.dx, P.U_PX) + " " + lengthText(sh.dy, P.U_PX) +
      " " + lengthText(sh.blur, P.U_PX) + " " + lengthText(sh.spread, P.U_PX) + (sh.inset ? " inset" : "");
  }
  return s;
}

/** One text-shadow list as CSS: color, offsets and blur (no spread or `inset`). */
function textShadowText(el: Node, id: number): string {
  const list = shadowList(el, id);
  if (list.length === 0) return "none";
  let s = "";
  for (const sh of list) {
    if (s !== "") s += ", ";
    const color = sh.color < 0 ? el.sv[P.P_COLOR] : sh.color;
    s += colorText(color) + " " + lengthText(sh.dx, P.U_PX) + " " + lengthText(sh.dy, P.U_PX) +
      " " + lengthText(sh.blur, P.U_PX);
  }
  return s;
}

/**
 * A `filter` or `backdrop-filter` value as CSS text: `none`, or the functions in order. Each
 * length is reported in px, and drop-shadow's colour first, as browsers serialize them.
 */
function filterText(el: Node, id: number): string {
  const list = filterList(el, id);
  if (list.length === 0) return "none";
  let s = "";
  for (const op of list) {
    if (s !== "") s += " ";
    switch (op.kind) {
      case P.FK_BLUR:
        s += "blur(" + lengthText(op.a, P.U_PX) + ")";
        break;
      case P.FK_BRIGHTNESS:
        s += "brightness(" + numberText(op.a) + ")";
        break;
      case P.FK_CONTRAST:
        s += "contrast(" + numberText(op.a) + ")";
        break;
      case P.FK_GRAYSCALE:
        s += "grayscale(" + numberText(op.a) + ")";
        break;
      case P.FK_HUE_ROTATE:
        s += "hue-rotate(" + numberText((op.a * 180) / Math.PI) + "deg)";
        break;
      case P.FK_INVERT:
        s += "invert(" + numberText(op.a) + ")";
        break;
      case P.FK_OPACITY:
        s += "opacity(" + numberText(op.a) + ")";
        break;
      case P.FK_SATURATE:
        s += "saturate(" + numberText(op.a) + ")";
        break;
      case P.FK_SEPIA:
        s += "sepia(" + numberText(op.a) + ")";
        break;
      case P.FK_DROP_SHADOW: {
        const color = op.color < 0 ? el.sv[P.P_COLOR] : op.color;
        s += "drop-shadow(" + colorText(color) + " " + lengthText(op.dx, P.U_PX) + " " +
          lengthText(op.dy, P.U_PX) + " " + lengthText(op.blur, P.U_PX) + ")";
        break;
      }
      case P.FK_URL:
        s += "url(#" + (paintUrlAt(op.a) ?? "") + ")";
        break;
      default:
        break;
    }
  }
  return s;
}

/**
 * The computed value of `content` for an element or its generated box: strings quoted, and each
 * attr() resolved from the element the content was generated for.
 */
function contentValue(el: Element, v: number): string {
  if (v === P.CONTENT_NORMAL) return "normal";
  if (v < 0 || v >= tables.contentItems.length) return "none";
  const origin = el.pseudoKind !== P.PE_NONE ? el.parentElement : el;
  return contentCss(tables.contentItems[v], (name) => (origin !== null ? origin.getAttribute(name) : null));
}

/** A container name list as CSS writes it: the names separated by spaces, or `none`. */
function containerNameText(v: number): string {
  if (v < 0 || v >= tables.containerNames.length) return "none";
  return tables.containerNames[v];
}

/** The longhand property ids a shorthand sets, or null when it isn't one native handles. */
function shorthandIds(name: string): number[] | null {
  if (name === "margin") return [P.P_MARGIN_TOP, P.P_MARGIN_RIGHT, P.P_MARGIN_BOTTOM, P.P_MARGIN_LEFT];
  if (name === "padding") return [P.P_PADDING_TOP, P.P_PADDING_RIGHT, P.P_PADDING_BOTTOM, P.P_PADDING_LEFT];
  if (name === "inset") return [P.P_TOP, P.P_RIGHT, P.P_BOTTOM, P.P_LEFT];
  if (name === "border-spacing") return [P.P_BORDER_SPACING_H, P.P_BORDER_SPACING_V];
  if (name === "animation") {
    return [P.P_ANIMATION_DURATION, P.P_ANIMATION_TIMING_FUNCTION, P.P_ANIMATION_DELAY,
      P.P_ANIMATION_ITERATION_COUNT, P.P_ANIMATION_DIRECTION, P.P_ANIMATION_FILL_MODE,
      P.P_ANIMATION_PLAY_STATE, P.P_ANIMATION_NAME];
  }
  if (name === "border-top") return [P.P_BORDER_TOP_WIDTH, P.P_BORDER_TOP_STYLE, P.P_BORDER_TOP_COLOR];
  if (name === "border-right") return [P.P_BORDER_RIGHT_WIDTH, P.P_BORDER_RIGHT_STYLE, P.P_BORDER_RIGHT_COLOR];
  if (name === "border-bottom") return [P.P_BORDER_BOTTOM_WIDTH, P.P_BORDER_BOTTOM_STYLE, P.P_BORDER_BOTTOM_COLOR];
  if (name === "border-left") return [P.P_BORDER_LEFT_WIDTH, P.P_BORDER_LEFT_STYLE, P.P_BORDER_LEFT_COLOR];
  // `border` writes each side's width, style and colour, in that order per side.
  if (name === "border") {
    return [P.P_BORDER_TOP_WIDTH, P.P_BORDER_TOP_STYLE, P.P_BORDER_TOP_COLOR,
      P.P_BORDER_RIGHT_WIDTH, P.P_BORDER_RIGHT_STYLE, P.P_BORDER_RIGHT_COLOR,
      P.P_BORDER_BOTTOM_WIDTH, P.P_BORDER_BOTTOM_STYLE, P.P_BORDER_BOTTOM_COLOR,
      P.P_BORDER_LEFT_WIDTH, P.P_BORDER_LEFT_STYLE, P.P_BORDER_LEFT_COLOR];
  }
  // A logical shorthand sets its start and end longhands, which the runtime settles on the
  // element's own axes.
  if (name === "margin-block") return [P.P_MARGIN_BLOCK_START, P.P_MARGIN_BLOCK_END];
  if (name === "margin-inline") return [P.P_MARGIN_INLINE_START, P.P_MARGIN_INLINE_END];
  if (name === "padding-block") return [P.P_PADDING_BLOCK_START, P.P_PADDING_BLOCK_END];
  if (name === "padding-inline") return [P.P_PADDING_INLINE_START, P.P_PADDING_INLINE_END];
  if (name === "inset-block") return [P.P_INSET_BLOCK_START, P.P_INSET_BLOCK_END];
  if (name === "inset-inline") return [P.P_INSET_INLINE_START, P.P_INSET_INLINE_END];
  // A logical border side writes its width, style and colour longhands; the axis form writes
  // both sides of the axis.
  if (name === "border-block-start") return [P.P_BORDER_BLOCK_START_WIDTH, P.P_BORDER_BLOCK_START_STYLE, P.P_BORDER_BLOCK_START_COLOR];
  if (name === "border-block-end") return [P.P_BORDER_BLOCK_END_WIDTH, P.P_BORDER_BLOCK_END_STYLE, P.P_BORDER_BLOCK_END_COLOR];
  if (name === "border-inline-start") return [P.P_BORDER_INLINE_START_WIDTH, P.P_BORDER_INLINE_START_STYLE, P.P_BORDER_INLINE_START_COLOR];
  if (name === "border-inline-end") return [P.P_BORDER_INLINE_END_WIDTH, P.P_BORDER_INLINE_END_STYLE, P.P_BORDER_INLINE_END_COLOR];
  if (name === "border-block-width") return [P.P_BORDER_BLOCK_START_WIDTH, P.P_BORDER_BLOCK_END_WIDTH];
  if (name === "border-block-style") return [P.P_BORDER_BLOCK_START_STYLE, P.P_BORDER_BLOCK_END_STYLE];
  if (name === "border-block-color") return [P.P_BORDER_BLOCK_START_COLOR, P.P_BORDER_BLOCK_END_COLOR];
  if (name === "border-inline-width") return [P.P_BORDER_INLINE_START_WIDTH, P.P_BORDER_INLINE_END_WIDTH];
  if (name === "border-inline-style") return [P.P_BORDER_INLINE_START_STYLE, P.P_BORDER_INLINE_END_STYLE];
  if (name === "border-inline-color") return [P.P_BORDER_INLINE_START_COLOR, P.P_BORDER_INLINE_END_COLOR];
  if (name === "border-block") {
    return [P.P_BORDER_BLOCK_START_WIDTH, P.P_BORDER_BLOCK_START_STYLE, P.P_BORDER_BLOCK_START_COLOR,
      P.P_BORDER_BLOCK_END_WIDTH, P.P_BORDER_BLOCK_END_STYLE, P.P_BORDER_BLOCK_END_COLOR];
  }
  if (name === "border-inline") {
    return [P.P_BORDER_INLINE_START_WIDTH, P.P_BORDER_INLINE_START_STYLE, P.P_BORDER_INLINE_START_COLOR,
      P.P_BORDER_INLINE_END_WIDTH, P.P_BORDER_INLINE_END_STYLE, P.P_BORDER_INLINE_END_COLOR];
  }
  if (name === "border-width") return [P.P_BORDER_TOP_WIDTH, P.P_BORDER_RIGHT_WIDTH, P.P_BORDER_BOTTOM_WIDTH, P.P_BORDER_LEFT_WIDTH];
  if (name === "border-color") return [P.P_BORDER_TOP_COLOR, P.P_BORDER_RIGHT_COLOR, P.P_BORDER_BOTTOM_COLOR, P.P_BORDER_LEFT_COLOR];
  if (name === "border-style") return [P.P_BORDER_TOP_STYLE, P.P_BORDER_RIGHT_STYLE, P.P_BORDER_BOTTOM_STYLE, P.P_BORDER_LEFT_STYLE];
  if (name === "border-radius") {
    const ids: number[] = [];
    for (const c of RADIUS_CORNERS) {
      ids.push(c[0], c[1]);
    }
    return ids;
  }
  if (name === "gap" || name === "grid-gap") return [P.P_ROW_GAP, P.P_COLUMN_GAP];
  if (name === "overflow") return [P.P_OVERFLOW_X, P.P_OVERFLOW_Y];
  if (name === "overflow-x") return [P.P_OVERFLOW_X];
  if (name === "overflow-y") return [P.P_OVERFLOW_Y];
  if (name === "container") return [P.P_CONTAINER_NAME, P.P_CONTAINER_TYPE];
  if (name === "place-content") return [P.P_ALIGN_CONTENT, P.P_JUSTIFY_CONTENT];
  if (name === "place-items") return [P.P_ALIGN_ITEMS, P.P_JUSTIFY_ITEMS];
  if (name === "place-self") return [P.P_ALIGN_SELF, P.P_JUSTIFY_SELF];
  if (name === "grid") {
    return [P.P_GRID_TEMPLATE_ROWS, P.P_GRID_TEMPLATE_COLUMNS, P.P_GRID_AUTO_ROWS, P.P_GRID_AUTO_COLUMNS, P.P_GRID_AUTO_FLOW];
  }
  if (name === "grid-template") return [P.P_GRID_TEMPLATE_ROWS, P.P_GRID_TEMPLATE_COLUMNS];
  if (name === "background") return [P.P_BACKGROUND_COLOR];
  if (name === "flex") return [P.P_FLEX_GROW, P.P_FLEX_SHRINK, P.P_FLEX_BASIS];
  if (name === "list-style") return [P.P_LIST_STYLE_TYPE, P.P_LIST_STYLE_POSITION, P.P_LIST_STYLE_IMAGE];
  if (name === "outline") return [P.P_OUTLINE_STYLE, P.P_OUTLINE_WIDTH, P.P_OUTLINE_COLOR];
  if (name === "text-decoration") {
    return [P.P_TEXT_DECORATION, P.P_TEXT_DECORATION_STYLE, P.P_TEXT_DECORATION_COLOR, P.P_TEXT_DECORATION_THICKNESS];
  }
  if (name === "text-emphasis") return [P.P_TEXT_EMPHASIS_STYLE, P.P_TEXT_EMPHASIS_COLOR];
  if (name === "text-wrap") return [P.P_TEXT_WRAP_MODE, P.P_TEXT_WRAP_STYLE];
  if (name === "font-synthesis") {
    return [P.P_FONT_SYNTHESIS_WEIGHT, P.P_FONT_SYNTHESIS_STYLE, P.P_FONT_SYNTHESIS_SMALL_CAPS];
  }
  if (name === "font") {
    return [P.P_FONT_STYLE, P.P_FONT_WEIGHT, P.P_FONT_STRETCH, P.P_FONT_SIZE, P.P_LINE_HEIGHT, P.P_FONT_FAMILY];
  }
  if (name === "font-variant") {
    return [P.P_FONT_VARIANT_CAPS, P.P_FONT_VARIANT_LIGATURES, P.P_FONT_VARIANT_NUMERIC,
      P.P_FONT_VARIANT_EAST_ASIAN, P.P_FONT_VARIANT_POSITION, P.P_FONT_VARIANT_ALTERNATES];
  }
  if (name === "grid-column") return [P.P_GRID_COLUMN_START, P.P_GRID_COLUMN_END];
  if (name === "grid-row") return [P.P_GRID_ROW_START, P.P_GRID_ROW_END];
  if (name === "grid-area") return [P.P_GRID_ROW_START, P.P_GRID_COLUMN_START, P.P_GRID_ROW_END, P.P_GRID_COLUMN_END];
  // Multicol's width/count pair with the column height and wrap; the column rule; border-image;
  // and mask are shorthands too, so a read of one reports the value its longhands spell.
  if (name === "columns") return [P.P_COLUMN_WIDTH, P.P_COLUMN_COUNT, P.P_COLUMN_HEIGHT, P.P_COLUMN_WRAP];
  if (name === "column-rule") return [P.P_COLUMN_RULE_WIDTH, P.P_COLUMN_RULE_STYLE, P.P_COLUMN_RULE_COLOR];
  if (name === "border-image") {
    return [P.P_BORDER_IMAGE_SOURCE, P.P_BORDER_IMAGE_SLICE, P.P_BORDER_IMAGE_WIDTH,
      P.P_BORDER_IMAGE_OUTSET, P.P_BORDER_IMAGE_REPEAT];
  }
  if (name === "mask") {
    return [P.P_MASK_IMAGE, P.P_MASK_REPEAT, P.P_MASK_POSITION, P.P_MASK_SIZE, P.P_MASK_ORIGIN, P.P_MASK_CLIP];
  }
  if (name === "transition") return TRANSITION_LONGHANDS;
  if (name === "animation") return ANIMATION_LONGHANDS;
  return null;
}

/**
 * The shorthands `shorthand()` spells in full from their longhands, so a run of numeric
 * declarations may print as one of them in cssText. A shorthand missing here (`flex-flow`,
 * `scroll-margin`, `overscroll-behavior`, `grid`, `background`, ...) has no serializer of its own:
 * grouping it would keep only its first component, so its longhands serialize one by one.
 */
const SERIALIZED_SHORTHANDS: ReadonlySet<string> = new Set([
  "margin", "padding", "inset", "gap",
  "margin-block", "margin-inline", "padding-block", "padding-inline", "inset-block", "inset-inline",
  "border", "border-width", "border-style", "border-color", "border-radius", "border-spacing",
  "border-top", "border-right", "border-bottom", "border-left",
  "border-block", "border-block-start", "border-block-end",
  "border-block-width", "border-block-style", "border-block-color",
  "border-inline", "border-inline-start", "border-inline-end",
  "border-inline-width", "border-inline-style", "border-inline-color",
  "overflow", "place-content", "place-items", "place-self", "grid-column", "grid-row", "grid-area",
  "flex", "list-style", "outline", "text-decoration", "text-emphasis", "container", "text-wrap",
  "font", "font-variant", "font-synthesis", "columns", "column-rule", "border-image", "mask",
  "transition", "animation",
]);

/** Whether two id lists name the same set of longhands. */
function sameIdSet(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (const id of a) if (b.indexOf(id) < 0) return false;
  return true;
}

/**
 * Every shorthand by its longhand ids, widest first, for grouping a run of longhands in cssText.
 * The ids are in the order `shorthand()` reads them (shorthandIds), and a shorthand is kept only
 * when that list is exactly the set its declaration resets (longhandIds), so a run of only some
 * of a shorthand's longhands (five of font's six) serializes them one by one rather than as a
 * shorthand that would reset the others when the text is parsed back.
 */
const NUMERIC_SHORTHANDS: { name: string; ids: number[]; own: number }[] = (() => {
  const out: { name: string; ids: number[]; own: number }[] = [];
  for (const name of SHORTHAND_NAMES) {
    if (!SERIALIZED_SHORTHANDS.has(name)) continue;
    const ids = shorthandIds(name);
    const resets = longhandIds(name);
    if (ids === null || resets === null || ids.length < 2 || !sameIdSet(ids, resets)) continue;
    out.push({ name, ids, own: P.propertyId(name) });
  }
  // A stable sort keeps `gap` before its `grid-gap` spelling when both cover the same pair.
  out.sort((a, b) => b.ids.length - a.ids.length);
  return out;
})();

/** One, two or four values for a box shorthand: equal pairs collapse, as CSS serializes them. */
function boxText(texts: string[], four: boolean): string {
  if (texts.length === 1) return texts[0];
  const t = texts[0];
  const r = texts[1];
  const b = four ? texts[2] : texts[0];
  const l = four ? texts[3] : texts[1];
  if (four && t === r && t === b && t === l) return t;
  if (t === b && r === l) return t + " " + r;
  return texts.join(" ");
}

// ---------------------------------------------------------------------------

/**
 * The style object a script reads and writes: an element's inline declarations, or the computed
 * style getComputedStyle() hands out. The declarations themselves are a `StyleDeclaration`; a
 * script gets that declaration's named-property view (see styleView), which is a Proxy rather
 * than a class instance, so the type a page names is this structural one. Its index signature is
 * the named-property half: `style["margin-left"]` and `style[prop]` name a property too.
 */
export interface CSSStyleDeclaration {
  [key: string]: any;
  cssText: string;
  readonly length: number;
  item(index: number): string;
  getPropertyValue(name: string): string;
  setProperty(name: string, value: any, priority?: string): void;
  removeProperty(name: string): string;
}

/** Whether a stored timing function (a row id) is the ease curve the transition shorthand omits. */
function timingRowIsEase(item: number): boolean {
  const row = animRows.row(item);
  return row === null || (row.length > 0 ? row[0] : P.TF_EASE) === P.TF_EASE;
}

export class StyleDeclaration {
  get [Symbol.toStringTag](): string { return "StyleDeclaration"; }
  private el: Element;
  /** A computed style is read-only and serialized from the element's computed values. */
  private computed: boolean;
  /** The named-property view a script sees (see styleView), made on first use. */
  view: any = null;
  /** The inline declarations, in the order they were set. Unused for a computed style. */
  decls: InlineDecl[] = [];
  /** Whether a style attribute exists, which browsers create at the first write. */
  present = false;

  constructor(el: Element, computed: boolean) {
    this.el = el;
    this.computed = computed;
  }

  get length(): number {
    return this.computed ? P.PROP_COUNT : this.decls.length;
  }
  /** Whether the declaration is a computed style, which script can't write. */
  get isComputed(): boolean {
    return this.computed;
  }
  /** The property name at `index`, for iterating a declaration block. */
  item(index: number): string {
    if (this.computed) return index >= 0 && index < P.PROP_COUNT ? P.PROPERTY_NAMES[index] : "";
    if (index < 0 || index >= this.decls.length) return "";
    const d = this.decls[index];
    return d.prop === undefined ? P.PROPERTY_NAMES[d.p] : d.prop;
  }

  get cssText(): string {
    if (this.computed) return "";
    let s = "";
    // The longhand ids a shorthand has already written, so a later override of one is left out.
    const done: number[] = [];
    for (let i = 0; i < this.decls.length; i++) {
      const d = this.decls[i];
      if (d.prop !== undefined) {
        // A CSS-wide keyword spread over a shorthand's longhands serializes as the shorthand
        // itself when a run of declarations covers every longhand of one at equal priority, as a
        // browser writes `margin: initial;` for the four margins it set.
        const run = this.shorthandRun(i);
        if (run !== null) {
          if (s !== "") s += " ";
          s += run.name + ": " + (d.value === undefined ? "" : d.value) + (d.important ? " !important" : "") + ";";
          i = run.end - 1;
          continue;
        }
        // A declaration kept as text serializes as written.
        if (s !== "") s += " ";
        s += d.prop + ": " + (d.value === undefined ? "" : d.value) + (d.important ? " !important" : "") + ";";
        continue;
      }
      // A run of longhands that exactly spells a shorthand serializes as that shorthand, at the
      // place its first declaration has, as Chrome writes `margin: 1px 2px;`. The widest shorthand
      // the run covers wins, so twelve border longhands print as `border`, not four sides.
      if (done.indexOf(d.p) < 0 && !isRadiusY(d.p) && d.p !== P.P_TEXT_DECORATION_INSET_END && !internalFontSlot(d.p)) {
        const run = this.numericShorthandRun(i);
        if (run !== null) {
          for (const p of run.ids) if (done.indexOf(p) < 0) done.push(p);
          const own = P.propertyId(run.name);
          if (own >= 0 && done.indexOf(own) < 0) done.push(own);
          if (s !== "") s += " ";
          s += run.name + ": " + run.text + (d.important ? " !important" : "") + ";";
          i = run.end - 1;
          continue;
        }
      }
      // A corner's vertical radius is written with its horizontal one.
      // A corner's vertical radius and a decoration inset's end value are written with their
      // partner, not as properties of their own.
      if (isRadiusY(d.p) || d.p === P.P_TEXT_DECORATION_INSET_END) continue;
      // A family declaration also writes the runtime's family-list and fixed-font slots, which
      // share the `font-family` name but hold internal ids: printed, they would read
      // `font-family: 0` and replace the family when the text is parsed back.
      if (internalFontSlot(d.p)) continue;
      // background-position resets its two axis longhands to the unset sentinel, which is no value
      // to write: the position itself carries both axes, and parsing it back resets them again.
      if ((d.p === P.P_BACKGROUND_POSITION_X || d.p === P.P_BACKGROUND_POSITION_Y) && d.u !== P.U_LIST) continue;
      if (done.indexOf(d.p) >= 0) continue;
      if (s !== "") s += " ";
      const corner = cornerOf(d.p);
      const table = this.tableLonghandText(d.p, d.v, d.u);
      let text = table ?? (d.p === P.P_FONT_FAMILY ? this.declaredFamilyText(d.v)
        : d.p === P.P_BOX_SHADOW ? shadowText(this.el, d.v)
        : d.p === P.P_TEXT_SHADOW ? textShadowText(this.el, d.v)
          : d.p === P.P_OVERFLOW_CLIP_MARGIN ? clipMarginCss(this.el, d.v, d.u, false)
            : d.p === P.P_FILTER || d.p === P.P_BACKDROP_FILTER ? filterText(this.el, d.v)
            : valueText(d.p, d.v, d.u, -1));
      if (corner >= 0) {
        const y = this.longhand(RADIUS_CORNERS[corner][1]);
        if (y !== "" && y !== text) text += " " + y;
      }
      s += P.PROPERTY_NAMES[d.p] + ": " + text + (d.important ? " !important" : "") + ";";
    }
    return s;
  }

  /**
   * The shorthand a run of declarations starting at `at` spells: a CSS-wide keyword carried by
   * every longhand of one, at one priority, as `margin: initial` sets the four margins. The widest
   * shorthand the run covers wins, so the twelve longhands of `border: inherit` print as `border`
   * rather than as four side shorthands, and a narrower one covered on the way (`border-top`
   * inside `border`, `grid-template` inside `grid`) gives way to it. Null when no run from `at`
   * covers a shorthand, so its declarations serialize as they stand.
   */
  private shorthandRun(at: number): { name: string; end: number } | null {
    const first = this.decls[at];
    const keyword = first.prop === undefined ? "" : wideKeyword(first.value ?? "");
    if (keyword === "") return null;
    const covered: number[] = [];
    let best: { name: string; end: number } | null = null;
    let bestSize = 0;
    for (let j = at; j < this.decls.length; j++) {
      const d = this.decls[j];
      if (d.prop === undefined || d.important !== first.important) break;
      if (wideKeyword(d.value ?? "") !== keyword) break;
      const ids = longhandIds(d.prop);
      if (ids === null) break;
      for (const p of ids) if (covered.indexOf(p) < 0) covered.push(p);
      const name = shorthandForLonghands(covered);
      // The same set can name two spellings (`gap` and `grid-gap`); the first, and the shortest
      // run that reached it, is the one kept.
      if (name !== null && covered.length > bestSize) {
        best = { name, end: j + 1 };
        bestSize = covered.length;
      }
    }
    return best;
  }

  /**
   * The shorthand a run of numeric declarations starting at `at` exactly spells, with the text it
   * serializes to. The run ends where a declaration kept as text, or one at another priority,
   * begins; the widest shorthand a prefix of it covers is the one kept, so twelve border
   * declarations print as `border` rather than as four side shorthands. Null when no prefix
   * covers a shorthand, so the declarations serialize one by one.
   */
  private numericShorthandRun(at: number): { name: string; ids: number[]; text: string; end: number } | null {
    const first = this.decls[at];
    const covered: number[] = [];
    let best: { name: string; ids: number[]; text: string; end: number } | null = null;
    let bestSize = 0;
    for (let j = at; j < this.decls.length; j++) {
      const d = this.decls[j];
      if (d.prop !== undefined || d.important !== first.important) break;
      // The family list and fixed-font slots ride along with font-family: they join the run
      // without counting as longhands of their own.
      if (internalFontSlot(d.p)) continue;
      if (covered.indexOf(d.p) < 0) covered.push(d.p);
      for (const group of NUMERIC_SHORTHANDS) {
        if (group.ids.length <= bestSize) break;
        if (group.name === "columns") {
          // `columns` resets column-wrap, but its text has no slot for that value, so a run names
          // column-wrap only to agree on priority. A non-auto column-wrap keeps its own
          // `column-wrap: wrap;` declaration: one inside the run ends the run before it, one right
          // after it joins the run and is written after the shorthand, and one before the run
          // forbids the shorthand, which would reset it to auto when the block is parsed back.
          const span = group.ids.filter((id) => id !== P.P_COLUMN_WRAP);
          let all = true;
          for (const p of span) if (covered.indexOf(p) < 0) { all = false; break; }
          const extra = covered.filter((p) => span.indexOf(p) < 0);
          if (!all || extra.length > 1 || (extra.length === 1 && extra[0] !== P.P_COLUMN_WRAP)) continue;
          if (this.textCoversAny(span)) continue;
          // A column-wrap already written earlier in the text stays non-auto only when the
          // shorthand can't override it: an important one beats a normal shorthand.
          const prior = this.priorColumnWrap(at);
          if (prior !== null && !(prior.important && !first.important) &&
            (prior.prop !== undefined || prior.v !== P.CW_AUTO)) continue;
          let wrapAt = -1;
          for (let k = at; k <= j; k++) if (this.decls[k].p === P.P_COLUMN_WRAP) wrapAt = k;
          // A column-wrap right after the run either joins it (its reset value) or ends it, so the
          // run keeps going rather than stopping before it.
          if (wrapAt < 0 && j + 1 < this.decls.length) {
            const next = this.decls[j + 1];
            if (next.prop === undefined && next.p === P.P_COLUMN_WRAP && next.important === first.important) continue;
          }
          const text = this.shorthand(group.name, wrapAt >= 0 ? group.ids : span);
          if (text === "") continue;
          if (wrapAt >= 0 && this.decls[wrapAt].v !== P.CW_AUTO) {
            if (wrapAt === at) continue;
            // The run can't span the wrap declaration: only the longhands before it can spell the
            // shorthand, and they do only when they are all of them.
            const before: number[] = [];
            for (let k = at; k < wrapAt; k++) before.push(this.decls[k].p);
            let complete = true;
            for (const p of span) if (before.indexOf(p) < 0) { complete = false; break; }
            if (!complete) return null;
            best = { name: group.name, ids: span, text, end: wrapAt };
          } else {
            best = { name: group.name, ids: span, text, end: j + 1 };
          }
          bestSize = group.ids.length;
          break;
        }
        const own = group.own >= 0 && group.ids.indexOf(group.own) < 0 && covered.indexOf(group.own) >= 0 ? 1 : 0;
        if (covered.length !== group.ids.length + own) continue;
        let all = true;
        for (const p of group.ids) if (covered.indexOf(p) < 0) { all = false; break; }
        if (!all || this.textCoversAny(group.ids)) continue;
        const text = this.shorthand(group.name, group.ids);
        if (text === "") continue;
        best = { name: group.name, ids: group.ids, text, end: j + 1 };
        bestSize = group.ids.length;
        break;
      }
    }
    return best;
  }

  /** The declaration that wins the cascade for column-wrap before `at`: the nearest `column-wrap`
   *  or `all` declaration at the highest priority, or null when the block has written neither. A
   *  later declaration only wins among ones of its own priority, so an important `all` written
   *  before a normal `column-wrap` is the value that stands. */
  private priorColumnWrap(at: number): InlineDecl | null {
    let best: InlineDecl | null = null;
    for (let i = at - 1; i >= 0; i--) {
      const d = this.decls[i];
      let affects = false;
      if (d.prop !== undefined) {
        const name = d.prop.toLowerCase();
        // `all` resets column-wrap too, at its place in the cascade. `all: inherit` leaves the
        // inherited value standing, which the `columns` shorthand — with no slot for column-wrap —
        // would reset to auto when the block is parsed back, so the shorthand can't be written.
        affects = name === "column-wrap" || name === "all";
      } else {
        affects = d.p === P.P_COLUMN_WRAP;
      }
      if (!affects) continue;
      // Walking back, the first declaration found is the latest at its priority, so a normal one
      // stands until an important one turns up before it.
      if (best === null) best = d;
      if (d.important) {
        best = d;
        break;
      }
    }
    return best;
  }

  /** Whether a declaration kept as text sets one of `ids`. */
  private textCoversAny(ids: number[]): boolean {
    for (const d of this.decls) {
      if (d.prop === undefined) continue;
      const covers = longhandIds(d.prop);
      if (covers === null) continue;
      for (const p of ids) if (covers.indexOf(p) >= 0) return true;
    }
    return false;
  }

  /**
   * Whether the declaration that decides one of `ids` is kept as text, so its value is still to
   * be substituted (a var()) and the shorthand can't be serialized from longhands. The walk goes
   * back from the end, dropping each id a numeric declaration settles, so a text declaration a
   * later one overrode doesn't count.
   */
  private pendingLonghandText(ids: number[]): boolean {
    const pending = ids.slice();
    for (let i = this.decls.length - 1; i >= 0 && pending.length > 0; i--) {
      const d = this.decls[i];
      if (d.prop === undefined) {
        const at = pending.indexOf(d.p);
        if (at >= 0) pending.splice(at, 1);
        continue;
      }
      const covers = longhandIds(d.prop);
      if (covers === null) continue;
      for (let k = pending.length - 1; k >= 0; k--) {
        const p = pending[k];
        if (covers.indexOf(p) < 0) continue;
        // Only a substitution is unreadable; a text value with no var() is the longhand's value
        // and settles it like a compiled one.
        if (hasVar(d.value ?? "")) return true;
        pending.splice(k, 1);
      }
    }
    return false;
  }

  /**
   * A longhand whose value lives in a painter's table, as CSS writes it from the row it names:
   * border-image's source and its four row-backed longhands, and the six mask longhands. Null for
   * any other property, which valueText answers.
   */
  private tableLonghandText(p: number, v: number, u: number): string | null {
    if (p === P.P_BORDER_IMAGE_SOURCE) return u === P.U_NONE ? borderImageSourceText(v) : null;
    if (p === P.P_BORDER_IMAGE_SLICE || p === P.P_BORDER_IMAGE_WIDTH ||
      p === P.P_BORDER_IMAGE_OUTSET || p === P.P_BORDER_IMAGE_REPEAT) {
      if (u !== P.U_LIST) return null;
      const row = borderImageRowOfId(v);
      return row === null ? "" : borderImageLonghandText(p, row);
    }
    // A background longhand's layer list reads back from the row its declaration registered.
    if (u === P.U_LIST) {
      const background = backgroundRowText(p, v);
      if (background !== null) return background;
    }
    const mask = p === P.P_MASK_IMAGE || p === P.P_MASK_REPEAT || p === P.P_MASK_POSITION ||
      p === P.P_MASK_SIZE || p === P.P_MASK_ORIGIN || p === P.P_MASK_CLIP;
    if (!mask) return null;
    if (p === P.P_MASK_IMAGE && u === P.U_NONE) return "none";
    if (u !== P.U_LIST) return null;
    const kind = p === P.P_MASK_IMAGE ? P.BG_IMAGE
      : p === P.P_MASK_REPEAT ? P.BG_REPEAT
        : p === P.P_MASK_POSITION ? P.BG_POSITION
          : p === P.P_MASK_SIZE ? P.BG_SIZE
            : p === P.P_MASK_ORIGIN ? P.BG_ORIGIN : P.BG_CLIP;
    const row = rowOfId(kind, v);
    return row === null ? "" : maskLonghandText(p, row);
  }
  set cssText(text: string) {
    this.setBlock(text);
  }

  /**
   * The priority a declaration of `name` carries: "important" or "". A shorthand's declaration
   * answers for the longhands it covers, as it does for the values it sets, and so does one of
   * its longhands' declarations answer for the shorthand: a shorthand written as its longhands
   * (`place-content: initial`) still carries the priority its declaration was given. A shorthand
   * itself is "important" only when every longhand it covers is set, and each of them at
   * "important": one important longhand beside absent or normal ones leaves the shorthand at the
   * default priority.
   */
  getPropertyPriority(name: string): string {
    if (this.computed) return "";
    const written = name.trim();
    // A custom property name is case-sensitive, and only its own declaration answers.
    if (written.startsWith("--")) {
      for (const d of this.decls) if (d.prop === written) return d.important ? "important" : "";
      return "";
    }
    const lower = written.toLowerCase();
    // The ids the name covers: a property's own id, and every longhand of the shorthand it names.
    const own = P.propertyId(lower);
    const wanted = longhandIds(lower);
    // A name that sets several longhands is a shorthand, and answers for all of them, whether or
    // not it also keeps a slot of its own (`font-synthesis` packs its kinds into one).
    if (wanted !== null && wanted.length > 1)
      return this.shorthandPriority(written, lower, wanted) ? "important" : "";
    // A longhand is important when any declaration covering it is: an important declaration wins
    // over a normal one wherever it sits in the block.
    for (const d of this.decls) {
      if (!d.important) continue;
      if (d.prop === undefined) {
        if (d.p === own || (wanted !== null && wanted.indexOf(d.p) >= 0)) return "important";
        continue;
      }
      if (d.prop === written || d.prop === lower) return "important";
      if (wanted === null) continue;
      const covers = longhandIds(d.prop);
      if (covers === null) continue;
      for (const p of wanted) if (covers.indexOf(p) >= 0) return "important";
    }
    return "";
  }

  /**
   * Whether every longhand a shorthand covers is set, and each at "important". A declaration of
   * the shorthand itself (a var() value kept as text) covers all of them at once; an important
   * declaration wins over a normal one wherever it sits, so a later normal declaration leaves an
   * important one already covering the longhand in force.
   */
  private shorthandPriority(written: string, lower: string, ids: number[]): boolean {
    const important: boolean[] = ids.map(() => false);
    const set: boolean[] = ids.map(() => false);
    for (const d of this.decls) {
      let covers: number[] | null;
      if (d.prop === undefined) covers = [d.p];
      else if (d.prop === written || d.prop === lower) covers = ids;
      else covers = longhandIds(d.prop);
      if (covers === null) continue;
      for (let k = 0; k < ids.length; k++) {
        if (covers.indexOf(ids[k]) < 0) continue;
        if (d.important || !important[k]) important[k] = d.important;
        set[k] = true;
      }
    }
    for (let k = 0; k < ids.length; k++) if (!set[k] || !important[k]) return false;
    return true;
  }

  getPropertyValue(name: string): string {
    // A computed style is a live view: a read settles the pending style work and brings the
    // transitions and animations to the current time, as a browser's read does.
    if (this.computed) flushComputedStyle(this.el);
    const written = name.trim();
    // A custom property name is case-sensitive and never a longhand this build knows.
    if (written.startsWith("--")) {
      const custom = customPropertyName(written);
      return custom === null ? "" : this.customValue(custom);
    }
    // The old webkit flex spellings read back the standard property's value.
    const lower = written.toLowerCase();
    const prop = P.WEBKIT_ALIASES.has(lower) ? lower.slice("-webkit-".length) : lower;
    const ids = shorthandIds(prop);
    if (ids !== null) return this.shorthand(prop, ids);
    const logicalCorner = LOGICAL_CORNER_NAMES.indexOf(prop);
    if (logicalCorner >= 0) {
      // An inline declaration reads back as written, before any writing mode has been applied.
      if (!this.computed) {
        const x = this.longhand(P.P_BORDER_START_START_RADIUS + logicalCorner * 2);
        const y = this.longhand(P.P_BORDER_START_START_RADIUS + logicalCorner * 2 + 1);
        if (x === "") return "";
        return y === "" || y === x ? x : x + " " + y;
      }
      const wm = this.el.sv[P.P_WRITING_MODE];
      const vertical = wm !== P.WM_HORIZONTAL_TB;
      const rtl = this.el.sv[P.P_DIRECTION] === P.DIR_RTL;
      const vlr = wm === P.WM_VERTICAL_LR || wm === P.WM_SIDEWAYS_LR;
      const blockStart = logicalCorner < 2;
      const start = (logicalCorner & 1) === 0;
      let top: boolean;
      let left: boolean;
      if (!vertical) {
        top = blockStart;
        left = rtl ? !start : start;
      } else {
        top = start;
        left = vlr ? blockStart : !blockStart;
      }
      return this.cornerText(top ? (left ? 0 : 1) : (left ? 3 : 2));
    }
    const corner = RADIUS_NAMES.indexOf(prop);
    if (corner >= 0) return this.cornerText(corner);
    // A template with an `auto-fill` or `auto-fit` repeat prints the tracks the last layout
    // resolved it to, since how many copies fit is only known once the box has been laid out.
    if (prop === "grid-template-columns" || prop === "grid-template-rows") {
      const id = P.propertyId(prop);
      if (id >= 0 && this.el.su[id] === P.U_LIST) {
        const list = trackList(this.el.sv[id]);
        const repeats = list !== null && list.some((t) => t.repeat !== undefined);
        const used = prop === "grid-template-columns" ? this.el.gridUsedCols : this.el.gridUsedRows;
        if (repeats && used.length > 0) {
          return used.map((px) => numberText(Math.round(px * 100) / 100) + "px").join(" ");
        }
      }
    }
    // One property, two slots: the block and inline alignments print as one pair.
    if (prop === "scroll-snap-align") {
      const block = this.longhand(P.P_SCROLL_SNAP_ALIGN);
      const inline = this.longhand(P.P_SCROLL_SNAP_ALIGN_INLINE);
      return block === inline ? block : block + " " + inline;
    }
    // One property, two slots: the thumb colour and the track colour print as one pair.
    if (prop === "scrollbar-color") {
      const thumb = this.longhand(P.P_SCROLLBAR_COLOR);
      if (thumb === "" || thumb === "auto") return thumb;
      return thumb + " " + this.longhand(P.P_SCROLLBAR_COLOR_TRACK);
    }
    const p = P.propertyId(prop);
    if (p < 0) return "";
    return this.longhand(p);
  }

  /** A custom property's value: computed, or as set inline. */
  private customValue(prop: string): string {
    // An existing empty custom property serializes as one space, so a script can tell it from a
    // property that isn't there at all (CSS Variables 1, serializing custom properties).
    if (this.computed) {
      const cprops = this.el.cprops;
      if (cprops === null) return "";
      const v = cprops.get(prop);
      if (v === undefined) return "";
      return v === "" ? " " : v;
    }
    for (let i = this.decls.length - 1; i >= 0; i--) {
      const d = this.decls[i];
      if (d.prop !== prop) continue;
      if (d.value === undefined || d.value === "") return " ";
      return d.value;
    }
    return "";
  }

  // The parameters are DOMString in the CSSOM, so a script may pass anything and it is converted
  // rather than refused: null is the empty string ([LegacyNullToEmptyString]) and any other value
  // is stringified, leaving a missing value as the invalid text "undefined" that a browser
  // ignores. The WPT interpolation harness calls setProperty(property, undefined) that way.
  setProperty(name: any, value: any, priority?: any): void {
    if (this.computed) return;
    const written = String(name).trim();
    if (written === "") return;
    // A custom property name is case-sensitive and may be written with escapes; every other
    // property name isn't.
    let prop = written.startsWith("--") ? customPropertyName(written) ?? "" : written.toLowerCase();
    if (P.WEBKIT_ALIASES.has(prop)) prop = prop.slice("-webkit-".length);
    if (prop === "") return;
    const raw = value === null ? "" : String(value);
    const text = raw.trim();
    // An empty string removes the property, but a whitespace-only value is a custom property's
    // empty value and stays as a declaration, as it does in Chrome.
    if (text === "" && (!prop.startsWith("--") || raw === "")) {
      this.removeProperty(prop);
      return;
    }
    const prio = priority === undefined || priority === null ? "" : String(priority);
    this.setDeclaration(prop, text, prio.trim().toLowerCase() === "important");
  }

  removeProperty(name: string): string {
    if (this.computed) return "";
    const written = name.trim();
    let prop = written.startsWith("--") ? customPropertyName(written) ?? "" : written.toLowerCase();
    if (P.WEBKIT_ALIASES.has(prop)) prop = prop.slice("-webkit-".length);
    if (prop === "") return "";
    const old = this.getPropertyValue(prop);
    if (prop.startsWith("--")) {
      let removed = false;
      for (let i = this.decls.length - 1; i >= 0; i--) {
        if (this.decls[i].prop === prop) {
          this.decls.splice(i, 1);
          removed = true;
        }
      }
      if (removed) this.invalidated();
      return old;
    }
    const ids = shorthandIds(prop);
    if (ids !== null) {
      let removed = this.dropText(prop, ids);
      for (const p of ids) removed = this.removeId(p) || removed;
      if (removed) this.invalidated();
      return old;
    }
    const corner = RADIUS_NAMES.indexOf(prop);
    if (corner >= 0) {
      let removed = this.dropText(prop, RADIUS_CORNERS[corner]);
      removed = this.removeId(RADIUS_CORNERS[corner][0]) || removed;
      removed = this.removeId(RADIUS_CORNERS[corner][1]) || removed;
      if (removed) this.invalidated();
      return old;
    }
    const p = P.propertyId(prop);
    if (p < 0) return "";
    const drop = p === P.P_TEXT_DECORATION_INSET ? [p, P.P_TEXT_DECORATION_INSET_END] : [p];
    const removed = this.dropText(prop, drop);
    let any = false;
    for (const id of drop) any = this.removeId(id) || any;
    if (any || removed) {
      this.invalidated();
      return old;
    }
    return "";
  }

  /** Replaces the whole block from a style attribute text; a script can also set cssText. */
  setBlock(text: string): void {
    if (this.computed) return;
    this.decls = [];
    this.present = true;
    for (const d of parseDeclarationBlock(text, fonts, undefined, getSheetContent())) {
      for (const c of d.decls) {
        if (c.prop !== undefined) this.putExpanded(c.prop, c.value === undefined ? "" : c.value, d.important, true);
        else this.put(c.p, c.v, c.u, d.important, true);
      }
      this.noteFamily(d.prop, d.value);
    }
    this.invalidated();
  }

  /** Drops every declaration, for removeAttribute("style"), leaving the attribute absent. */
  clear(): void {
    if (this.computed) return;
    if (this.decls.length === 0 && !this.present) return;
    this.decls = [];
    this.present = false;
    this.invalidated();
  }

  private setDeclaration(prop: string, value: string, important: boolean): void {
    // Writing the value a declaration already holds, at the same priority, changes nothing: a
    // virtual list re-applies the same height to every mounted row each frame. The priority is
    // read through the property name, so a shorthand written as its own longhands answers too.
    // A shorthand's longhands can still disagree under that one answer — `margin: 8px` beside an
    // important `margin-top: 8px` reads back the same value at the same priority — and writing
    // the shorthand sets every longhand, priority included, so only a longhand takes the shortcut.
    const ids = longhandIds(prop);
    const shorthand = ids !== null && ids.length > 1;
    const textCovered = ids !== null && ids.length === 1 && this.textCoversAfter(ids[0], -1);
    // A side written again with the value it holds still has to move after a later declaration
    // of the same side (`margin-top` after `margin-block-start`), so it takes no shortcut either.
    const sideBehind = ids !== null && ids.length === 1 && this.sideBehindLater(ids[0]);
    if (!shorthand && !textCovered && !sideBehind && !this.computed && this.present && this.getPropertyValue(prop) === value &&
      this.getPropertyPriority(prop) === (important ? "important" : "")) return;
    // A system colour's value depends on the element's color-scheme, so a value that names one is
    // held as text too, with the keyword spelled the way CSS serializes it — the computed value
    // resolves the colour, while style.color and cssText show the name.
    const canonical = prop.startsWith("--") ? value : canonicalSystemColors(prop, value);
    // A custom property, or a value that uses one: held as text, compiled when the element's
    // custom properties are known.
    const textImage = prop === "background-image" && hasTextImage(value);
    if (prop.startsWith("--") || hasVar(value) || hasLightDark(value) || hasDeferredCurrentColor(value) || hasModernColor(prop, value) || textImage || canonical !== value) {
      // A value that isn't a <declaration-value> is a parse error: the declaration is dropped.
      if (validDeclarationValue(canonical)) {
        this.putText(prop, canonical, important);
        this.invalidated();
      }
      return;
    }
    const out: Decl[] = [];
    const err = compileValue(prop, value, out, fonts, undefined, getSheetContent());
    // An invalid value leaves the property as it was, as in a browser.
    if (err !== null) return;
    // The value written may spell the declaration the object already holds another way — a
    // settled `scale(1.0000)` against `scale(1)` — so the block the write leaves decides, in its
    // order: it is applied, then compared with the block before it. A write that leaves the block
    // as it was changed nothing; one that puts a declaration back after a later one (`all`, a
    // shorthand) moved it in the cascade and invalidates.
    const before = out.length > 0 ? this.declBlockText() : null;
    for (const d of out) {
      if (d.prop === undefined) {
        this.put(d.p, d.v, d.u, important);
        continue;
      }
      // A CSS-wide keyword compiles to a declaration kept as text, which the style pass resolves
      // against the parent and the initial value once it has the property's longhands in hand.
      this.putExpanded(d.prop, d.value === undefined ? "" : d.value, important);
    }
    this.noteFamily(prop, value);
    if (out.length === 0) return;
    if (before !== null && before === this.declBlockText()) return;
    const compositesOnly = this.compositesOnly(out);
    // A box that already has a transform and no layer of its own moves on the frames after this
    // one: promote it, so those frames composite the layer instead of painting the page (see
    // compositor.ts, promoteTransformLayer).
    if (compositesOnly && this.hasTransformWrite(out) && promoteTransformLayer(this.el)) {
      this.invalidated();
      return;
    }
    this.invalidated(true, compositesOnly);
  }

  /**
   * A write to the inline block changed the `style` attribute, so a rule that tests `[style]` —
   * on the element or on an ancestor chain below it — can match differently, and a restyle root
   * that contains the element can't leave the element's own cascade alone. A child's write is
   * that kind of change even when its root is styled through a containing root (mount.ts's
   * styleSubtrees skips it), so the root's fast walk has to see it (see invalidateStyleOf and
   * fastWalk).
   */
  private invalidated(textMoves: boolean = true, compositorOnly: boolean = false): void {
    noteStyleAttributeChange(this.el);
    // A write on a box outside the document moves nothing in the page — there is no box and
    // nothing paints it — so the restyle is deferred until the subtree is inserted (see
    // invalidateStyleOf and the insert path in dom.ts). A script can still read the style it just
    // wrote before then, so the write is remembered on the box: the read computes it (see
    // flushComputedStyle).
    if (!this.el.isConnected) this.el.styleStale = true;
    invalidateStyleOf(this.el, textMoves, compositorOnly);
  }

  /** Whether this write includes one of the transform-like properties. */
  private hasTransformWrite(out: Decl[]): boolean {
    for (const d of out) {
      if (d.prop !== undefined) continue;
      if (d.p === P.P_TRANSFORM || d.p === P.P_TRANSLATE || d.p === P.P_ROTATE || d.p === P.P_SCALE)
        return true;
    }
    return false;
  }

  /**
   * Whether this write only changes how the element composites: every declaration it made is
   * transform, translate, rotate, scale or opacity, and the transform-likes leave the containing
   * block the element already makes in place — a box that had no transform would move the
   * positioned descendants when it gained one, which is a layout. A frame that changes only these
   * updates the recorded layer instead of repainting the page, the way an animation of the same
   * properties does.
   *
   * A `will-change: transform` layer already makes that containing block, and the last paint
   * recorded the identity transform the compositor moves, so its first transform is a compositor
   * change too: repainting it would replace the whole page's display list for a value the layer
   * can take on its own.
   */
  private compositesOnly(out: Decl[]): boolean {
    for (const d of out) {
      if (d.prop !== undefined) return false; // kept as text: it resolves to something unknown
      if (d.p === P.P_OPACITY) continue;
      if (d.p !== P.P_TRANSFORM && d.p !== P.P_TRANSLATE && d.p !== P.P_ROTATE && d.p !== P.P_SCALE)
        return false;
      if (!hasTransform(this.el) && (willChangeBits(this.el) & LAYER_TRANSFORM) === 0) return false;
    }
    return true;
  }

  /**
   * The whole declaration block as text, in order: what a write that leaves it unchanged writes
   * back is this same string, and any re-ordering, removal or new declaration makes it differ.
   */
  private declBlockText(): string {
    let out = "";
    for (const d of this.decls) {
      if (d.prop !== undefined) out += d.prop + ":" + (d.value === undefined ? "" : d.value);
      else out += "#" + d.p + "=" + d.v + "/" + d.u;
      out += d.important === true ? "!" : ";";
    }
    return out;
  }

  private put(p: number, v: number, u: number, important: boolean, parsed: boolean = false): void {
    this.present = true;
    // In a parsed block the declarations cascade among themselves: an important declaration
    // already setting this property beats a normal one that follows it, so the later declaration
    // is dropped instead of replacing the important value (or its priority) where it stands. A
    // scripted write replaces regardless, as setProperty does.
    if (parsed && !important && this.importantCovers([p])) return;
    // A declaration written for this property name replaces the text one left behind by a
    // var() value of the same property, in the place that declaration had, as a browser keeps a
    // property's position when its value is written again.
    const name = P.PROPERTY_NAMES[p];
    let insertAt = -1;
    for (let i = this.decls.length - 1; i >= 0; i--) {
      const d = this.decls[i];
      if (d.prop !== undefined && d.prop === name) {
        insertAt = i;
        this.decls.splice(i, 1);
      }
    }
    let at = -1;
    for (let i = 0; i < this.decls.length; i++) {
      if (this.decls[i].p === p) { at = i; break; }
    }
    // A write that lands before a shorthand covering it would be put back by the shorthand's
    // expansion, so it is written after that shorthand instead: "margin: var(--m)" then
    // "margin-top: 20px" keeps the 20px.
    // The same holds for a later declaration that settles onto the same used side (a logical
    // `margin-block-start` after `margin-top`): replacing in place would leave the write ahead of
    // it, so it loses the cascade; CSSOM's "set a CSS declaration" moves it to the end instead.
    if (at >= 0 && (this.textCoversAfter(p, at) || this.allResetsAfter(p, at) || this.sideWrittenAfter(p, at + 1))) {
      this.decls.splice(at, 1);
      at = -1;
    }
    if (at >= 0) {
      this.decls[at] = { p, v, u, important };
      return;
    }
    // The old place is only the right one when nothing after it can settle onto the same used
    // side or reset the property: a later logical spelling (`margin-block-start` for
    // `margin-top`) loses to nothing before it, and a later `all` resets every property it
    // affects at its own place in the cascade, so the write has to land after either one, as it
    // did before the text declaration's place was reused.
    if (insertAt >= 0 && !this.textCoversAfter(p, insertAt - 1) && !this.sideWrittenAfter(p, insertAt) &&
      !this.allResetsAfter(p, insertAt - 1)) {
      this.decls.splice(insertAt, 0, { p, v, u, important });
      return;
    }
    this.decls.push({ p, v, u, important });
  }

  /**
   * Whether a declaration from `at` on can settle onto the same used side as `p`, by the
   * element's writing mode: a logical spelling of that side, or the physical one `p` is. The
   * cascade order between them decides which wins, so a write may not move ahead of one.
   */
  private sideWrittenAfter(p: number, at: number): boolean {
    for (let i = at; i < this.decls.length; i++) {
      const d = this.decls[i];
      if (d.prop === undefined) {
        if (sideCompetes(p, d.p)) return true;
        continue;
      }
      const ids = longhandIds(d.prop);
      if (ids === null) continue;
      for (const id of ids) if (sideCompetes(p, id)) return true;
    }
    return false;
  }

  /** Whether `p`'s own declaration has a later declaration of the same used side after it. */
  private sideBehindLater(p: number): boolean {
    for (let i = 0; i < this.decls.length; i++) {
      if (this.decls[i].prop === undefined && this.decls[i].p === p) return this.sideWrittenAfter(p, i + 1);
    }
    return false;
  }

  /** Whether a text shorthand after `at` covers the longhand `p`. */
  private textCoversAfter(p: number, at: number): boolean {
    for (let i = at + 1; i < this.decls.length; i++) {
      const d = this.decls[i];
      if (d.prop === undefined) continue;
      const ids = longhandIds(d.prop);
      if (ids !== null && ids.indexOf(p) >= 0) return true;
    }
    return false;
  }

  /**
   * Whether an `all` declaration after `at` resets the property `p`. `all` applies its keyword to
   * every property at the place the declaration has in the cascade, so a write that lands ahead of
   * it loses to the reset. `direction` is the one property the keyword leaves alone (custom
   * properties never reach here, since a write carries a property id).
   */
  private allResetsAfter(p: number, at: number): boolean {
    if (p === P.P_DIRECTION) return false;
    for (let i = at + 1; i < this.decls.length; i++) {
      const d = this.decls[i];
      if (d.prop === "all") return true;
    }
    return false;
  }

  /**
   * Whether an important declaration in the block sets any of `ids`. An `all` declaration does,
   * for every property the keyword resets (`direction` is the one it leaves alone), and a text
   * shorthand does for the longhands it covers.
   */
  private importantCovers(ids: number[]): boolean {
    for (const d of this.decls) {
      if (!d.important) continue;
      if (d.prop === undefined) {
        if (ids.indexOf(d.p) >= 0) return true;
        continue;
      }
      if (d.prop === "all") {
        if (ids.indexOf(P.P_DIRECTION) < 0) return true;
        continue;
      }
      const covers = longhandIds(d.prop);
      if (covers === null) continue;
      for (const p of ids) if (covers.indexOf(p) >= 0) return true;
    }
    return false;
  }

  /**
   * Sets a declaration, spreading a CSS-wide keyword across the longhands of a shorthand: the
   * keyword is resolved once the property's longhands are in hand, so a read of one of them
   * reports it (`place-content: initial` leaves `align-content: initial`) while the block still
   * serializes the declaration it was written as (`margin: initial;`). Any other value is set as
   * it is.
   */
  private putExpanded(prop: string, value: string, important: boolean, parsed: boolean = false): void {
    const ids = wideKeyword(value) !== "" ? longhandIds(prop) : null;
    if (ids === null) {
      this.putText(prop, value, important, parsed);
      return;
    }
    // The keyword replaces the shorthand's whole declaration, so a var() value kept as text for
    // the shorthand itself is dropped: left in the block, it would still win the cascade and read
    // back over the longhands written here. A parsed block keeps an important one, as it keeps an
    // important longhand that a later shorthand covers, but an important write replaces it.
    // A shorthand packs some of its value into an id of its own beside its longhands
    // (`font-synthesis`'s kinds, `border-spacing`'s pair), so a numeric declaration of that id is
    // replaced too: left in the block, it would serialize as a stale shorthand before the keyword.
    const own = P.propertyId(prop);
    for (let i = this.decls.length - 1; i >= 0; i--) {
      const d = this.decls[i];
      if (d.prop === undefined) {
        if ((d.p === own || ids.indexOf(d.p) >= 0) && !(parsed && d.important && !important))
          this.decls.splice(i, 1);
        continue;
      }
      let same = d.prop === prop;
      if (!same) {
        const other = longhandIds(d.prop);
        if (other !== null) {
          // A declaration of the shorthand itself (written another way), or of the longhands it
          // covers, is replaced; anything covering properties outside it is left in place.
          same = true;
          for (const p of other) if (ids.indexOf(p) < 0) { same = false; break; }
        }
      }
      if (same && !(parsed && d.important && !important)) this.decls.splice(i, 1);
    }
    // A corner radius keeps both its axes under one name, so it is written as one declaration per
    // corner; every other shorthand writes one declaration per longhand that has a CSS name of
    // its own. A shorthand whose longhands are all internal (`border-spacing`) is written as the
    // shorthand itself.
    if (prop === "border-radius") {
      for (const name of RADIUS_NAMES) this.putText(name, value, important, parsed);
      return;
    }
    let wrote = false;
    for (const p of ids) {
      const name = P.PROPERTY_NAMES[p];
      if (P.propertyId(name) !== p) continue;
      this.putText(name, value, important, parsed);
      wrote = true;
    }
    if (!wrote) this.putText(prop, value, important, parsed);
  }

  /**
   * Sets a declaration kept as text. It replaces a numeric declaration of the same property, and
   * a shorthand replaces every longhand it covers, as a shorthand declaration does.
   */
  private putText(prop: string, value: string, important: boolean, parsed: boolean = false): void {
    this.present = true;
    const ids = longhandIds(prop);
    // In a parsed block, a normal declaration that sets only longhands already set by important
    // declarations has nothing left to win: "margin-top: 10px !important; margin: initial" keeps
    // the 10px, and the keyword's normal margin-top adds no declaration to read back over it. A
    // declaration that also sets a longhand no important declaration covers is still written, so
    // the others it sets (a var() shorthand's) resolve as they should.
    if (parsed && !important && ids !== null) {
      let beaten = true;
      for (const p of ids) if (!this.importantCovers([p])) { beaten = false; break; }
      if (beaten) return;
    }
    for (let i = this.decls.length - 1; i >= 0; i--) {
      const d = this.decls[i];
      if (d.prop !== undefined) {
        // A text declaration for the same name is replaced; one for a shorthand that covers a
        // longhand of this declaration is left where it is, so the later one still wins.
        if (d.prop === prop) {
          if (parsed && d.important && !important) return;
          this.decls.splice(i, 1);
        }
        continue;
      }
      // A parsed block keeps an !important longhand that a later shorthand covers, and the
      // cascade decides: "margin-top: 10px !important; margin: var(--m)" keeps 10px. A scripted
      // write of the shorthand replaces the longhands it covers, priority included, as Chrome
      // does: setting "margin" over an important "margin-top" leaves one normal shorthand.
      if (ids !== null && ids.indexOf(d.p) >= 0 && !(parsed && d.important)) this.decls.splice(i, 1);
    }
    this.decls.push({ p: -1, v: 0, u: 0, important, prop, value });
  }

  /** Removes the text declarations that set one of `ids` (or are written as `name`). */
  private dropText(name: string, ids: number[]): boolean {
    let removed = false;
    for (let i = this.decls.length - 1; i >= 0; i--) {
      const d = this.decls[i];
      if (d.prop === undefined) continue;
      let covers = d.prop === name;
      if (!covers) {
        const theirs = longhandIds(d.prop);
        if (theirs !== null) for (const p of ids) if (theirs.indexOf(p) >= 0) covers = true;
      }
      if (covers) {
        this.decls.splice(i, 1);
        removed = true;
      }
    }
    return removed;
  }

  private removeId(p: number): boolean {
    for (let i = 0; i < this.decls.length; i++) {
      if (this.decls[i].p === p) {
        this.decls.splice(i, 1);
        return true;
      }
    }
    return false;
  }

  /** A shorthand's value from its longhands, or "" when some of them aren't set. */
  private shorthand(name: string, ids: number[]): string {
    if (!this.computed) {
      // CSSOM serializes a shorthand only when all its declarations agree on priority; a longhand
      // written at another priority leaves no single value to spell, so the empty string stands.
      if (this.mixedPriority(ids)) return "";
      // A var() value of the shorthand itself is reported as written.
      for (let i = this.decls.length - 1; i >= 0; i--) {
        const d = this.decls[i];
        if (d.prop === name) return d.value === undefined ? "" : d.value;
      }
      // A CSS-wide keyword is the shorthand's value only when every longhand carries the same
      // one; one longhand overridden since the shorthand wrote it leaves no value to spell.
      const wide = this.wideShorthand(ids);
      if (wide !== null) return wide;
      // A longhand still waiting for its var() has no value the shorthand can be spelled from, so
      // the shorthand reads back empty and its other longhands serialize on their own.
      if ((name === "border-image" || name === "mask" || name === "column-rule") && this.pendingLonghandText(ids)) return "";
    }
    if (name === "border-radius") return this.radiusText();
    // border-image and mask keep their values in the painter's tables rather than in one number
    // per longhand, so the runtime modules that own those rows serialize them.
    if (name === "border-image") {
      // An inline shorthand serializes from a full set of longhands, the source among them: with
      // only the slice, width, outset or repeat set, Chrome leaves `border-image` empty and writes
      // those longhands on their own. A source declared as `none` is still a declaration.
      const source = this.computed || this.declaresLonghand(P.P_BORDER_IMAGE_SOURCE);
      return borderImageShorthandText(this.lastValue(P.P_BORDER_IMAGE_SOURCE), (p) => this.borderImageRow(p),
        !this.computed, source);
    }
    if (name === "mask") {
      // An element that sets no mask longhand computes every one to its initial value, which the
      // shorthand spells `none`, as border-image's initial value reads back.
      if (this.computed) {
        let any = false;
        for (const p of ids) if (this.el.su[p] === P.U_LIST) { any = true; break; }
        if (!any) return "none";
      }
      return maskShorthandText((p, kind) => this.maskRow(p, kind));
    }
    // `transition` and `animation` write their lists layer by layer, cycling the shorter ones.
    if (name === "transition" || name === "animation") return this.listShorthand(ids);
    const texts: string[] = [];
    for (const p of ids) {
      const t = this.longhand(p);
      if (t === "") return "";
      texts.push(t);
    }
    if (name === "margin" || name === "padding" || name === "inset" || name === "border-width" || name === "border-color" || name === "border-style" || name === "border-radius") {
      return boxText(texts, name !== "border-radius");
    }
    // A logical border side reads width, style, colour, as the shorthand was written; an axis
    // form writes both sides as one value when they agree.
    if (name === "border-block-start" || name === "border-block-end" || name === "border-inline-start" || name === "border-inline-end") {
      return texts[0] + " " + texts[1] + " " + texts[2];
    }
    if (name === "border-block-width" || name === "border-block-style" || name === "border-block-color" ||
      name === "border-inline-width" || name === "border-inline-style" || name === "border-inline-color") {
      return texts[0] === texts[1] ? texts[0] : texts[0] + " " + texts[1];
    }
    // `border-block` and `border-inline` take one width, style and colour for both sides, so
    // sides that differ have no value to spell: the shorthand reads back empty, as in a browser,
    // and the sides serialize on their own rather than as one value that parses back onto both.
    if (name === "border-block" || name === "border-inline") {
      const start = texts[0] + " " + texts[1] + " " + texts[2];
      const end = texts[3] + " " + texts[4] + " " + texts[5];
      return start === end ? start : "";
    }
    if (name === "border-top" || name === "border-right" || name === "border-bottom" || name === "border-left") {
      return texts[0] + " " + texts[1] + " " + texts[2];
    }
    if (name === "border") {
      const side = texts[0] + " " + texts[1] + " " + texts[2];
      for (let k = 3; k < 12; k += 3) {
        if (texts[k] + " " + texts[k + 1] + " " + texts[k + 2] !== side) return "";
      }
      return side;
    }
    if (name === "gap") return boxText(texts, false);
    // `columns` writes the width then the count, leaving out the ones that are auto, and the
    // column height after a slash when it isn't auto. The wrap keyword has no place in the value.
    if (name === "columns") {
      const width = texts[0] === "auto" ? "" : texts[0];
      const count = texts[1] === "auto" ? "" : texts[1];
      let head = (width + " " + count).trim();
      if (head === "") head = "auto";
      return texts[2] === "auto" ? head : head + " / " + texts[2];
    }
    // `column-rule` leaves out an initial width, style or colour, and spells the all-initial value
    // as `medium`, as Chrome does.
    if (name === "column-rule") {
      const parts: string[] = [];
      // The initial width is the `medium` keyword: leave it out whether the declaration omitted it
      // or spelled `medium`, while `thin`, `thick` and an explicit length keep their own text. A
      // computed width has already resolved the keyword to px, so it is written.
      if (texts[0] !== "medium") parts.push(texts[0]);
      if (texts[1] !== "none") parts.push(texts[1]);
      // The colour sentinel is `currentcolor`, which the inline longhand prints as a transparent
      // colour; the shorthand leaves it out, as Chrome does.
      const colorInitial = this.computed ? texts[2].toLowerCase() === "currentcolor" : this.lastValue(P.P_COLUMN_RULE_COLOR) < 0;
      if (!colorInitial) parts.push(texts[2]);
      return parts.length === 0 ? "medium" : parts.join(" ");
    }
    // A logical shorthand writes its start value, and the end one only when they differ.
    if (name === "margin-block" || name === "margin-inline" || name === "padding-block" ||
      name === "padding-inline" || name === "inset-block" || name === "inset-inline") {
      return texts[0] === texts[1] ? texts[0] : texts[0] + " " + texts[1];
    }
    // overflow serializes both keywords only when the axes differ, as the browser does.
    if (name === "overflow") return texts[0] === texts[1] ? texts[0] : texts[0] + " " + texts[1];
    // `container` writes its names, then the type after a slash.
    if (name === "container") return texts[0] + " / " + texts[1];
    if (name === "flex" || name === "list-style") return texts.join(" ");
    if (name === "font-synthesis") {
      const kinds = ["weight", "style", "small-caps"];
      const parts: string[] = [];
      for (let i = 0; i < kinds.length; i++) if (texts[i] !== "none") parts.push(kinds[i]);
      return parts.length === 0 ? "none" : parts.join(" ");
    }
    // `font` writes the parts that differ from their initial values, then the size (with a line
    // height after a slash when it isn't normal) and the family, as a browser serializes it.
    if (name === "font") {
      const parts: string[] = [];
      if (texts[0] !== "normal") parts.push(texts[0]);
      if (texts[1] !== "400") parts.push(texts[1]);
      // The shorthand writes a stretch percentage as its keyword, and leaves normal out.
      const st = texts[2];
      let stretch = "normal";
      if (st !== "") {
        if (st.endsWith("%")) {
          // A percentage that is no keyword stops the shorthand serializing at all.
          stretch = stretchKeyword(Number(st.slice(0, -1)));
          if (stretch.endsWith("%")) return "";
        } else {
          stretch = st;
        }
      }
      if (stretch !== "normal") parts.push(stretch);
      const size = texts[3] === "" ? "0px" : texts[3];
      parts.push(texts[4] === "normal" ? size : size + " / " + texts[4]);
      parts.push(texts[5]);
      return parts.join(" ");
    }
    // A variant is the longhands that aren't normal, in the order browsers serialize them:
    // ligatures, caps, alternates, numeric, east-asian and position last.
    if (name === "font-variant") {
      const order = [1, 0, 5, 2, 3, 4];
      const parts: string[] = [];
      for (const k of order) if (texts[k] !== "normal") parts.push(texts[k]);
      return parts.length === 0 ? "normal" : parts.join(" ");
    }
    // The emphasis shorthand is the mark, then the colour it draws in.
    if (name === "text-emphasis") return texts[0] + " " + texts[1];
    // A grid placement prints its sides separated by slashes: `1 / span 2`.
    if (name === "grid-column" || name === "grid-row" || name === "grid-area") return texts.join(" / ");
    // A place-* shorthand writes both axes only when they differ.
    if (name === "place-content" || name === "place-items" || name === "place-self") {
      return texts[0] === texts[1] ? texts[0] : texts[0] + " " + texts[1];
    }
    // text-wrap says the mode only when it doesn't wrap, and then the style if it isn't auto.
    if (name === "text-wrap") {
      if (texts[1] === "auto") return texts[0];
      return texts[0] === "nowrap" ? texts[0] + " " + texts[1] : texts[1];
    }
    // border-spacing writes its vertical value only when it differs from the horizontal one.
    if (name === "border-spacing") return texts[0] === texts[1] ? texts[0] : texts[0] + " " + texts[1];
    // Outlines serialize in CSS's order: color, style, width.
    if (name === "outline") return texts[2] + " " + texts[0] + " " + texts[1];
    // A decoration writes its line, then the thickness, style and colour that aren't initial, in
    // that order, as a browser does.
    if (name === "text-decoration") {
      const parts = [texts[0]];
      if (texts[3] !== "auto") parts.push(texts[3]);
      if (texts[1] !== "solid") parts.push(texts[1]);
      const current = this.computed ? this.el.sv[P.P_TEXT_DECORATION_COLOR] < 0 : texts[2].toLowerCase() === "currentcolor";
      if (!current) parts.push(texts[2]);
      return parts.join(" ");
    }
    return texts[0];
  }

  /**
   * The CSS-wide keyword every longhand carries: null when none of them carries one, and "" when
   * only some do, or when the longhands disagree on priority — a keyword beside a value, or two
   * priorities, is no value a shorthand can spell.
   */
  private wideShorthand(ids: number[]): string | null {
    let wide = "";
    let values = false;
    for (const p of ids) {
      const t = this.longhand(p);
      if (t === "") return null;
      const keyword = wideKeyword(t);
      if (keyword === "") {
        values = true;
        continue;
      }
      if (wide !== "" && wide !== keyword) return "";
      wide = keyword;
    }
    if (wide === "") return null;
    if (values) return "";
    // The keyword is the shorthand's value only when each longhand carries it at one priority.
    const priority = this.getPropertyPriority(P.PROPERTY_NAMES[ids[0]]);
    for (let k = 1; k < ids.length; k++) {
      if (this.getPropertyPriority(P.PROPERTY_NAMES[ids[k]]) !== priority) return "";
    }
    return wide;
  }

  /**
   * Whether the declarations a shorthand covers disagree on priority: some longhand's winning
   * declaration is important and another's is normal. Such a shorthand has no value to serialize,
   * since CSSOM serializes a shorthand only when every declaration in the list it covers agrees
   * on the important flag.
   */
  private mixedPriority(ids: number[]): boolean {
    const important: boolean[] = ids.map(() => false);
    const normal: boolean[] = ids.map(() => false);
    for (const d of this.decls) {
      const covers = d.prop === undefined ? [d.p] : longhandIds(d.prop);
      if (covers === null) continue;
      for (let k = 0; k < ids.length; k++) {
        if (covers.indexOf(ids[k]) < 0) continue;
        if (d.important) important[k] = true;
        else normal[k] = true;
      }
    }
    let anyImportant = false;
    let anyNormal = false;
    for (let k = 0; k < ids.length; k++) {
      if (important[k]) anyImportant = true;
      else if (normal[k]) anyNormal = true;
    }
    return anyImportant && anyNormal;
  }

  /** The raw items of a list property set on this object; empty when it isn't set. */
  private listItems(p: number): number[] {
    if (this.computed) return valueList(p, this.el.sv[p], this.el.su[p]);
    for (const d of this.decls) if (d.p === p) return valueList(p, d.v, d.u);
    return [];
  }

  /** A list shorthand: one space-separated group per layer, the shorter lists cycling. */
  private listShorthand(ids: number[]): string {
    const lists: number[][] = [];
    let layers = 0;
    for (const p of ids) {
      const items = this.listItems(p);
      if (items.length === 0) return "";
      lists.push(items);
      if (items.length > layers) layers = items.length;
    }
    // The transition shorthand leaves out, layer by layer, a longhand whose value is its initial
    // one (`ease`, `0s` and `normal`): the omitted value re-parses to the same, and Chrome 158
    // serializes it that way. The duration stays: it is the shorthand's first time, so a layer
    // always writes it.
    const isTransition = ids.indexOf(P.P_TRANSITION_BEHAVIOR) >= 0;
    const durationAt = ids.indexOf(P.P_TRANSITION_DURATION);
    const timingAt = ids.indexOf(P.P_TRANSITION_TIMING_FUNCTION);
    const delayAt = ids.indexOf(P.P_TRANSITION_DELAY);
    const behaviorAt = ids.indexOf(P.P_TRANSITION_BEHAVIOR);
    let out = "";
    for (let i = 0; i < layers; i++) {
      if (i > 0) out += ", ";
      let written = 0;
      for (let k = 0; k < ids.length; k++) {
        const items = lists[k];
        const item = items[i % items.length];
        if (isTransition) {
          // A zero duration goes too, unless the layer has a delay: the shorthand's first time
          // is always the duration, so `opacity 0s 1s` needs the `0s` to parse.
          if (k === durationAt && item === 0) {
            const delayItems = lists[delayAt];
            if (delayItems[i % delayItems.length] === 0) continue;
          }
          // A timing function is a row id, not a kind: compare the row's own kind with ease, so
          // a cubic-bezier, steps() or linear curve that happens to sit in the row ease uses is
          // still written. A layer whose function is omitted re-parses as ease.
          if (k === timingAt && timingRowIsEase(item)) continue;
          if (k === delayAt && item === 0) continue;
          if (k === behaviorAt && item === P.TB_NORMAL) continue;
        }
        if (written > 0) out += " ";
        written++;
        out += itemText(ids[k], item);
      }
    }
    return out;
  }

  /** One corner's radius: "10px", or "10px 20px" when the vertical radius differs. */
  private cornerText(corner: number): string {
    const x = this.longhand(RADIUS_CORNERS[corner][0]);
    const y = this.longhand(RADIUS_CORNERS[corner][1]);
    if (x === "" || y === "") return "";
    return x === y ? x : x + " " + y;
  }

  /** `border-radius`: the four corners, with a slash-separated list when an axis's radii differ. */
  private radiusText(): string {
    const hx: string[] = [];
    const vy: string[] = [];
    for (const c of RADIUS_CORNERS) {
      const x = this.longhand(c[0]);
      const y = this.longhand(c[1]);
      if (x === "" || y === "") return "";
      hx.push(x);
      vy.push(y);
    }
    let elliptical = false;
    for (let k = 0; k < 4; k++) if (hx[k] !== vy[k]) elliptical = true;
    return elliptical ? boxText(hx, true) + " / " + boxText(vy, true) : boxText(hx, true);
  }

  /** One longhand's value from this object: computed, or as set inline. */
  private longhand(p: number): string {
    if (!this.computed) {
      // A var() value of the property itself is reported as written.
      const name = P.PROPERTY_NAMES[p];
      for (let i = this.decls.length - 1; i >= 0; i--) {
        const d = this.decls[i];
        if (d.prop !== undefined && d.prop === name) return d.value === undefined ? "" : d.value;
      }
    }
    // A computed position axis falls back to the background-position row when the longhand
    // doesn't set it; an unset one is 0% (left/top), as the initial value says.
    if ((p === P.P_BACKGROUND_POSITION_X || p === P.P_BACKGROUND_POSITION_Y) && this.computed) {
      const vertical = p === P.P_BACKGROUND_POSITION_Y;
      const own = this.el.sv[p];
      if (this.el.su[p] === P.U_LIST && own >= 0) return backgroundAxisText(own, vertical, this.el);
      const pos = this.el.sv[P.P_BACKGROUND_POSITION];
      if (this.el.su[P.P_BACKGROUND_POSITION] === P.U_LIST && pos >= 0) return backgroundAxisText(pos, vertical, this.el);
      return "0%";
    }
    // A declared family list reads back whole (`serif, monospace`), not just its first family.
    if (p === P.P_FONT_FAMILY && !this.computed) {
      for (const d of this.decls) if (d.prop === undefined && d.p === p) return this.declaredFamilyText(d.v);
    }
    // content is a generated-content list, which needs the element attr() reads from.
    if (p === P.P_CONTENT) return contentValue(this.el, this.computed ? this.el.sv[p] : this.declValue(p));
    if (p === P.P_BOX_SHADOW) {
      if (this.computed) return shadowText(this.el, this.el.sv[p]);
      for (const d of this.decls) if (d.p === p) return shadowText(this.el, d.v);
      return "";
    }
    if (p === P.P_TEXT_SHADOW) {
      if (this.computed) return textShadowText(this.el, this.el.sv[p]);
      for (const d of this.decls) if (d.p === p) return textShadowText(this.el, d.v);
      return "";
    }
    if (p === P.P_FILTER || p === P.P_BACKDROP_FILTER) {
      if (this.computed) return filterText(this.el, this.el.sv[p]);
      for (const d of this.decls) if (d.p === p) return filterText(this.el, d.v);
      return "";
    }
    // The computed transform is the matrix it resolves to, as browsers report it; the specified
    // one is the function list as written, which is what a read of style.transform answers.
    if (p === P.P_TRANSFORM) {
      if (this.computed) return transformCss(this.el);
      for (const d of this.decls) if (d.p === p) return valueText(d.p, d.v, d.u, -1);
      return "";
    }
    if (p === P.P_TRANSFORM_ORIGIN) {
      // A computed origin is resolved against the laid out box; an inline one is reported as
      // written, like every other inline declaration.
      if (this.computed) return originCss(this.el);
      for (const d of this.decls) if (d.p === p) return valueText(d.p, d.v, d.u, -1);
      return "";
    }
    // The individual transform properties compute with their relative lengths resolved, keeping
    // percentages, as browsers report them: `translate` of calc(0.25rem * 4) reads back "16px".
    if (p === P.P_TRANSLATE || p === P.P_ROTATE || p === P.P_SCALE) {
      if (this.computed) return individualCss(this.el, p);
      for (const d of this.decls) if (d.p === p) return valueText(d.p, d.v, d.u, -1);
      return "";
    }
    if (p === P.P_OVERFLOW_CLIP_MARGIN) {
      if (this.computed) return clipMarginCss(this.el, this.el.sv[p], this.el.su[p], true);
      for (const d of this.decls) if (d.p === p) return clipMarginCss(this.el, d.v, d.u, false);
      return "";
    }
    // text-decoration-inset writes its two values as one declaration, and drops the second when
    // both sides share it.
    if (p === P.P_TEXT_DECORATION_INSET) {
      let a: number[] = [0, P.U_AUTO];
      let b: number[] = [0, P.U_AUTO];
      if (this.computed) {
        a = [this.el.sv[p], this.el.su[p]];
        b = [this.el.sv[P.P_TEXT_DECORATION_INSET_END], this.el.su[P.P_TEXT_DECORATION_INSET_END]];
      } else {
        let sawA = false;
        for (const d of this.decls) {
          if (d.p === p) { a = [d.v, d.u]; sawA = true; }
          else if (d.p === P.P_TEXT_DECORATION_INSET_END) b = [d.v, d.u];
        }
        if (!sawA) return "";
      }
      const first = valueText(p, a[0], a[1], -1);
      if (a[0] === b[0] && a[1] === b[1]) return first;
      return first + " " + valueText(p, b[0], b[1], -1);
    }
    // A computed font size is a length, not the keyword it was declared with: `medium` has already
    // been resolved to this family's size (13px for `monospace`, 16px otherwise).
    if (p === P.P_FONT_SIZE && this.computed && this.el.su[p] === P.U_MEDIUM) {
      return lengthText(this.el.sv[p], P.U_PX);
    }
    if (this.computed) {
      // A logical side shares its computed value with the physical side its axes name, so the
      // read comes from that side's slot rather than the logical one, which is only a record of
      // the declaration the cascade saw.
      const physical = logicalPhysicalProp(this.el, p);
      const q = physical >= 0 ? physical : p;
      // A modern colour function's computed value is its own form, not the packed colour.
      const form = this.el.colorForm !== null ? this.el.colorForm.get(q) : undefined;
      if (form !== undefined) return form;
      // A background layer list's text comes from its row, which only the painter's tables know.
      if (bgTextHook !== null) {
        const bgText = bgTextHook(this.el, q);
        if (bgText !== null) return bgText;
      }
      // CSSOM reports the resolved value of a margin or a padding only for a box whose margins
      // and paddings are used: a percentage then reads as the pixels it resolves to against the
      // containing block's inline size, and without a box it keeps the percentage, as Chrome does.
      if (this.el.su[q] === P.U_PCT && hasLayoutBox(this.el) &&
        ((q >= P.P_MARGIN_TOP && q <= P.P_MARGIN_LEFT) || (q >= P.P_PADDING_TOP && q <= P.P_PADDING_LEFT))) {
        const base = containingInlineSize(this.el);
        if (!Number.isNaN(base)) return numberText((base * this.el.sv[q]) / 100) + "px";
      }
      return valueText(q, this.el.sv[q], this.el.su[q], this.el.sv[P.P_COLOR], true);
    }
    // An inline value reads back as it was written: the last declaration naming the property,
    // whether it compiled to numbers or is kept as text (a var() value, a CSS-wide keyword).
    for (let i = this.decls.length - 1; i >= 0; i--) {
      const d = this.decls[i];
      if (d.prop !== undefined) {
        if (P.propertyId(d.prop) === p) return d.value === undefined ? "" : d.value;
        // A corner radius keeps its two axes under one name, so its text answers for either. No
        // other shorthand does: a value it still has to substitute (`margin: var(--m)`) belongs
        // to the shorthand, and stays out of the longhands it will resolve to.
        const axes = cornerAxisIds(d.prop);
        if (axes !== null && axes.indexOf(p) >= 0) return d.value === undefined ? "" : d.value;
        continue;
      }
      if (d.p === p) return this.tableLonghandText(p, d.v, d.u) ?? valueText(p, d.v, d.u, -1);
    }
    return "";
  }

  /** Whether the block still holds a declaration for `p`, numeric or kept as text. */
  private declaresLonghand(p: number): boolean {
    for (let i = this.decls.length - 1; i >= 0; i--) {
      const d = this.decls[i];
      if (d.prop !== undefined) {
        const ids = longhandIds(d.prop);
        if (ids !== null && ids.indexOf(p) >= 0) return true;
        continue;
      }
      if (d.p === p) return true;
    }
    return false;
  }

  /** A value the object holds for `p`: the computed one, or the last inline declaration's. */
  private lastValue(p: number): number {
    if (this.computed) return this.el.sv[p];
    for (let i = this.decls.length - 1; i >= 0; i--) {
      const d = this.decls[i];
      if (d.prop === undefined && d.p === p) return d.v;
    }
    return -1;
  }

  /** A table-backed longhand's row: computed from the element, or from the inline declaration. */
  private declaredRow(p: number, byId: (id: number) => readonly number[] | null,
    fromElement: () => readonly number[] | null): readonly number[] | null {
    if (this.computed) return fromElement();
    for (let i = this.decls.length - 1; i >= 0; i--) {
      const d = this.decls[i];
      if (d.prop !== undefined || d.p !== p) continue;
      return d.u === P.U_LIST ? byId(d.v) : null;
    }
    return null;
  }

  /** A mask longhand's layer row, for serializing the shorthand. */
  private maskRow(p: number, kind: number): readonly number[] | null {
    return this.declaredRow(p, (id) => rowOfId(kind, id), () => rowOfElement(this.el, p, kind));
  }

  /** A border-image longhand's row, for serializing the shorthand. */
  private borderImageRow(p: number): readonly number[] | null {
    return this.declaredRow(p, borderImageRowOfId, () => borderImageRowOfElement(this.el, p));
  }

  /**
   * Keeps the family list a font-family or font declaration was written with on the font-family
   * declaration it compiled to, so the list reads back as written: `"A / B", serif`.
   */
  private noteFamily(prop: string, value: string): void {
    const name = prop.toLowerCase();
    if (name !== "font-family" && name !== "font") return;
    const list = name === "font" ? fontFamilyPart(value) : value;
    if (list === null || wideKeyword(list) !== "" || hasVar(list)) return;
    for (const d of this.decls) if (d.prop === undefined && d.p === P.P_FONT_FAMILY) d.family = familyListCss(list);
  }

  /** The family list an inline font-family (or font) declaration wrote, first family `first`. */
  private declaredFamilyText(first: number): string {
    for (const d of this.decls) if (d.prop === undefined && d.p === P.P_FONT_FAMILY && d.family !== undefined) return d.family;
    let list = 0;
    for (const d of this.decls) if (d.prop === undefined && d.p === P.P_FONT_FAMILY_LIST) list = d.v;
    return familyListText(list, first);
  }

  /** A value set inline: the last declaration for the property, or -1 when unset. */
  private declValue(p: number): number {
    for (const d of this.decls) if (d.p === p) return d.v;
    return -1;
  }

  // --- camelCase properties ---------------------------------------------------

  get display(): string { return this.getPropertyValue('display'); }
  get visibility(): string { return this.getPropertyValue('visibility'); }
  set visibility(value: string) { this.setProperty('visibility', value); }
  set display(value: string) { this.setProperty('display', value); }

  get flexDirection(): string { return this.getPropertyValue('flex-direction'); }
  set flexDirection(value: string) { this.setProperty('flex-direction', value); }

  get justifyContent(): string { return this.getPropertyValue('justify-content'); }
  set justifyContent(value: string) { this.setProperty('justify-content', value); }

  get alignItems(): string { return this.getPropertyValue('align-items'); }
  set alignItems(value: string) { this.setProperty('align-items', value); }

  get rowGap(): string { return this.getPropertyValue('row-gap'); }
  set rowGap(value: string) { this.setProperty('row-gap', value); }

  get columnGap(): string { return this.getPropertyValue('column-gap'); }
  set columnGap(value: string) { this.setProperty('column-gap', value); }

  get flexGrow(): string { return this.getPropertyValue('flex-grow'); }
  set flexGrow(value: string) { this.setProperty('flex-grow', value); }

  get flexShrink(): string { return this.getPropertyValue('flex-shrink'); }
  set flexShrink(value: string) { this.setProperty('flex-shrink', value); }

  get flexBasis(): string { return this.getPropertyValue('flex-basis'); }
  set flexBasis(value: string) { this.setProperty('flex-basis', value); }

  get flexWrap(): string { return this.getPropertyValue('flex-wrap'); }
  set flexWrap(value: string) { this.setProperty('flex-wrap', value); }

  get alignContent(): string { return this.getPropertyValue('align-content'); }
  set alignContent(value: string) { this.setProperty('align-content', value); }

  get gridTemplateColumns(): string { return this.getPropertyValue('grid-template-columns'); }
  set gridTemplateColumns(value: string) { this.setProperty('grid-template-columns', value); }

  get gridTemplateRows(): string { return this.getPropertyValue('grid-template-rows'); }
  set gridTemplateRows(value: string) { this.setProperty('grid-template-rows', value); }

  get gridAutoColumns(): string { return this.getPropertyValue('grid-auto-columns'); }
  set gridAutoColumns(value: string) { this.setProperty('grid-auto-columns', value); }

  get gridAutoRows(): string { return this.getPropertyValue('grid-auto-rows'); }
  set gridAutoRows(value: string) { this.setProperty('grid-auto-rows', value); }

  get gridAutoFlow(): string { return this.getPropertyValue('grid-auto-flow'); }
  set gridAutoFlow(value: string) { this.setProperty('grid-auto-flow', value); }

  get gridTemplateAreas(): string { return this.getPropertyValue('grid-template-areas'); }
  set gridTemplateAreas(value: string) { this.setProperty('grid-template-areas', value); }

  get gridColumn(): string { return this.getPropertyValue('grid-column'); }
  set gridColumn(value: string) { this.setProperty('grid-column', value); }

  get gridRow(): string { return this.getPropertyValue('grid-row'); }
  set gridRow(value: string) { this.setProperty('grid-row', value); }

  get gridColumnStart(): string { return this.getPropertyValue('grid-column-start'); }
  set gridColumnStart(value: string) { this.setProperty('grid-column-start', value); }

  get gridColumnEnd(): string { return this.getPropertyValue('grid-column-end'); }
  set gridColumnEnd(value: string) { this.setProperty('grid-column-end', value); }

  get gridRowStart(): string { return this.getPropertyValue('grid-row-start'); }
  set gridRowStart(value: string) { this.setProperty('grid-row-start', value); }

  get gridRowEnd(): string { return this.getPropertyValue('grid-row-end'); }
  set gridRowEnd(value: string) { this.setProperty('grid-row-end', value); }

  get gridArea(): string { return this.getPropertyValue('grid-area'); }
  set gridArea(value: string) { this.setProperty('grid-area', value); }

  get justifyItems(): string { return this.getPropertyValue('justify-items'); }
  set justifyItems(value: string) { this.setProperty('justify-items', value); }

  get justifySelf(): string { return this.getPropertyValue('justify-self'); }
  set justifySelf(value: string) { this.setProperty('justify-self', value); }

  get placeContent(): string { return this.getPropertyValue('place-content'); }
  set placeContent(value: string) { this.setProperty('place-content', value); }

  get placeItems(): string { return this.getPropertyValue('place-items'); }
  set placeItems(value: string) { this.setProperty('place-items', value); }

  get placeSelf(): string { return this.getPropertyValue('place-self'); }
  set placeSelf(value: string) { this.setProperty('place-self', value); }

  get order(): string { return this.getPropertyValue('order'); }
  set order(value: string) { this.setProperty('order', value); }

  get width(): string { return this.getPropertyValue('width'); }
  set width(value: string) { this.setProperty('width', value); }

  get height(): string { return this.getPropertyValue('height'); }
  set height(value: string) { this.setProperty('height', value); }

  get minWidth(): string { return this.getPropertyValue('min-width'); }
  set minWidth(value: string) { this.setProperty('min-width', value); }

  get maxWidth(): string { return this.getPropertyValue('max-width'); }
  set maxWidth(value: string) { this.setProperty('max-width', value); }

  get minHeight(): string { return this.getPropertyValue('min-height'); }
  set minHeight(value: string) { this.setProperty('min-height', value); }

  get maxHeight(): string { return this.getPropertyValue('max-height'); }
  set maxHeight(value: string) { this.setProperty('max-height', value); }

  get marginTop(): string { return this.getPropertyValue('margin-top'); }
  set marginTop(value: string) { this.setProperty('margin-top', value); }

  get marginRight(): string { return this.getPropertyValue('margin-right'); }
  set marginRight(value: string) { this.setProperty('margin-right', value); }

  get marginBottom(): string { return this.getPropertyValue('margin-bottom'); }
  set marginBottom(value: string) { this.setProperty('margin-bottom', value); }

  get marginLeft(): string { return this.getPropertyValue('margin-left'); }
  set marginLeft(value: string) { this.setProperty('margin-left', value); }

  get paddingTop(): string { return this.getPropertyValue('padding-top'); }
  set paddingTop(value: string) { this.setProperty('padding-top', value); }

  get paddingRight(): string { return this.getPropertyValue('padding-right'); }
  set paddingRight(value: string) { this.setProperty('padding-right', value); }

  get paddingBottom(): string { return this.getPropertyValue('padding-bottom'); }
  set paddingBottom(value: string) { this.setProperty('padding-bottom', value); }

  get paddingLeft(): string { return this.getPropertyValue('padding-left'); }
  set paddingLeft(value: string) { this.setProperty('padding-left', value); }

  get borderTopWidth(): string { return this.getPropertyValue('border-top-width'); }
  set borderTopWidth(value: string) { this.setProperty('border-top-width', value); }

  get borderRightWidth(): string { return this.getPropertyValue('border-right-width'); }
  set borderRightWidth(value: string) { this.setProperty('border-right-width', value); }

  get borderBottomWidth(): string { return this.getPropertyValue('border-bottom-width'); }
  set borderBottomWidth(value: string) { this.setProperty('border-bottom-width', value); }

  get borderLeftWidth(): string { return this.getPropertyValue('border-left-width'); }
  set borderLeftWidth(value: string) { this.setProperty('border-left-width', value); }

  get borderTopColor(): string { return this.getPropertyValue('border-top-color'); }
  set borderTopColor(value: string) { this.setProperty('border-top-color', value); }

  get borderRightColor(): string { return this.getPropertyValue('border-right-color'); }
  set borderRightColor(value: string) { this.setProperty('border-right-color', value); }

  get borderBottomColor(): string { return this.getPropertyValue('border-bottom-color'); }
  set borderBottomColor(value: string) { this.setProperty('border-bottom-color', value); }

  get borderLeftColor(): string { return this.getPropertyValue('border-left-color'); }
  set borderLeftColor(value: string) { this.setProperty('border-left-color', value); }

  get borderRadius(): string { return this.getPropertyValue('border-radius'); }
  set borderRadius(value: string) { this.setProperty('border-radius', value); }

  get borderTopLeftRadius(): string { return this.getPropertyValue('border-top-left-radius'); }
  set borderTopLeftRadius(value: string) { this.setProperty('border-top-left-radius', value); }

  get borderTopRightRadius(): string { return this.getPropertyValue('border-top-right-radius'); }
  set borderTopRightRadius(value: string) { this.setProperty('border-top-right-radius', value); }

  get borderBottomRightRadius(): string { return this.getPropertyValue('border-bottom-right-radius'); }
  set borderBottomRightRadius(value: string) { this.setProperty('border-bottom-right-radius', value); }

  get borderBottomLeftRadius(): string { return this.getPropertyValue('border-bottom-left-radius'); }
  set borderBottomLeftRadius(value: string) { this.setProperty('border-bottom-left-radius', value); }

  get backgroundColor(): string { return this.getPropertyValue('background-color'); }
  set backgroundColor(value: string) { this.setProperty('background-color', value); }

  get color(): string { return this.getPropertyValue('color'); }
  set color(value: string) { this.setProperty('color', value); }

  get fontSize(): string { return this.getPropertyValue('font-size'); }
  set fontSize(value: string) { this.setProperty('font-size', value); }

  get fontWeight(): string { return this.getPropertyValue('font-weight'); }
  set fontWeight(value: string) { this.setProperty('font-weight', value); }

  get lineHeight(): string { return this.getPropertyValue('line-height'); }
  set lineHeight(value: string) { this.setProperty('line-height', value); }

  get textAlign(): string { return this.getPropertyValue('text-align'); }
  set textAlign(value: string) { this.setProperty('text-align', value); }

  get textJustify(): string { return this.getPropertyValue('text-justify'); }
  set textJustify(value: string) { this.setProperty('text-justify', value); }

  get direction(): string { return this.getPropertyValue('direction'); }
  set direction(value: string) { this.setProperty('direction', value); }

  get writingMode(): string { return this.getPropertyValue('writing-mode'); }
  set writingMode(value: string) { this.setProperty('writing-mode', value); }

  get unicodeBidi(): string { return this.getPropertyValue('unicode-bidi'); }
  set unicodeBidi(value: string) { this.setProperty('unicode-bidi', value); }

  get textTransform(): string { return this.getPropertyValue('text-transform'); }
  set textTransform(value: string) { this.setProperty('text-transform', value); }

  get letterSpacing(): string { return this.getPropertyValue('letter-spacing'); }
  set letterSpacing(value: string) { this.setProperty('letter-spacing', value); }

  get wordSpacing(): string { return this.getPropertyValue('word-spacing'); }
  set wordSpacing(value: string) { this.setProperty('word-spacing', value); }

  get textIndent(): string { return this.getPropertyValue('text-indent'); }
  set textIndent(value: string) { this.setProperty('text-indent', value); }

  get tabSize(): string { return this.getPropertyValue('tab-size'); }
  set tabSize(value: string) { this.setProperty('tab-size', value); }

  get textOverflow(): string { return this.getPropertyValue('text-overflow'); }
  set textOverflow(value: string) { this.setProperty('text-overflow', value); }

  get overflowWrap(): string { return this.getPropertyValue('overflow-wrap'); }
  set overflowWrap(value: string) { this.setProperty('overflow-wrap', value); }

  get wordBreak(): string { return this.getPropertyValue('word-break'); }
  set wordBreak(value: string) { this.setProperty('word-break', value); }
  get hyphens(): string { return this.getPropertyValue('hyphens'); }
  set hyphens(value: string) { this.setProperty('hyphens', value); }
  get textWrap(): string { return this.getPropertyValue('text-wrap'); }
  set textWrap(value: string) { this.setProperty('text-wrap', value); }
  get textWrapMode(): string { return this.getPropertyValue('text-wrap-mode'); }
  set textWrapMode(value: string) { this.setProperty('text-wrap-mode', value); }
  get textWrapStyle(): string { return this.getPropertyValue('text-wrap-style'); }
  set textWrapStyle(value: string) { this.setProperty('text-wrap-style', value); }

  get textShadow(): string { return this.getPropertyValue('text-shadow'); }
  set textShadow(value: string) { this.setProperty('text-shadow', value); }

  get cursor(): string { return this.getPropertyValue('cursor'); }
  set cursor(value: string) { this.setProperty('cursor', value); }

  get boxSizing(): string { return this.getPropertyValue('box-sizing'); }
  set boxSizing(value: string) { this.setProperty('box-sizing', value); }

  get opacity(): string { return this.getPropertyValue('opacity'); }
  set opacity(value: string) { this.setProperty('opacity', value); }

  get alignSelf(): string { return this.getPropertyValue('align-self'); }
  set alignSelf(value: string) { this.setProperty('align-self', value); }

  get overflow(): string { return this.getPropertyValue('overflow'); }
  set overflow(value: string) { this.setProperty('overflow', value); }

  get textDecoration(): string { return this.getPropertyValue('text-decoration'); }
  set textDecoration(value: string) { this.setProperty('text-decoration', value); }

  get fontStyle(): string { return this.getPropertyValue('font-style'); }
  set fontStyle(value: string) { this.setProperty('font-style', value); }

  get position(): string { return this.getPropertyValue('position'); }
  set position(value: string) { this.setProperty('position', value); }

  get top(): string { return this.getPropertyValue('top'); }
  set top(value: string) { this.setProperty('top', value); }

  get right(): string { return this.getPropertyValue('right'); }
  set right(value: string) { this.setProperty('right', value); }

  get bottom(): string { return this.getPropertyValue('bottom'); }
  set bottom(value: string) { this.setProperty('bottom', value); }

  get left(): string { return this.getPropertyValue('left'); }
  set left(value: string) { this.setProperty('left', value); }

  get fontFamily(): string { return this.getPropertyValue('font-family'); }
  set fontFamily(value: string) { this.setProperty('font-family', value); }

  get fontFeatureSettings(): string { return this.getPropertyValue('font-feature-settings'); }
  set fontFeatureSettings(value: string) { this.setProperty('font-feature-settings', value); }

  get fontVariationSettings(): string { return this.getPropertyValue('font-variation-settings'); }
  set fontVariationSettings(value: string) { this.setProperty('font-variation-settings', value); }

  get fontSynthesis(): string { return this.getPropertyValue('font-synthesis'); }
  set fontSynthesis(value: string) { this.setProperty('font-synthesis', value); }

  get fontKerning(): string { return this.getPropertyValue('font-kerning'); }
  set fontKerning(value: string) { this.setProperty('font-kerning', value); }

  get fontLanguageOverride(): string { return this.getPropertyValue('font-language-override'); }
  set fontLanguageOverride(value: string) { this.setProperty('font-language-override', value); }

  get fontOpticalSizing(): string { return this.getPropertyValue('font-optical-sizing'); }
  set fontOpticalSizing(value: string) { this.setProperty('font-optical-sizing', value); }

  get fontSizeAdjust(): string { return this.getPropertyValue('font-size-adjust'); }
  set fontSizeAdjust(value: string) { this.setProperty('font-size-adjust', value); }

  get fontStretch(): string { return this.getPropertyValue('font-stretch'); }
  set fontStretch(value: string) { this.setProperty('font-stretch', value); }

  get fontSynthesisWeight(): string { return this.getPropertyValue('font-synthesis-weight'); }
  set fontSynthesisWeight(value: string) { this.setProperty('font-synthesis-weight', value); }

  get fontSynthesisStyle(): string { return this.getPropertyValue('font-synthesis-style'); }
  set fontSynthesisStyle(value: string) { this.setProperty('font-synthesis-style', value); }

  get fontSynthesisSmallCaps(): string { return this.getPropertyValue('font-synthesis-small-caps'); }
  set fontSynthesisSmallCaps(value: string) { this.setProperty('font-synthesis-small-caps', value); }

  get fontVariantEmoji(): string { return this.getPropertyValue('font-variant-emoji'); }
  set fontVariantEmoji(value: string) { this.setProperty('font-variant-emoji', value); }

  get textUnderlinePosition(): string { return this.getPropertyValue('text-underline-position'); }
  set textUnderlinePosition(value: string) { this.setProperty('text-underline-position', value); }

  get textDecorationSkipInk(): string { return this.getPropertyValue('text-decoration-skip-ink'); }
  set textDecorationSkipInk(value: string) { this.setProperty('text-decoration-skip-ink', value); }

  get whiteSpaceCollapse(): string { return this.getPropertyValue('white-space-collapse'); }
  set whiteSpaceCollapse(value: string) { this.setProperty('white-space-collapse', value); }

  get textBoxTrim(): string { return this.getPropertyValue('text-box-trim'); }
  set textBoxTrim(value: string) { this.setProperty('text-box-trim', value); }

  get textBoxEdge(): string { return this.getPropertyValue('text-box-edge'); }
  set textBoxEdge(value: string) { this.setProperty('text-box-edge', value); }

  get initialLetter(): string { return this.getPropertyValue('initial-letter'); }
  set initialLetter(value: string) { this.setProperty('initial-letter', value); }

  get alignmentBaseline(): string { return this.getPropertyValue('alignment-baseline'); }
  set alignmentBaseline(value: string) { this.setProperty('alignment-baseline', value); }

  get baselineShift(): string { return this.getPropertyValue('baseline-shift'); }
  set baselineShift(value: string) { this.setProperty('baseline-shift', value); }

  get dominantBaseline(): string { return this.getPropertyValue('dominant-baseline'); }
  set dominantBaseline(value: string) { this.setProperty('dominant-baseline', value); }

  get fontPalette(): string { return this.getPropertyValue('font-palette'); }
  set fontPalette(value: string) { this.setProperty('font-palette', value); }

  get fontVariant(): string { return this.getPropertyValue('font-variant'); }
  set fontVariant(value: string) { this.setProperty('font-variant', value); }

  get fontVariantCaps(): string { return this.getPropertyValue('font-variant-caps'); }
  set fontVariantCaps(value: string) { this.setProperty('font-variant-caps', value); }

  get fontVariantLigatures(): string { return this.getPropertyValue('font-variant-ligatures'); }
  set fontVariantLigatures(value: string) { this.setProperty('font-variant-ligatures', value); }

  get fontVariantNumeric(): string { return this.getPropertyValue('font-variant-numeric'); }
  set fontVariantNumeric(value: string) { this.setProperty('font-variant-numeric', value); }

  get fontVariantEastAsian(): string { return this.getPropertyValue('font-variant-east-asian'); }
  set fontVariantEastAsian(value: string) { this.setProperty('font-variant-east-asian', value); }

  get fontVariantPosition(): string { return this.getPropertyValue('font-variant-position'); }
  set fontVariantPosition(value: string) { this.setProperty('font-variant-position', value); }

  get fontVariantAlternates(): string { return this.getPropertyValue('font-variant-alternates'); }
  set fontVariantAlternates(value: string) { this.setProperty('font-variant-alternates', value); }

  get whiteSpace(): string { return this.getPropertyValue('white-space'); }
  set whiteSpace(value: string) { this.setProperty('white-space', value); }

  get zIndex(): string { return this.getPropertyValue('z-index'); }
  set zIndex(value: string) { this.setProperty('z-index', value); }

  get appearance(): string { return this.getPropertyValue('appearance'); }
  set appearance(value: string) { this.setProperty('appearance', value); }

  get accentColor(): string { return this.getPropertyValue('accent-color'); }
  set accentColor(value: string) { this.setProperty('accent-color', value); }

  get caretColor(): string { return this.getPropertyValue('caret-color'); }
  set caretColor(value: string) { this.setProperty('caret-color', value); }

  get caretShape(): string { return this.getPropertyValue('caret-shape'); }
  set caretShape(value: string) { this.setProperty('caret-shape', value); }

  get resize(): string { return this.getPropertyValue('resize'); }
  set resize(value: string) { this.setProperty('resize', value); }

  get interactivity(): string { return this.getPropertyValue('interactivity'); }
  set interactivity(value: string) { this.setProperty('interactivity', value); }
  get touchAction(): string { return this.getPropertyValue('touch-action'); }
  set touchAction(value: string) { this.setProperty('touch-action', value); }

  get pointerEvents(): string { return this.getPropertyValue('pointer-events'); }
  set pointerEvents(value: string) { this.setProperty('pointer-events', value); }

  get userSelect(): string { return this.getPropertyValue('user-select'); }
  set userSelect(value: string) { this.setProperty('user-select', value); }

  /** The prefixed spelling of `user-select`, the same property. */
  get webkitUserSelect(): string { return this.getPropertyValue('-webkit-user-select'); }
  set webkitUserSelect(value: string) { this.setProperty('-webkit-user-select', value); }

  get verticalAlign(): string { return this.getPropertyValue('vertical-align'); }
  set verticalAlign(value: string) { this.setProperty('vertical-align', value); }

  get content(): string { return this.getPropertyValue('content'); }
  set content(value: string) { this.setProperty('content', value); }

  get listStyleType(): string { return this.getPropertyValue('list-style-type'); }
  set listStyleType(value: string) { this.setProperty('list-style-type', value); }

  get listStylePosition(): string { return this.getPropertyValue('list-style-position'); }
  set listStylePosition(value: string) { this.setProperty('list-style-position', value); }

  get listStyleImage(): string { return this.getPropertyValue('list-style-image'); }
  set listStyleImage(value: string) { this.setProperty('list-style-image', value); }

  get listStyle(): string { return this.getPropertyValue('list-style'); }
  set listStyle(value: string) { this.setProperty('list-style', value); }

  get outlineStyle(): string { return this.getPropertyValue('outline-style'); }
  set outlineStyle(value: string) { this.setProperty('outline-style', value); }

  get outlineWidth(): string { return this.getPropertyValue('outline-width'); }
  set outlineWidth(value: string) { this.setProperty('outline-width', value); }

  get outlineColor(): string { return this.getPropertyValue('outline-color'); }
  set outlineColor(value: string) { this.setProperty('outline-color', value); }

  get outlineOffset(): string { return this.getPropertyValue('outline-offset'); }
  set outlineOffset(value: string) { this.setProperty('outline-offset', value); }

  get outline(): string { return this.getPropertyValue('outline'); }
  set outline(value: string) { this.setProperty('outline', value); }

  get margin(): string { return this.getPropertyValue('margin'); }
  set margin(value: string) { this.setProperty('margin', value); }

  get padding(): string { return this.getPropertyValue('padding'); }
  set padding(value: string) { this.setProperty('padding', value); }

  get inset(): string { return this.getPropertyValue('inset'); }
  set inset(value: string) { this.setProperty('inset', value); }

  get border(): string { return this.getPropertyValue('border'); }
  set border(value: string) { this.setProperty('border', value); }

  get borderTop(): string { return this.getPropertyValue('border-top'); }
  set borderTop(value: string) { this.setProperty('border-top', value); }

  get borderRight(): string { return this.getPropertyValue('border-right'); }
  set borderRight(value: string) { this.setProperty('border-right', value); }

  get borderBottom(): string { return this.getPropertyValue('border-bottom'); }
  set borderBottom(value: string) { this.setProperty('border-bottom', value); }

  get borderLeft(): string { return this.getPropertyValue('border-left'); }
  set borderLeft(value: string) { this.setProperty('border-left', value); }

  get borderWidth(): string { return this.getPropertyValue('border-width'); }
  set borderWidth(value: string) { this.setProperty('border-width', value); }

  get borderStyle(): string { return this.getPropertyValue('border-style'); }
  set borderStyle(value: string) { this.setProperty('border-style', value); }

  get borderColor(): string { return this.getPropertyValue('border-color'); }
  set borderColor(value: string) { this.setProperty('border-color', value); }

  get boxShadow(): string { return this.getPropertyValue('box-shadow'); }
  set boxShadow(value: string) { this.setProperty('box-shadow', value); }

  get filter(): string { return this.getPropertyValue('filter'); }
  set filter(value: string) { this.setProperty('filter', value); }

  get backdropFilter(): string { return this.getPropertyValue('backdrop-filter'); }
  set backdropFilter(value: string) { this.setProperty('backdrop-filter', value); }

  get mixBlendMode(): string { return this.getPropertyValue('mix-blend-mode'); }
  set mixBlendMode(value: string) { this.setProperty('mix-blend-mode', value); }

  get isolation(): string { return this.getPropertyValue('isolation'); }
  set isolation(value: string) { this.setProperty('isolation', value); }

  get clipPath(): string { return this.getPropertyValue('clip-path'); }
  set clipPath(value: string) { this.setProperty('clip-path', value); }

  get transform(): string { return this.getPropertyValue('transform'); }
  set transform(value: string) { this.setProperty('transform', value); }

  get transformOrigin(): string { return this.getPropertyValue('transform-origin'); }
  set transformOrigin(value: string) { this.setProperty('transform-origin', value); }

  get translate(): string { return this.getPropertyValue('translate'); }
  set translate(value: string) { this.setProperty('translate', value); }

  get rotate(): string { return this.getPropertyValue('rotate'); }
  set rotate(value: string) { this.setProperty('rotate', value); }

  get scale(): string { return this.getPropertyValue('scale'); }
  set scale(value: string) { this.setProperty('scale', value); }

  get background(): string { return this.getPropertyValue('background'); }
  set background(value: string) { this.setProperty('background', value); }

  get maskImage(): string { return this.getPropertyValue('mask-image'); }
  set maskImage(value: string) { this.setProperty('mask-image', value); }

  get maskRepeat(): string { return this.getPropertyValue('mask-repeat'); }
  set maskRepeat(value: string) { this.setProperty('mask-repeat', value); }

  get maskPosition(): string { return this.getPropertyValue('mask-position'); }
  set maskPosition(value: string) { this.setProperty('mask-position', value); }

  get maskSize(): string { return this.getPropertyValue('mask-size'); }
  set maskSize(value: string) { this.setProperty('mask-size', value); }

  get maskOrigin(): string { return this.getPropertyValue('mask-origin'); }
  set maskOrigin(value: string) { this.setProperty('mask-origin', value); }

  get maskClip(): string { return this.getPropertyValue('mask-clip'); }
  set maskClip(value: string) { this.setProperty('mask-clip', value); }

  get mask(): string { return this.getPropertyValue('mask'); }
  set mask(value: string) { this.setProperty('mask', value); }
  get backgroundImage(): string { return this.getPropertyValue('background-image'); }
  set backgroundImage(value: string) { this.setProperty('background-image', value); }

  get backgroundRepeat(): string { return this.getPropertyValue('background-repeat'); }
  set backgroundRepeat(value: string) { this.setProperty('background-repeat', value); }

  get backgroundAttachment(): string { return this.getPropertyValue('background-attachment'); }
  set backgroundAttachment(value: string) { this.setProperty('background-attachment', value); }

  get backgroundPosition(): string { return this.getPropertyValue('background-position'); }
  set backgroundPosition(value: string) { this.setProperty('background-position', value); }

  get backgroundSize(): string { return this.getPropertyValue('background-size'); }
  set backgroundSize(value: string) { this.setProperty('background-size', value); }

  get backgroundOrigin(): string { return this.getPropertyValue('background-origin'); }
  set backgroundOrigin(value: string) { this.setProperty('background-origin', value); }

  get backgroundClip(): string { return this.getPropertyValue('background-clip'); }
  set backgroundClip(value: string) { this.setProperty('background-clip', value); }

  get objectFit(): string { return this.getPropertyValue('object-fit'); }
  set objectFit(value: string) { this.setProperty('object-fit', value); }

  get objectPosition(): string { return this.getPropertyValue('object-position'); }
  set objectPosition(value: string) { this.setProperty('object-position', value); }

  get imageRendering(): string { return this.getPropertyValue('image-rendering'); }
  set imageRendering(value: string) { this.setProperty('image-rendering', value); }

  get imageOrientation(): string { return this.getPropertyValue('image-orientation'); }
  set imageOrientation(value: string) { this.setProperty('image-orientation', value); }

  get container(): string { return this.getPropertyValue('container'); }
  set container(value: string) { this.setProperty('container', value); }

  get containerType(): string { return this.getPropertyValue('container-type'); }
  set containerType(value: string) { this.setProperty('container-type', value); }

  get containerName(): string { return this.getPropertyValue('container-name'); }
  set containerName(value: string) { this.setProperty('container-name', value); }

  get gap(): string { return this.getPropertyValue('gap'); }
  set gap(value: string) { this.setProperty('gap', value); }

  get flex(): string { return this.getPropertyValue('flex'); }
  set flex(value: string) { this.setProperty('flex', value); }

  get font(): string { return this.getPropertyValue('font'); }
  set font(value: string) { this.setProperty('font', value); }

  get overflowX(): string { return this.getPropertyValue('overflow-x'); }
  set overflowX(value: string) { this.setProperty('overflow-x', value); }

  get overflowY(): string { return this.getPropertyValue('overflow-y'); }
  set overflowY(value: string) { this.setProperty('overflow-y', value); }

  get scrollBehavior(): string { return this.getPropertyValue('scroll-behavior'); }
  set scrollBehavior(value: string) { this.setProperty('scroll-behavior', value); }

  get overscrollBehaviorX(): string { return this.getPropertyValue('overscroll-behavior-x'); }
  set overscrollBehaviorX(value: string) { this.setProperty('overscroll-behavior-x', value); }
  get overscrollBehaviorY(): string { return this.getPropertyValue('overscroll-behavior-y'); }
  set overscrollBehaviorY(value: string) { this.setProperty('overscroll-behavior-y', value); }
  get overscrollBehaviorBlock(): string { return this.getPropertyValue('overscroll-behavior-block'); }
  set overscrollBehaviorBlock(value: string) { this.setProperty('overscroll-behavior-block', value); }
  get overscrollBehaviorInline(): string { return this.getPropertyValue('overscroll-behavior-inline'); }
  set overscrollBehaviorInline(value: string) { this.setProperty('overscroll-behavior-inline', value); }
  get scrollbarGutter(): string { return this.getPropertyValue('scrollbar-gutter'); }
  set scrollbarGutter(value: string) { this.setProperty('scrollbar-gutter', value); }
  get scrollbarWidth(): string { return this.getPropertyValue('scrollbar-width'); }
  set scrollbarWidth(value: string) { this.setProperty('scrollbar-width', value); }
  get scrollbarColor(): string { return this.getPropertyValue('scrollbar-color'); }
  set scrollbarColor(value: string) { this.setProperty('scrollbar-color', value); }
  get scrollSnapAlign(): string { return this.getPropertyValue('scroll-snap-align'); }
  set scrollSnapAlign(value: string) { this.setProperty('scroll-snap-align', value); }
  get scrollSnapStop(): string { return this.getPropertyValue('scroll-snap-stop'); }
  set scrollSnapStop(value: string) { this.setProperty('scroll-snap-stop', value); }
  get marginTrim(): string { return this.getPropertyValue('margin-trim'); }
  set marginTrim(value: string) { this.setProperty('margin-trim', value); }
  get contentVisibility(): string { return this.getPropertyValue('content-visibility'); }
  set contentVisibility(value: string) { this.setProperty('content-visibility', value); }
  get boxDecorationBreak(): string { return this.getPropertyValue('box-decoration-break'); }
  set boxDecorationBreak(value: string) { this.setProperty('box-decoration-break', value); }

  // The insets a scroll stops short by, on the box brought into view and on the container.
  get scrollMarginTop(): string { return this.getPropertyValue('scroll-margin-top'); }
  set scrollMarginTop(value: string) { this.setProperty('scroll-margin-top', value); }
  get scrollMarginRight(): string { return this.getPropertyValue('scroll-margin-right'); }
  set scrollMarginRight(value: string) { this.setProperty('scroll-margin-right', value); }
  get scrollMarginBottom(): string { return this.getPropertyValue('scroll-margin-bottom'); }
  set scrollMarginBottom(value: string) { this.setProperty('scroll-margin-bottom', value); }
  get scrollMarginLeft(): string { return this.getPropertyValue('scroll-margin-left'); }
  set scrollMarginLeft(value: string) { this.setProperty('scroll-margin-left', value); }
  get scrollPaddingTop(): string { return this.getPropertyValue('scroll-padding-top'); }
  set scrollPaddingTop(value: string) { this.setProperty('scroll-padding-top', value); }
  get scrollPaddingRight(): string { return this.getPropertyValue('scroll-padding-right'); }
  set scrollPaddingRight(value: string) { this.setProperty('scroll-padding-right', value); }
  get scrollPaddingBottom(): string { return this.getPropertyValue('scroll-padding-bottom'); }
  set scrollPaddingBottom(value: string) { this.setProperty('scroll-padding-bottom', value); }
  get scrollPaddingLeft(): string { return this.getPropertyValue('scroll-padding-left'); }
  set scrollPaddingLeft(value: string) { this.setProperty('scroll-padding-left', value); }
  get scrollMarginBlockStart(): string { return this.getPropertyValue('scroll-margin-block-start'); }
  set scrollMarginBlockStart(value: string) { this.setProperty('scroll-margin-block-start', value); }
  get scrollMarginBlockEnd(): string { return this.getPropertyValue('scroll-margin-block-end'); }
  set scrollMarginBlockEnd(value: string) { this.setProperty('scroll-margin-block-end', value); }
  get scrollMarginInlineStart(): string { return this.getPropertyValue('scroll-margin-inline-start'); }
  set scrollMarginInlineStart(value: string) { this.setProperty('scroll-margin-inline-start', value); }
  get scrollMarginInlineEnd(): string { return this.getPropertyValue('scroll-margin-inline-end'); }
  set scrollMarginInlineEnd(value: string) { this.setProperty('scroll-margin-inline-end', value); }
  get scrollPaddingBlockStart(): string { return this.getPropertyValue('scroll-padding-block-start'); }
  set scrollPaddingBlockStart(value: string) { this.setProperty('scroll-padding-block-start', value); }
  get scrollPaddingBlockEnd(): string { return this.getPropertyValue('scroll-padding-block-end'); }
  set scrollPaddingBlockEnd(value: string) { this.setProperty('scroll-padding-block-end', value); }
  get scrollPaddingInlineStart(): string { return this.getPropertyValue('scroll-padding-inline-start'); }
  set scrollPaddingInlineStart(value: string) { this.setProperty('scroll-padding-inline-start', value); }
  get scrollPaddingInlineEnd(): string { return this.getPropertyValue('scroll-padding-inline-end'); }
  set scrollPaddingInlineEnd(value: string) { this.setProperty('scroll-padding-inline-end', value); }

  get textDecorationLine(): string { return this.getPropertyValue('text-decoration-line'); }
  set textDecorationLine(value: string) { this.setProperty('text-decoration-line', value); }

  get textDecorationStyle(): string { return this.getPropertyValue('text-decoration-style'); }
  set textDecorationStyle(value: string) { this.setProperty('text-decoration-style', value); }

  get textDecorationColor(): string { return this.getPropertyValue('text-decoration-color'); }
  set textDecorationColor(value: string) { this.setProperty('text-decoration-color', value); }

  get textDecorationThickness(): string { return this.getPropertyValue('text-decoration-thickness'); }
  set textDecorationThickness(value: string) { this.setProperty('text-decoration-thickness', value); }

  get textUnderlineOffset(): string { return this.getPropertyValue('text-underline-offset'); }
  set textUnderlineOffset(value: string) { this.setProperty('text-underline-offset', value); }

  get textEmphasis(): string { return this.getPropertyValue('text-emphasis'); }
  set textEmphasis(value: string) { this.setProperty('text-emphasis', value); }

  get textEmphasisStyle(): string { return this.getPropertyValue('text-emphasis-style'); }
  set textEmphasisStyle(value: string) { this.setProperty('text-emphasis-style', value); }

  get textEmphasisColor(): string { return this.getPropertyValue('text-emphasis-color'); }
  set textEmphasisColor(value: string) { this.setProperty('text-emphasis-color', value); }

  get textEmphasisPosition(): string { return this.getPropertyValue('text-emphasis-position'); }
  set textEmphasisPosition(value: string) { this.setProperty('text-emphasis-position', value); }

  get lineClamp(): string { return this.getPropertyValue('line-clamp'); }
  set lineClamp(value: string) { this.setProperty('line-clamp', value); }

  get webkitLineClamp(): string { return this.getPropertyValue('-webkit-line-clamp'); }
  set webkitLineClamp(value: string) { this.setProperty('-webkit-line-clamp', value); }

  get borderTopStyle(): string { return this.getPropertyValue('border-top-style'); }
  set borderTopStyle(value: string) { this.setProperty('border-top-style', value); }

  get borderRightStyle(): string { return this.getPropertyValue('border-right-style'); }
  set borderRightStyle(value: string) { this.setProperty('border-right-style', value); }

  get borderBottomStyle(): string { return this.getPropertyValue('border-bottom-style'); }
  set borderBottomStyle(value: string) { this.setProperty('border-bottom-style', value); }

  get borderLeftStyle(): string { return this.getPropertyValue('border-left-style'); }
  set borderLeftStyle(value: string) { this.setProperty('border-left-style', value); }

  // The rest of the properties this build parses: tables, a float and its clear, the shape a clip
  // leaves, an element's aspect ratio, the SVG paint properties and the regions that drag a window.
  // A property native doesn't parse has no accessor, so naming one is a type error, as the top of
  // the runtime's DOM says.

  get tableLayout(): string { return this.getPropertyValue('table-layout'); }
  set tableLayout(value: string) { this.setProperty('table-layout', value); }

  get borderCollapse(): string { return this.getPropertyValue('border-collapse'); }
  set borderCollapse(value: string) { this.setProperty('border-collapse', value); }

  get borderSpacing(): string { return this.getPropertyValue('border-spacing'); }
  set borderSpacing(value: string) { this.setProperty('border-spacing', value); }

  get captionSide(): string { return this.getPropertyValue('caption-side'); }
  set captionSide(value: string) { this.setProperty('caption-side', value); }

  get emptyCells(): string { return this.getPropertyValue('empty-cells'); }
  set emptyCells(value: string) { this.setProperty('empty-cells', value); }

  get float(): string { return this.getPropertyValue('float'); }
  set float(value: string) { this.setProperty('float', value); }

  // `clear` has no accessor here: the name is the declaration's own clear(), which drops every
  // declaration, so the property is read and written with getPropertyValue() and setProperty().

  get clip(): string { return this.getPropertyValue('clip'); }
  set clip(value: string) { this.setProperty('clip', value); }

  get aspectRatio(): string { return this.getPropertyValue('aspect-ratio'); }
  set aspectRatio(value: string) { this.setProperty('aspect-ratio', value); }

  get fill(): string { return this.getPropertyValue('fill'); }
  set fill(value: string) { this.setProperty('fill', value); }

  get fillOpacity(): string { return this.getPropertyValue('fill-opacity'); }
  set fillOpacity(value: string) { this.setProperty('fill-opacity', value); }

  get fillRule(): string { return this.getPropertyValue('fill-rule'); }
  set fillRule(value: string) { this.setProperty('fill-rule', value); }

  get stroke(): string { return this.getPropertyValue('stroke'); }
  set stroke(value: string) { this.setProperty('stroke', value); }

  get strokeOpacity(): string { return this.getPropertyValue('stroke-opacity'); }
  set strokeOpacity(value: string) { this.setProperty('stroke-opacity', value); }

  get strokeWidth(): string { return this.getPropertyValue('stroke-width'); }
  set strokeWidth(value: string) { this.setProperty('stroke-width', value); }

  get strokeLinecap(): string { return this.getPropertyValue('stroke-linecap'); }
  set strokeLinecap(value: string) { this.setProperty('stroke-linecap', value); }

  get strokeLinejoin(): string { return this.getPropertyValue('stroke-linejoin'); }
  set strokeLinejoin(value: string) { this.setProperty('stroke-linejoin', value); }

  get strokeDasharray(): string { return this.getPropertyValue('stroke-dasharray'); }
  set strokeDasharray(value: string) { this.setProperty('stroke-dasharray', value); }

  get strokeDashoffset(): string { return this.getPropertyValue('stroke-dashoffset'); }
  set strokeDashoffset(value: string) { this.setProperty('stroke-dashoffset', value); }

  get overflowClipMargin(): string { return this.getPropertyValue('overflow-clip-margin'); }
  set overflowClipMargin(value: string) { this.setProperty('overflow-clip-margin', value); }

  get appRegion(): string { return this.getPropertyValue('app-region'); }
  set appRegion(value: string) { this.setProperty('app-region', value); }

  /** The prefixed spelling of `appearance`, the same property. */
  get webkitAppearance(): string { return this.getPropertyValue('-webkit-appearance'); }
  set webkitAppearance(value: string) { this.setProperty('-webkit-appearance', value); }

  // The rest of the properties this build parses, named the way a script writes them. They are
  // written out rather than derived at run time because scriptc has no lowering for a computed
  // accessor on a class (issue 40), and because an accessor is what makes an unparsed property a
  // build error; tests/props.ts fails when a property has no accessor here.

  get transitionProperty(): string { return this.getPropertyValue('transition-property'); }
  set transitionProperty(value: string) { this.setProperty('transition-property', value); }

  get transitionDuration(): string { return this.getPropertyValue('transition-duration'); }
  set transitionDuration(value: string) { this.setProperty('transition-duration', value); }

  get transitionTimingFunction(): string { return this.getPropertyValue('transition-timing-function'); }
  set transitionTimingFunction(value: string) { this.setProperty('transition-timing-function', value); }

  get transitionDelay(): string { return this.getPropertyValue('transition-delay'); }
  set transitionDelay(value: string) { this.setProperty('transition-delay', value); }

  get transitionBehavior(): string { return this.getPropertyValue('transition-behavior'); }
  set transitionBehavior(value: string) { this.setProperty('transition-behavior', value); }

  get animation(): string { return this.getPropertyValue('animation'); }
  set animation(value: string) { this.setProperty('animation', value); }

  get animationName(): string { return this.getPropertyValue('animation-name'); }
  set animationName(value: string) { this.setProperty('animation-name', value); }

  get animationDuration(): string { return this.getPropertyValue('animation-duration'); }
  set animationDuration(value: string) { this.setProperty('animation-duration', value); }

  get animationTimingFunction(): string { return this.getPropertyValue('animation-timing-function'); }
  set animationTimingFunction(value: string) { this.setProperty('animation-timing-function', value); }

  get animationDelay(): string { return this.getPropertyValue('animation-delay'); }
  set animationDelay(value: string) { this.setProperty('animation-delay', value); }

  get animationIterationCount(): string { return this.getPropertyValue('animation-iteration-count'); }
  set animationIterationCount(value: string) { this.setProperty('animation-iteration-count', value); }

  get animationDirection(): string { return this.getPropertyValue('animation-direction'); }
  set animationDirection(value: string) { this.setProperty('animation-direction', value); }

  get animationFillMode(): string { return this.getPropertyValue('animation-fill-mode'); }
  set animationFillMode(value: string) { this.setProperty('animation-fill-mode', value); }

  get animationPlayState(): string { return this.getPropertyValue('animation-play-state'); }
  set animationPlayState(value: string) { this.setProperty('animation-play-state', value); }

  get counterReset(): string { return this.getPropertyValue('counter-reset'); }
  set counterReset(value: string) { this.setProperty('counter-reset', value); }

  get counterIncrement(): string { return this.getPropertyValue('counter-increment'); }
  set counterIncrement(value: string) { this.setProperty('counter-increment', value); }

  get counterSet(): string { return this.getPropertyValue('counter-set'); }
  set counterSet(value: string) { this.setProperty('counter-set', value); }

  get borderImageSource(): string { return this.getPropertyValue('border-image-source'); }
  set borderImageSource(value: string) { this.setProperty('border-image-source', value); }

  get borderImageSlice(): string { return this.getPropertyValue('border-image-slice'); }
  set borderImageSlice(value: string) { this.setProperty('border-image-slice', value); }

  get borderImageWidth(): string { return this.getPropertyValue('border-image-width'); }
  set borderImageWidth(value: string) { this.setProperty('border-image-width', value); }

  get borderImageOutset(): string { return this.getPropertyValue('border-image-outset'); }
  set borderImageOutset(value: string) { this.setProperty('border-image-outset', value); }

  get borderImageRepeat(): string { return this.getPropertyValue('border-image-repeat'); }
  set borderImageRepeat(value: string) { this.setProperty('border-image-repeat', value); }

  get backgroundPositionX(): string { return this.getPropertyValue('background-position-x'); }
  set backgroundPositionX(value: string) { this.setProperty('background-position-x', value); }

  get backgroundPositionY(): string { return this.getPropertyValue('background-position-y'); }
  set backgroundPositionY(value: string) { this.setProperty('background-position-y', value); }

  get transformBox(): string { return this.getPropertyValue('transform-box'); }
  set transformBox(value: string) { this.setProperty('transform-box', value); }

  get transformStyle(): string { return this.getPropertyValue('transform-style'); }
  set transformStyle(value: string) { this.setProperty('transform-style', value); }

  get blockEllipsis(): string { return this.getPropertyValue('block-ellipsis'); }
  set blockEllipsis(value: string) { this.setProperty('block-ellipsis', value); }

  get cursorImage(): string { return this.getPropertyValue('cursor-image'); }
  set cursorImage(value: string) { this.setProperty('cursor-image', value); }

  get cursorImageX(): string { return this.getPropertyValue('cursor-image-x'); }
  set cursorImageX(value: string) { this.setProperty('cursor-image-x', value); }

  get cursorImageY(): string { return this.getPropertyValue('cursor-image-y'); }
  set cursorImageY(value: string) { this.setProperty('cursor-image-y', value); }

  get contain(): string { return this.getPropertyValue('contain'); }
  set contain(value: string) { this.setProperty('contain', value); }

  get gridLanesDirection(): string { return this.getPropertyValue('grid-lanes-direction'); }
  set gridLanesDirection(value: string) { this.setProperty('grid-lanes-direction', value); }

  get gridLanesPack(): string { return this.getPropertyValue('grid-lanes-pack'); }
  set gridLanesPack(value: string) { this.setProperty('grid-lanes-pack', value); }

  get fitTolerance(): string { return this.getPropertyValue('fit-tolerance'); }
  set fitTolerance(value: string) { this.setProperty('fit-tolerance', value); }

  get breakBefore(): string { return this.getPropertyValue('break-before'); }
  set breakBefore(value: string) { this.setProperty('break-before', value); }

  get breakAfter(): string { return this.getPropertyValue('break-after'); }
  set breakAfter(value: string) { this.setProperty('break-after', value); }

  get breakInside(): string { return this.getPropertyValue('break-inside'); }
  set breakInside(value: string) { this.setProperty('break-inside', value); }

  get orphans(): string { return this.getPropertyValue('orphans'); }
  set orphans(value: string) { this.setProperty('orphans', value); }

  get widows(): string { return this.getPropertyValue('widows'); }
  set widows(value: string) { this.setProperty('widows', value); }

  get printColorAdjust(): string { return this.getPropertyValue('print-color-adjust'); }
  set printColorAdjust(value: string) { this.setProperty('print-color-adjust', value); }

  get page(): string { return this.getPropertyValue('page'); }
  set page(value: string) { this.setProperty('page', value); }

  get columnCount(): string { return this.getPropertyValue('column-count'); }
  set columnCount(value: string) { this.setProperty('column-count', value); }

  get columnWidth(): string { return this.getPropertyValue('column-width'); }
  set columnWidth(value: string) { this.setProperty('column-width', value); }

  get columnFill(): string { return this.getPropertyValue('column-fill'); }
  set columnFill(value: string) { this.setProperty('column-fill', value); }

  get columnSpan(): string { return this.getPropertyValue('column-span'); }
  set columnSpan(value: string) { this.setProperty('column-span', value); }

  get columnRuleWidth(): string { return this.getPropertyValue('column-rule-width'); }
  set columnRuleWidth(value: string) { this.setProperty('column-rule-width', value); }

  get columnRuleStyle(): string { return this.getPropertyValue('column-rule-style'); }
  set columnRuleStyle(value: string) { this.setProperty('column-rule-style', value); }

  get columnRuleColor(): string { return this.getPropertyValue('column-rule-color'); }
  set columnRuleColor(value: string) { this.setProperty('column-rule-color', value); }

  get columnHeight(): string { return this.getPropertyValue('column-height'); }
  set columnHeight(value: string) { this.setProperty('column-height', value); }

  get columnWrap(): string { return this.getPropertyValue('column-wrap'); }
  set columnWrap(value: string) { this.setProperty('column-wrap', value); }

  get textOrientation(): string { return this.getPropertyValue('text-orientation'); }
  set textOrientation(value: string) { this.setProperty('text-orientation', value); }

  get lineBreak(): string { return this.getPropertyValue('line-break'); }
  set lineBreak(value: string) { this.setProperty('line-break', value); }

// The logical border sides, as the style object names them.
  get borderBlockStartWidth(): string { return this.getPropertyValue('border-block-start-width'); }
  set borderBlockStartWidth(value: string) { this.setProperty('border-block-start-width', value); }
  get borderBlockEndWidth(): string { return this.getPropertyValue('border-block-end-width'); }
  set borderBlockEndWidth(value: string) { this.setProperty('border-block-end-width', value); }
  get borderInlineStartWidth(): string { return this.getPropertyValue('border-inline-start-width'); }
  set borderInlineStartWidth(value: string) { this.setProperty('border-inline-start-width', value); }
  get borderInlineEndWidth(): string { return this.getPropertyValue('border-inline-end-width'); }
  set borderInlineEndWidth(value: string) { this.setProperty('border-inline-end-width', value); }
  get borderBlockStartStyle(): string { return this.getPropertyValue('border-block-start-style'); }
  set borderBlockStartStyle(value: string) { this.setProperty('border-block-start-style', value); }
  get borderBlockEndStyle(): string { return this.getPropertyValue('border-block-end-style'); }
  set borderBlockEndStyle(value: string) { this.setProperty('border-block-end-style', value); }
  get borderInlineStartStyle(): string { return this.getPropertyValue('border-inline-start-style'); }
  set borderInlineStartStyle(value: string) { this.setProperty('border-inline-start-style', value); }
  get borderInlineEndStyle(): string { return this.getPropertyValue('border-inline-end-style'); }
  set borderInlineEndStyle(value: string) { this.setProperty('border-inline-end-style', value); }
  get borderBlockStartColor(): string { return this.getPropertyValue('border-block-start-color'); }
  set borderBlockStartColor(value: string) { this.setProperty('border-block-start-color', value); }
  get borderBlockEndColor(): string { return this.getPropertyValue('border-block-end-color'); }
  set borderBlockEndColor(value: string) { this.setProperty('border-block-end-color', value); }
  get borderInlineStartColor(): string { return this.getPropertyValue('border-inline-start-color'); }
  set borderInlineStartColor(value: string) { this.setProperty('border-inline-start-color', value); }
  get borderInlineEndColor(): string { return this.getPropertyValue('border-inline-end-color'); }
  set borderInlineEndColor(value: string) { this.setProperty('border-inline-end-color', value); }

  // The logical sizes, as the style object names them.
  get inlineSize(): string { return this.getPropertyValue('inline-size'); }
  set inlineSize(value: string) { this.setProperty('inline-size', value); }
  get blockSize(): string { return this.getPropertyValue('block-size'); }
  set blockSize(value: string) { this.setProperty('block-size', value); }
  get minInlineSize(): string { return this.getPropertyValue('min-inline-size'); }
  set minInlineSize(value: string) { this.setProperty('min-inline-size', value); }
  get minBlockSize(): string { return this.getPropertyValue('min-block-size'); }
  set minBlockSize(value: string) { this.setProperty('min-block-size', value); }
  get maxInlineSize(): string { return this.getPropertyValue('max-inline-size'); }
  set maxInlineSize(value: string) { this.setProperty('max-inline-size', value); }
  get maxBlockSize(): string { return this.getPropertyValue('max-block-size'); }
  set maxBlockSize(value: string) { this.setProperty('max-block-size', value); }
  // The logical corners, as the style object names them.
  get borderStartStartRadius(): string { return this.getPropertyValue('border-start-start-radius'); }
  set borderStartStartRadius(value: string) { this.setProperty('border-start-start-radius', value); }
  get borderStartEndRadius(): string { return this.getPropertyValue('border-start-end-radius'); }
  set borderStartEndRadius(value: string) { this.setProperty('border-start-end-radius', value); }
  get borderEndStartRadius(): string { return this.getPropertyValue('border-end-start-radius'); }
  set borderEndStartRadius(value: string) { this.setProperty('border-end-start-radius', value); }
  get borderEndEndRadius(): string { return this.getPropertyValue('border-end-end-radius'); }
  set borderEndEndRadius(value: string) { this.setProperty('border-end-end-radius', value); }
  get marginBlockStart(): string { return this.getPropertyValue('margin-block-start'); }
  set marginBlockStart(value: string) { this.setProperty('margin-block-start', value); }

  get marginBlockEnd(): string { return this.getPropertyValue('margin-block-end'); }
  set marginBlockEnd(value: string) { this.setProperty('margin-block-end', value); }

  get marginInlineStart(): string { return this.getPropertyValue('margin-inline-start'); }
  set marginInlineStart(value: string) { this.setProperty('margin-inline-start', value); }

  get marginInlineEnd(): string { return this.getPropertyValue('margin-inline-end'); }
  set marginInlineEnd(value: string) { this.setProperty('margin-inline-end', value); }

  get paddingBlockStart(): string { return this.getPropertyValue('padding-block-start'); }
  set paddingBlockStart(value: string) { this.setProperty('padding-block-start', value); }

  get paddingBlockEnd(): string { return this.getPropertyValue('padding-block-end'); }
  set paddingBlockEnd(value: string) { this.setProperty('padding-block-end', value); }

  get paddingInlineStart(): string { return this.getPropertyValue('padding-inline-start'); }
  set paddingInlineStart(value: string) { this.setProperty('padding-inline-start', value); }

  get paddingInlineEnd(): string { return this.getPropertyValue('padding-inline-end'); }
  set paddingInlineEnd(value: string) { this.setProperty('padding-inline-end', value); }

  get insetBlockStart(): string { return this.getPropertyValue('inset-block-start'); }
  set insetBlockStart(value: string) { this.setProperty('inset-block-start', value); }

  get insetBlockEnd(): string { return this.getPropertyValue('inset-block-end'); }
  set insetBlockEnd(value: string) { this.setProperty('inset-block-end', value); }

  get insetInlineStart(): string { return this.getPropertyValue('inset-inline-start'); }
  set insetInlineStart(value: string) { this.setProperty('inset-inline-start', value); }

  get insetInlineEnd(): string { return this.getPropertyValue('inset-inline-end'); }
  set insetInlineEnd(value: string) { this.setProperty('inset-inline-end', value); }

  get animationComposition(): string { return this.getPropertyValue('animation-composition'); }
  set animationComposition(value: string) { this.setProperty('animation-composition', value); }
  get colorInterpolationFilters(): string { return this.getPropertyValue('color-interpolation-filters'); }
  set colorInterpolationFilters(value: string) { this.setProperty('color-interpolation-filters', value); }

  get floodColor(): string { return this.getPropertyValue('flood-color'); }
  set floodColor(value: string) { this.setProperty('flood-color', value); }

  get floodOpacity(): string { return this.getPropertyValue('flood-opacity'); }
  set floodOpacity(value: string) { this.setProperty('flood-opacity', value); }

  get lightingColor(): string { return this.getPropertyValue('lighting-color'); }
  set lightingColor(value: string) { this.setProperty('lighting-color', value); }

  get willChange(): string { return this.getPropertyValue('will-change'); }
  set willChange(value: string) { this.setProperty('will-change', value); }

  get shapeImageThreshold(): string { return this.getPropertyValue('shape-image-threshold'); }
  set shapeImageThreshold(value: string) { this.setProperty('shape-image-threshold', value); }

  get backgroundBlendMode(): string { return this.getPropertyValue('background-blend-mode'); }
  set backgroundBlendMode(value: string) { this.setProperty('background-blend-mode', value); }

  get perspective(): string { return this.getPropertyValue('perspective'); }
  set perspective(value: string) { this.setProperty('perspective', value); }

  get perspectiveOrigin(): string { return this.getPropertyValue('perspective-origin'); }
  set perspectiveOrigin(value: string) { this.setProperty('perspective-origin', value); }

  get backfaceVisibility(): string { return this.getPropertyValue('backface-visibility'); }
  set backfaceVisibility(value: string) { this.setProperty('backface-visibility', value); }

  get textAlignLast(): string { return this.getPropertyValue('text-align-last'); }
  set textAlignLast(value: string) { this.setProperty('text-align-last', value); }
  get colorScheme(): string { return this.getPropertyValue('color-scheme'); }
  set colorScheme(value: string) { this.setProperty('color-scheme', value); }

  get textDecorationInset(): string { return this.getPropertyValue('text-decoration-inset'); }
  set textDecorationInset(value: string) { this.setProperty('text-decoration-inset', value); }

  get scrollMarkerGroup(): string { return this.getPropertyValue('scroll-marker-group'); }
  set scrollMarkerGroup(value: string) { this.setProperty('scroll-marker-group', value); }

  get shapeOutside(): string { return this.getPropertyValue('shape-outside'); }
  set shapeOutside(value: string) { this.setProperty('shape-outside', value); }

  get shapeMargin(): string { return this.getPropertyValue('shape-margin'); }
  set shapeMargin(value: string) { this.setProperty('shape-margin', value); }
  // The transition shorthand: a script writes it as CSS does, and the four longhands it sets are
  // what the declaration keeps and reads back.
  get transition(): string { return this.getPropertyValue('transition'); }
  set transition(value: string) { this.setProperty('transition', value); }

  get scrollSnapType(): string { return this.getPropertyValue('scroll-snap-type'); }
  set scrollSnapType(value: string) { this.setProperty('scroll-snap-type', value); }
}

/**
 * The CSS property name a key of a declaration's view stands for: a custom property as written,
 * a camelCase name in its hyphenated spelling, or else a name the declaration knows — a property
 * or a shorthand over some of them. Null when the key is no property at all, which leaves the
 * declaration's own member to answer it. A script asks for the same few keys over and over, so
 * the answer is kept by key ("" stands for null).
 */
const NAMED_KEYS = new Map<string, string>();

function namedProperty(key: string): string | null {
  const hit = NAMED_KEYS.get(key);
  if (hit !== undefined) return hit === "" ? null : hit;
  let name: string | null;
  // The DOM's alias for `float`, since `float` was a reserved word when it was chosen.
  if (key === "cssFloat") name = "float";
  else {
    let dashed = /[A-Z]/.test(key) ? key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()) : key;
    // A camelCase spelling of a prefixed property drops the leading dash: `webkitUserSelect` is
    // `-webkit-user-select`, as the IDL names it. A custom property is no IDL member of the
    // declaration, so it answers null here; getPropertyValue and setProperty still name it.
    if (!dashed.startsWith("-") && longhandIds("-" + dashed) !== null) dashed = "-" + dashed;
    name = longhandIds(dashed) !== null ? dashed : null;
  }
  NAMED_KEYS.set(key, name === null ? "" : name);
  return name;
}

/** The methods every object inherits from Object.prototype, which `in` reports on a declaration
 *  and which read back as functions (see viewMember). */
const OBJECT_MEMBERS: ReadonlySet<string> = new Set([
  "constructor", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable", "toLocaleString",
  "valueOf", "__defineGetter__", "__defineSetter__", "__lookupGetter__", "__lookupSetter__",
]);

/**
 * Whether the view answers `key`: a property name it knows, one of the declaration's own members,
 * or an index into its declarations. A custom property isn't an IDL member of the declaration, so
 * `in` doesn't see it; its value still reads through getPropertyValue and writes through
 * setProperty.
 */
function viewHas(decl: StyleDeclaration, key: string): boolean {
  if (typeof key !== "string") return false;
  if (namedProperty(key) !== null) return true;
  if (key === "cssText" || key === "length" || key === "item" ||
    key === "getPropertyValue" || key === "setProperty" || key === "removeProperty" ||
    key === "getPropertyPriority" || key === "toString") return true;
  // A browser's declaration inherits from Object.prototype, so `in` finds its members too.
  if (OBJECT_MEMBERS.has(key)) return true;
  const index = arrayIndex(key);
  return index >= 0 && index < decl.length;
}

/** Whether `key` is an own property of the view: a property name it knows, or an index into the
 *  declarations. The declaration's members live on its prototype, so they are not. */
function viewOwns(decl: StyleDeclaration, key: string): boolean {
  const index = arrayIndex(key);
  return namedProperty(key) !== null || (index >= 0 && index < decl.length);
}

/** The array index a key is, or -1 when it isn't one (`"0"`, but not `"00"` or `"1.5"`). */
function arrayIndex(key: string): number {
  if (key === "") return -1;
  const n = Number(key);
  return Number.isInteger(n) && n >= 0 && String(n) === key ? n : -1;
}

/**
 * What the view answers for `key`: a property's value, a custom property's value as written, the
 * property name at an index, or the declaration's own member acting on the declaration the view
 * was made for. `undefined` for a name that is no property at all.
 */
function viewMember(decl: StyleDeclaration, key: string): any {
  const named = typeof key === "string" ? namedProperty(key) : null;
  if (named !== null) return decl.getPropertyValue(named);
  if (typeof key === "string" && key.startsWith("--")) return decl.getPropertyValue(key);
  if (key === "cssText") return decl.cssText;
  if (key === "length") return decl.length;
  if (key === "item") return (index: number) => decl.item(index);
  if (key === "getPropertyValue") return (name: string) => decl.getPropertyValue(name);
  if (key === "setProperty") return (name: string, value: any, priority?: any) => decl.setProperty(name, value, priority);
  if (key === "removeProperty") return (name: string) => decl.removeProperty(name);
  if (key === "getPropertyPriority") return (name: string) => decl.getPropertyPriority(name);
  if (key === "toString") return () => decl.cssText;
  // The members a browser's declaration inherits from Object.prototype read as functions too,
  // answering for the declaration's own keys (its property names and indices).
  if (key === "hasOwnProperty" || key === "propertyIsEnumerable") return (name: any) => viewOwns(decl, String(name));
  if (key === "isPrototypeOf") return (_other: any) => false;
  if (key === "valueOf") return () => decl.view;
  if (key === "toLocaleString") return () => decl.cssText;
  if (key === "constructor") return Object;
  // The view's properties are no accessors a script can look up or redefine: a lookup finds none,
  // and a definition is ignored, as the proxy answers every property itself.
  if (key === "__lookupGetter__" || key === "__lookupSetter__") return (_name: any) => undefined;
  if (key === "__defineGetter__" || key === "__defineSetter__") return (_name: any, _fn: any) => undefined;
  if (typeof key !== "string") return undefined;
  const index = arrayIndex(key);
  if (index >= 0) return decl.item(index);
  return undefined;
}

/** The camelCase IDL spelling of a hyphenated property name (`margin-top` is `marginTop`). */
function camelName(name: string): string {
  const dashed = name.startsWith("-") ? name.slice(1) : name;
  return dashed.replace(/-([a-z0-9])/g, (_m, c: string) => c.toUpperCase());
}

/**
 * Every camelCase name the view answers as a property: the longhands this build has, then the
 * shorthands and spellings it accepts beyond the property table (`transition`, `animation`, the
 * prefixed aliases, `gridColumnGap`), and the DOM's own alias for `float`. The list comes from
 * the shorthands module, so a name the view answers is a name it enumerates. A browser's
 * declaration enumerates the same way, camelCase only — a hyphenated name is readable but is no
 * own key.
 */
let VIEW_NAMES: string[] | null = null;
function viewNames(): string[] {
  if (VIEW_NAMES !== null) return VIEW_NAMES;
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (name: string): void => {
    const cam = camelName(name);
    if (seen.has(cam)) return;
    seen.add(cam);
    out.push(cam);
  };
  for (const name of P.PROPERTY_NAMES) add(name);
  for (const name of extraPropertyNames()) add(name);
  // `float` was a reserved word when the DOM chose its member name, so the view answers
  // `cssFloat` for it; a browser enumerates the alias beside the property.
  add("cssFloat");
  VIEW_NAMES = out;
  return out;
}

/**
 * The named-property view of a declaration, the way a browser's CSSStyleDeclaration answers to a
 * property name a script computes: `style["margin-left"]`, `style.marginLeft`, `style.cssFloat`,
 * `getComputedStyle(el)[prop]`. The declaration's own members (`cssText`, `length`, the methods)
 * answer as they are; every other name is looked up as the property it spells. A name `in` the
 * view is one of those two kinds, and its own descriptor carries the value a read would give. The
 * view's own keys are the indices of the declarations a style holds and every supported
 * camelCase property, as a browser enumerates them.
 * One view is made per declaration and kept on it, so a read costs a field and a trap.
 */
export function styleView(decl: StyleDeclaration): CSSStyleDeclaration {
  const made = decl.view;
  if (made !== null) return made;
  // The proxy stands in front of an empty object rather than the declaration itself: the traps
  // capture the declaration and answer for it (scriptc has no Proxy over a class instance).
  const view: any = new Proxy({} as any, {
    get(_t: any, key: string): any {
      return viewMember(decl, key);
    },
    set(_t: any, key: string, value: any): any {
      if (key === "cssText") {
        decl.setBlock(value === null || value === undefined ? "" : String(value));
        return true;
      }
      if (typeof key === "string" && key.startsWith("--")) {
        decl.setProperty(key, value);
        return true;
      }
      const named = typeof key === "string" ? namedProperty(key) : null;
      if (named !== null) decl.setProperty(named, value);
      return true;
    },
    has(_t: any, key: string): any {
      return viewHas(decl, key);
    },
    deleteProperty(_t: any, key: string): any {
      if (typeof key === "string" && key.startsWith("--")) decl.removeProperty(key);
      else {
        const named = typeof key === "string" ? namedProperty(key) : null;
        if (named !== null) decl.removeProperty(named);
      }
      return true;
    },
    // A browser enumerates a declaration block as an array-like list of its declarations, then
    // every supported property in its camelCase spelling.
    ownKeys(): any {
      const out: string[] = [];
      const length = decl.length;
      for (let i = 0; i < length; i++) out.push(String(i));
      for (const name of viewNames()) out.push(name);
      return out;
    },
    getOwnPropertyDescriptor(_t: any, key: string): any {
      // A browser reports a property name — and an index into the block — as an own data
      // property of the declaration, writable like any other. The declaration's own members
      // (`cssText`, `length`, the methods) live on the interface's prototype, so they have no own
      // descriptor, even though `in` sees them.
      if (typeof key !== "string") return undefined;
      if (!viewOwns(decl, key)) return undefined;
      return { value: viewMember(decl, key), writable: true, enumerable: true, configurable: true };
    },
  });
  decl.view = view;
  return view;
}

/**
 * The computed style of an element, for the properties native supports. Style work that is
 * pending is done first, so a read right after setting a style sees the new value, as in a
 * browser. A pseudo-element argument ("::before"/":before", "::after"/":after", "::marker")
 * reads the generated box; without one, the element's own style.
 */
export function getComputedStyle(el: Element, pseudo: any = ""): CSSStyleDeclaration {
  flushComputedStyle(el);
  const kind = pseudoKindOf(pseudo === null || pseudo === undefined ? "" : String(pseudo));
  if (kind !== P.PE_NONE) {
    const box = pseudoBox(el, kind);
    if (box !== null) return styleView(box.computedStyle);
    // A pseudo-element whose box the cascade didn't make still cascades its rules: --before and
    // after boxes are made only for content, so a read computes the style on a box of its own.
    const made = computePseudoStyle(el, kind);
    if (made !== null) return styleView(made.computedStyle);
  }
  return styleView(el.computedStyle);
}

/**
 * A read of a computed value forces the pending style and layout, as a browser's does, and brings
 * the transitions and animations to the current time: a script at load reads the colours and
 * sizes the page has now, an animated value included.
 */
function flushComputedStyle(el: Element): void {
  if (el.isConnected) flushLayoutHook();
  // The tick runs first: a value that moved may leave the style pass below with an inherited
  // change to hand down.
  animationTick();
  // The pass starts at the page, or — for an element outside it — at the outermost element a
  // detached tree has.
  let root: any = el;
  // A shadow tree s element has no parentElement — its parent is the root — so the walk to the
  // page goes on through the host, and the pass styles the whole page rather than that element
  // alone as if it were the document root.
  for (;;) {
    const parent = root.parentElement;
    if (parent !== null) { root = parent; continue; }
    const up = root.parentNode;
    if (up instanceof ShadowRoot) { root = up.host; continue; }
    break;
  }
  if (dirty.style) {
    // A detached tree isn't the page's, so reading it leaves the page's own style work pending;
    // clearing the flag here would skip it and paint stale styles. The flag goes before the
    // pass, so a request made during it (a moved inherited animation value) stays. The detached
    // pass leaves the page's own pass state — the query containers whose sizes later layout
    // checks, its counters, its sheets — as it found it (see computeStylesDetached).
    if (root === document.documentElement) {
      dirty.style = false;
      computeStyles(root, null);
    } else {
      computeStylesDetached(root);
    }
    return;
  }
  // A write on a detached box moved nothing in the page, so no pass is pending for it (see
  // invalidateStyleOf); the read still has to resolve what the box was given, which the write
  // marked on the box itself.
  if (!el.isConnected && writtenWhileDetached(el)) computeStylesDetached(root);
}

/** Whether a write on `el` or on an ancestor of it, in a tree outside the document, is waiting for
 *  a style pass (see invalidateStyleOf). The read computes the tree's outermost element, which
 *  resolves every box under it. A shadow tree's parent is its root, not an element: the walk goes
 *  on at the host, so a style written on a detached host is seen from inside its shadow tree. */
function writtenWhileDetached(el: Node): boolean {
  for (let n: any = el; n !== null;) {
    if (n.styleStale) return true;
    const up = n.parentNode;
    if (up === null) break;
    if (up instanceof ShadowRoot) { n = up.host; continue; }
    n = up;
  }
  return false;
}

/** The PE_* kind a getComputedStyle pseudo argument names, or PE_NONE. */
function pseudoKindOf(pseudo: string): number {
  const name = pseudo.trim().toLowerCase();
  if (name === "::before" || name === ":before") return P.PE_BEFORE;
  if (name === "::after" || name === ":after") return P.PE_AFTER;
  if (name === "::marker" || name === ":marker") return P.PE_MARKER;
  if (name === "::placeholder") return P.PE_PLACEHOLDER;
  if (FEATURE_FILE_INPUT && name === "::file-selector-button") return P.PE_FILE_SELECTOR_BUTTON;
  if (name === "::first-line" || name === ":first-line") return P.PE_FIRST_LINE;
  if (name === "::first-letter" || name === ":first-letter") return P.PE_FIRST_LETTER;
  if (name === "::selection") return P.PE_SELECTION;
  if (name === "::backdrop") return P.PE_BACKDROP;
  if (name === "::target-text") return P.PE_TARGET_TEXT;
  return P.PE_NONE;
}

/** The element's generated box (a pseudo child) of one kind, or null when it has none. */
function pseudoBox(el: Element, kind: number): Element | null {
  for (const c of el.kids) if (c.pseudoKind === kind && c instanceof Element) return c;
  return null;
}

// ---------------------------------------------------------------------------
// The CSS object: feature detection and escaping

/** Splits a condition on a top-level ` and `/` or `, outside parentheses and strings. */
function splitCondition(text: string, word: string): string[] {
  const sep = " " + word + " ";
  const out: string[] = [];
  let depth = 0;
  let quote = "";
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote !== "") {
      if (ch === "\\") i++;
      else if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (depth === 0 && text.startsWith(sep, i)) {
      out.push(text.slice(start, i));
      i += sep.length - 1;
      start = i + 1;
    }
  }
  out.push(text.slice(start));
  return out;
}

/** The index of the first colon outside parentheses and strings, or -1. */
function colonOutsideParens(text: string): number {
  let depth = 0;
  let quote = "";
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote !== "") { if (ch === quote) quote = ""; continue; }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "(") depth++;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === ":" && depth === 0) return i;
  }
  return -1;
}

/** Whether a condition text holds: a declaration in parentheses, with and/or/not around it. */
function supportsCondition(text: string): boolean {
  const t = text.trim();
  if (t === "") return false;
  if (t.toLowerCase().startsWith("not ")) return !supportsCondition(t.slice(4));
  const any = splitCondition(t, "or");
  if (any.length > 1) {
    for (const p of any) if (supportsCondition(p)) return true;
    return false;
  }
  const all = splitCondition(t, "and");
  if (all.length > 1) {
    for (const p of all) if (!supportsCondition(p)) return false;
    return true;
  }
  // A declaration sits in parentheses, and a colon outside any inner parentheses makes the text
  // one: the value after it is read as written, so a font family like "Rock and Roll" keeps its
  // word "and" as text rather than a condition. Without such a colon the text is a condition.
  if (t.startsWith("(")) {
    const inner = (t.endsWith(")") ? t.slice(1, t.length - 1) : t.slice(1)).trim();
    const at = colonOutsideParens(inner);
    if (at > 0) return supportsDeclaration(inner.slice(0, at), inner.slice(at + 1));
    return supportsCondition(inner);
  }
  // `selector(<complex-selector>)` asks whether a selector parses here: a page detects
  // :focus-visible and friends with it. The argument holds colons of its own, so this comes
  // before the lone-declaration case below reads one as a property/value split. A comma at the
  // top level of the argument makes it a list, which this function does not take (Chrome
  // answers false for "selector(.a, #b)"), while a comma inside a functional pseudo-class
  // such as :is() or :not() is part of that one selector.
  const selFn = /^selector\s*\(/i.exec(t);
  if (selFn !== null && t.endsWith(")")) {
    const inner = t.slice(selFn[0].length, -1).trim();
    if (inner === "") return false;
    if (splitTopLevel(inner, ",").length > 1) return false;
    // One selector, parsed without the forgiving item-dropping a style sheet does inside
    // :is()/:where(): Chrome answers false for "selector(:is(:madeup-pseudo))".
    setStrictListArguments(true);
    try {
      return parseSelector(inner) !== null;
    } finally {
      setStrictListArguments(false);
    }
  }
  // A lone declaration needs no parentheses: CSS.supports("display: flex") asks the same
  // question as the two-argument form, as browsers answer it.
  const colon = t.indexOf(":");
  if (colon >= 0) return supportsDeclaration(t.slice(0, colon), t.slice(colon + 1));
  return false;
}

/** Whether an `@counter-style` rule's text defines a style, as the same parser decides. */
function supportsCounterStyleRule(text: string): boolean {
  const m = /^@counter-style\s+([-_a-zA-Z\u0080-\uffff][-_a-zA-Z0-9\u0080-\uffff]*)\s*\{([\s\S]*)\}\s*$/.exec(text);
  if (m === null) return false;
  return typeof parseCounterStyle(m[1], m[2]) !== "string";
}

/** Whether one declaration compiles with the same parser the build uses. */
function supportsDeclaration(prop: string, value: string): boolean {
  const name = prop.trim();
  const lower = name.toLowerCase();
  // A custom property takes any declaration value, as its grammar is "<declaration-value>".
  if (lower.startsWith("--")) return customPropertyName(name) !== null && validDeclarationValue(value);
  const text = value.trim();
  if (lower === "" || text === "") return false;
  // A var() substitutes before the value is parsed, so the declaration is valid for now; a system
  // colour resolves through one at computed-value time, so it is valid the same way.
  if (hasVar(text) || hasLightDark(text) || hasDeferredCurrentColor(text) || withSystemColors(lower, text) !== text) return true;
  const out: Decl[] = [];
  return compileValue(lower, text, out) === null && out.length > 0;
}

const CSS_IDENT_START = /[a-zA-Z_\u0080-￿]/;

/**
 * The CSS object a script reads: feature detection over the same value parser the build uses,
 * `CSS.escape` for building selectors out of strings, and `CSS.registerProperty` for the
 * custom properties a page wants typed as non-inheriting or given an initial value.
 */
export const CSS = {
  /** The named highlights a page registers, which ::highlight() rules style. */
  highlights: highlights,

  supports(prop: string, value?: string): boolean {
    if (value === undefined) {
      // The one-argument form asks whether a whole condition or at-rule parses.
      const text = prop.trim();
      if (/^@counter-style\b/i.test(text)) return supportsCounterStyleRule(text);
      return supportsCondition(prop);
    }
    // The two-argument form names a property outright, so a name padded with spaces isn't one.
    // (In a condition's declaration a value may have spaces, and only that form is trimmed.)
    if (prop !== prop.trim()) return false;
    return supportsDeclaration(prop, value);
  },

  /** Escapes `text` as a CSS identifier, as the CSSOM's serialize-an-identifier does. */
  escape(text: string): string {
    let out = "";
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      const code = text.charCodeAt(i);
      if (code === 0) {
        out += "�";
        continue;
      }
      const leadingDigit = i === 0 && code >= 0x30 && code <= 0x39;
      const afterMinus = i === 1 && code >= 0x30 && code <= 0x39 && text.charCodeAt(0) === 0x2d;
      if ((code >= 1 && code <= 0x1f) || code === 0x7f || leadingDigit || afterMinus) {
        out += "\\" + code.toString(16) + " ";
        continue;
      }
      if (i === 0 && code === 0x2d && text.length === 1) {
        out += "\\-";
        continue;
      }
      if (code >= 0x80 || code === 0x2d || code === 0x5f || (code >= 0x30 && code <= 0x39) ||
        (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a)) {
        out += ch;
        continue;
      }
      out += "\\" + ch;
    }
    return out;
  },

  registerProperty(descriptor: { name: string; syntax?: string; inherits?: boolean; initialValue?: string }): void {
    const name = descriptor.name;
    if (customPropertyName(name) === null) throw new Error("SyntaxError: '" + name + "' is not a custom property name");
    if (registeredProperty(name) !== null) throw new Error("InvalidModificationError: '" + name + "' is already registered");
    const syntax = descriptor.syntax === undefined ? "*" : descriptor.syntax;
    const initial = descriptor.initialValue === undefined ? null : descriptor.initialValue;
    registerCustomProperty(name, syntax, descriptor.inherits === true, initial);
    invalidateStyle();
  },
};

