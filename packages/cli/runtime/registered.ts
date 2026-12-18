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

// Moves on every change to the registrations, so what the style engine derives from them (the
// base custom properties an element starts from) can be kept until it does.
let version = 0;
// `registrations()` as of `listVersion`: the same array until a registration changes.
let list: RegisteredProperty[] = [];
let listVersion = 0;

/** Registers a custom property; the caller has checked the name and that it isn't taken. */
export function registerCustomProperty(name: string, syntax: string, inherits: boolean, initialValue: string | null): void {
  REGISTERED.set(name, { name, syntax, inherits, initialValue });
  version++;
}

/** A number that changes whenever a registration is added, replaced or dropped. */
export function registrationVersion(): number {
  return version;
}

export function registeredProperty(name: string): RegisteredProperty | null {
  const p = REGISTERED.get(name);
  return p === undefined ? null : p;
}

export function registrationCount(): number {
  return REGISTERED.size;
}

/** Every registration, in the order they were made. The array is shared: callers only read it. */
export function registrations(): RegisteredProperty[] {
  if (listVersion === version) return list;
  const out: RegisteredProperty[] = [];
  for (const p of REGISTERED.values()) out.push(p);
  list = out;
  listVersion = version;
  return out;
}

// The sheets that hold an `@property` rule for a name, counted so that removing one rule does not
// drop a registration another live sheet still asks for.
const RUNTIME: Map<string, number> = new Map();
// The names whose registration a runtime rule made, rather than a script.
const OWNED: Set<string> = new Set();
// The names the build's own `@property` tables registered, so deleting the rule from a sheet's
// CSSOM can drop the registration again.
const COMPILED: Set<string> = new Set();

/** Registers a property the build's `@property` tables carry, when the page mounts. */
export function registerCompiledProperty(name: string, syntax: string, inherits: boolean, initialValue: string | null): void {
  registerCustomProperty(name, syntax, inherits, initialValue);
  COMPILED.add(name);
}

/**
 * Registers a property an `@property` rule of a runtime sheet declares. A name a script or another
 * rule already registered is left as it is, as a browser ignores the duplicate rule.
 */
export function addRuntimeProperty(name: string, syntax: string, inherits: boolean, initialValue: string | null): void {
  const count = RUNTIME.get(name) ?? 0;
  RUNTIME.set(name, count + 1);
  if (count > 0 || REGISTERED.has(name)) return;
  registerCustomProperty(name, syntax, inherits, initialValue);
  OWNED.add(name);
}

/** Drops the registration a removed `@property` rule made, once no live rule asks for it. */
export function removeRuntimeProperty(name: string): void {
  const count = RUNTIME.get(name) ?? 0;
  if (count > 1) {
    RUNTIME.set(name, count - 1);
    return;
  }
  RUNTIME.delete(name);
  if (OWNED.delete(name) || COMPILED.delete(name)) {
    REGISTERED.delete(name);
    version++;
  }
}

/** Forgets every registration: a new document in this process registers its own. */
export function clearRegistrations(): void {
  REGISTERED.clear();
  version++;
  RUNTIME.clear();
  OWNED.clear();
  COMPILED.clear();
}
