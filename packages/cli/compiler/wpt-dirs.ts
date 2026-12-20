// The WPT directories a run covers: the per-merge set, and the slower html areas a full run adds
// with `--set extended` or NATIVE_WPT_EXTENDED=1. wpt.ts and the CI planner both read this list,
// so the pages a run plans and the pages it executes cannot drift apart.

export const DEFAULT_DIRS = [
  "css/css-flexbox", "css/CSS2/normal-flow", "css/CSS2/box-display", "css/CSS2/margin-padding-clear",
  "css/CSS2/colors", "css/CSS2/backgrounds", "css/selectors", "css/css-cascade",
  "css/css-box", "css/css-overflow", "css/css-backgrounds", "css/css-images",
  "css/CSS2/tables", "css/css-tables", "css/CSS2/floats", "css/CSS2/floats-clear", "css/css-transforms",
  "css/css-lists",
  "css/css-sizing", "css/css-position", "css/css-variables", "css/css-grid", "css/mediaqueries",
  "css/css-conditional/container-queries",
  "css/css-transitions", "css/css-animations",
  "css/filter-effects", "css/compositing", "css/css-masking",
  "css/css-pseudo", "css/css-ui", "css/css-color", "css/css-display",
  "css/css-contain", "css/css-will-change", "css/css-easing", "css/css-nesting",
  "css/css-counter-styles", "css/css-shapes", "css/css-scrollbars", "css/css-overscroll-behavior", "css/cssom",
  "css/css-text", "css/css-fonts", "css/css-text-decor", "css/css-writing-modes", "css/css-inline",
  "css/css-values",
  "css/css-align", "css/css-logical", "css/css-multicol", "css/css-break", "css/css-page",
  "css/css-properties-values-api", "css/cssom-view", "css/css-scroll-snap",
  "dom", "domparsing", "shadow-dom", "html/dom", "html/webappapis",
  // The accessibility suites: roles and accessible names, answered by runtime/a11y.ts through
  // test_driver.get_computed_role and get_computed_label.
  "accname", "html-aam", "wai-aria",
];

/** The directories a full (hourly) run adds, selected with `--set extended` or
 *  NATIVE_WPT_EXTENDED=1: the slower html areas. A per-merge gate leaves them out. */
export const EXTENDED_DIRS = ["html/semantics", "html/syntax", "html/rendering"];
