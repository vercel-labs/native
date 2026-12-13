// Custom properties registered from script (CSS.registerProperty) or by an `@property` rule of a
// runtime sheet, which the style engine reads: a registered property can be made non-inheriting,
// and can carry an initial value. Kept apart from both the CSS object and the style engine so
// either can read it without importing the other.

export interface RegisteredProperty {
  readonly name: string;
  readonly syntax: string;
  readonly inherits: boolean;
  readonly initialValue: string | null;
}

const REGISTERED: Map<string, RegisteredProperty> = new Map();

/** Registers a custom property; the caller has checked the name and that it isn't taken. */
export function registerCustomProperty(name: string, syntax: string, inherits: boolean, initialValue: string | null): void {
  REGISTERED.set(name, { name, syntax, inherits, initialValue });
}

export function registeredProperty(name: string): RegisteredProperty | null {
  const p = REGISTERED.get(name);
  return p === undefined ? null : p;
}

export function registrationCount(): number {
  return REGISTERED.size;
}

/** Every registration, in the order they were made. */
export function registrations(): RegisteredProperty[] {
  const out: RegisteredProperty[] = [];
  for (const p of REGISTERED.values()) out.push(p);
  return out;
}

// The names whose registration an `@property` rule made, the build's or a runtime sheet's, rather
// than a script. A script's registration takes precedence over every rule (CSS Properties and
// Values API 1, §2.1), so a rule never replaces or drops one.
const RULED: Set<string> = new Set();

/**
 * Registers the `@property` rule that wins a name. The rules that define a name compete in one
 * cascade, the build's and the runtime sheets' together, by layer and then by document order (see
 * runtime/sheets.ts), so only the winner calls this: it replaces the registration an earlier
 * winner made. A name a script registered keeps its registration.
 */
export function setRuleProperty(name: string, syntax: string, inherits: boolean, initialValue: string | null): void {
  if (REGISTERED.has(name) && !RULED.has(name)) return;
  registerCustomProperty(name, syntax, inherits, initialValue);
  RULED.add(name);
}

/** Registers a property the build's `@property` tables carry, for tables that list only winners. */
export function registerCompiledProperty(name: string, syntax: string, inherits: boolean, initialValue: string | null): void {
  setRuleProperty(name, syntax, inherits, initialValue);
}

/** Drops the registration a rule made, once no rule that applies defines the name. */
export function clearRuleProperty(name: string): void {
  if (RULED.delete(name)) REGISTERED.delete(name);
}

/** Whether a script registered `name` (CSS.registerProperty), which a second call may not repeat. */
export function scriptRegistered(name: string): boolean {
  return REGISTERED.has(name) && !RULED.has(name);
}

/** Registers a property for CSS.registerProperty: it takes the name over from any rule. */
export function registerScriptProperty(name: string, syntax: string, inherits: boolean, initialValue: string | null): void {
  RULED.delete(name);
  registerCustomProperty(name, syntax, inherits, initialValue);
}

/** Forgets every registration: a new document in this process registers its own. */
export function clearRegistrations(): void {
  REGISTERED.clear();
  RULED.clear();
}
