import { Element, ShadowRoot } from "./dom.ts";
// Style sheets built at runtime: the CSSOM side of <style> elements, document.styleSheets and
// the constructable sheets a page adds through adoptedStyleSheets. Each sheet's text is split
// into rules here and compiled with the shared value parser; the style engine then matches the
// rules alongside the compiled ones (see the cascade in style.ts).

import * as P from "../shared/props.ts";
import { LayerRegistry } from "../shared/css/layers.ts";
import { parseDeclarationBlock, skipString } from "../shared/css/declarations.ts";
import { parseSelector, splitTopLevel } from "../shared/css/selectors.ts";
import {
  combineMediaQueries, customPropertyDeclarationEnd, nestedSelectorTextForCssom, resolveNestedSelectorList,
} from "../shared/css/nesting.ts";
import { COMB_ADJACENT, COMB_GENERAL } from "../shared/css/types.ts";
import { animKeyframes, animNames, wideCode } from "../shared/css/anim.ts";
import { longhandIds } from "../shared/css/shorthands.ts";
import type { ContentContext, Decl, FontContext, Selector } from "../shared/css/types.ts";
import { invalidateStyle, stateUsage } from "./invalidation.ts";
import { decodeCounterStyle, encodeCounterStyle, parseCounterStyle } from "../shared/css/counter-styles.ts";
import { parsePropertyRule } from "../shared/css/property.ts";
import type { PropertyRegistration } from "../shared/css/property.ts";
import { addRuntimeProperty, removeRuntimeProperty } from "./registered.ts";
import type { CounterStyleSpec } from "../shared/css/counter-styles.ts";

/** One style rule of a runtime sheet: its selectors, declarations and @media condition. */
/**
 * The cascade layers the runtime sheets declare, in the order the document meets them: a sheet a
 * script writes puts its rules where its @layer blocks say, as a compiled sheet's do.
 */
let runtimeLayers = new LayerRegistry();
let runtimeLayerOrder: { key: number[]; count: number } | null = null;

function layerOrderOf(): { key: number[]; count: number } {
  if (runtimeLayerOrder === null) runtimeLayerOrder = runtimeLayers.order();
  return runtimeLayerOrder;
}

/** The rank of a layer id for normal declarations; -1 (unlayered) outranks every layer. */
export function sheetLayerRank(layer: number): number {
  const order = layerOrderOf();
  return layer < 0 ? order.count : order.key[layer];
}

/** The number of layer positions, which reverses them for important declarations. */
export function sheetLayerTotal(): number {
  return layerOrderOf().count;
}

/** Forgets the layers a page declared, as the next page starts without them. */
export function resetRuntimeLayers(): void {
  runtimeLayers = new LayerRegistry();
  runtimeLayerOrder = null;
}

export interface SheetRule {
  selectors: Selector[];
  decls: Decl[];
  /** The @media condition the rule is inside, or "" for a rule outside any. */
  media: string;
  /** The @container condition the rule is inside, or ""; tested against ancestor containers. */
  container: string;
  selectorText: string;
  cssText: string;
  /** Where the rule sits in its sheet's text, so the CSSOM list keeps the text's order. */
  pos: number;
  /** The cascade layer the rule is inside (-1 outside every layer). */
  layer: number;
  /** True for a rule written inside a style rule (CSS Nesting): the CSSOM shows it under that
   *  rule rather than in the sheet's own list. */
  nested: boolean;
  /** The rules the CSSOM shows inside this style rule (CSS Nesting 1 §6): nested style rules,
   *  nested @media and @supports blocks, and nested declarations rules. */
  kids: Facade[];
}

/** A top-level `@container` block of a runtime sheet, as the CSSOM's CSSContainerRule shows it. */
export interface ContainerBlock {
  /** The name the block queries, or "" for the nearest container of any name. */
  name: string;
  /** The condition, as the block wrote it (its function names lower-cased). */
  query: string;
  /** The block's text, so a changed condition parses it again. */
  body: string;
  /** Where the block sits in the sheet's text. */
  pos: number;
  /** The rules it holds, as indices into the sheet's rule list. */
  start: number;
  end: number;
}

/** A top-level `@property` block of a runtime sheet, as the CSSOM's CSSPropertyRule shows it. */
export interface PropertyEntry {
  /** The registration the rule makes. */
  rule: PropertyRegistration;
  /** Where the rule sits in the sheet's text. */
  pos: number;
}

/** An `@counter-style` rule of a runtime sheet, as the CSSOM's CSSCounterStyleRule shows it. */
export interface CounterRule {
  name: string;
  descriptors: { prop: string; text: string }[];
  pos: number;
}

/** A rule facade the CSSOM hands out, style or counter style. */
type Facade = CSSRule | CSSCounterStyleRule | CSSMediaRule | CSSContainerRule | CSSPropertyRule |
  CSSNestedDeclarations | CSSSupportsRule;

// The style engine registers a runtime counter style here; it can't be imported (style.ts is a
// client of this module), so the engine hands its two functions over at load time.
let addCounterStyle: ((spec: CounterStyleSpec) => void) | null = null;
let dropCounterStyle: ((name: string) => void) | null = null;

/** Tells this module how to put a runtime @counter-style rule into the style engine's registry. */
export function setCounterStyleSink(add: (spec: CounterStyleSpec) => void, drop: (name: string) => void): void {
  addCounterStyle = add;
  dropCounterStyle = drop;
}

// The @supports evaluator lives with the CSS namespace (cssom.ts), which imports this module, so it
// hands its function over at load time, as the style engine does above.
let supportsSink: ((condition: string) => boolean) | null = null;

/** Tells this module how to decide an @supports condition (CSS Conditional 3 §6). */
export function setSheetSupports(fn: (condition: string) => boolean): void {
  supportsSink = fn;
}

function supportsHolds(condition: string): boolean {
  return supportsSink !== null && supportsSink(condition);
}

/**
 * A sheet's rules can name any form state: its selectors are compiled when the sheet is set, so
 * a control's change restyles whenever a runtime sheet is in play (see noteControlChange).
 */
function noteSheetStates(): void {
  stateUsage.mask |= P.S_FORM_STATES;
}

/** One rule as CSSOM shows it; the style engine reads the SheetRule behind it. */
export class CSSRule {
  get [Symbol.toStringTag](): string { return "CSSRule"; }
  selectorText: string;
  /** The rule's own text: its selector and its declaration block, without child rules. */
  private ownText = "";
  /** True for a rule nested in another style rule, whose declarations serialize normalized. */
  nestedRule = false;
  parentStyleSheet: CSSStyleSheet | null = null;
  /** The parsed rule this facade shows, which the cascade matches against. */
  rule: SheetRule | null = null;
  /** Where the rule sits in its sheet's text. */
  pos = 0;
  private styleDecl: CSSRuleDeclaration | null = null;

  constructor(cssText: string, selectorText: string) {
    this.cssText = cssText;
    this.selectorText = selectorText;
  }

  /** STYLE_RULE: the kind a selector rule is. */
  get type(): number {
    return 1;
  }

  /** Not a container rule: the name and query are empty, as the CSSOM reports for a style rule. */
  containerName = "";
  containerQuery = "";

  /** Not a property rule: no name, syntax or initial value of its own. */
  name = "";
  syntax = "";
  inherits = false;
  initialValue: string | null = null;

  /** The rules nested inside this one (CSS Nesting 1 §6: a CSSStyleRule can have child rules). */
  cssRules: Facade[] = [];

  /** The rule's condition text: empty for a style rule, as the CSSOM reports it. */
  get conditionText(): string {
    return "";
  }

  /** The rule's declarations, which a script reads and rewrites as the style object. */
  get style(): CSSRuleDeclaration {
    if (this.styleDecl === null) this.styleDecl = new CSSRuleDeclaration(this);
    return this.styleDecl;
  }
  /** `rule.style = text` sets the declarations ([PutForwards=cssText]). */
  set style(value: string) {
    this.style.cssText = String(value);
  }

  /**
   * The rule as CSSOM serializes it: the selector and the declarations on one line, or, with
   * child rules, the declarations and then each child on lines of their own. A child that
   * serializes to nothing (an emptied nested declarations rule) leaves no line.
   */
  get cssText(): string {
    const body = ruleBody(this.ownText);
    const decls = this.nestedRule ? serializeDeclarations(body) : body.trim();
    return serializeWithChildren(this.selectorText, decls, this.cssRules);
  }
  set cssText(value: string) {
    this.ownText = value;
  }

  /** Inserts a nested style rule, group rule or declarations at `index` (CSSOM insertRule). */
  insertRule(rule: string, index: number = 0): number {
    const at = Math.floor(index);
    if (at < 0 || at > this.cssRules.length) {
      throw new Error("IndexSizeError: rule index " + at + " is out of range");
    }
    const r = this.rule;
    const kid = r === null ? null : parseNestedInsert(r.selectorText, r.selectors, String(rule), r.media, r.container, r.layer, r.pos);
    if (kid === null) throw new Error("SyntaxError: insertRule() takes exactly one nested rule");
    adoptFacades([kid], this.parentStyleSheet);
    this.cssRules.splice(at, 0, kid);
    nestedRulesChanged(this.parentStyleSheet);
    return at;
  }

  deleteRule(index: number): void {
    const at = Math.floor(index);
    if (at < 0 || at >= this.cssRules.length) {
      throw new Error("IndexSizeError: rule index " + at + " is out of range");
    }
    this.cssRules.splice(at, 1);
    nestedRulesChanged(this.parentStyleSheet);
  }
}

/**
 * A run of declarations that follows a nested rule inside a style rule (CSS Nesting 1 §5): it
 * applies with its parent's selector, after the rules before it, and the CSSOM shows it as a
 * CSSNestedDeclarations among the parent's child rules (§6.1).
 */
export class CSSNestedDeclarations {
  get [Symbol.toStringTag](): string { return "CSSNestedDeclarations"; }
  parentStyleSheet: CSSStyleSheet | null = null;
  /** The parsed rule the declarations cascade as: the parent's selector and these declarations. */
  rule: SheetRule | null = null;
  pos = 0;
  /** Not a style, container or property rule: these answer empty, as for the other facades. */
  readonly selectorText: string = "";
  containerName = "";
  containerQuery = "";
  name = "";
  syntax = "";
  inherits = false;
  initialValue: string | null = null;
  cssRules: Facade[] = [];
  private ownText = "";
  private styleDecl: CSSRuleDeclaration | null = null;

  /** Not one of the legacy rule type constants. */
  get type(): number {
    return 0;
  }

  get conditionText(): string {
    return "";
  }

  get style(): CSSRuleDeclaration {
    if (this.styleDecl === null) this.styleDecl = new CSSRuleDeclaration(this);
    return this.styleDecl;
  }
  set style(value: string) {
    this.style.cssText = String(value);
  }

  /** The declarations alone, as CSSOM serializes a declaration block. */
  get cssText(): string {
    return serializeDeclarations(ruleBody(this.ownText));
  }
  set cssText(value: string) {
    this.ownText = value;
  }
}

/**
 * An @supports block nested in a style rule (CSS Conditional 3 §6). Its rules apply while the
 * condition holds; the CSSOM shows the block whether or not it does.
 */
class CSSSupportsRule {
  get [Symbol.toStringTag](): string { return "CSSSupportsRule"; }
  parentStyleSheet: CSSStyleSheet | null = null;
  conditionText: string;
  /** Whether the condition holds here, so the rules inside take part in the cascade. */
  holds: boolean;
  pos = 0;
  readonly selectorText: string = "";
  containerName = "";
  containerQuery = "";
  name = "";
  syntax = "";
  inherits = false;
  initialValue: string | null = null;
  cssRules: Facade[] = [];

  constructor(conditionText: string, holds: boolean) {
    this.conditionText = conditionText;
    this.holds = holds;
  }

  /** CSSRule.SUPPORTS_RULE. */
  get type(): number {
    return 12;
  }

  get cssText(): string {
    return serializeGroup("@supports " + this.conditionText, this.cssRules);
  }
}

/** The text between a rule's first `{` and its last `}`. */
function ruleBody(text: string): string {
  const i = text.indexOf("{");
  const j = text.lastIndexOf("}");
  return i >= 0 && j > i ? text.slice(i + 1, j) : "";
}

/** A declaration block as CSSOM serializes it: `name: value;` for each valid declaration. */
function serializeDeclarations(body: string): string {
  const out: string[] = [];
  for (const d of parseDeclarationBlock(body, undefined, undefined, undefined)) {
    if (d.blank || d.prop === "" || d.error !== null) continue;
    out.push(d.prop + ": " + d.value + (d.important ? " !important" : "") + ";");
  }
  return out.join(" ");
}

/** A style rule with its child rules, as CSSOM's "serialize a CSS rule" writes a CSSStyleRule. */
function serializeWithChildren(selector: string, decls: string, kids: Facade[]): string {
  const lines: string[] = [];
  for (const f of kids) {
    const t = f.cssText;
    if (t !== "") lines.push("  " + t);
  }
  if (lines.length === 0) return selector + (decls === "" ? " { }" : " { " + decls + " }");
  if (decls !== "") lines.unshift("  " + decls);
  return selector + " {\n" + lines.join("\n") + "\n}";
}

/** A group rule as CSSOM serializes it: its head, then each child rule two spaces in. */
function serializeGroup(head: string, kids: Facade[]): string {
  const inner: string[] = [];
  for (const f of kids) {
    const t = f.cssText;
    if (t !== "") inner.push("  " + t);
  }
  return head + " {\n" + inner.join("\n") + (inner.length > 0 ? "\n" : "") + "}";
}

/** Points a tree of rule facades at the sheet they now belong to. */
function adoptFacades(list: Facade[], sheet: CSSStyleSheet | null): void {
  for (const f of list) {
    f.parentStyleSheet = sheet;
    adoptFacades(f.cssRules, sheet);
  }
}

/**
 * The parsed rules a facade puts in the cascade, in order: a style rule's own declarations, then
 * those of the rules nested in it; a block's rules; nothing for a rule that styles nothing.
 */
function facadeRules(f: Facade, out: SheetRule[]): void {
  if (f instanceof CSSCounterStyleRule || f instanceof CSSPropertyRule) return;
  if (f instanceof CSSNestedDeclarations) {
    if (f.rule !== null) out.push(f.rule);
    return;
  }
  if (f instanceof CSSSupportsRule) {
    if (f.holds) for (const k of f.cssRules) facadeRules(k, out);
    return;
  }
  if (f instanceof CSSMediaRule || f instanceof CSSContainerRule) {
    for (const k of f.cssRules) facadeRules(k, out);
    return;
  }
  const r = (f as CSSRule).rule;
  if (r !== null) out.push(r);
  for (const k of f.cssRules) facadeRules(k, out);
}

/**
 * Puts a tree of nested rule facades under a new effective media condition, keeping every rule
 * object: each style rule and nested declarations rule now applies inside `media`, and a nested
 * @media block below adds its own condition to it (CSS Conditional 3 §2, CSS Nesting 1 §3.3).
 */
function setNestedMedia(list: Facade[], media: string): void {
  for (const f of list) {
    if (f instanceof CSSMediaRule) {
      f.outerMedia = media;
      setNestedMedia(f.cssRules, f.nestedMedia());
      f.rules = facadeListRules(f.cssRules);
    } else if (f instanceof CSSSupportsRule) {
      setNestedMedia(f.cssRules, media);
    } else if (f instanceof CSSNestedDeclarations) {
      if (f.rule !== null) f.rule.media = media;
    } else if (f instanceof CSSRule) {
      if (f.rule !== null) f.rule.media = media;
      setNestedMedia(f.cssRules, media);
    }
  }
}

/** The rules a list of facades puts in the cascade, in order. */
function facadeListRules(list: Facade[]): SheetRule[] {
  const out: SheetRule[] = [];
  for (const f of list) facadeRules(f, out);
  return out;
}

/** A nested rule was inserted or deleted: the sheet's cascade list is built again. */
function nestedRulesChanged(sheet: CSSStyleSheet | null): void {
  if (sheet === null) {
    invalidateStyle();
    return;
  }
  sheet.rebuildRules();
  noteSheetStates();
  makeLive(sheet);
}

/** A compiled <style> a script edits stops being compiled: its rules join the cascade as runtime
 *  rules, since the build's tables hold the old text. The style engine is told, so the compiled
 *  copies of the sheet's rules stand down (a rule deleted through the CSSOM must stop applying). */
let sheetLiveSink: ((owner: any) => void) | null = null;

/** The style engine's hook: it knows which <style> node hosts which sheet of compiled rules. */
/**
 * True once a script has written a style rule that can see past one element's subtree: a `:has()`
 * condition or a sibling combinator (`+`, `~`). The style engine's subtree restyle asks this; a
 * sheet of plain class rules — what a component library injects — leaves it false, and a change
 * stays inside the subtree it touched.
 */
let runtimeRulesWritten = false;

/**
 * True once a script has written any rule at all. A chained rule from a runtime sheet can match a
 * descendant through an ancestor's class, and the compiled tables the style engine indexes don't
 * hold it, so a page with one keeps the full subtree pass.
 */
let runtimeRulesExistFlag = false;

/** True when one of `rules` holds a selector that reaches past a single element's subtree. */
function rulesReachBeyond(rules: readonly SheetRule[]): boolean {
  for (const rule of rules) {
    for (const sel of rule.selectors) {
      if (sel.has.length > 0) return true;
      for (const link of sel.chain) if (link.comb === COMB_ADJACENT || link.comb === COMB_GENERAL) return true;
    }
  }
  return false;
}

export function runtimeRulesReachBeyond(): boolean {
  return runtimeRulesWritten;
}

/** True once a script has written any style rule: its selectors aren't in the compiled tables. */
export function runtimeRulesExist(): boolean {
  return runtimeRulesExistFlag;
}

export function setSheetLiveSink(fn: (owner: any) => void): void {
  sheetLiveSink = fn;
}

/** True once a runtime sheet holds a container condition, or a style query inside one. */
let runtimeContainerRulesFlag = false;
let runtimeStyleQueryFlag = false;

export function runtimeContainerRules(): boolean {
  return runtimeContainerRulesFlag;
}

export function runtimeStyleQueryRules(): boolean {
  return runtimeStyleQueryFlag;
}

/** Rules that now cascade at runtime, which the style engine's indexes don't hold. */
function noteRuntimeRules(rules: readonly SheetRule[]): void {
  if (rules.length > 0) runtimeRulesExistFlag = true;
  if (rulesReachBeyond(rules)) runtimeRulesWritten = true;
  for (const rule of rules) {
    if (rule.container !== "") {
      runtimeContainerRulesFlag = true;
      if (rule.container.toLowerCase().indexOf("style(") >= 0) runtimeStyleQueryFlag = true;
    }
  }
}

function makeLive(sheet: CSSStyleSheet): void {
  const owner = sheet.ownerNode;
  if (owner !== null && owner !== undefined && owner.compiledSheet === true) {
    owner.compiledSheet = false;
    // The compiled tables held these rules until now; from here they cascade as runtime rules.
    noteRuntimeRules(sheet.styleRules);
    if (sheetLiveSink !== null) sheetLiveSink(owner);
  }
}

/** A compiled sheet's rules join the cascade or leave it (`disabled`); -1 says nothing to do. */
let compiledOffSink: ((sheet: number, off: boolean) => void) | null = null;

/** The style engine's hook for a compiled sheet's `disabled`: it holds the rules' table rows. */
export function setCompiledSheetOffSink(fn: (sheet: number, off: boolean) => void): void {
  compiledOffSink = fn;
}

/** A compiled sheet's media condition changed: its rules are tested against the new one. */
let compiledMediaSink: ((sheet: number, media: string) => void) | null = null;

/** The style engine's hook for a compiled sheet's media condition. */
export function setCompiledSheetMediaSink(fn: (sheet: number, media: string) => void): void {
  compiledMediaSink = fn;
}

/**
 * A <link rel=stylesheet> has no sheet object of its own — the build compiled its rules and the
 * CSS text is not in the page — so its element carries the sheet's index (NODE_SHEET) and the
 * setters below reach the compiled rules with that index.
 */

/** A sheet of the build, by index, leaves or joins the cascade: a <link>'s `disabled`. */
export function setCompiledSheetOffByIndex(sheet: number, off: boolean): void {
  if (compiledOffSink !== null) compiledOffSink(sheet, off);
}

/** A sheet of the build, by index, takes a new media condition: a <link>'s `media`. */
export function setCompiledSheetMediaByIndex(sheet: number, media: string): void {
  if (compiledMediaSink !== null) compiledMediaSink(sheet, media);
}

/**
 * A style rule's declaration block, as CSSRule.style shows it. Reading a property gives the text
 * the rule wrote; setting one rewrites the block and recompiles the rule, so the edit shows the
 * next time styles are computed. The setters every camelCase property shares go through
 * setProperty, which takes any property name.
 */
export class CSSRuleDeclaration {
  private facade: CSSRule | CSSNestedDeclarations;
  constructor(facade: CSSRule | CSSNestedDeclarations) {
    this.facade = facade;
  }

  /** The rule's declaration block, as its text has it. */
  private body(): string {
    const rule = this.facade.rule;
    if (rule === null) return "";
    return ruleBody(rule.cssText);
  }

  /** The block's declarations: name, value text, and whether one is important. */
  private entries(): { name: string; value: string; important: boolean }[] {
    const out: { name: string; value: string; important: boolean }[] = [];
    for (const d of parseDeclarationBlock(this.body(), undefined, undefined, undefined)) {
      if (d.prop === "") continue;
      out.push({ name: d.prop, value: d.value, important: d.important });
    }
    return out;
  }

  get length(): number {
    return this.entries().length;
  }
  item(index: number): string {
    const list = this.entries();
    return index >= 0 && index < list.length ? list[index].name : "";
  }
  getPropertyValue(name: string): string {
    const prop = name.trim().toLowerCase();
    for (const e of this.entries()) if (e.name === prop) return e.value;
    return "";
  }
  getPropertyPriority(name: string): string {
    const prop = name.trim().toLowerCase();
    for (const e of this.entries()) if (e.name === prop && e.important) return "important";
    return "";
  }

  setProperty(name: string, value: string, priority?: string): void {
    const prop = name.trim().toLowerCase();
    const text = value.trim();
    const important = priority !== undefined && priority.trim().toLowerCase() === "important";
    const list: string[] = [];
    let replaced = false;
    for (const e of this.entries()) {
      if (e.name === prop) {
        // The first mention is where the new value goes; later duplicates go away.
        if (!replaced && text !== "") {
          list.push(prop + ": " + text + (important ? " !important" : ""));
          replaced = true;
        }
        continue;
      }
      list.push(e.name + ": " + e.value + (e.important ? " !important" : ""));
    }
    if (!replaced && text !== "") list.push(prop + ": " + text + (important ? " !important" : ""));
    this.setBody(list.join("; "));
  }

  removeProperty(name: string): string {
    const old = this.getPropertyValue(name);
    this.setProperty(name, "");
    return old;
  }

  get cssText(): string {
    return this.body().trim();
  }
  set cssText(value: string) {
    this.setBody(String(value));
  }

  /** Recompiles the rule from its selector and a new declaration block, and lets the edit show. */
  private setBody(body: string): void {
    const facade = this.facade;
    const rule = facade.rule;
    const sheet = facade.parentStyleSheet;
    if (rule === null || sheet === null) return;
    const parsed = parseRulesText(rule.selectorText + " { " + body + " }", rule.media);
    if (parsed.rules.length === 1) {
      rule.decls = parsed.rules[0].decls;
      rule.cssText = parsed.rules[0].cssText;
    } else if (parsed.rules.length === 0) {
      // A block that declares nothing any more still stands as a rule — the parser drops one
      // with no declarations — so the property it just lost takes effect.
      rule.decls = [];
      rule.cssText = rule.selectorText + " { }";
    } else {
      return;
    }
    if (facade instanceof CSSNestedDeclarations) facade.cssText = rule.cssText;
    else facade.cssText = rule.cssText;
    makeLive(sheet);
    noteSheetStates();
    invalidateStyle();
  }

  get backgroundColor(): string { return this.getPropertyValue("background-color"); }
  set backgroundColor(value: string) { this.setProperty("background-color", value); }
  get color(): string { return this.getPropertyValue("color"); }
  set color(value: string) { this.setProperty("color", value); }
  get display(): string { return this.getPropertyValue("display"); }
  set display(value: string) { this.setProperty("display", value); }
  get visibility(): string { return this.getPropertyValue("visibility"); }
  set visibility(value: string) { this.setProperty("visibility", value); }
  get opacity(): string { return this.getPropertyValue("opacity"); }
  set opacity(value: string) { this.setProperty("opacity", value); }
  get content(): string { return this.getPropertyValue("content"); }
  set content(value: string) { this.setProperty("content", value); }
  get fontSize(): string { return this.getPropertyValue("font-size"); }
  set fontSize(value: string) { this.setProperty("font-size", value); }
  get fontFamily(): string { return this.getPropertyValue("font-family"); }
  set fontFamily(value: string) { this.setProperty("font-family", value); }
  get fontWeight(): string { return this.getPropertyValue("font-weight"); }
  set fontWeight(value: string) { this.setProperty("font-weight", value); }
  get fontStyle(): string { return this.getPropertyValue("font-style"); }
  set fontStyle(value: string) { this.setProperty("font-style", value); }
  get lineHeight(): string { return this.getPropertyValue("line-height"); }
  set lineHeight(value: string) { this.setProperty("line-height", value); }
  get letterSpacing(): string { return this.getPropertyValue("letter-spacing"); }
  set letterSpacing(value: string) { this.setProperty("letter-spacing", value); }
  get textAlign(): string { return this.getPropertyValue("text-align"); }
  set textAlign(value: string) { this.setProperty("text-align", value); }
  get textDecoration(): string { return this.getPropertyValue("text-decoration"); }
  set textDecoration(value: string) { this.setProperty("text-decoration", value); }
  get textTransform(): string { return this.getPropertyValue("text-transform"); }
  set textTransform(value: string) { this.setProperty("text-transform", value); }
  get whiteSpace(): string { return this.getPropertyValue("white-space"); }
  set whiteSpace(value: string) { this.setProperty("white-space", value); }
  get width(): string { return this.getPropertyValue("width"); }
  set width(value: string) { this.setProperty("width", value); }
  get height(): string { return this.getPropertyValue("height"); }
  set height(value: string) { this.setProperty("height", value); }
  get margin(): string { return this.getPropertyValue("margin"); }
  set margin(value: string) { this.setProperty("margin", value); }
  get padding(): string { return this.getPropertyValue("padding"); }
  set padding(value: string) { this.setProperty("padding", value); }
  get border(): string { return this.getPropertyValue("border"); }
  set border(value: string) { this.setProperty("border", value); }
  get top(): string { return this.getPropertyValue("top"); }
  set top(value: string) { this.setProperty("top", value); }
  get left(): string { return this.getPropertyValue("left"); }
  set left(value: string) { this.setProperty("left", value); }
  get right(): string { return this.getPropertyValue("right"); }
  set right(value: string) { this.setProperty("right", value); }
  get bottom(): string { return this.getPropertyValue("bottom"); }
  set bottom(value: string) { this.setProperty("bottom", value); }
  get position(): string { return this.getPropertyValue("position"); }
  set position(value: string) { this.setProperty("position", value); }
  get transform(): string { return this.getPropertyValue("transform"); }
  set transform(value: string) { this.setProperty("transform", value); }
  get cursor(): string { return this.getPropertyValue("cursor"); }
  set cursor(value: string) { this.setProperty("cursor", value); }
  get overflow(): string { return this.getPropertyValue("overflow"); }
  set overflow(value: string) { this.setProperty("overflow", value); }
  get zIndex(): string { return this.getPropertyValue("z-index"); }
  set zIndex(value: string) { this.setProperty("z-index", value); }
  get boxShadow(): string { return this.getPropertyValue("box-shadow"); }
  set boxShadow(value: string) { this.setProperty("box-shadow", value); }
  get fill(): string { return this.getPropertyValue("fill"); }
  set fill(value: string) { this.setProperty("fill", value); }
  get stroke(): string { return this.getPropertyValue("stroke"); }
  set stroke(value: string) { this.setProperty("stroke", value); }
}

/** The rule's place in its sheet's text, for keeping the CSSOM list in text order. */
function posOf(f: Facade): number {
  if (f instanceof CSSCounterStyleRule) return f.rule.pos;
  if (f instanceof CSSPropertyRule) return f.entry.pos;
  return f.pos;
}

/**
 * An @counter-style rule a script reads and rewrites (CSS Counter Styles 3 §9.2). Each
 * descriptor is the text the rule wrote; setting one re-parses the whole rule and, when the result
 * still defines a style, hands it to the engine under the same name.
 */
/**
 * A `@container` block as CSSOM shows it: the name it queries (empty for any), the condition text
 * it was written with, and the rules inside it. The style engine matches the rules through the
 * condition the block wrote, so the block's own facade changes nothing in the cascade.
 */
export class CSSContainerRule {
  get [Symbol.toStringTag](): string { return "CSSContainerRule"; }
  /** The container name the block queries, or "" for the nearest container of any name. */
  containerName = "";
  /** Not a property rule: no name, syntax or initial value of its own. */
  name = "";
  syntax = "";
  inherits = false;
  initialValue: string | null = null;

  /** The condition the block queries, as CSSOM serializes it. */
  containerQuery = "";
  /** The rules inside the block, in order. */
  cssRules: Facade[] = [];
  parentStyleSheet: CSSStyleSheet | null = null;
  /** The parsed rules the facades show, so the style engine keeps matching them. */
  rules: SheetRule[] = [];
  /** Where the block sits among the sheet's rules, for the CSSOM's order. */
  pos = 0;

  /** CSSRule.CONTAINER_RULE. */
  get type(): number {
    return 20;
  }

  /** CSSOM's `conditionText` is the name and the query, as Chrome serializes them. */
  get conditionText(): string {
    return this.containerName === "" ? this.containerQuery : this.containerName + " " + this.containerQuery;
  }

  /** The block as CSSOM serializes it: its condition, then its rules two spaces in. */
  get cssText(): string {
    const inner: string[] = [];
    for (const f of this.cssRules) inner.push("  " + f.cssText);
    const head = this.containerName === "" ? this.containerQuery : this.containerName + " " + this.containerQuery;
    return "@container " + head + " {\n" + inner.join("\n") + (inner.length > 0 ? "\n" : "") + "}";
  }
}

/**
 * A `@property` block as CSSOM shows it: the registration it makes and the descriptors it wrote.
 * Removing the rule from the sheet drops the registration, unless another live rule asks for it.
 */
export class CSSPropertyRule {
  get [Symbol.toStringTag](): string { return "CSSPropertyRule"; }
  entry: PropertyEntry;
  parentStyleSheet: CSSStyleSheet | null = null;
  /** Not a container rule. */
  containerName = "";
  containerQuery = "";
  /** A property rule holds no rules of its own. */
  cssRules: Facade[] = [];
  get conditionText(): string { return ""; }

  constructor(entry: PropertyEntry) {
    this.entry = entry;
  }

  /** CSSRule.PROPERTY_RULE. */
  get type(): number {
    return 18;
  }

  /** The custom property the rule registers. */
  get name(): string {
    return this.entry.rule.name;
  }

  /** The syntax descriptor, unquoted as the CSSOM reads it back. */
  get syntax(): string {
    return this.entry.rule.syntax;
  }

  get inherits(): boolean {
    return this.entry.rule.inherits;
  }

  /** The initial value the rule gives, or null when it gives none. */
  get initialValue(): string | null {
    return this.entry.rule.initialValue;
  }

  /** The rule as CSSOM serializes it. */
  get cssText(): string {
    const initial = this.entry.rule.initialValue;
    return "@property " + this.entry.rule.name + " { syntax: \"" + this.syntax + "\"; inherits: " +
      (this.entry.rule.inherits ? "true" : "false") +
      (initial === null ? "" : "; initial-value: " + initial) + "; }";
  }
}

export class CSSCounterStyleRule {
  /** Not a container rule. */
  containerName = "";
  containerQuery = "";
  /** Not a property rule: no syntax or initial value; its name is the counter style's own. */
  syntax = "";
  inherits = false;
  initialValue: string | null = null;

  /** A counter style rule holds no rules of its own. */
  cssRules: Facade[] = [];
  get conditionText(): string {
    return "";
  }

  get [Symbol.toStringTag](): string { return "CSSCounterStyleRule"; }
  rule: CounterRule;
  parentStyleSheet: CSSStyleSheet | null = null;
  /** A counter style has no selector, but every rule facade a sheet hands out answers one, so
   *  app code that reads a sheet's rules doesn't have to narrow the type first. */
  readonly selectorText: string = "";

  constructor(rule: CounterRule) {
    this.rule = rule;
  }

  /** COUNTER_STYLE_RULE. */
  get type(): number {
    return 11;
  }

  get cssText(): string {
    const body = this.rule.descriptors.map((d) => d.prop + ": " + d.text).join("; ");
    return "@counter-style " + this.rule.name + " { " + body + (body === "" ? "" : "; ") + " }";
  }

  set cssText(value: string) {
    const text = String(value).trim();
    const m = /^@counter-style\s+([-_a-zA-Z\u0080-\uffff][-_a-zA-Z0-9\u0080-\uffff]*)\s*\{([\s\S]*)\}\s*$/.exec(text);
    if (m === null) return;
    const seen: { prop: string; text: string }[] = [];
    const style = parseCounterStyle(m[1], m[2], undefined, seen);
    if (typeof style === "string") return;
    this.rule.name = m[1];
    this.rule.descriptors = seen;
    this.changed();
  }

  get name(): string {
    return this.rule.name;
  }

  set name(value: string) {
    const text = String(value).trim();
    if (!/^[-_a-zA-Z\u0080-\uffff][-_a-zA-Z0-9\u0080-\uffff]*$/.test(text) ||
      CSS_WIDE_NAMES.indexOf(text.toLowerCase()) >= 0) return;
    this.rule.name = text;
    this.changed();
  }

  private textOf(prop: string, initial: string): string {
    for (const d of this.rule.descriptors) if (d.prop === prop) return d.text;
    return initial;
  }

  private put(prop: string, value: string): void {
    const text = String(value).trim();
    const next = this.rule.descriptors.filter((d) => d.prop !== prop);
    if (text !== "") next.push({ prop, text });
    const body = next.map((d) => d.prop + ": " + d.text).join("; ");
    const seen: { prop: string; text: string }[] = [];
    const style = parseCounterStyle(this.rule.name, body, undefined, seen);
    // An invalid value leaves the descriptor as it was, as a browser's setters do.
    if (typeof style === "string") return;
    this.rule.descriptors = seen;
    this.changed();
  }

  private changed(): void {
    if (this.parentStyleSheet !== null) {
      this.parentStyleSheet.syncCounterStyles();
      invalidateStyle();
    }
  }

  get system(): string { return this.textOf("system", "symbolic"); }
  set system(v: string) { this.put("system", v); }
  get symbols(): string { return this.textOf("symbols", ""); }
  set symbols(v: string) { this.put("symbols", v); }
  get additiveSymbols(): string { return this.textOf("additive-symbols", ""); }
  set additiveSymbols(v: string) { this.put("additive-symbols", v); }
  get negative(): string { return this.textOf("negative", "-"); }
  set negative(v: string) { this.put("negative", v); }
  get prefix(): string { return this.textOf("prefix", ""); }
  set prefix(v: string) { this.put("prefix", v); }
  get suffix(): string { return this.textOf("suffix", ". "); }
  set suffix(v: string) { this.put("suffix", v); }
  get pad(): string { return this.textOf("pad", "0 \"\""); }
  set pad(v: string) { this.put("pad", v); }
  get range(): string { return this.textOf("range", "auto"); }
  set range(v: string) { this.put("range", v); }
  get fallback(): string { return this.textOf("fallback", "decimal"); }
  set fallback(v: string) { this.put("fallback", v); }
  get speakAs(): string { return this.textOf("speak-as", "auto"); }
  set speakAs(v: string) { this.put("speak-as", v); }
}

const CSS_WIDE_NAMES = ["initial", "inherit", "unset", "revert", "revert-layer", "default", "none"];

/**
 * The media query list of a sheet — CSSOM's MediaList. A `<style media>` or `<link media>`
 * attribute fills it, and a script rewrites it through mediaText, appendMedium or deleteMedium;
 * every change re-runs the cascade, since a condition that starts holding switches rules on.
 */
export class MediaList {
  get [Symbol.toStringTag](): string { return "MediaList"; }
  /** The queries in list order, each as written. */
  items: string[] = [];
  /** The sheet whose rules the list gates, or null for a list no sheet owns. */
  sheet: CSSStyleSheet | null = null;
  /** The @media block whose rules the list gates, for a list a block owns. */
  rule: CSSMediaRule | null = null;

  /** The list as one string, serialized as CSSOM does: queries joined by ", ", "" when empty. */
  get mediaText(): string {
    return serializeMediaList(this.items);
  }
  set mediaText(value: string) {
    this.setFromText(String(value));
  }

  get length(): number {
    return this.items.length;
  }

  item(index: number): string | null {
    const i = Math.floor(index);
    return i >= 0 && i < this.items.length ? this.items[i] : null;
  }

  /** Adds one medium; a comma-separated list is not one medium, and a repeat adds nothing. */
  appendMedium(medium: string): void {
    const q = oneMediaQuery(String(medium));
    if (q === null || this.indexOf(q) >= 0) return;
    this.items.push(q);
    this.changed();
  }

  /** Removes every query equal to `medium`; one that matches nothing is an error, as CSSOM says. */
  deleteMedium(medium: string): void {
    const q = oneMediaQuery(String(medium));
    const key = q === null ? "" : mediaKey(q);
    const left = this.items.filter((x) => mediaKey(x) !== key);
    if (key === "" || left.length === this.items.length) {
      throw new Error("NotFoundError: the media list has no such query");
    }
    this.items = left;
    this.changed();
  }

  toString(): string {
    return this.mediaText;
  }

  /** Replaces the list from a comma-separated string, as a media attribute holds one. */
  setFromText(text: string): void {
    this.items = splitMediaQueries(text);
    this.changed();
  }

  /** Where `q` sits in the list, comparing parsed queries rather than their spellings. */
  indexOf(q: string): number {
    const key = mediaKey(q);
    for (let i = 0; i < this.items.length; i++) if (mediaKey(this.items[i]) === key) return i;
    return -1;
  }

  changed(): void {
    if (this.sheet !== null) this.sheet.mediaChanged();
    else if (this.rule !== null) this.rule.mediaChanged();
    else invalidateStyle();
  }
}

/** Splits a media query list at its top-level commas, dropping empty entries. */
export function splitMediaQueries(text: string): string[] {
  const out: string[] = [];
  for (const part of splitTopLevel(text, ",")) {
    const q = part.trim();
    if (q !== "") out.push(q);
  }
  return out;
}

/** One media query from `medium`, or null when it is a list or is empty (appendMedium refuses). */
function oneMediaQuery(medium: string): string | null {
  const list = splitMediaQueries(medium);
  return list.length === 1 ? list[0] : null;
}

/** One media query as CSSOM serializes it: the type and feature names lowercased, and an `all`
 *  that a feature follows is left out ("all and (color)" is "(color)"). */
function serializeMediaQuery(q: string): string {
  let t = q.trim().replace(/\s+/g, " ");
  t = t.replace(/^([A-Za-z]+)/, (m) => m.toLowerCase());
  t = t.replace(/\(\s*([A-Za-z-]+)\s*:/g, (m, name) => "(" + name.toLowerCase() + ":");
  t = t.replace(/\(\s*([A-Za-z-]+)\s*\)/g, (m, name) => "(" + name.toLowerCase() + ")");
  if (t.indexOf("all and ") === 0) t = t.slice("all and ".length);
  return t;
}

/** A media query list as CSSOM serializes it: the queries in list order, joined by ", ". */
export function serializeMediaList(items: string[]): string {
  const out: string[] = [];
  for (const q of items) out.push(serializeMediaQuery(q));
  return out.join(", ");
}

/** A media query reduced to what it means, so two spellings of one query compare equal. */
function mediaKey(q: string): string {
  return q
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/\s*:\s*/g, ":")
    .replace(/\(\s*/g, "(")
    .replace(/\s*\)/g, ")");
}

/** The CSSOM facade of one parsed selector rule. */
function styleFacade(r: SheetRule, sheet: CSSStyleSheet | null): CSSRule {
  const facade = new CSSRule(r.cssText, r.selectorText);
  facade.rule = r;
  facade.parentStyleSheet = sheet;
  facade.pos = r.pos;
  // The rules nested in it are its children in the CSSOM, and belong to the same sheet.
  facade.cssRules = r.kids;
  adoptFacades(r.kids, sheet);
  return facade;
}

/** The rules a sheet's own list shows: those not nested inside another style rule. */
function topLevelRules(rules: SheetRule[]): SheetRule[] {
  const out: SheetRule[] = [];
  for (const r of rules) if (!r.nested) out.push(r);
  return out;
}

/** The condition and the body of an `@media` block's text, or null when the text is not one. */
function parseMediaBlock(text: string): { media: string; body: string } | null {
  const open = findOpen(text, 0);
  if (open >= text.length) return null;
  const close = findClose(text, open);
  if (close >= text.length || text.slice(close + 1).trim() !== "") return null;
  return { media: text.slice("@media".length, open).trim(), body: text.slice(open + 1, close) };
}

/**
 * An `@media` block a script inserted (CSSOM's CSSMediaRule, type 4): the rules inside it apply
 * while its condition holds. Its rules sit in the sheet's cascade list as one run, in the place
 * the block was inserted, so the cascade order is the CSSOM's order.
 */
export class CSSMediaRule {
  get [Symbol.toStringTag](): string { return "CSSMediaRule"; }
  /** Not a container rule: the name and query are empty, as the CSSOM reports for a media rule. */
  containerName = "";
  containerQuery = "";
  /** Not a property rule: no name, syntax or initial value of its own. */
  name = "";
  syntax = "";
  inherits = false;
  initialValue: string | null = null;
  /** The condition the block is gated on. */
  media: MediaList = new MediaList();
  /** The rules inside the block, in order. */
  cssRules: Facade[] = [];
  parentStyleSheet: CSSStyleSheet | null = null;
  /** The text the block was written with, so a changed condition parses it again. */
  body = "";
  /** The parsed rules the facades show. */
  rules: SheetRule[] = [];
  /** Where the block sits among the sheet's rules, for the CSSOM's order. */
  pos = 0;
  /** Not a style rule: no selector of its own. */
  readonly selectorText: string = "";
  /**
   * For a block nested in a style rule (CSS Nesting 1 §3.3), the parent's resolved selector list,
   * which its declarations apply with and its rules are relative to; "" for a top-level block.
   */
  nestParent = "";
  nestSelectors: Selector[] = [];
  /** The conditions around a nested block, which its own condition is added to. */
  outerMedia = "";
  container = "";
  layer = -1;

  constructor() {
    this.media.rule = this;
  }

  /** The media condition the rules inside a nested block are tested against. */
  nestedMedia(): string {
    return combineMediaQueries(this.outerMedia, queryText(this.media.mediaText));
  }

  /** CSSRule.MEDIA_RULE. */
  get type(): number {
    return 4;
  }

  /** CSSOM's `conditionText` is read-only; the list it shows is rewritten through `media`. */
  get conditionText(): string {
    return this.media.mediaText;
  }

  /** The block as CSSOM serializes it: the condition, then its rules two spaces in, one per line. */
  get cssText(): string {
    return serializeGroup("@media " + this.media.mediaText, this.cssRules);
  }

  insertRule(rule: string, index: number = 0): number {
    const at = Math.floor(index);
    if (at < 0 || at > this.cssRules.length) {
      throw new Error("IndexSizeError: rule index " + at + " is out of range");
    }
    if (this.nestParent !== "") {
      // Inside a style rule the block takes nested rules and bare declarations (§3.3, §5).
      const kid = parseNestedInsert(this.nestParent, this.nestSelectors, String(rule), this.nestedMedia(),
        this.container, this.layer, this.pos);
      if (kid === null) throw new Error("SyntaxError: insertRule() takes exactly one nested rule");
      adoptFacades([kid], this.parentStyleSheet);
      this.cssRules.splice(at, 0, kid);
    } else {
      // A rule inserted with an empty block is still a rule: its selector has to be readable back.
      const parsed = parseRulesText(String(rule), this.media.mediaText, true);
      const top = topLevelRules(parsed.rules);
      if (top.length !== 1) throw new Error("SyntaxError: insertRule() takes exactly one rule");
      this.cssRules.splice(at, 0, styleFacade(top[0], this.parentStyleSheet));
    }
    this.rules = facadeListRules(this.cssRules);
    this.noteChange();
    return at;
  }

  deleteRule(index: number): void {
    const at = Math.floor(index);
    if (at < 0 || at >= this.cssRules.length) {
      throw new Error("IndexSizeError: rule index " + at + " is out of range");
    }
    this.cssRules.splice(at, 1);
    this.rules = facadeListRules(this.cssRules);
    this.noteChange();
  }

  /**
   * The condition changed. A block nested in a style rule keeps its child rules — the same
   * objects, with whatever insertRule()/deleteRule() and style edits made to them (CSSOM §6.4.5:
   * changing a MediaList doesn't replace the rule's child list) — and only the condition each of
   * them applies under is worked out again. A top-level block parses its text again.
   */
  mediaChanged(): void {
    if (this.nestParent !== "") {
      setNestedMedia(this.cssRules, this.nestedMedia());
      this.rules = facadeListRules(this.cssRules);
      this.noteChange();
      return;
    }
    const parsed = parseRulesText(this.body, this.media.mediaText);
    this.rules = parsed.rules;
    const facades: Facade[] = [];
    for (const r of topLevelRules(parsed.rules)) facades.push(styleFacade(r, this.parentStyleSheet));
    this.cssRules = facades;
    this.noteChange();
  }

  /** Hands the block's current rules to the sheet's cascade list and lets the change show. */
  noteChange(): void {
    const sheet = this.parentStyleSheet;
    if (sheet !== null) {
      sheet.rebuildRules();
      // A sheet the build compiled keeps its rules in the build's tables, so the cascade list built
      // here only applies once the sheet stands its compiled copies down — as a deleted rule does.
      makeLive(sheet);
    }
    invalidateStyle();
  }
}

/**
 * A sheet a script builds: new CSSStyleSheet() filled with replaceSync()/insertRule(), or the
 * sheet behind a <style> element. Its rules are compiled the first time its text changes.
 */
export class CSSStyleSheet {
  get [Symbol.toStringTag](): string { return "CSSStyleSheet"; }
  /** The selector rules the cascade matches, in text order. */
  styleRules: SheetRule[] = [];
  counters: CounterRule[] = [];
  /** The `@property` rules this sheet holds, so a rewrite can drop the registrations it made. */
  properties: PropertyEntry[] = [];
  cssRules: Facade[] = [];
  /** The counter style names this sheet put in the engine, so a rewrite can take them back. */
  counterNames: string[] = [];
  /** The <style> or <link> element the sheet came from, or null for a sheet a script built.
   *  Typed, not `any`: an `any`-typed field stops scriptc lowering this class, and every
   *  page whose script touches document.styleSheets then fails to build. */
  ownerNode: Element | null = null;
  /** The shadow root this sheet was written in, or null for the document's own sheets. */
  scopeRoot: ShadowRoot | null = null;
  parentStyleSheet: CSSStyleSheet | null = null;
  /**
   * The sheet the build compiled from this element's text, by its index in the build's sheet
   * list; -1 for a sheet a script built. Those rules are already in the page's tables, so
   * `disabled` reaches them through the style engine rather than through `styleRules` here.
   */
  compiled = -1;
  /** The sheet's media query list: a media attribute, or what a script made of it (CSSOM). */
  media: MediaList = new MediaList();
  /** The media condition the current runtime rules were parsed with, so a change re-parses them. */
  sourceMedia = "";
  /**
   * The flag behind `disabled`. The style engine reads this directly — it runs per sheet on
   * every style pass, and an accessor read is a call — while CSSOM callers get the pair below.
   */
  disabledFlag = false;
  /**
   * Whether the sheet's rules take no part in the cascade (CSSOM `disabled`). A <style> the
   * build compiled has its rules in the page's tables, so the style engine is told instead: the
   * sheet's rows stand down, and `applyRules` and friends skip them (see style.ts).
   */
  get disabled(): boolean {
    return this.disabledFlag;
  }
  set disabled(value: boolean) {
    const off = Boolean(value);
    if (off === this.disabledFlag) return;
    this.disabledFlag = off;
    if (this.compiled >= 0 && compiledOffSink !== null) {
      // A sheet whose element is out of the document keeps its rows stood down whatever this flag
      // says; the insertion that brings the element back reads the flag again.
      const owner = this.ownerNode;
      compiledOffSink(this.compiled, off || (owner !== null && owner !== undefined && !owner.isConnected));
    }
    invalidateStyle();
  }
  /** The text the current rules came from, so a <style> is parsed again only when it changes. */
  source = "";

  constructor() {
    this.media.sheet = this;
  }

  /**
   * The media list changed. The rules are parsed again with the new condition — a runtime sheet's
   * rules carry it directly — and a sheet the build compiled tells the style engine, which tests
   * the condition for that sheet's rows.
   */
  mediaChanged(): void {
    this.sourceMedia = this.media.mediaText;
    if (this.compiled >= 0 && compiledMediaSink !== null) compiledMediaSink(this.compiled, this.sourceMedia);
    this.setSource(this.source, this.sourceMedia);
    invalidateStyle();
  }

  /** `removeRule` is the CSSOM's older name for `deleteRule`. */
  removeRule(index: number = 0): void {
    this.deleteRule(index);
  }

  /** `rules` is the CSSOM's older name for `cssRules`. */
  get rules(): Facade[] {
    return this.cssRules;
  }

  get type(): string {
    return "text/css";
  }

  replaceSync(text: string): void {
    this.setSource(String(text), this.media.mediaText);
    makeLive(this);
  }

  async replace(text: string): Promise<CSSStyleSheet> {
    this.setSource(String(text), this.media.mediaText);
    makeLive(this);
    return this;
  }

  insertRule(rule: string, index: number = 0): number {
    const at = Math.floor(index);
    if (at < 0 || at > this.cssRules.length) {
      throw new Error("IndexSizeError: rule index " + at + " is out of range");
    }
    const text = String(rule).trim();
    if (/^@media\b/i.test(text)) {
      // A whole @media block is one rule: the CSSOM shows it as a CSSMediaRule whose own rules
      // the block holds, and its rules join the cascade where the block was inserted.
      const block = parseMediaBlock(text);
      if (block === null) throw new Error("SyntaxError: insertRule() takes exactly one rule");
      const mediaRule = new CSSMediaRule();
      mediaRule.parentStyleSheet = this;
      mediaRule.body = block.body;
      mediaRule.media.items = splitMediaQueries(block.media);
      mediaRule.pos = at;
      const inner = parseRulesText(block.body, block.media);
      mediaRule.rules = inner.rules;
      const facades: Facade[] = [];
      for (const r of topLevelRules(inner.rules)) facades.push(styleFacade(r, this));
      mediaRule.cssRules = facades;
      this.cssRules.splice(at, 0, mediaRule);
      noteSheetStates();
      makeLive(this);
      this.rebuildRules();
      return at;
    }
    const parsed = parseRulesText(text, this.media.mediaText, true);
    const top = topLevelRules(parsed.rules);
    if (top.length + parsed.counters.length !== 1) {
      throw new Error("SyntaxError: insertRule() takes exactly one rule");
    }
    if (parsed.counters.length === 1) {
      const rule0 = parsed.counters[0];
      this.counters.push(rule0);
      const facade = new CSSCounterStyleRule(rule0);
      facade.parentStyleSheet = this;
      this.cssRules.splice(at, 0, facade);
    } else {
      // The rule, and any rules nested in it, go in the cascade list where the CSSOM index puts
      // them: rebuildRules lays the list out from the facades in order.
      const facade = styleFacade(top[0], this);
      facade.pos = at;
      this.cssRules.splice(at, 0, facade);
      this.rebuildRules();
    }
    this.syncCounterStyles();
    noteSheetStates();
    makeLive(this);
    invalidateStyle();
    return at;
  }

  deleteRule(index: number): void {
    const at = Math.floor(index);
    if (at < 0 || at >= this.cssRules.length) {
      throw new Error("IndexSizeError: rule index " + at + " is out of range");
    }
    const gone = this.cssRules[at];
    if (gone instanceof CSSMediaRule || gone instanceof CSSContainerRule) {
      this.cssRules.splice(at, 1);
      this.rebuildRules();
      // A sheet the build compiled keeps its rules in the build's tables, so deleting the CSSOM
      // entry alone leaves them applying. The sheet becomes a runtime sheet, as it does for a
      // deleted style rule, and the engine stands its compiled copies down.
      noteSheetStates();
      makeLive(this);
      return;
    }
    if (gone instanceof CSSPropertyRule) {
      const i = this.properties.indexOf(gone.entry);
      if (i >= 0) this.properties.splice(i, 1);
      removeRuntimeProperty(gone.entry.rule.name);
      this.cssRules.splice(at, 1);
      invalidateStyle();
      return;
    }
    if (gone instanceof CSSCounterStyleRule) {
      const i = this.counters.indexOf(gone.rule);
      if (i >= 0) this.counters.splice(i, 1);
    } else {
      // The rule goes from the cascade with every rule nested in it.
      const left: SheetRule[] = [];
      for (const r of facadeListRules([gone])) left.push(r);
      for (const r of left) {
        const i = this.styleRules.indexOf(r);
        if (i >= 0) this.styleRules.splice(i, 1);
      }
    }
    this.cssRules.splice(at, 1);
    this.syncCounterStyles();
    noteSheetStates();
    makeLive(this);
    invalidateStyle();
  }

  /** Replaces every rule from a sheet's text, the rules inside the media condition `media`. */
  setSource(text: string, media: string = ""): void {
    const compiled = this.ownerNode !== null && this.ownerNode !== undefined && this.ownerNode.compiledSheet === true;
    this.source = text;
    this.sourceMedia = media;
    const parsed = parseRulesText(text, media);
    // A sheet the build compiled keeps its rules in the compiled tables, which the style engine
    // indexes; its text is parsed here only for the CSSOM, until a script makes it live.
    if (!compiled) noteRuntimeRules(parsed.rules);
    this.styleRules = parsed.rules;
    this.counters = parsed.counters;
    // A `@property` rule registers the property it names as the sheet parses, and the registration
    // goes with the rule when the sheet is rewritten without it.
    const properties = scanPropertyRules(text);
    for (const p of this.properties) removeRuntimeProperty(p.rule.name);
    for (const p of properties) addRuntimeProperty(p.rule.name, p.rule.syntax, p.rule.inherits, p.rule.initialValue);
    this.properties = properties;
    const facades: Facade[] = [];
    // A top-level @container block is one rule the CSSOM shows, with its own rules inside it.
    const inside = new Set<number>();
    for (const b of parsed.blocks) {
      for (let k = b.start; k < b.end; k++) inside.add(k);
      const facade = new CSSContainerRule();
      facade.parentStyleSheet = this;
      facade.pos = b.pos;
      facade.containerName = b.name;
      facade.containerQuery = b.query;
      facade.rules = parsed.rules.slice(b.start, b.end);
      const kids: Facade[] = [];
      for (const r of topLevelRules(facade.rules)) kids.push(styleFacade(r, this));
      facade.cssRules = kids;
      facades.push(facade);
    }
    for (let k = 0; k < parsed.rules.length; k++) {
      if (inside.has(k)) continue;
      const r = parsed.rules[k];
      // A nested rule is shown under the rule it is written in.
      if (r.nested) continue;
      facades.push(styleFacade(r, this));
    }
    for (const r of parsed.counters) {
      const facade = new CSSCounterStyleRule(r);
      facade.parentStyleSheet = this;
      facades.push(facade);
    }
    for (const p of properties) {
      const facade = new CSSPropertyRule(p);
      facade.parentStyleSheet = this;
      facades.push(facade);
    }
    facades.sort((a, b) => posOf(a) - posOf(b));
    this.cssRules = facades;
    this.syncCounterStyles();
    if (compiled) return;
    noteSheetStates();
    invalidateStyle();
  }

  /**
   * Puts the cascade list back together from the CSSOM's rule list. A block's rules go where the
   * block sits, so a rule inserted at a CSSOM index lands in the cascade order that index names.
   */
  rebuildRules(): void {
    const flat = facadeListRules(this.cssRules);
    if (flat.length > 0) runtimeRulesExistFlag = true;
    if (rulesReachBeyond(flat)) runtimeRulesWritten = true;
    this.styleRules = flat;
    invalidateStyle();
  }

  /** Puts the sheet's current @counter-style rules in the engine, taking back ones it dropped. */
  syncCounterStyles(): void {
    for (const name of this.counterNames) if (dropCounterStyle !== null) dropCounterStyle(name);
    this.counterNames = [];
    for (const rule of this.counters) {
      const seen: { prop: string; text: string }[] = [];
      const body = rule.descriptors.map((d) => d.prop + ": " + d.text).join("; ");
      const style = parseCounterStyle(rule.name, body, undefined, seen);
      if (typeof style === "string") continue;
      const spec = decodeCounterStyle(encodeCounterStyle(style));
      if (spec !== null && addCounterStyle !== null) addCounterStyle(spec);
      this.counterNames.push(rule.name);
    }
  }
}

/** The sheets a page adopted; they apply after every <style> in the document. */
export const ADOPTED: CSSStyleSheet[] = [];

/** Drops the adopted sheets, for the next page of a run (the WPT runner reuses a process). */
export function clearAdopted(): void {
  ADOPTED.length = 0;
}

/** The contexts a sheet's declarations are compiled with, registered by the modules that own them. */
let fonts: FontContext | undefined = undefined;
let content: ContentContext | undefined = undefined;

export function setSheetFonts(f: FontContext): void {
  fonts = f;
}

export function setSheetContent(c: ContentContext): void {
  content = c;
}

/** The content context runtime values are compiled with (content items and counter lists). */
export function getSheetContent(): ContentContext | undefined {
  return content;
}

/** The font context runtime values are compiled with, for a var() declaration resolved there. */
export function getSheetFonts(): FontContext | undefined {
  return fonts;
}

/** The sheets behind <style> elements, one per element, kept across text changes. */
const OWNER_SHEETS = new WeakMap<any, CSSStyleSheet>();

/**
 * Parses a <style> element's text into its sheet, making the sheet the first time. An unchanged
 * text is left alone, so a frame that touches the element costs nothing.
 */
export function refreshSheet(owner: any): void {
  if (owner === null || owner === undefined || owner.nodeType !== 1 || owner.localName !== "style") return;
  let sheet = OWNER_SHEETS.get(owner);
  if (sheet === undefined) {
    sheet = new CSSStyleSheet();
    sheet.ownerNode = owner;
    // A <style> the build compiled carries the index of its sheet (NODE_SHEET), which is how a
    // script that disables the sheet takes its rules out of the cascade.
    sheet.compiled = typeof owner.sheetIndex === "number" ? owner.sheetIndex : -1;
    OWNER_SHEETS.set(owner, sheet);
    owner.sheet = sheet;
  }
  // A <style> inside a shadow tree styles that tree alone: the sheet records the root it sits in.
  let scope: any = null;
  for (let n: any = owner.parentNode; n !== null; n = n.parentNode) {
    if (n instanceof ShadowRoot) { scope = n; break; }
  }
  sheet.scopeRoot = scope;
  const text: string = owner.textContent;
  const media: string = owner.getAttribute("media") ?? "";
  if (media !== sheet.sourceMedia) sheet.media.items = splitMediaQueries(media);
  if (text !== sheet.source || media !== sheet.sourceMedia) sheet.setSource(text, media);
}

/** Finds the <style> elements in a subtree just added to the document and parses them. */
export function refreshSubtree(node: any): void {
  if (node === null || node === undefined || node.nodeType !== 1) return;
  if (node.localName === "style") refreshSheet(node);
  for (const c of node.kids) refreshSubtree(c);
}

/** A text node inside a <style> changed: the sheet behind it is out of date. */
export function refreshTextOwner(node: any): void {
  const p = node.parentNode;
  if (p !== null && p.nodeType === 1 && p.localName === "style") {
    // A script writing into a sheet the build compiled makes it a runtime sheet from now on.
    p.compiledSheet = false;
    refreshSheet(p);
  }
}

// ---------------------------------------------------------------------------
// Parsing a sheet's text
//
// The walk is the compiler's (compiler/css/parse.ts), minus its diagnostics: the runtime has no
// build to report to, and a browser drops what it can't parse one rule at a time.

/** Index of the first `{` at nesting depth zero, or src.length. */
function findOpen(src: string, from: number): number {
  let paren = 0;
  let bracket = 0;
  for (let j = from; j < src.length; j++) {
    const ch = src[j];
    if (ch === '"' || ch === "'") j = skipString(src, j) - 1;
    else if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "{" && paren === 0 && bracket === 0) return j;
  }
  return src.length;
}

/** Index of the `}` matching the `{` at `open`, or src.length if the block is unterminated. */
function findClose(src: string, open: number): number {
  let depth = 1;
  for (let j = open + 1; j < src.length; j++) {
    const ch = src[j];
    if (ch === '"' || ch === "'") j = skipString(src, j) - 1;
    else if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return j;
    }
  }
  return src.length;
}

/** Index of the `;` ending an at-rule prelude, or -1 when a block starts first. */
function findSemicolon(src: string, from: number): number {
  let paren = 0;
  let bracket = 0;
  for (let j = from; j < src.length; j++) {
    const ch = src[j];
    if (ch === '"' || ch === "'") j = skipString(src, j) - 1;
    else if (ch === "(") paren++;
    else if (ch === ")") paren = Math.max(0, paren - 1);
    else if (ch === "[") bracket++;
    else if (ch === "]") bracket = Math.max(0, bracket - 1);
    else if (ch === "{" && paren === 0 && bracket === 0) return -1;
    else if (ch === ";" && paren === 0 && bracket === 0) return j;
  }
  return src.length;
}

/** A media query as the style engine's evaluator reads it: lower case, single spaces. */
function queryText(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, " ");
}

/** A sheet's text with its comments and CDATA markers blanked out, keeping offsets and newlines. */
function cleanSheetText(src: string): string {
  // Comments are blanked out, as the compiler does.
  src = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  // XHTML viewers wrap sheets in CDATA sections, which the XML parser removes before CSS sees it.
  return src.replace(/<!\[CDATA\[/g, (m) => " ".repeat(m.length)).replace(/\]\]>/g, (m) => " ".repeat(m.length));
}

/** Parses a sheet, or the text insertRule() was given, into rules. */
export function parseRulesText(src: string, media: string, keepEmpty: boolean = false): { rules: SheetRule[]; counters: CounterRule[]; blocks: ContainerBlock[] } {
  src = cleanSheetText(src);
  const rules: SheetRule[] = [];
  const counters: CounterRule[] = [];
  const blocks: ContainerBlock[] = [];
  parseBlock(src, media, "", rules, counters, -1, keepEmpty, blocks);
  return { rules, counters, blocks };
}

/**
 * The top-level `@property` rules of a sheet, in the order they are written. They register custom
 * properties rather than styling anything, so they are not part of the sheet's style rules; the
 * CSSOM shows them among the rules all the same.
 */
function scanPropertyRules(src: string): PropertyEntry[] {
  const text = src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " "));
  const out: PropertyEntry[] = [];
  let i = 0;
  let depth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      i = skipString(text, i);
      continue;
    }
    if (ch === "{") {
      depth++;
      i++;
      continue;
    }
    if (ch === "}") {
      if (depth > 0) depth--;
      i++;
      continue;
    }
    if (ch === "@" && depth === 0 && /^@property\b/i.test(text.slice(i, i + 10))) {
      const open = text.indexOf("{", i);
      if (open < 0) break;
      const close = findClose(text, open);
      const parsed = parsePropertyRule(text.slice(i + 9, open), text.slice(open + 1, close));
      if (parsed.rule !== null) out.push({ rule: parsed.rule, pos: i });
      i = close + 1;
      continue;
    }
    i++;
  }
  return out;
}

/** Registers one `@keyframes` rule a runtime sheet holds, as rows the animation engine steps. */
function registerKeyframes(name: string, body: string): void {
  const id = animNames.register(name);
  let registered = 0;
  let i = 0;
  while (i < body.length) {
    const open = findOpen(body, i);
    if (open >= body.length) break;
    const close = findClose(body, open);
    const prelude = body.slice(i, open).trim().toLowerCase();
    const declBody = body.slice(open + 1, close);
    i = close + 1;
    if (prelude === "") continue;
    const row: number[] = [];
    for (const d of parseDeclarationBlock(declBody, fonts, undefined, content)) {
      for (const x of d.decls) {
        if (x.prop !== undefined) {
          // A CSS-wide keyword: the frame carries it and the engine resolves it against the
          // element when it applies the frame (see U_WIDE).
          const ids = longhandIds(x.prop);
          if (ids === null) continue;
          const code = wideCode(x.value === undefined ? "" : x.value);
          for (const p of ids) row.push(p, code, P.U_WIDE);
          continue;
        }
        row.push(x.p, x.v, x.u);
      }
    }
    if (row.length === 0) continue;
    for (const token of splitTopLevel(prelude, ",")) {
      const text = token.trim();
      let offset = -1;
      if (text === "from") offset = 0;
      else if (text === "to") offset = 1;
      else if (text.endsWith("%")) {
        const n = Number(text.slice(0, -1));
        if (Number.isFinite(n)) offset = n / 100;
      }
      if (offset < 0) continue;
      const outRow: number[] = [id, offset];
      for (const n of row) outRow.push(n);
      animKeyframes.register(outRow);
      registered++;
    }
  }
  // A @keyframes whose blocks name nothing still defines an animation: it exists and moves
  // nothing, which is what an empty rule says.
  if (registered === 0) animKeyframes.register([id, -1]);
  invalidateStyle();
}

/**
 * A container block's prelude with its spaces laid out and the query functions lower-cased, as a
 * browser serializes a condition. Only `style(` and `scroll-state(` are functions of the query
 * grammar: a container name and anything inside a style() value keep their case, since both are
 * case-sensitive.
 */
function containerQueryText(text: string): string {
  let out = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '"' || ch === "'") {
      const end = skipString(text, i);
      out += text.slice(i, end);
      i = end;
      continue;
    }
    if (/\s/.test(ch)) {
      // A run of spaces is one space, as the serializer writes it.
      while (i < text.length && /\s/.test(text[i])) i++;
      out += " ";
      continue;
    }
    const m = /^[A-Za-z][\w-]*/.exec(text.slice(i));
    if (m !== null && text[i + m[0].length] === "(") {
      const low = m[0].toLowerCase();
      out += low === "style" || low === "scroll-state" ? low : m[0];
      i += m[0].length;
      continue;
    }
    out += ch;
    i++;
  }
  return out.trim();
}

/** A container prelude split into the name it queries and the condition it applies. */
function containerNameAndQuery(text: string): { name: string; query: string } {
  const t = containerQueryText(text);
  if (t === "") return { name: "", query: "" };
  // A condition that begins with a parenthesis, `not`, or a query function has no name. Only
  // `style(` and `scroll-state(` are functions of the grammar; a name may be followed by a
  // parenthesised condition, as in `Sidebar (width > 100px)`.
  if (t.startsWith("(") || /^not\b/i.test(t) || /^(?:style|scroll-state)\s*\(/i.test(t)) {
    return { name: "", query: t };
  }
  const m = /^([^\s(]+)\s*([\s\S]*)$/.exec(t);
  if (m === null) return { name: "", query: t };
  return { name: m[1], query: m[2].trim() };
}

function parseBlock(src: string, media: string, container: string, out: SheetRule[],
  counters: CounterRule[], layer: number = -1, keepEmpty: boolean = false,
  blocks: ContainerBlock[] = []): void {
  let i = 0;
  while (i < src.length) {
    while (i < src.length && /\s/.test(src[i])) i++;
    if (i >= src.length) break;
    // Stray `}` and `;`, and the CDO/CDC pair old style sheets leave from HTML comments.
    if (src[i] === "}" || src[i] === ";") {
      i++;
      continue;
    }
    if (src.startsWith("<!--", i)) {
      i += 4;
      continue;
    }
    if (src.startsWith("-->", i)) {
      i += 3;
      continue;
    }
    if (src[i] === "@") {
      const m = /^@([\w-]+)/.exec(src.slice(i));
      const name = m === null ? "" : m[1].toLowerCase();
      const open = findOpen(src, i);
      const semi = findSemicolon(src, i);
      if (name === "media" && open < src.length) {
        const close = findClose(src, open);
        const query = queryText(m === null ? "" : src.slice(i + m[0].length, open));
        parseBlock(src.slice(open + 1, close), combineMediaQueries(media, query), container, out, counters, layer, keepEmpty, blocks);
        i = close + 1;
        continue;
      }
      if (name === "supports" && open < src.length && (semi < 0 || open < semi)) {
        // The rules inside apply while the condition holds (CSS Conditional 3 §6).
        const close = findClose(src, open);
        const cond = (m === null ? "" : src.slice(i + m[0].length, open)).trim();
        if (supportsHolds(cond)) {
          parseBlock(src.slice(open + 1, close), media, container, out, counters, layer, keepEmpty, blocks);
        }
        i = close + 1;
        continue;
      }
      if (name === "layer") {
        // `@layer name { … }` puts its rules in that layer (nested names allowed), and a bare
        // `@layer { … }` opens an anonymous one; `@layer a, b;` only fixes the order.
        const before = m === null ? "" : src.slice(i + m[0].length, open < src.length && (semi < 0 || open < semi) ? open : (semi < 0 ? src.length : semi));
        const prelude = before.trim();
        if (open < src.length && (semi < 0 || open < semi)) {
          const close = findClose(src, open);
          const inner = prelude === "" ? runtimeLayers.anonymous(layer) : runtimeLayers.declare(layer, prelude);
          runtimeLayerOrder = null;
          parseBlock(src.slice(open + 1, close), media, container, out, counters, inner, keepEmpty, blocks);
          i = close + 1;
          continue;
        }
        if (semi >= 0) {
          for (const part of prelude.split(",")) {
            const nm = part.trim();
            if (nm !== "") runtimeLayers.declare(layer, nm);
          }
          runtimeLayerOrder = null;
          i = semi + 1;
          continue;
        }
      }
      if (name === "container" && open < src.length) {
        const close = findClose(src, open);
        // The build reads a condition's spacing the same way, and a container query can't nest
        // inside another one, so there is nowhere for a nested condition to go.
        const written = (m === null ? "" : src.slice(i + m[0].length, open)).trim().replace(/\s+/g, " ");
        const query = containerQueryText(written);
        if (container === "") {
          // A top-level block is also a rule the CSSOM shows: its own rules sit inside it.
          const start = out.length;
          parseBlock(src.slice(open + 1, close), media, query, out, counters, layer, keepEmpty, []);
          const end = out.length;
          const split = containerNameAndQuery(written);
          blocks.push({ name: split.name, query: split.query, body: src.slice(open + 1, close), pos: i, start, end });
        }
        i = close + 1;
        continue;
      }
      if (name === "counter-style" && open < src.length) {
        const close = findClose(src, open);
        const after = src.slice(i + m![0].length, open).trim();
        const body = src.slice(open + 1, close);
        if (/^[-_a-zA-Z\u0080-\uffff][-_a-zA-Z0-9\u0080-\uffff]*$/.test(after)) {
          const seen: { prop: string; text: string }[] = [];
          const parsed = parseCounterStyle(after, body, undefined, seen);
          // A rule that doesn't define a style isn't in the CSSOM at all.
          if (typeof parsed !== "string") counters.push({ name: after, descriptors: seen, pos: i });
        }
        i = close + 1;
        continue;
      }
      if (name === "keyframes" || name === "-webkit-keyframes") {
        // A @keyframes a script adds registers its blocks, so an animation-name that names it
        // starts one: the same tables the build fills. A later rule of the same name doesn't
        // replace the blocks of an earlier one; the stylesheet's animation wins over the runtime's.
        if (open < src.length) {
          const close = findClose(src, open);
          const raw = src.slice(i + (m === null ? 1 : m[0].length), open).trim();
          const kfName = raw.length >= 2 && (raw[0] === '"' || raw[0] === "'") && raw[raw.length - 1] === raw[0]
            ? raw.slice(1, -1) : raw;
          if (kfName !== "") registerKeyframes(kfName, src.slice(open + 1, close));
          i = close + 1;
          continue;
        }
      }
      // Other at-rules are skipped: the runtime has no imports or font faces.
      if (semi < 0 || open < semi) i = findClose(src, open) + 1;
      else i = semi === src.length ? src.length : semi + 1;
      continue;
    }
    const open = findOpen(src, i);
    if (open >= src.length) break;
    const close = findClose(src, open);
    const selectorText = src.slice(i, open).trim();
    const body = src.slice(open + 1, close);
    i = close + 1;
    parseStyleRule(selectorText, body, i, media, container, layer, out, keepEmpty, false);
  }
}

/**
 * The selectors of a selector list this build can match. With `whole`, the list stands or falls
 * as one: an item that doesn't parse makes it null, as an invalid selector invalidates its whole
 * list (Selectors 4 §3.9; a nested rule's list, CSS Nesting 1 §3.1). Only an :is()/:where()
 * argument forgives its bad items, inside the parser.
 */
function sheetSelectors(selectorText: string, whole: boolean = false): Selector[] | null {
  const selectors: Selector[] = [];
  for (const raw of splitTopLevel(selectorText, ",")) {
    // :host and ::slotted are shadow tree syntax; a sheet outside one keeps them as rules that
    // never match (the matcher checks the sheet's scope).
    const parsed = parseSelector(raw.trim(), false, true);
    if (parsed !== null) for (const s of parsed) selectors.push(s);
    else if (whole) return null;
  }
  return selectors;
}

/** The compiled declarations of a declaration block. */
function sheetDeclarations(body: string): Decl[] {
  const decls: Decl[] = [];
  for (const d of parseDeclarationBlock(body, fonts, undefined, content)) {
    for (const x of d.decls) decls.push(x);
  }
  return decls;
}

/**
 * One style rule: its own declarations, then the rules nested in its body (CSS Nesting 1 §3),
 * each pushed onto `out` in cascade order. `selectorText` is the rule's resolved selector list.
 * Returns the rule, or null when it is dropped: none of its selectors parse, a nested rule's list
 * has an item that doesn't, or a top-level rule holds nothing at all. A nested list that parses
 * but matches nothing (`:is(p::before)`, as `&` under a pseudo-element resolves) keeps its rule.
 */
function parseStyleRule(selectorText: string, body: string, pos: number, media: string, container: string,
  layer: number, out: SheetRule[], keepEmpty: boolean, nested: boolean): SheetRule | null {
  const selectors = sheetSelectors(selectorText, nested);
  if (selectors === null || (!nested && selectors.length === 0)) return null;
  const rule: SheetRule = { selectors, decls: [], media, container, selectorText, cssText: "", pos, layer, nested, kids: [] };
  const at = out.length;
  out.push(rule);
  const own: string[] = [];
  parseNestedBody(selectorText, selectors, body, pos, media, container, layer, out, rule.kids, own);
  const ownText = own.join("");
  rule.decls = sheetDeclarations(ownText);
  rule.cssText = selectorText + " { " + ownText.trim() + " }";
  if (!nested && rule.decls.length === 0 && rule.kids.length === 0 && !keepEmpty) {
    out.splice(at, 1);
    return null;
  }
  return rule;
}

/**
 * Walks the body of a style rule, or of a group rule nested in one, for its declarations and
 * nested rules. In a style rule (`own` given) the declarations before the first nested rule are
 * the rule's own; every later run of declarations — and, in a nested group rule, every run — is a
 * nested declarations rule that applies with the parent's selector in its place in the order
 * (CSS Nesting 1 §3.4, §5). Nested @media and @supports blocks (§3.3) hold the same mix, and
 * apply inside their condition (CSS Conditional 3 §2, §5, §6). The CSSOM facades of the nested
 * rules go in `kids`; their parsed rules go onto `out` in cascade order.
 */
function parseNestedBody(parentSel: string, parentSelectors: Selector[], body: string, pos: number, media: string,
  container: string, layer: number, out: SheetRule[], kids: Facade[], own: string[] | null): void {
  let chunk = 0;
  let declStop = 0;
  let i = 0;
  while (i < body.length) {
    if (i === declStop) {
      // A custom property's value may hold `{}` blocks: the whole declaration is consumed here,
      // so its braces aren't read as a nested rule (CSS Syntax 3 §5.4.4, CSS Variables 1 §2.2).
      const end = customPropertyDeclarationEnd(body, i);
      if (end >= 0) {
        i = end < body.length && body[end] === ";" ? end + 1 : end;
        declStop = i;
        if (end >= body.length) break;
        continue;
      }
    }
    const ch = body[i];
    if (ch === '"' || ch === "'") {
      i = skipString(body, i);
      continue;
    }
    if (ch === "(") {
      let depth = 0;
      let j = i;
      while (j < body.length) {
        const c = body[j];
        if (c === '"' || c === "'") { j = skipString(body, j); continue; }
        if (c === "(") depth++;
        else if (c === ")" && --depth === 0) { j++; break; }
        j++;
      }
      i = j;
      continue;
    }
    if (ch === ";") {
      i++;
      declStop = i;
      continue;
    }
    if (ch === "{") {
      const close = findClose(body, i);
      // Declarations run to the last top-level `;`; the text after it is the nested rule's prelude.
      if (declStop > chunk) {
        nestedDeclarations(body.slice(chunk, declStop), parentSel, parentSelectors, pos, media, container, layer, out, kids, own);
      }
      const prelude = body.slice(declStop, i).trim();
      nestedBlock(prelude, body.slice(i + 1, close), parentSel, parentSelectors, pos, media, container, layer, out, kids);
      i = close + 1;
      chunk = i;
      declStop = i;
      continue;
    }
    i++;
  }
  if (chunk < body.length) {
    nestedDeclarations(body.slice(chunk), parentSel, parentSelectors, pos, media, container, layer, out, kids, own);
  }
}

/**
 * A run of declarations in a rule's body. Until a nested rule has been kept, a style rule's run
 * is its own; after one, or anywhere in a nested group rule, a run with a valid declaration is a
 * nested declarations rule (CSS Nesting 1 §5).
 */
function nestedDeclarations(text: string, parentSel: string, parentSelectors: Selector[], pos: number, media: string,
  container: string, layer: number, out: SheetRule[], kids: Facade[], own: string[] | null): void {
  if (text.trim() === "") return;
  if (own !== null && kids.length === 0) {
    own.push(text);
    return;
  }
  const decls = sheetDeclarations(text);
  if (decls.length === 0) return;
  const rule: SheetRule = {
    selectors: parentSelectors, decls, media, container, selectorText: parentSel,
    cssText: parentSel + " { " + text.trim() + " }", pos, layer, nested: true, kids: [],
  };
  out.push(rule);
  const facade = new CSSNestedDeclarations();
  facade.rule = rule;
  facade.cssText = rule.cssText;
  facade.pos = pos;
  kids.push(facade);
}

/**
 * One block in a rule's body: a nested @media or @supports block, or a nested style rule whose
 * selector is resolved against the parent's (CSS Nesting 1 §4). A nested rule that is invalid is
 * dropped alone, without its parent (§3.1); other at-rules aren't applied inside a style rule.
 */
function nestedBlock(prelude: string, inner: string, parentSel: string, parentSelectors: Selector[], pos: number,
  media: string, container: string, layer: number, out: SheetRule[], kids: Facade[]): void {
  if (prelude.startsWith("@")) {
    const m = /^@([\w-]+)/.exec(prelude);
    const name = m === null ? "" : m[1].toLowerCase();
    const rest = prelude.slice(m === null ? 1 : m[0].length).trim();
    if (name === "media") {
      const block = new CSSMediaRule();
      block.media.items = splitMediaQueries(rest);
      block.body = inner;
      block.pos = pos;
      block.nestParent = parentSel;
      block.nestSelectors = parentSelectors;
      block.outerMedia = media;
      block.container = container;
      block.layer = layer;
      const start = out.length;
      parseNestedBody(parentSel, parentSelectors, inner, pos, combineMediaQueries(media, queryText(rest)), container, layer,
        out, block.cssRules, null);
      block.rules = out.slice(start);
      kids.push(block);
      return;
    }
    if (name === "supports") {
      const cond = rest.replace(/\s+/g, " ");
      const holds = supportsHolds(cond);
      const block = new CSSSupportsRule(cond, holds);
      block.pos = pos;
      // A condition that doesn't hold still shows its rules in the CSSOM; they just don't cascade.
      const target: SheetRule[] = holds ? out : [];
      parseNestedBody(parentSel, parentSelectors, inner, pos, media, container, layer, target, block.cssRules, null);
      kids.push(block);
    }
    return;
  }
  const resolved = resolveNestedSelectorList(parentSel, prelude);
  if (resolved === "") return;
  const rule = parseStyleRule(resolved, inner, pos, media, container, layer, out, true, true);
  if (rule === null) return;
  const facade = styleFacade(rule, null);
  facade.nestedRule = true;
  // The CSSOM shows the selector as written, with the implied `&` (§6).
  facade.selectorText = nestedSelectorTextForCssom(prelude);
  kids.push(facade);
}

/**
 * The one nested rule `text` holds, for insertRule() on a style rule or a nested group rule: a
 * nested style rule, a nested @media/@supports block, or a run of declarations. Null when the
 * text holds no rule, or more than one.
 */
function parseNestedInsert(parentSel: string, parentSelectors: Selector[], text: string, media: string,
  container: string, layer: number, pos: number): Facade | null {
  const out: SheetRule[] = [];
  const kids: Facade[] = [];
  parseNestedBody(parentSel, parentSelectors, cleanSheetText(text), pos, media, container, layer, out, kids, null);
  return kids.length === 1 ? kids[0] : null;
}
