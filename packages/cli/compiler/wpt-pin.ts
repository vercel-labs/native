/**
 * The WPT revision a shipped `native wpt fetch` checks out. The gate's bars.json carries the same
 * value, and a test keeps the two equal; the file lives in the repository's scripts directory,
 * which isn't part of the published package, so the constant is what the CLI uses there.
 */
export const WPT_REVISION = "24ddf405a0048ff9472543d44d2410f1fbea9a35";
