// The boxes promoted to a composited layer because their transform is written from script (see
// compositor.ts). A promoted box is remembered by identity so later frames can move its raster;
// the set keeps no box the document no longer holds: the DOM reports a removed subtree, and the
// entries below it are dropped there (see auto-layer-detach.ts).

import type { Node } from "./dom.ts";

// Weak keys: a box the document no longer holds is collectable even on a removal path the DOM
// doesn't report to us (textContent, a removed shadow host); the explicit forget below only makes
// a reported removal take effect at once.
let layers = new WeakSet<Node>();

export function noteAutoLayer(el: Node): void {
  layers.add(el);
}

export function isAutoLayer(el: Node): boolean {
  return layers.has(el);
}

/** Forgets the promoted boxes in a subtree that left the document. */
export function forgetAutoLayers(root: Node): void {
  layers.delete(root);
  for (const kid of root.kids) forgetAutoLayers(kid);
  // A shadow host keeps its tree off `kids`; a promoted box inside a removed host is reachable
  // through the shadow root.
  const shadow = (root as { shadowRoot?: Node | null }).shadowRoot;
  if (shadow !== null && shadow !== undefined) forgetAutoLayers(shadow);
}

export function clearAutoLayers(): void {
  layers = new WeakSet<Node>();
}
