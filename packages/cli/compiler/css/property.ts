// The `@property` rule: a custom property registered with a syntax, whether it inherits, and the
// initial value it takes where nothing sets it (CSS Properties and Values 1, §2). The rule is read
// by the same parser a runtime sheet uses (shared/css/property.ts); the build takes the
// registrations into a table and the runtime registers them.

export { parsePropertyRule } from "../../shared/css/property.ts";
export type { PropertyRegistration } from "../../shared/css/property.ts";
