// The runtime features a program gets when it is not compiled as an app: a Node program or a test
// that imports a runtime module directly has no generated features module, so every optional
// feature stays on. A build maps `@native/features` to its own generated module instead (see
// packages/cli/compiler/features.ts), where the decisions come from the page and its sources.
export const FEATURE_FILE_INPUT = true;
export const FEATURE_DROP_FILES = true;
export const FEATURE_DOWNLOAD = true;
