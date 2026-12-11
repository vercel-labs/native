// The hook the DOM calls when a subtree leaves the document, so the compositor forgets the layers
// it promoted inside it. Set from compositor.ts; imported by dom.ts, which the compositor already
// depends on, so the hook lives in a module of its own.

import type { Node } from "./dom.ts";

export const autoLayerDetach: { fn: ((removed: Node) => void) | null } = { fn: null };
