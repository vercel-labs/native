// The name an app's own data is kept under: its bundle identifier.
//
// localStorage, IndexedDB and cookies live in one directory per app under the platform's data
// directory, and the name of that directory is the app's identity. A bundled app carries it in
// `.native/app.json`, written by the build from the web app manifest's id, NATIVE_APP_ID, or the
// name's slug; two apps with the same title but different identifiers never share storage. A dev
// run has no bundle and no identifier, so it keys on the directory NATIVE_APP_DIR names (the dev
// command sets it), falling back to the page's title where that isn't set.
//
// Only an app that stores something or uses the network links this (through storage-install.ts or
// net-install.ts), and the name is resolved when that module loads, not before.

import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { assetPath, assetRoot } from "./assets.ts";
import { document } from "./dom.ts";

let name = "";

/** The app's data name: its bundle identifier, or the dev run's path hash. */
export function appDataName(): string {
  if (name !== "") return name;
  const id = assetRoot() === "" ? null : bundleId();
  if (id !== null) {
    name = directoryName(id);
    return name;
  }
  const dir = process.env["NATIVE_APP_DIR"];
  const key = dir !== undefined && dir !== "" ? dir : document.title;
  name = "dev.native-sdk.dev-" + hashOf(key === "" ? "app" : key);
  return name;
}

/**
 * A bundle identifier as the directory name the hosts make from it. Each host keeps the letters,
 * digits, hyphens and underscores in a name and replaces the rest, so "dev.native-sdk.app" and
 * "dev.native.sdk-app" would land in one directory. A name the host would change carries a hash of
 * the identifier too, so two identifiers never share it.
 */
export function directoryName(id: string): string {
  let safe = "";
  for (let i = 0; i < id.length && safe.length < 48; i++) {
    const ch = id[i];
    const keep = (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || (ch >= "0" && ch <= "9") || ch === "-" || ch === "_";
    safe += keep ? ch : "-";
  }
  return safe === id ? safe : safe + "-" + hashOf(id).slice(0, 8);
}

/** The identifier the bundle's app.json names, or null when the bundle has no readable one. */
function bundleId(): string | null {
  let text = "";
  try {
    text = readFileSync(assetPath(".native/app.json"), "utf8");
  } catch {
    return null;
  }
  try {
    const record = JSON.parse(text) as { id?: unknown };
    return typeof record.id === "string" && /^[A-Za-z0-9.-]+$/.test(record.id) && record.id !== "" ? record.id : null;
  } catch {
    return null;
  }
}

/** A stable path hash: 16 hex digits of the SHA-256 of the path. */
function hashOf(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}
