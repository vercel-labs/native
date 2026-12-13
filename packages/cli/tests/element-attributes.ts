// Element attributes: the attribute list of DOM Standard §4.9. hasAttributes(), the live
// NamedNodeMap `attributes` hands out, and the rules setAttribute, removeAttribute,
// toggleAttribute, setAttributeNodeNS and Attr.prefix follow, namespace or not.
//   npm test

import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const PAGE = `<!doctype html>
<html><head><meta name="native-window" content="width=400, height=300"></head><body>
<div id="empty"></div>
<div id="named" data-before="1" title="t"></div>
<button id="go">go</button>
<script src="app.ts"></script>
</body></html>`;

const SCRIPT = `
const log = (s: string): void => { console.log(s); };
// The map's named properties are not in the interface's declared members: §4.9.1 derives them from
// the map's supported property names, and the view answers them at runtime.
interface AttributesByName extends NamedNodeMap { [qualifiedName: string]: any; }
const byName = (el: Element): AttributesByName => el.attributes as unknown as AttributesByName;
const ns = (el: Element): string => {
  const out: string[] = [];
  for (let i = 0; i < el.attributes.length; i++) {
    const a = el.attributes.item(i) as Attr;
    out.push(a.name + "=" + a.value + "[" + String(a.namespaceURI) + "|" + String(a.prefix) + "|" + a.localName + "]");
  }
  return out.join(",");
};
const codes = (fn: () => void): string => {
  try { fn(); return "none"; } catch (e) { return (e as Error).message.split(":")[0]; }
};

const go = document.getElementById("go") as HTMLElement;
go.addEventListener("click", () => {
  const named = document.getElementById("named") as HTMLElement;

  // hasAttributes: nothing at all, then one attribute, then none again.
  const bare = document.createElement("div");
  log("hasAttributes " + String(bare.hasAttributes()) + " " + String(named.hasAttributes()));
  bare.setAttribute("a", "1");
  log("hasAttributes-after " + String(bare.hasAttributes()) + " " + String(bare.attributes.length));
  bare.removeAttribute("a");

  // One live map per element: the same object reads the list as it changes.
  const map = named.attributes;
  log("same-map " + String(map === named.attributes) + " " + String(map.length));
  named.setAttribute("b", "2");
  log("live-length " + String(map.length));
  log("by-index " + String(named.attributes[0].name) + " " + String((map.item(2) as Attr).name) + " " + String(map.item(9)));
  // A named property answers the attribute, and the interface's own members still win.
  log("named-prop " + String(byName(named).title.value) + " " + String(typeof byName(named).item) + " " +
    String(named.attributes.length));

  // setNamedItem / getNamedItemNS / removeNamedItemNS on the map itself.
  const made = document.createAttribute("made");
  made.value = "m";
  log("setNamedItem " + String(named.attributes.setNamedItem(made)) + " " + String(byName(named).made.value));
  const nsMade = document.createAttributeNS("urn:test", "p:one");
  nsMade.value = "one";
  named.attributes.setNamedItemNS(nsMade);
  log("getNamedItemNS " + String(named.attributes.getNamedItemNS("urn:test", "one")!.value) + " " +
    String(named.attributes.getNamedItemNS("urn:test", "one") === nsMade));
  log("removeNamedItemNS " + String(named.attributes.removeNamedItemNS("urn:test", "one").value) + " " +
    String(named.attributes.getNamedItemNS("urn:test", "one")));
  log("removeNamedItem-missing " + codes(() => { named.attributes.removeNamedItem("nope"); }));

  // setAttribute changes the first attribute whose qualified name matches, whatever namespace.
  const one = document.createElement("p");
  one.setAttributeNS("foo", "x", "first");
  one.setAttributeNS("foo2", "x", "second");
  one.setAttribute("x", "changed");
  log("setAttribute-first " + one.attributes.length + " " + String(one.getAttributeNS("foo", "x")) + " " +
    String(one.getAttributeNS("foo2", "x")) + " " + ns(one));
  // Lowercasing, and the null namespace's case-preserving lookup.
  const two = document.createElement("p");
  two.setAttribute("FOO", "bar");
  two.setAttributeNS("", "ALIGN", "left");
  log("lowercase " + String(two.getAttribute("foo")) + " " + String(two.getAttributeNS("", "FOO")) + " " +
    String(two.getAttributeNS(null, "ALIGN")) + " " + String(two.getAttribute("align")));

  // removeAttribute removes only the first match, in whatever namespace it sits.
  const three = document.createElement("p");
  three.setAttribute("x", "first");
  three.setAttributeNS("foo", "x", "second");
  three.removeAttribute("x");
  log("removeAttribute-first " + three.attributes.length + " " + String(three.getAttributeNS(null, "x")) + " " +
    String(three.getAttributeNS("foo", "x")));
  const four = document.createElement("p");
  four.setAttributeNS("foo", "x", "first");
  four.setAttributeNS("foo2", "x", "second");
  four.removeAttribute("x");
  log("removeAttribute-ns-first " + four.attributes.length + " " + String(four.getAttributeNS("foo", "x")) + " " +
    String(four.getAttributeNS("foo2", "x")));

  // removeAttributeNS takes a local name, and leaves same-named attributes of other namespaces.
  const five = document.createElement("p");
  five.setAttributeNS("urn:a", "a:bb", "pass");
  five.removeAttributeNS("urn:a", "a:bb");
  log("removeAttributeNS-local " + five.attributes.length + " " + ns(five));
  const six = document.createElement("p");
  six.setAttribute("x", "plain");
  six.setAttributeNS("foo", "x", "namespaced");
  six.removeAttributeNS("foo", "x");
  log("removeAttributeNS-only " + six.attributes.length + " " + String(six.getAttribute("x")) + " " + ns(six));

  // toggleAttribute: the first match by qualified name, the force argument, and the order kept.
  const seven = document.createElement("p");
  seven.setAttributeNS("ab", "attr", "fail");
  seven.setAttributeNS("kl", "attr", "pass");
  log("toggle-first " + String(seven.toggleAttribute("attr")) + " " + ns(seven));
  const eight = document.createElement("p");
  eight.toggleAttribute("a");
  eight.toggleAttribute("b");
  eight.setAttribute("a", "thing");
  eight.toggleAttribute("c");
  log("toggle-order " + ns(eight));
  log("toggle-force " + String(eight.toggleAttribute("b", true)) + " " + String(eight.toggleAttribute("b", false)) +
    " " + String(eight.toggleAttribute("b", false)) + " " + ns(eight));
  // The inline style is an attribute like any other, and toggling it takes the declarations away.
  const nine = document.createElement("div");
  nine.style = "color: red";
  log("toggle-style " + String(nine.toggleAttribute("style")) + " " + String(nine.getAttribute("style")));

  // setAttributeNodeNS replaces the attribute in place, so the old position's lookups follow it.
  for (const namespacedFirst of [false, true]) {
    const el = document.createElement("div");
    if (namespacedFirst) el.setAttributeNS("urn:test", "p:id", "namespaced");
    el.setAttributeNS(null, "id", "plain");
    if (!namespacedFirst) el.setAttributeNS("urn:test", "p:id", "namespaced");
    const replacement = document.createAttributeNS("urn:test", "id");
    replacement.value = "replacement";
    el.setAttributeNodeNS(replacement);
    el.removeAttributeNS("urn:test", "id");
    log("setAttributeNodeNS " + String(namespacedFirst) + " " + String(el.getAttribute("id")) + " " +
      String(el.id) + " " + ns(el));
  }
  const ten = document.createElement("div");
  ten.setAttributeNS("urn:test", "p:id", "namespaced");
  const plainId = document.createAttribute("p:id");
  plainId.value = "plain";
  ten.setAttributeNode(plainId);
  const nsReplacement = document.createAttributeNS("urn:test", "q:id");
  nsReplacement.value = "replacement";
  ten.setAttributeNodeNS(nsReplacement);
  log("prefix-moved " + String(ten.getAttribute("p:id")) + " " +
    String(ten.getAttributeNode("p:id") === plainId) + " " + String(ten.getAttribute("q:id")) + " " + ns(ten));

  // Attr.prefix: from the qualified name of a namespaced attribute, and null without a namespace.
  const p = document.createElement("div");
  p.setAttributeNS("urn:x", "xk:href", "v");
  p.setAttribute("plain", "v");
  const made2 = document.createAttributeNS("urn:x", "pref:local");
  made2.value = "v";
  log("prefix " + String(p.attributes[0].prefix) + "/" + p.attributes[0].localName + " " +
    String(p.attributes[1].prefix) + "/" + p.attributes[1].localName + " " +
    String(made2.prefix) + "/" + made2.localName + " " + String(made2.ownerElement));

  // The attribute nodes are the element's own: one object, whose value moves both ways.
  const eleven = document.createElement("div");
  eleven.setAttribute("k", "v1");
  const node = eleven.getAttributeNode("k") as Attr;
  log("identity " + String(node === eleven.attributes[0]) + " " + String(eleven.getAttributeNodeNS("", "k") === node));
  node.value = "v2";
  log("attr-value " + String(eleven.getAttribute("k")));
  eleven.setAttribute("k", "v3");
  log("attr-value-back " + String(node.value));
  eleven.removeAttribute("k");
  log("ownerElement " + String(node.ownerElement));

  // The errors the attribute APIs throw, by the names their DOMExceptions carry.
  log("errors " + codes(() => { three.setAttribute("", "x"); }) + " " +
    codes(() => { three.setAttributeNS("", "a:b", "x"); }) + " " +
    codes(() => { three.setAttributeNS("a", "xml:b", "x"); }) + " " +
    codes(() => { three.setAttributeNS("a", "xmlns:b", "x"); }) + " " +
    codes(() => { three.setAttributeNS("a", "b:", "x"); }) + " " +
    codes(() => { three.toggleAttribute(""); }));

  // getAttributeNames in the order the attributes were set, duplicates included.
  const twelve = document.createElement("div");
  twelve.setAttribute("foo", "bar");
  twelve.setAttributeNS("", "FOO", "bar");
  twelve.setAttributeNS("dummy1", "foo", "bar");
  twelve.setAttributeNS("dummy2", "dummy:foo", "bar");
  log("names " + twelve.getAttributeNames().join(","));
});
`;

const dir = mkdtempSync(join(tmpdir(), "native-element-attributes-"));
writeFileSync(join(dir, "index.html"), PAGE);
writeFileSync(join(dir, "app.ts"), SCRIPT);
const exe = join(dir, "app");
const build = spawnSync("node", ["compiler/cli.ts", "build", dir, "-o", exe], { encoding: "utf8" });
if (build.status !== 0) throw new Error(`build failed\n${build.stderr}`);

const env: NodeJS.ProcessEnv = { ...process.env, NATIVE_STEPS: "click #go" };
delete env.NATIVE_SNAPSHOT;
const r = spawnSync(exe, [], { encoding: "utf8", env });
if (r.status !== 0) throw new Error(`render failed\n${r.stderr}`);

const EXPECTED = [
  "hasAttributes false true",
  "hasAttributes-after true 1",
  "same-map true 3",
  "live-length 4",
  "by-index id title null",
  "named-prop t function 4",
  "setNamedItem null m",
  "getNamedItemNS one true",
  "removeNamedItemNS one null",
  "removeNamedItem-missing NotFoundError",
  "setAttribute-first 2 changed second x=changed[foo|null|x],x=second[foo2|null|x]",
  "lowercase bar null left null",
  "removeAttribute-first 1 null second",
  "removeAttribute-ns-first 1 null second",
  "removeAttributeNS-local 1 a:bb=pass[urn:a|a|bb]",
  "removeAttributeNS-only 1 plain x=plain[null|null|x]",
  "toggle-first false attr=pass[kl|null|attr]",
  "toggle-order a=thing[null|null|a],b=[null|null|b],c=[null|null|c]",
  "toggle-force true false false a=thing[null|null|a],c=[null|null|c]",
  "toggle-style false null",
  "setAttributeNodeNS false plain plain id=plain[null|null|id]",
  "setAttributeNodeNS true plain plain id=plain[null|null|id]",
  "prefix-moved plain true replacement q:id=replacement[urn:test|q|id],p:id=plain[null|null|p:id]",
  "prefix xk/href null/plain pref/local null",
  "identity true true",
  "attr-value v2",
  "attr-value-back v3",
  "ownerElement null",
  "errors InvalidCharacterError NamespaceError NamespaceError NamespaceError InvalidCharacterError InvalidCharacterError",
  "names foo,FOO,foo,dummy:foo",
];

const got = r.stdout.split("\n").slice(0, -1);
for (const line of got) console.log(`     got ${JSON.stringify(line)}`);
let failed = 0;
function check(name: string, ok: boolean, detail = ""): void {
  if (!ok) failed++;
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok || detail === "" ? "" : ` — ${detail}`}`);
}
check(`log lines (${EXPECTED.length})`, got.length === EXPECTED.length, `got ${got.length}`);
for (let i = 0; i < Math.min(got.length, EXPECTED.length); i++) {
  check(EXPECTED[i], got[i] === EXPECTED[i], `got ${JSON.stringify(got[i])}`);
}

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
