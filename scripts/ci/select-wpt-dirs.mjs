// Maps the files a pull request changes to the web-platform-test directories that exercise them,
// so a routine pull request runs the WPT directory its change reaches instead of the whole suite.
// The first specific rule that matches a path wins, mirroring packages/cli/scripts/example-
// selection.ts; a path under the runtime, shared, compiler or host trees with no specific rule
// falls back to the core smoke set, because the change can reach anything.
//
// This script is evaluated from the base branch by .github/workflows/ci-pr.yml, never from the
// pull request head, so a pull request cannot widen its own exemptions.
//
//   node scripts/ci/select-wpt-dirs.mjs --changed changed.txt
//   node scripts/ci/select-wpt-dirs.mjs --changed changed.txt --json

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

/** The smoke set a broad change runs: the directories scripts/gate/bars.json measures. */
export const CORE_DIRS = [
  "css/css-box",
  "css/css-cascade",
  "css/css-position",
  "css/css-display",
  "dom/events",
  "html/dom",
];

/** A rule with exact paths, path prefixes or a regular expression over a repository path. */
const RULES = [
  {
    exact: [
      "packages/cli/runtime/layout/flex.ts",
      "packages/cli/shared/css/properties/flex.ts",
      "packages/cli/shared/css/properties/alignment.ts",
    ],
    dirs: ["css/css-flexbox", "css/css-align"],
  },
  {
    exact: [
      "packages/cli/runtime/layout/grid.ts",
      "packages/cli/runtime/grid.ts",
      "packages/cli/shared/css/properties/grid.ts",
    ],
    dirs: ["css/css-grid", "css/css-align"],
  },
  {
    exact: [
      "packages/cli/runtime/layout/table.ts",
      "packages/cli/shared/css/properties/table.ts",
      "packages/cli/shared/css/borders.ts",
    ],
    dirs: ["css/css-tables", "css/CSS2/tables"],
  },
  {
    exact: [
      "packages/cli/runtime/layout/positioned.ts",
      "packages/cli/runtime/layout/sticky.ts",
      "packages/cli/runtime/sticky-hook.ts",
      "packages/cli/shared/css/position.ts",
    ],
    dirs: ["css/css-position"],
  },
  {
    exact: [
      "packages/cli/runtime/layout/block.ts",
      "packages/cli/runtime/layout/box.ts",
      "packages/cli/runtime/layout/box-model.ts",
      "packages/cli/runtime/layout/fragment.ts",
      "packages/cli/runtime/layout/geometry.ts",
      "packages/cli/runtime/layout/incremental.ts",
      "packages/cli/shared/css/properties/box.ts",
    ],
    dirs: [
      "css/css-box",
      "css/CSS2/normal-flow",
      "css/CSS2/box-display",
      "css/CSS2/margin-padding-clear",
      "css/css-display",
      "css/css-sizing",
    ],
  },
  {
    exact: ["packages/cli/runtime/layout/floats.ts"],
    dirs: ["css/CSS2/floats", "css/CSS2/floats-clear"],
  },
  {
    exact: [
      "packages/cli/runtime/layout/inline.ts",
      "packages/cli/runtime/layout/text.ts",
      "packages/cli/runtime/text-runs.ts",
      "packages/cli/runtime/target-text.ts",
      "packages/cli/shared/css/properties/text.ts",
      "packages/cli/shared/css/fonts.ts",
      "packages/cli/compiler/css/fonts.ts",
      "packages/cli/shared/css/first-letter.ts",
    ],
    dirs: ["css/css-text", "css/css-inline", "css/css-text-decor", "css/css-fonts", "css/css-writing-modes"],
  },
  {
    exact: ["packages/cli/runtime/layout/multicol.ts", "packages/cli/shared/css/properties/multicol.ts"],
    dirs: ["css/css-multicol", "css/css-break"],
  },
  {
    exact: [
      "packages/cli/runtime/layout/snap.ts",
      "packages/cli/runtime/snap-hook.ts",
      "packages/cli/runtime/app/scroll.ts",
      "packages/cli/runtime/app/scrollbar.ts",
    ],
    patterns: [/^packages\/cli\/runtime\/smooth[^/]*\.ts$/],
    dirs: ["css/css-scroll-snap", "css/css-scrollbars", "css/css-overflow", "css/css-overscroll-behavior", "css/cssom-view"],
  },
  {
    exact: ["packages/cli/shared/css/selectors.ts", "packages/cli/compiler/css/selectors.ts"],
    dirs: ["css/selectors", "css/css-pseudo"],
  },
  {
    exact: [
      "packages/cli/shared/css/vars.ts",
      "packages/cli/runtime/registered.ts",
      "packages/cli/shared/css/length-exprs.ts",
      "packages/cli/shared/css/syntax.ts",
    ],
    dirs: ["css/css-variables", "css/css-properties-values-api", "css/css-values"],
  },
  {
    exact: [
      "packages/cli/shared/css/layers.ts",
      "packages/cli/compiler/css/layers.ts",
      "packages/cli/shared/css/declarations.ts",
      "packages/cli/shared/css/shorthands.ts",
      "packages/cli/compiler/css/declarations.ts",
      "packages/cli/compiler/css/parse.ts",
      "packages/cli/compiler/css/property.ts",
      "packages/cli/runtime/style.ts",
      "packages/cli/runtime/sheets.ts",
      "packages/cli/runtime/initial-values.ts",
    ],
    dirs: ["css/css-cascade", "css/css-nesting", "css/css-values"],
  },
  {
    exact: [
      "packages/cli/runtime/cssom.ts",
      "packages/cli/runtime/viewport.ts",
      "packages/cli/runtime/root-size.ts",
    ],
    patterns: [/^packages\/cli\/runtime\/device[^/]*\.ts$/],
    dirs: ["css/cssom", "css/cssom-view", "css/mediaqueries"],
  },
  {
    exact: [
      "packages/cli/runtime/container.ts",
      "packages/cli/compiler/css/supports.ts",
      "packages/cli/shared/css/properties/contain.ts",
    ],
    dirs: ["css/css-conditional/container-queries", "css/css-contain", "css/mediaqueries"],
  },
  {
    exact: [
      "packages/cli/runtime/animation.ts",
      "packages/cli/runtime/app/loop.ts",
      "packages/cli/runtime/app/page-clock.ts",
      "packages/cli/shared/css/anim.ts",
      "packages/cli/shared/css/properties/animations.ts",
    ],
    dirs: ["css/css-animations", "css/css-transitions", "css/css-easing"],
  },
  {
    exact: [
      "packages/cli/runtime/background.ts",
      "packages/cli/runtime/gradient.ts",
      "packages/cli/runtime/border-image.ts",
      "packages/cli/runtime/radius.ts",
      "packages/cli/runtime/shadows.ts",
      "packages/cli/runtime/images.ts",
      "packages/cli/runtime/image-fit.ts",
      "packages/cli/shared/css/gradients.ts",
      "packages/cli/shared/css/shadows.ts",
      "packages/cli/shared/css/properties/backgrounds.ts",
      "packages/cli/shared/css/properties/images.ts",
    ],
    dirs: ["css/css-backgrounds", "css/CSS2/backgrounds", "css/css-images"],
  },
  {
    exact: ["packages/cli/shared/css/colors.ts", "packages/cli/runtime/system-colors.ts"],
    dirs: ["css/css-color", "css/CSS2/colors"],
  },
  {
    exact: [
      "packages/cli/runtime/filters.ts",
      "packages/cli/runtime/mask.ts",
      "packages/cli/runtime/clip.ts",
      "packages/cli/runtime/compositor.ts",
      "packages/cli/runtime/layers.ts",
      "packages/cli/runtime/transform.ts",
      "packages/cli/runtime/paint.ts",
      "packages/cli/runtime/paint-damage.ts",
      "packages/cli/shared/css/filters.ts",
      "packages/cli/shared/css/transforms.ts",
      "packages/cli/shared/css/willchange.ts",
      "packages/cli/shared/css/properties/effects.ts",
      "packages/cli/shared/css/properties/transform.ts",
    ],
    patterns: [/^packages\/cli\/shared\/css\/clip[^/]*\.ts$/],
    dirs: ["css/filter-effects", "css/css-masking", "css/compositing", "css/css-transforms", "css/css-will-change"],
  },
  {
    exact: ["packages/cli/shared/css/lists.ts", "packages/cli/shared/css/counter-styles.ts"],
    dirs: ["css/css-lists", "css/css-counter-styles"],
  },
  {
    exact: [
      "packages/cli/runtime/dom.ts",
      "packages/cli/runtime/events.ts",
      "packages/cli/runtime/window.ts",
      "packages/cli/runtime/invalidation.ts",
      "packages/cli/runtime/highlights.ts",
      "packages/cli/runtime/intersection.ts",
      "packages/cli/runtime/app/pointer.ts",
      "packages/cli/runtime/app/keyboard.ts",
      "packages/cli/runtime/app/focusgroup.ts",
      "packages/cli/runtime/app/timers.ts",
    ],
    dirs: ["dom", "shadow-dom", "domparsing", "html/dom"],
  },
  {
    exact: [
      "packages/cli/runtime/a11y.ts",
      "packages/cli/runtime/ax-tree.ts",
      "packages/cli/runtime/app/ax-actions.ts",
    ],
    dirs: ["accname", "html-aam", "wai-aria"],
  },
  {
    exact: [
      "packages/cli/compiler/html.ts",
      "packages/cli/shared/entities.ts",
      "packages/cli/compiler/ua.ts",
      "packages/cli/runtime/controls.ts",
      "packages/cli/runtime/select-popup.ts",
      "packages/cli/runtime/menus.ts",
      "packages/cli/runtime/editable.ts",
      "packages/cli/runtime/selection.ts",
    ],
    patterns: [
      /^packages\/cli\/runtime\/date-[^/]*\.ts$/,
      /^packages\/cli\/runtime\/editing[^/]*\.ts$/,
    ],
    dirs: ["html/dom", "css/css-ui", "html/rendering", "html/syntax"],
  },
  {
    // The compiler, the host, the gate itself and the lockfile can reach any page: the core smoke
    // set runs for every one of them.
    patterns: [
      /^packages\/cli\/compiler\/(build|compile|scripts|wpt[^/]*)\.ts$/,
      /^packages\/cli\/host\/linux\.c$/,
      /^packages\/cli\/host\/compositor\//,
      /^packages\/cli\/package\.json$/,
      /^package\.json$/,
      /^turbo\.json$/,
      /^tsconfig\.base\.json$/,
      /^pnpm-lock\.yaml$/,
      /^pnpm-workspace\.yaml$/,
      /^\.github\/workflows\//,
      /^scripts\/ci\//,
    ],
    dirs: CORE_DIRS,
  },
];

/** Every directory a rule can select, for counting the pages the committed results hold. */
export const KNOWN_WPT_DIRS = [...new Set(RULES.flatMap((rule) => rule.dirs))].sort();

/** Changes that are never evidence for a WPT directory: docs, examples and other hosts. */
const NO_WPT = [
  /^apps\/docs\//,
  /^packages\/cli\/docs\//,
  /\.md$/,
  /^examples\//,
  /^packages\/cli\/host\/windows\.(cpp|h)$/,
  /^packages\/cli\/host\/macos\.(m|mm|h)$/,
  /^packages\/cli\/host\/compositor\/(metal|d3d11)/,
];

function matches(path, rule) {
  if (rule.exact?.includes(path)) return true;
  return (rule.patterns ?? []).some((pattern) => pattern.test(path));
}

/** The WPT directories a list of changed repository paths reaches, sorted and unique. */
export function selectWptDirs(changed) {
  const dirs = new Set();
  for (const raw of changed) {
    const path = raw.trim().replace(/^\.\//, "");
    if (path === "") continue;
    if (NO_WPT.some((pattern) => pattern.test(path))) continue;
    let matched = false;
    for (const rule of RULES) {
      if (!matches(path, rule)) continue;
      for (const dir of rule.dirs) dirs.add(dir);
      matched = true;
      break;
    }
    // A runtime, shared, compiler or host file with no specific rule can still reach anything.
    if (!matched && /^packages\/cli\/(runtime|shared|compiler|host)\//.test(path)) {
      for (const dir of CORE_DIRS) dirs.add(dir);
    }
  }
  return [...dirs].sort();
}

function main() {
  const argv = process.argv.slice(2);
  let changedFile;
  let json = false;
  for (let at = 0; at < argv.length; at++) {
    const arg = argv[at];
    if (arg === "--changed") {
      changedFile = argv[++at];
      if (changedFile === undefined || changedFile.startsWith("--")) {
        console.error("--changed needs a file");
        process.exit(2);
      }
    } else if (arg === "--json") {
      json = true;
    } else {
      console.error(`unknown argument ${arg}`);
      process.exit(2);
    }
  }
  if (changedFile === undefined) {
    console.error("usage: node scripts/ci/select-wpt-dirs.mjs --changed <file> [--json]");
    process.exit(2);
  }
  const changed = readFileSync(changedFile, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const dirs = selectWptDirs(changed);
  if (json) console.log(JSON.stringify(dirs));
  else console.log(dirs.join("\n"));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
