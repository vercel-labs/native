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
 * Registers the `@property` rule that wins a name. The rules that define a name compete by cascade
 * layer and by document order, which the sheet that holds them knows (see runtime/sheets.ts), so
 * only the winner calls this: the registration replaces the one an earlier rule of that name made.
 * A name a script registered, or one the build's own tables registered, keeps its registration.
 */
export function setRuntimeProperty(name: string, syntax: string, inherits: boolean, initialValue: string | null): void {
  if (COMPILED.has(name) || (REGISTERED.has(name) && !OWNED.has(name))) return;
  registerCustomProperty(name, syntax, inherits, initialValue);
  OWNED.add(name);
}

/**
 * Drops the registration the build's tables made, for a rule a script deleted from the sheet they
 * were compiled from.
 */
export function clearCompiledProperty(name: string): void {
  if (COMPILED.delete(name)) REGISTERED.delete(name);
}

/** Drops what an `@property` rule registered for a name, when no live rule defines it any more. */
export function clearRuntimeProperty(name: string): void {
  if (!OWNED.delete(name) && !COMPILED.has(name)) return;
  REGISTERED.delete(name);
}

/** Forgets every registration: a new document in this process registers its own. */
export function clearRegistrations(): void {
  REGISTERED.clear();
  OWNED.clear();
  COMPILED.clear();
}
