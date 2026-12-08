// The boxes promoted to a composited layer because their transform is written from script (see
// compositor.ts). A promoted box is remembered by identity so later frames can move its raster;
// the set keeps no box the document no longer holds: the DOM reports a removed subtree, and the
// entries below it are dropped there (see auto-layer-detach.ts).

import type { Node } from "./dom.ts";

const layers = new Set<Node>();

export function noteAutoLayer(el: Node): void {
  layers.add(el);
}

export function isAutoLayer(el: Node): boolean {
  return layers.has(el);
}

/** Forgets the promoted boxes in a subtree that left the document. */
export function forgetAutoLayers(root: Node): void {
  if (layers.size === 0) return;
  layers.delete(root);
  for (const kid of root.kids) forgetAutoLayers(kid);
}

export function clearAutoLayers(): void {
  layers.clear();
}
