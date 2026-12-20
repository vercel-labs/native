// The traversal APIs as browsers give them: TreeWalker and NodeIterator are real interfaces
// (their own class string, a currentNode that refuses a non-Node), filters are a function or an
// object with acceptNode(), whatToShow and the FILTER_* answers decide what the walk visits, and
// the NodeIterator's position survives an ancestor of the current node being removed.
//   npm test

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = mkdtempSync(join(tmpdir(), "native-traversal-"));
mkdirSync(join(root, "resources"));
mkdirSync(join(root, "pages"));
for (const name of ["testharness.js", "testharnessreport.js"]) writeFileSync(join(root, "resources", name), "");

const HARNESS = `<script src="/resources/testharness.js"></script>
<script src="/resources/testharnessreport.js"></script>`;

const page = (title: string, body: string): string => `<!doctype html>
<title>${title}</title>
${HARNESS}
${body}`;

// The interfaces are their own classes, and the walker starts at its root.
writeFileSync(join(root, "pages", "interfaces.html"), page("interfaces", `<div id="root"><p>a</p><p>b</p></div>
<script>
test(function () {
  var root = document.getElementById("root");
  var w = document.createTreeWalker(root);
  assert_equals(Object.prototype.toString.call(w), "[object TreeWalker]", "the walker's class");
  assert_equals(w.root, root, "root");
  assert_equals(w.currentNode, root, "currentNode starts at the root");
  assert_equals(w.whatToShow, NodeFilter.SHOW_ALL, "whatToShow");
  assert_equals(w.filter, null, "no filter");
  var it = document.createNodeIterator(root);
  assert_equals(Object.prototype.toString.call(it), "[object NodeIterator]", "the iterator's class");
  assert_equals(it.root, root, "iterator root");
  assert_equals(it.referenceNode, root, "the reference starts at the root");
  assert_equals(it.pointerBeforeReferenceNode, true, "the pointer starts before the reference");
  assert_equals(NodeFilter.FILTER_ACCEPT, 1, "FILTER_ACCEPT");
  assert_equals(NodeFilter.FILTER_REJECT, 2, "FILTER_REJECT");
  assert_equals(NodeFilter.FILTER_SKIP, 3, "FILTER_SKIP");
  assert_equals(NodeFilter.SHOW_ELEMENT, 1, "SHOW_ELEMENT");
  assert_equals(NodeFilter.SHOW_TEXT, 4, "SHOW_TEXT");
}, "the traversal interfaces are their own classes");
</script>`));

// A non-Node in currentNode throws, as the DOM's setter does.
writeFileSync(join(root, "pages", "current-node.html"), page("current node", `<div id="root"><p id="a">a</p></div>
<script>
test(function () {
  var root = document.getElementById("root");
  var w = document.createTreeWalker(root);
  var threw = false;
  var isType = false;
  var isError = false;
  var name = "";
  try { w.currentNode = 5; } catch (e) { threw = true; isType = e instanceof TypeError; isError = e instanceof Error; name = e.name; }
  assert_true(threw, "a number is refused");
  assert_true(isType, "the refusal is a TypeError (name " + name + ", Error " + isError + ")");
  threw = false;
  try { w.currentNode = null; } catch (e) { threw = true; }
  assert_true(threw, "null is refused");
  assert_equals(w.currentNode, root, "the walker did not move");
  w.currentNode = document.getElementById("a");
  assert_equals(w.currentNode.id, "a", "a node is taken");
}, "currentNode refuses a non-Node");
</script>`));

// A filter is a function or an object with acceptNode(); the filter's answer and whatToShow decide
// the walk, and FILTER_SKIP keeps a node's children in it while FILTER_REJECT drops them.
writeFileSync(join(root, "pages", "filters.html"), page("filters", `<div id="root"><div id="one"><span id="child">text</span></div><div id="two"></div></div>
<script>
test(function () {
  var root = document.getElementById("root");
  var seen = [];
  var w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, function (n) {
    seen.push(n.id);
    return n.id === "one" ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_ACCEPT;
  });
  var ids = [];
  var n;
  while ((n = w.nextNode()) !== null) ids.push(n.id);
  assert_equals(ids.join(","), "child,two", "a skipped node's children are still visited");
  assert_equals(seen.join(","), "one,child,two", "the filter saw each node once");

  var rejected = [];
  var w2 = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, {
    acceptNode: function (n) { return n.id === "one" ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT; },
  });
  while ((n = w2.nextNode()) !== null) rejected.push(n.id);
  assert_equals(rejected.join(","), "two", "a rejected node's children are not visited");
  assert_throws_js(TypeError, function () {
    document.createTreeWalker(root, NodeFilter.SHOW_ALL, { notAcceptNode: function () {} }).nextNode();
  }, "a filter object without acceptNode throws");
}, "filters decide the walk");
</script>`));

// A filter object is taken as it is at construction: WebIDL's callback interface conversion
// accepts any object and does not read acceptNode. The operation is looked up at each node test,
// so a getter runs once per test and never before the first one; an object without a callable
// acceptNode is refused with a TypeError at that first test, not when the walker is made.
writeFileSync(join(root, "pages", "filter-objects.html"), page("filter objects", `<div id="root"><p id="a"></p><p id="b"></p></div>
<script>
test(function () {
  var root = document.getElementById("root");
  var reads = 0;
  var filter: any = { get acceptNode() { reads++; return function (n: any) { return NodeFilter.FILTER_ACCEPT; }; } };
  var w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, filter);
  assert_equals(reads, 0, "making the walker does not read acceptNode");
  assert_equals(w.nextNode().id, "a", "the walk finds the first element");
  assert_equals(reads, 1, "the first test read acceptNode once");
  assert_equals(w.nextNode().id, "b", "the walk goes on");
  assert_equals(reads, 2, "each test reads it again");
  var it = document.createNodeIterator(root, NodeFilter.SHOW_ELEMENT, filter);
  assert_equals(reads, 2, "making the iterator does not read acceptNode");
  assert_equals(it.nextNode().id, "root", "the iterator starts at its root");
  assert_equals(reads, 3, "the iterator reads it at the test");
}, "acceptNode is read when a node is tested, not at construction");

test(function () {
  var root = document.getElementById("root");
  var w = document.createTreeWalker(root, NodeFilter.SHOW_ALL, { notAcceptNode: function () {} });
  assert_throws_js(TypeError, function () { w.nextNode(); }, "an object without acceptNode throws at the first test");
  var it = document.createNodeIterator(root, NodeFilter.SHOW_ALL, { acceptNode: 5 });
  assert_throws_js(TypeError, function () { it.nextNode(); }, "a non-callable acceptNode throws at the first test");
}, "an object without a callable acceptNode is refused at the test");

test(function () {
  var root = document.getElementById("root");
  var w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, function (n) {
    return NodeFilter.FILTER_ACCEPT;
  });
  assert_equals(w.nextNode().id, "a", "a function filters the walk");
  var it = document.createNodeIterator(root, NodeFilter.SHOW_ELEMENT, function () {
    return NodeFilter.FILTER_ACCEPT;
  });
  assert_equals(it.nextNode().id, "root", "a function filters the iterator");
}, "a plain function is a NodeFilter");

test(function () {
  var root = document.getElementById("root");
  var threw = false;
  try { document.createTreeWalker(root, NodeFilter.SHOW_ALL, 5); } catch (e) { threw = e instanceof TypeError; }
  assert_true(threw, "a primitive is not a NodeFilter");
}, "a primitive filter is refused at construction");
</script>`));

// previousSibling and lastChild follow the filter, including a skipped last child.
writeFileSync(join(root, "pages", "siblings.html"), page("siblings", `<div id="root"><p id="a"></p><p id="b"></p><p id="skip"></p></div>
<script>
test(function () {
  var root = document.getElementById("root");
  var w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT, function (n) {
    return n.id === "skip" ? NodeFilter.FILTER_SKIP : NodeFilter.FILTER_ACCEPT;
  });
  w.currentNode = document.getElementById("b");
  assert_equals(w.previousSibling().id, "a", "previousSibling skips the filtered node");
  w.currentNode = document.getElementById("b");
  assert_equals(w.nextSibling(), null, "nextSibling finds nothing past the last");
  w.currentNode = root;
  assert_equals(w.lastChild().id, "b", "lastChild skips a filtered last child");
}, "sibling walks respect the filter");
</script>`));

// The NodeIterator walks in document order and keeps its place when an ancestor of the current
// node is removed.
writeFileSync(join(root, "pages", "iterator.html"), page("iterator", `<div id="root"><div id="one"><span id="deep"></span></div><div id="two"></div></div>
<script>
test(function () {
  var root = document.getElementById("root");
  var it = document.createNodeIterator(root, NodeFilter.SHOW_ELEMENT);
  var ids = [];
  var n;
  while ((n = it.nextNode()) !== null) ids.push(n.id || n.localName);
  assert_equals(ids.join(","), "root,one,deep,two", "document order, the root included");

  var it2 = document.createNodeIterator(root, NodeFilter.SHOW_ELEMENT);
  assert_equals(it2.nextNode().id, "root", "the root comes first");
  var ancestor = it2.nextNode();
  assert_equals(ancestor.id, "one", "then the first element");
  var inside = it2.nextNode();
  assert_equals(inside.id, "deep", "then its child");
  ancestor.remove();
  var afterRemoval = it2.nextNode();
  assert_equals(afterRemoval === null ? "null" : afterRemoval.id, "two", "the walk continues past the removed ancestor");
  it2.detach();
  assert_equals(it2.referenceNode === null ? "null" : "node", "node", "detach keeps the iterator usable");
}, "the iterator walks in document order and survives a removal");
</script>`));

// A filter that removes the node it was given and still accepts it: nextNode() answers with that
// node, and the walk goes on from the place the removal moved it to, not from the detached node.
writeFileSync(join(root, "pages", "remove-accepted.html"), page("remove accepted", `<div id="root"></div>
<script>
test(function () {
  var root = document.getElementById("root");
  var ids = ["a", "b", "c"];
  for (var i = 0; i < ids.length; i++) {
    var p = document.createElement("p");
    p.id = ids[i];
    root.appendChild(p);
  }
  var remove = false;
  var it = document.createNodeIterator(root, NodeFilter.SHOW_ELEMENT, function (n) {
    if (remove && n.id === "b") n.remove();
    return NodeFilter.FILTER_ACCEPT;
  });
  assert_equals(it.nextNode().id, "root", "the root comes first");
  assert_equals(it.nextNode().id, "a", "then the first child");
  assert_equals(it.nextNode().id, "b", "then the middle child");
  assert_equals(it.previousNode().id, "b", "back to the middle child");
  assert_equals(it.pointerBeforeReferenceNode, true, "before it now");
  remove = true;
  var accepted = it.nextNode();
  assert_equals(accepted === null ? "null" : accepted.id, "b", "the filter's accepted node is the answer");
  assert_equals(accepted.isConnected, false, "even though it was just removed");
  assert_equals(it.nextNode().id, "c", "the walk goes on past where it was");
  assert_equals(it.nextNode() === null ? "null" : "more", "null", "and ends at the end");
}, "a filter that removes the node it accepts keeps the walk going");
</script>`));

// Removing the node the cursor sits at, after an earlier sibling was visited: the cursor moves to
// where the node was, so the walk goes on to what follows instead of starting over at the root.
writeFileSync(join(root, "pages", "remove-cursor.html"), page("remove cursor", `<div id="root"><p id="a"></p><p id="b"></p><p id="c"></p></div>
<script>
test(function () {
  var root = document.getElementById("root");
  var it = document.createNodeIterator(root, NodeFilter.SHOW_ELEMENT);
  assert_equals(it.nextNode().id, "root", "the root comes first");
  assert_equals(it.nextNode().id, "a", "then the first child");
  assert_equals(it.nextNode().id, "b", "then the second child");
  document.getElementById("b").remove();
  assert_equals(it.referenceNode.id, "a", "the cursor moves to the node before it");
  assert_equals(it.pointerBeforeReferenceNode, false, "after it");
  assert_equals(it.nextNode().id, "c", "the walk goes on past the gap");
  assert_equals(it.nextNode() === null ? "null" : "more", "null", "and ends at the end");

  var other = document.createElement("div");
  other.id = "other";
  var box = document.createElement("section");
  box.id = "box";
  var inside = document.createElement("span");
  inside.id = "s";
  box.appendChild(inside);
  var after = document.createElement("p");
  after.id = "y";
  other.appendChild(box);
  other.appendChild(after);
  var it2 = document.createNodeIterator(other, NodeFilter.SHOW_ELEMENT);
  assert_equals(it2.nextNode().id, "other", "the root again");
  assert_equals(it2.nextNode().id, "box", "the box");
  assert_equals(it2.nextNode().id, "s", "the node inside it");
  box.remove();
  assert_equals(it2.referenceNode === other ? "other" : "elsewhere", "other", "a removed ancestor moves the cursor to its parent");
  assert_equals(it2.pointerBeforeReferenceNode, false, "after it");
  assert_equals(it2.nextNode().id, "y", "the walk goes on at the next sibling");
}, "removing the node the cursor sits at keeps the walk going");
</script>`));

// Clearing an element's content removes the nodes a cursor may sit in, and the cursor moves to the
// element: textContent and innerHTML both go through a removal.
writeFileSync(join(root, "pages", "remove-cleared.html"), page("remove cleared", `<div id="root"><div id="x"><span id="s"></span></div><p id="y"></p></div>
<script>
test(function () {
  var root = document.getElementById("root");
  var it = document.createNodeIterator(root, NodeFilter.SHOW_ELEMENT);
  assert_equals(it.nextNode().id, "root", "the root comes first");
  assert_equals(it.nextNode().id, "x", "then the container");
  assert_equals(it.nextNode().id, "s", "then the node inside it");
  document.getElementById("x").textContent = "";
  assert_equals(it.referenceNode.id, "x", "clearing moves the cursor to the container");
  assert_equals(it.pointerBeforeReferenceNode, false, "after it");
  assert_equals(it.nextNode().id, "y", "the walk goes on after the container");
  assert_equals(it.nextNode() === null ? "null" : "more", "null", "and ends at the end");

  var x = document.getElementById("x");
  var span = document.createElement("span");
  span.id = "s2";
  x.appendChild(span);
  var it2 = document.createNodeIterator(root, NodeFilter.SHOW_ELEMENT);
  assert_equals(it2.nextNode().id, "root", "the root again");
  assert_equals(it2.nextNode().id, "x", "the container again");
  assert_equals(it2.nextNode().id, "s2", "the new node inside it");
  x.innerHTML = "";
  assert_equals(it2.referenceNode.id, "x", "innerHTML clearing moves the cursor too");
  assert_equals(it2.pointerBeforeReferenceNode, false, "after it");
  assert_equals(it2.nextNode().id, "y", "the walk goes on after the container");
}, "clearing an element's content keeps a live cursor's place");
</script>`));

// The document-creation APIs WPT's shared traversal fixtures reach for: the walker pages cannot
// even build their fixtures without them.
writeFileSync(join(root, "pages", "doc-apis.html"), page("doc apis", `<script>
test(function () {
  var failures = [];
  var attempt = function (name, fn) { try { fn(); } catch (e) { failures.push(name + ": " + e); } };
  attempt("createHTMLDocument", function () { document.implementation.createHTMLDocument(""); });
  attempt("new Document", function () { var d = new Document(); d.createCDATASection("x"); });
  attempt("createDocument", function () { document.implementation.createDocument("", "root", null); });
  attempt("createElementNS", function () { document.createElementNS("http://www.w3.org/1999/xhtml", "p"); });
  attempt("createDocumentType", function () { document.implementation.createDocumentType("html", "", ""); });
  attempt("createProcessingInstruction", function () { var d = document.implementation.createDocument("", "root", null); d.createProcessingInstruction("t", "d"); });
  assert_equals(failures.join(" | "), "", "every document-creation API works");
}, "document creation APIs used by WPT fixtures");
</script>`));

const out = join(root, "results.json");
const r = spawnSync("node", ["compiler/cli.ts", "wpt", "run", "pages", "--jobs", "1", "--batch", "10", "--out", out], {
  encoding: "utf8",
  timeout: 1800000,
  env: { ...process.env, NATIVE_WPT: root },
});
if (r.status !== 0) {
  console.error(r.stdout + r.stderr);
  process.exit(1);
}

const results: { path: string; status: string; reason?: string }[] = JSON.parse(readFileSync(out, "utf8")).results;
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
for (const name of ["interfaces", "current-node", "filters", "filter-objects", "siblings", "iterator", "remove-accepted", "remove-cursor", "remove-cleared", "doc-apis"]) {
  const got = results.find((x) => x.path === `pages/${name}.html`);
  check(`pages/${name}.html`, got !== undefined && got.status === "pass",
    got === undefined ? "missing" : `${got.status}: ${got.reason ?? ""}`);
}
console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
