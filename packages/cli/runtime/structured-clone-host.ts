// The host's structuredClone, called from the runtime's own implementation. A bare call is what the
// compiler lowers to the host's clone; the global object itself is not readable from here (reading
// globalThis.structuredClone is SC2020), so the call lives in a module of its own, where the name is
// not one this module exports.
export function hostClone<T>(value: T, options?: { transfer?: unknown[] }): T {
  return options === undefined ? structuredClone(value) : structuredClone(value, options as any);
}
