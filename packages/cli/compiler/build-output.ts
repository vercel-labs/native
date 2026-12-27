// Tidies what scriptc prints for an app build.

import { join, resolve, sep } from "node:path";

/** scriptc's warnings about the SDK's own runtime, shared and host code are ours to fix, not
 *  the app author's, so a build leaves them out (NATIVE_SDK_WARNINGS=1 shows them). A warning
 *  block runs from its `file:line:col - warning SC…` header to the next header or summary line;
 *  the SC6101 list drops its SDK entries, and the summary lines go when nothing is left. The
 *  statements scriptc defers to run time print as their own block, and it goes when every site
 *  in it is the SDK's. */
export function withoutSdkWarnings(text: string, sdkRoot: string, bases: string[], mapPath?: (abs: string) => string): string {
  if (process.env.NATIVE_SDK_WARNINGS === "1") return text;
  const dirs = [join(sdkRoot, "runtime"), join(sdkRoot, "shared"), join(sdkRoot, "host")];
  // Headers carry absolute paths; the SC6101 list is relative to the entry's directory.
  // resolve() answers with the platform's separator, so a Windows path is matched on its own.
  const inSdk = (file: string): boolean =>
    bases.some((base) => { const abs = resolve(base, file); return dirs.some((d) => abs.startsWith(d + sep)); });
  // scriptc prints the statements it defers to run time as a block of its own: a header line and
  // one indented `file:line:col: SC1090: …` per site, with no `- warning` header to hang the path
  // check on. An SDK-only block goes the way of every other SDK warning; a block naming a site of
  // the app's stays whole.
  const deferredHead = /^(?:This statement defers|These \d+ statements defer) to run time:/;
  const deferredSite = /^ {2}(\S+?):\d+:\d+: SC\d+:/;
  const body: string[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const head = deferredHead.exec(lines[i]);
    if (head === null) { body.push(lines[i]); continue; }
    const sites: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      const site = deferredSite.exec(lines[j]);
      if (site === null) break;
      sites.push(site[1]);
    }
    if (sites.length > 0 && sites.every(inSdk)) { i = j - 1; continue; }
    body.push(...lines.slice(i, j));
    i = j - 1;
  }
  text = body.join("\n");
  const out: string[] = [];
  let dropping = false;
  let kept = 0;
  let dropped = 0;
  let slowKept = 0;
  let slowDropped = 0;
  let inSlowList = false;
  let droppingOneLine = false;
  // scriptc's deferred-statement report is a header naming a count followed by one indented
  // `file:line:col: SC…` line per statement. Its entries are not `- warning` headers, so match
  // them here; a block whose entries are all the SDK's goes with them.
  let deferredHeader: string | null = null;
  let deferredKept: string[] = [];
  const flushDeferred = (): void => {
    if (deferredHeader !== null && deferredKept.length > 0) out.push(deferredHeader, ...deferredKept);
    deferredHeader = null;
    deferredKept = [];
  };
  for (const line of text.split("\n")) {
    if (/^These \d+ statements? defer to run time:/.test(line)) {
      flushDeferred();
      deferredHeader = line;
      inSlowList = false;
      dropping = false;
      continue;
    }
    if (deferredHeader !== null) {
      const entry = /^ {2}(.+?):\d+:\d+: SC\d+:/.exec(line);
      if (entry) {
        if (!inSdk(entry[1])) deferredKept.push(line);
        continue;
      }
      flushDeferred();
    }
    const head = /^(\S+?):\d+:\d+ - warning SC\d+/.exec(line);
    if (head) {
      inSlowList = false;
      dropping = inSdk(head[1]);
      if (dropping) dropped++; else kept++;
      if (!dropping) out.push(line);
      continue;
    }
    if (/^warning SC6101:/.test(line)) {
      dropping = false;
      // The compiler may print the hint as one summary line with no per-function list (scriptc
      // 0.4.17+, "one line by default"). An aggregate that names no file can't be told apart
      // from the SDK runtime's own hot functions, so a build leaves it out, as it left an
      // SDK-only list out before. Temporary: once the compiler's diagnostics envelope carries
      // every entry (LocatedDiagnostic.dynamicTier), read the structured list here and print a
      // summary for the app's own functions instead of dropping it.
      if (!line.trimEnd().endsWith(":")) { droppingOneLine = true; continue; }
      inSlowList = true;
      out.push(line);
      continue;
    }
    if (droppingOneLine) {
      if (line.trim() === "" || /^ {2}hint:/.test(line) || /^The program compiled\. Adding types/.test(line)) continue;
      droppingOneLine = false;
    }
    if (inSlowList) {
      const entry = /^ {2}\S.*\((\S+?):\d+\)/.exec(line);
      if (entry && !line.startsWith("  hint:")) {
        if (inSdk(entry[1])) { slowDropped++; continue; }
        slowKept++;
        if (mapPath !== undefined) {
          out.push(line.replace(`(${entry[1]}:`, `(${mapPath(resolve(bases[bases.length - 1], entry[1]))}:`));
          continue;
        }
      }
      out.push(line);
      if (line.trim() === "") inSlowList = false;
      continue;
    }
    if (/^\S/.test(line)) dropping = false;
    if (!dropping) out.push(line);
  }
  let result = out.join("\n");
  if (dropped > 0) {
    result = kept === 0
      ? result.replace(/^\d+ warnings?: the program compiled, but these sites can behave differently from Node\.\n\n?/m, "")
      : result.replace(/^\d+ (warnings?): the program compiled/m, `${kept} ${kept === 1 ? "warning" : "warnings"}: the program compiled`);
    // When every warning was the SDK's, the count of warnings the compiler chose not to print is
    // all that is left; it names the ones just dropped, so it goes too.
    if (kept === 0) result = result.replace(/^\d+ more warnings? not shown \([^)]*\);[^\n]*\n?/m, "");
  }
  if (slowDropped > 0 && slowKept > 0) {
    result = result.replace(/^warning SC6101: \d+ functions? that likely runs? often uses? /m,
      slowKept === 1 ? "warning SC6101: 1 function that likely runs often uses " : `warning SC6101: ${slowKept} functions that likely run often use `);
  }
  if (slowDropped > 0 && slowKept === 0) {
    result = result.replace(/^warning SC6101:[^\n]*\n(?: {2}[^\n]*\n)*\n?/m, "")
      .replace(/^The program compiled\. Adding types to these functions[^\n]*\n?/m, "");
  }
  return result.replace(/^\n+/, "");
}
