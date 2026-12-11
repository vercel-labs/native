// Verso's canvas. Three pass cards are resized together from the selection's bottom-right
// handle: the cards and the gaps between them scale from the top-left corner, the numerals and
// discs grow with them, and the selection snaps to the edges of the frames around it, with
// guides and gap measurements while it does. A scripted pointer performs the resize in a loop;
// a real press on the handle takes over, with the same snapping.

export interface StageListener {
  size(width: number, height: number, radius: number): void;
  live(on: boolean): void;
}

// The selection's fixed corner and its size before the resize.
const LEFT = 282;
const TOP = 506;
const WIDTH = 320;
const HEIGHT = 214;
const CARDS = 3;
const GAP = 16;
const RADIUS = 13.0625;
// What the selection snaps to: the phone frame's right edge, and the bottom edge the type
// specimen and the palette share.
const SNAP_X = 674;
const SNAP_Y = 768;
const SNAP = 6;
// Where the scripted pointer starts and stops: on the handle, then just past the snap lines.
const FROM_X = LEFT + WIDTH;
const FROM_Y = TOP + HEIGHT;
const TO_X = 677;
const TO_Y = 771;

const LEAD_IN = 400;
const DRAG_OUT = 1400;
const DRAG_BACK_AT = 3400;
const DRAG_BACK = 1200;
const LOOP = 5800;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function easeCubic(p: number): number {
  const t = clamp01(p);
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

function easePower(p: number, k: number): number {
  const t = clamp01(p);
  return t < 0.5 ? Math.pow(2 * t, k) / 2 : 1 - Math.pow(2 - 2 * t, k) / 2;
}

function px(value: number): string {
  return value.toFixed(2) + "px";
}

function find(id: string): HTMLElement {
  return document.getElementById(id) as HTMLElement;
}

/** An opacity that moves toward a target at a linear rate and writes the style only on change. */
class Fade {
  private element: HTMLElement;
  private value: number;

  constructor(element: HTMLElement, value: number) {
    this.element = element;
    this.value = value;
    element.style.opacity = String(value);
  }

  step(target: number, delta: number, duration: number): void {
    if (this.value === target) return;
    const change = duration <= 0 ? 1 : delta / duration;
    const next = target > this.value ? Math.min(target, this.value + change) : Math.max(target, this.value - change);
    this.value = next;
    this.element.style.opacity = next.toFixed(3);
  }
}

export class Stage {
  private listener: StageListener;
  private cards: HTMLElement[] = [];
  private numerals: HTMLElement[] = [];
  private orbs: HTMLElement[] = [];
  private rings: HTMLElement[] = [];
  private outlines: HTMLElement[] = [];
  private ghosts: HTMLElement[] = [];
  private selection: HTMLElement = find("sel");
  private handle: HTMLElement = find("handle");
  private badge: HTMLElement = find("dim");
  private badgeWidth: HTMLElement = find("dim-w");
  private badgeHeight: HTMLElement = find("dim-h");
  private guideLine: HTMLElement = find("guide-v-line");
  private guideMark: HTMLElement = find("guide-v-mark");
  private gapLeft: HTMLElement = find("gap-left");
  private gapRight: HTMLElement = find("gap-right");
  private pointer: HTMLElement = find("pointer");
  private ines: HTMLElement = find("ines");
  private kofi: HTMLElement = find("kofi");
  private kofiBox: HTMLElement = find("kofi-sel");
  private ghostFade: Fade = new Fade(find("ghosts"), 0);
  private guideV: Fade = new Fade(find("guide-v"), 0);
  private guideH: Fade = new Fade(find("guide-h"), 0);
  private gaps: Fade = new Fade(find("gaps"), 0);
  private inesBox: Fade = new Fade(find("ines-sel"), 0);

  private frameId = 0;
  private disposed = false;
  private loopStart = -1;
  private last = 0;
  private pointerX = FROM_X;
  private pointerY = FROM_Y;
  private backX = TO_X;
  private backY = TO_Y;
  private pressed = false;
  private byUser = false;
  private offsetX = 0;
  private offsetY = 0;
  private resumeAt = -1;
  private snapped = 0; // how long both edges have been snapped, in ms
  private width = WIDTH;
  private height = HEIGHT;
  private sentWidth = -1;
  private sentHeight = -1;

  constructor(listener: StageListener) {
    this.listener = listener;
    for (let i = 0; i < CARDS; i++) {
      this.cards.push(find("card-" + String(i)));
      this.numerals.push(find("no-" + String(i)));
      this.orbs.push(find("orb-" + String(i)));
      this.rings.push(find("ring-" + String(i)));
      this.outlines.push(find("each-" + String(i)));
      this.ghosts.push(find("ghost-" + String(i)));
    }
    this.handle.addEventListener("pointerdown", (event: PointerEvent): void => this.grab(event));
    this.handle.addEventListener("pointermove", (event: PointerEvent): void => this.drag(event));
    this.handle.addEventListener("pointerup", (event: PointerEvent): void => this.drop(event));
    this.handle.addEventListener("pointercancel", (event: PointerEvent): void => this.drop(event));
    this.layout();
    this.frameId = requestAnimationFrame((stamp: number): void => this.frame(stamp));
  }

  dispose(): void {
    this.disposed = true;
    cancelAnimationFrame(this.frameId);
  }

  // A real press on the handle takes the resize over from the script.

  private grab(event: PointerEvent): void {
    this.handle.setPointerCapture(event.pointerId);
    this.offsetX = LEFT + this.width - event.clientX;
    this.offsetY = TOP + this.height - event.clientY;
    this.byUser = true;
    this.resumeAt = -1;
    this.pointer.style.opacity = "0";
    this.press(true);
  }

  private drag(event: PointerEvent): void {
    if (!this.byUser || !this.pressed) return;
    this.pointerX = event.clientX + this.offsetX;
    this.pointerY = event.clientY + this.offsetY;
  }

  private drop(event: PointerEvent): void {
    if (!this.byUser || !this.pressed) return;
    this.handle.releasePointerCapture(event.pointerId);
    this.press(false);
    this.resumeAt = this.last + 2500;
  }

  /** Presses or releases the handle. A press keeps a dashed outline of the size it started from. */
  private press(on: boolean): void {
    if (on === this.pressed) return;
    this.pressed = on;
    if (on) {
      const scale = this.width / WIDTH;
      const gap = GAP * scale;
      const each = (this.width - gap * (CARDS - 1)) / CARDS;
      for (let i = 0; i < CARDS; i++) {
        const style = this.ghosts[i].style;
        style.left = px(LEFT + i * (each + gap));
        style.top = px(TOP);
        style.width = px(each);
        style.height = px(this.height);
        style.borderRadius = px(RADIUS * scale);
      }
    }
    this.listener.live(on);
  }

  private frame(stamp: number): void {
    if (this.disposed) return;
    this.frameId = requestAnimationFrame((next: number): void => this.frame(next));
    if (this.loopStart < 0) {
      this.loopStart = stamp + LEAD_IN;
      this.last = stamp;
    }
    const delta = stamp - this.last;
    this.last = stamp;

    if (this.byUser && this.resumeAt >= 0 && stamp >= this.resumeAt) {
      // The script picks the handle up where it was left and takes it back to the start.
      this.byUser = false;
      this.resumeAt = -1;
      this.backX = this.pointerX;
      this.backY = this.pointerY;
      this.loopStart = stamp - DRAG_BACK_AT;
      this.pointer.style.opacity = "1";
    }
    let t = stamp - this.loopStart;
    if (!this.byUser) {
      if (t >= LOOP) {
        this.loopStart += Math.floor(t / LOOP) * LOOP;
        t = stamp - this.loopStart;
        this.backX = TO_X;
        this.backY = TO_Y;
      }
      this.script(t);
    }
    this.others(this.byUser ? 0 : t, delta);
    this.resize(delta);
    this.layout();
  }

  /** The scripted pointer: out along a slightly curved path, a hold, and back. */
  private script(t: number): void {
    if (t < 0) {
      this.pointerX = FROM_X;
      this.pointerY = FROM_Y;
      this.press(false);
    } else if (t < DRAG_OUT) {
      this.press(true);
      this.pointerX = FROM_X + (TO_X - FROM_X) * easeCubic(t / 1300);
      this.pointerY = FROM_Y + (TO_Y - FROM_Y) * easePower(t / DRAG_OUT, 1.3);
    } else if (t < DRAG_BACK_AT) {
      this.pointerX = TO_X;
      this.pointerY = TO_Y;
      this.press(false);
    } else if (t < DRAG_BACK_AT + DRAG_BACK) {
      this.press(true);
      const p = (t - DRAG_BACK_AT) / DRAG_BACK;
      this.pointerX = this.backX + (FROM_X - this.backX) * easePower(p, 1.3);
      this.pointerY = this.backY + (FROM_Y - this.backY) * easeCubic(p / 0.93);
    } else {
      this.pointerX = FROM_X;
      this.pointerY = FROM_Y;
      this.press(false);
    }
  }

  /** The collaborators: Ines's cursor glides to the poster's title, and Kofi's selection moves
   *  one row down in the phone frame; both go back while the cards do. */
  private others(t: number, delta: number): void {
    const out = easeCubic((t - 300) / 600) - easeCubic((t - DRAG_BACK_AT) / 600);
    this.ines.style.transform = "translate(" + px(476 - 44 * out) + "," + px(254 + 64 * out) + ")";
    this.inesBox.step(t >= 900 && t < DRAG_BACK_AT ? 1 : 0, delta, 80);
    const row = easeCubic((t - 500) / 600) - easeCubic((t - DRAG_BACK_AT - 200) / 600);
    this.kofi.style.transform = "translate(" + px(654) + "," + px(338 + 42 * row) + ")";
    this.kofiBox.style.top = px(308 + 42 * row);
  }

  /** Sizes the selection from the pointer, snapping within six px of the edges around it. */
  private resize(delta: number): void {
    const nearX = Math.abs(this.pointerX - SNAP_X) <= SNAP;
    const nearY = Math.abs(this.pointerY - SNAP_Y) <= SNAP;
    const right = nearX ? SNAP_X : this.pointerX;
    const bottom = nearY ? SNAP_Y : this.pointerY;
    this.width = Math.max(150, Math.min(right, 690) - LEFT);
    this.height = Math.max(120, Math.min(bottom, 790) - TOP);

    const snappedX = this.pressed && nearX;
    const snappedY = this.pressed && nearY;
    this.snapped = snappedX && snappedY ? this.snapped + delta : 0;
    // A guide draws in 80 ms as its edge snaps and goes as it lets go; after the release they
    // fade with the outline of the original size, over 200 ms.
    const out = this.pressed ? 80 : 200;
    this.guideV.step(snappedX ? 1 : 0, delta, snappedX ? 80 : out);
    this.guideH.step(snappedY ? 1 : 0, delta, snappedY ? 80 : out);
    this.gaps.step(this.snapped >= 100 ? 1 : 0, delta, this.snapped >= 100 ? 80 : out);
    this.ghostFade.step(this.pressed ? 1 : 0, delta, this.pressed ? 0 : 200);
  }

  /** Writes the geometry: the cards and what is inside them, the selection and its badge. */
  private layout(): void {
    const width = this.width;
    const height = this.height;
    const scale = width / WIDTH;
    const gap = GAP * scale;
    const each = (width - gap * (CARDS - 1)) / CARDS;
    const radius = RADIUS * scale;
    for (let i = 0; i < CARDS; i++) {
      const left = LEFT + i * (each + gap);
      const card = this.cards[i].style;
      card.left = px(left);
      card.width = px(each);
      card.height = px(height);
      card.borderRadius = px(radius);
      const outline = this.outlines[i].style;
      outline.left = px(left);
      outline.width = px(each);
      outline.height = px(height);
      outline.borderRadius = px(radius);
      this.numerals[i].style.fontSize = px(52.245 * scale);
      const orb = this.orbs[i].style;
      orb.width = px(97.96 * scale);
      orb.height = px(97.96 * scale);
      orb.right = px(-27.755 * scale);
      orb.top = px(57.143 * scale);
      const ring = this.rings[i].style;
      ring.width = px(21.224 * scale);
      ring.height = px(21.224 * scale);
    }
    const selection = this.selection.style;
    selection.width = px(width);
    selection.height = px(height);
    const badge = this.badge.style;
    badge.left = px(LEFT + width / 2);
    badge.top = px(TOP + height + 12);
    const bottom = TOP + height;
    this.guideLine.style.height = px(bottom - 78 + 18);
    this.guideMark.style.top = px(bottom);
    this.gapLeft.style.top = px(TOP + height / 2);
    this.gapRight.style.top = px(TOP + height / 2);
    this.pointer.style.transform = "translate(" + px(this.pointerX - 13) + "," + px(this.pointerY - 13) + ")";

    const w = Math.round(width);
    const h = Math.round(height);
    if (w !== this.sentWidth || h !== this.sentHeight) {
      this.sentWidth = w;
      this.sentHeight = h;
      this.badgeWidth.textContent = String(w);
      this.badgeHeight.textContent = String(h);
      this.listener.size(w, h, Math.round(radius));
    }
  }
}
