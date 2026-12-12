import { boxKids } from "../dom.ts";
// Multi-column layout: a block box's content flows down one column, then the next, with a gutter
// and a rule between them (CSS Multicol 1). A box is a multicol container when it names a column
// count or a column width; everything else about it is a block box.

import * as P from "../../shared/props.ts";
import type { Node } from "../dom.ts";
import { layoutBox } from "./box.ts";
import { display, isOutOfFlow, len, padV, place, sizeUnit, zeroIfNaN } from "./box-model.ts";
import { fragmentedRun } from "./fragment.ts";
import type { FragmentedRun, Piece } from "./fragment.ts";

/** Does this box lay its content out into columns? A column height of its own makes a box a
 *  one-column container whose content wraps into rows. */
export function isMulticol(el: Node): boolean {
  return el.su[P.P_COLUMN_COUNT] !== P.U_AUTO || el.su[P.P_COLUMN_WIDTH] !== P.U_AUTO ||
    el.su[P.P_COLUMN_HEIGHT] !== P.U_AUTO;
}

/** The gutter between columns: `normal` is one em in multi-column layout. */
function columnGap(el: Node, innerW: number): number {
  if (el.su[P.P_COLUMN_GAP] === P.U_NORMAL) return el.sv[P.P_FONT_SIZE];
  return zeroIfNaN(len(el, P.P_COLUMN_GAP, innerW));
}

/** The gutter between rows of wrapped columns: `normal` is one em here too, as Chrome reads it. */
function rowGap(el: Node, innerW: number): number {
  const u = el.su[P.P_ROW_GAP];
  if (u === P.U_NORMAL) return el.sv[P.P_FONT_SIZE];
  if (u === P.U_AUTO) return 0;
  return zeroIfNaN(len(el, P.P_ROW_GAP, innerW));
}

/**
 * The used column count, column width and gutter (CSS Multicol 1's pseudo-algorithm): a set
 * count fixes the number, a set width gives as many as fit, and both cap each other.
 */
function columnsOf(el: Node, innerW: number): { n: number; w: number; gap: number } {
  const gap = columnGap(el, innerW);
  const countAuto = el.su[P.P_COLUMN_COUNT] === P.U_AUTO;
  const widthAuto = el.su[P.P_COLUMN_WIDTH] === P.U_AUTO;
  const count = countAuto ? 0 : Math.max(1, el.sv[P.P_COLUMN_COUNT]);
  const width = widthAuto ? NaN : Math.max(1, len(el, P.P_COLUMN_WIDTH, innerW));
  let n: number;
  if (countAuto && widthAuto) n = 1;
  else if (!countAuto && widthAuto) n = count;
  else if (countAuto) n = Math.max(1, Math.floor((innerW + gap) / (width + gap)));
  else n = Math.min(count, Math.max(1, Math.floor((innerW + gap) / (width + gap))));
  return { n, w: Math.max(0, (innerW + gap) / n - gap), gap };
}

/**
 * The column height that fits the content into `n` columns: the smallest height at which the
 * columns no longer need more than the count. A box taller than the height still takes its own
 * room, as a monolithic fragment does.
 */
function balancedHeight(run: FragmentedRun, n: number, total: number): number {
  // A column of no height puts the whole content in one column, so the search starts above it.
  let lo = 1;
  let hi = Math.max(0, Math.ceil(total));
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (run.columns(mid) <= n) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Lays out a multi-column box: its children fill one column after another, then it is as tall as
 * its columns when it has no height of its own. Returns the content height it takes.
 */
export function layoutMulticol(el: Node, innerW: number, innerH: number, pl: number, pt: number): number {
  const { n, w, gap } = columnsOf(el, innerW);
  const rgap = rowGap(el, innerW);
  const fill = el.sv[P.P_COLUMN_FILL];
  // Collapsible whitespace between the box's children makes no box of its own, as it makes no
  // line between block-level boxes.
  const kids = boxKids(el).filter((c) => display(c) !== P.D_NONE && !isOutOfFlow(c) &&
    !(c.isTextNode && /^[ \t\n\r\f]*$/.test(c.ownText)));

  // Measure every child once, at the width its containing block gives it, to know how much room it
  // takes: a column's width, or the box's own for a spanner.
  const pieces: Piece[] = [];
  for (const c of kids) {
    const span = c.sv[P.P_COLUMN_SPAN] === P.CS_ALL;
    // A child inside a column has that column as its containing block, so its `%` margins measure
    // the column; a spanner is laid out across the columns, and its containing block is the box's
    // content box (CSS Multi-column 1 §column-span, CSS 2.1 §8.3), which its margins measure.
    const cbW = span ? innerW : w;
    layoutBox(c, cbW, Number.isNaN(innerH) ? NaN : innerH, NaN, NaN, false);
    pieces.push({
      c, span, h: c.h,
      ml: zeroIfNaN(len(c, P.P_MARGIN_LEFT, cbW)), mr: zeroIfNaN(len(c, P.P_MARGIN_RIGHT, cbW)),
      mt: zeroIfNaN(len(c, P.P_MARGIN_TOP, cbW)), mb: zeroIfNaN(len(c, P.P_MARGIN_BOTTOM, cbW)),
      bb: c.sv[P.P_BREAK_BEFORE], ba: c.sv[P.P_BREAK_AFTER],
    });
  }

  el.colRulesX = [];
  el.colRulesH = 0;
  // The column height and whether the columns wrap are the box's own, not a run's.
  const own = el.su[P.P_COLUMN_HEIGHT] !== P.U_AUTO ? len(el, P.P_COLUMN_HEIGHT, innerW) : NaN;
  // A column height of the author's wraps the columns the content cannot fit in one row on its
  // own; the box's own height wraps only when the author asks for it, and `nowrap` never does.
  const wrapKw = el.sv[P.P_COLUMN_WRAP];
  const wrapping = wrapKw !== P.CW_NOWRAP &&
    (!Number.isNaN(own) || (wrapKw === P.CW_WRAP && !Number.isNaN(innerH)));
  let base = 0;
  let contentH = 0;
  let ruleTop = 0;
  let ruleH = 0;
  let wrapped = false;
  // How far apart the rows of columns start: a column height of the author's, else the box's own
  // height, and the gap between rows on top of that.
  const columnH = !Number.isNaN(own) ? own : innerH;
  let rowStep = wrapping && !Number.isNaN(columnH) ? columnH + rgap : 0;

  // A run of columns, then a spanner, then another run: each run is laid out on its own and the
  // whole content stacks down the box.
  // The spanner laid out last, while nothing has followed it yet: where its border box ends and
  // its signed bottom margin, which the next spanner collapses with and anything else sits below.
  let pending = false;
  let pendEnd = 0;
  let pendMb = 0;
  let i = 0;
  while (i < pieces.length) {
    let j = i;
    while (j < pieces.length && !pieces[j].span) j++;
    const run = pieces.slice(i, j);
    if (run.length > 0 && pending) {
      // The columns below a spanner start at its bottom margin edge, on the next row boundary; the
      // margin does not collapse with the column content. A negative margin pulls that edge above
      // the spanner's border box (CSS Multi-column 1 §6.1, CSS 2.1 §8.3), so the cursor takes the
      // signed edge rather than the lowest point anything has reached.
      pending = false;
      base = pendEnd + pendMb;
      if (rowStep > 0) base = Math.ceil((base - 1e-6) / rowStep) * rowStep;
    }
    if (run.length > 0) {
      const frag = fragmentedRun(run);
      let total = 0;
      for (let k = 0; k < run.length; k++) {
        total += (k === 0 ? run[k].mt : Math.max(run[k - 1].mb, run[k].mt)) + run[k].h;
      }
      // A column height of its own fixes each column; otherwise the box's height does, and with
      // neither the content is balanced (or filled in order) inside the max-height when it has one.
      const maxH = Number.isNaN(innerH) ? len(el, P.P_MAX_HEIGHT, NaN) : NaN;
      const capped = Number.isNaN(maxH) ? NaN : el.sv[P.P_BOX_SIZING] === P.BS_BORDER
        ? Math.max(0, maxH - padV(el, innerW)) : maxH;
      // A column the author fixed (or a max-height that caps one) lets the fill cut through a box
      // that does not fit; so does a balanced column, which a box taller than it overflows in a
      // browser only when the box is one piece to begin with.
      const split = true;
      // The height of a column: the author's column height, else the box's own height, capped by
      // the height the content balances at. With an auto height and a fill in order, one column
      // takes the whole content.
      const inOrder = fill === P.CF_AUTO;
      let h: number;
      if (wrapping) {
        // Rows of columns are as tall as the column height; content that fits in one row instead
        // balances inside it.
        h = !inOrder && frag.columns(columnH) <= n ? balancedHeight(frag, n, total) : columnH;
      } else if (!Number.isNaN(own)) h = inOrder ? own : Math.min(own, balancedHeight(frag, n, total));
      else if (!Number.isNaN(innerH)) {
        h = inOrder ? innerH : Math.min(innerH, balancedHeight(frag, n, total));
      } else if (inOrder) h = total;
      else h = balancedHeight(frag, n, total);
      if (!Number.isNaN(capped) && h > capped) h = capped;
      // The fill breaks the run into columns, moving the boxes below a break into the next one.
      const used = frag.layout(h, pl, pt + base, w, gap, split, wrapping ? n : 0, rgap,
        wrapping && !inOrder);
      const blockH = wrapping && !Number.isNaN(own) ? Math.max(used.height, own) : used.height;
      contentH = Math.max(contentH, base + blockH);
      if (ruleH === 0 && blockH > 0) { ruleTop = base; ruleH = blockH; }
      if (wrapping) {
        // A row of columns is as tall as its columns, and each row holds the rules between them,
        // whether or not content reached every column.
        const rowH = Number.isNaN(own) ? h : Math.max(h, own);
        if (rowStep === 0) rowStep = rowH + rgap;
        for (let k = 1; k < n; k++) el.colRulesX.push(pl + k * (w + gap) - gap / 2);
        for (let r = 0; r < used.rows; r++) el.colRuleYs.push(base + r * rowStep);
        if (rowH > el.colRulesH) el.colRulesH = rowH;
        wrapped = true;
      } else {
        for (let k = 1; k < Math.min(n, used.columns); k++) {
          el.colRulesX.push(pl + k * (w + gap) - gap / 2);
        }
      }
      base += blockH;
    }
    if (j < pieces.length) {
      // The spanner takes the whole width below the columns it follows. It takes whole rows of
      // them, so the columns after it start at the next row boundary below it (CSS Multicol 2).
      const p = pieces[j];
      // A spanner takes whole rows: it starts at the row boundary below the row before it.
      let top: number;
      if (pending) {
        // Two spanners in a row are adjoining block boxes: the bottom margin of the first and the
        // top margin of the second collapse into the largest positive one plus the most negative
        // one (CSS Multi-column 1 §6.1, CSS 2.1 §8.3.1).
        const pos = Math.max(0, pendMb, p.mt);
        const neg = Math.min(0, pendMb, p.mt);
        top = pendEnd + pos + neg;
      } else {
        if (rowStep > 0 && base > 1e-6) base = Math.ceil((base - 1e-6) / rowStep) * rowStep;
        top = base + p.mt;
      }
      // An auto horizontal margin takes the room the spanner leaves in the box, and two of them
      // share it (CSS 2.1 §10.3.3), so `margin: 0 auto` centres the spanner across the columns.
      let left = p.ml;
      const autoL = sizeUnit(p.c, P.P_MARGIN_LEFT) === P.U_AUTO;
      const autoR = sizeUnit(p.c, P.P_MARGIN_RIGHT) === P.U_AUTO;
      if (autoL || autoR) {
        const spare = Math.max(0, innerW - p.c.w - p.ml - p.mr);
        left += autoL && autoR ? spare / 2 : autoL ? spare : 0;
      }
      p.c.x = pl + left;
      p.c.y = pt + top;
      place(p.c);
      // The bottom margin stays open until the next piece: a spanner right after collapses with
      // it, columns or the end of the box sit at its margin edge. The border box is not where the
      // flow continues, so it does not move the content height on its own.
      pending = true;
      pendEnd = top + p.h;
      pendMb = p.mb;
      i = j + 1;
    } else {
      i = j;
    }
  }
  // An auto height ends at the bottom margin edge of the last spanner, even when a negative margin
  // puts it above the spanner's border box (CSS 2.1 §10.6.3, §10.6.7); the part of the spanner
  // below that edge overflows the box.
  if (pending) contentH = Math.max(contentH, pendEnd + pendMb);
  if (wrapped) {
    // Every row of columns drew its own rules, a row of columns tall.
    if (!Number.isNaN(own) && own > el.colRulesH) el.colRulesH = own;
  } else if (!Number.isNaN(own)) {
    el.colRulesH = own;
    el.colRuleYs.push(0);
  } else if (Number.isNaN(innerH)) {
    el.colRulesH = ruleH;
    el.colRuleYs.push(ruleTop);
  } else {
    el.colRulesH = innerH;
    el.colRuleYs.push(0);
  }
  return Math.max(contentH, 0);
}
