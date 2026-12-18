// The hook the DOM calls when a subtree leaves the document, so the painter forgets the place it
// recorded for each box in it. Set from paint-damage.ts; imported by dom.ts, which the painter
// already depends on, so the hook lives in a module of its own.

import type { Node } from "./dom.ts";

export const ownDetach: { fn: ((removed: Node) => void) | null } = { fn: null };
