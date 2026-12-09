// A promoted layer is remembered by identity, and a subtree that leaves the document drops its
// entries: the set never holds an element the page no longer has.
//   npm test

import { clearAutoLayers, forgetAutoLayers, isAutoLayer, noteAutoLayer } from "../runtime/auto-layers.ts";
import type { Node } from "../runtime/dom.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` — ${detail}`}`);
}

function fake(kids: Node[] = []): Node {
  return { kids } as unknown as Node;
}

clearAutoLayers();
const root = fake();
const child = fake();
const grandchild = fake();
(root.kids as Node[]).push(child);
(child.kids as Node[]).push(grandchild);
const other = fake();

noteAutoLayer(root);
noteAutoLayer(child);
noteAutoLayer(grandchild);
noteAutoLayer(other);
ok("a noted box is a layer", isAutoLayer(child));

forgetAutoLayers(child);
ok("a removed subtree's box is forgotten", !isAutoLayer(child));
ok("its descendants are forgotten too", !isAutoLayer(grandchild));
ok("a box outside the subtree is kept", isAutoLayer(other));
ok("the removed subtree's root is forgotten", !isAutoLayer(child));

// A shadow host keeps its tree off `kids`: forgetting the host clears the promoted box inside it.
const host = fake();
const inShadow = fake();
(host as unknown as { shadowRoot: Node }).shadowRoot = inShadow;
(inShadow.kids as Node[]).push(fake());
noteAutoLayer(inShadow);
forgetAutoLayers(host);
ok("a removed shadow host's box is forgotten", !isAutoLayer(inShadow));

forgetAutoLayers(root);
ok("forgetting the root clears its whole subtree", !isAutoLayer(root) && !isAutoLayer(child));
ok("another box is still kept", isAutoLayer(other));

clearAutoLayers();
ok("a page reset clears every layer", !isAutoLayer(other));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
