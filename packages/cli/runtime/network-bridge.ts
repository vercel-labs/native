// The cookie jar's entry points, for the always-linked runtime modules that need them: the
// WebSocket handshake reads cookies through this, and document.cookie asks whether a jar exists.
// The jar itself, its rules and the list they read live in net-install.ts and are linked only
// into an app that uses the network; that module installs itself here when it loads, so a module
// that is linked into every app names no jar code of its own.

/** What net-install.ts installs. */
import type { CookieUrl } from "./cookie-rules.ts";

export interface NetworkBridge {
  /** The host fetch, with the jar's cookies and its own redirect loop. */
  fetch(url: string, init: any): Promise<any>;
  cookieHeader(url: CookieUrl, credentials: string, crossSite: boolean, method: string,
    topLevel: boolean): string;
  storeSetCookies(url: CookieUrl, headers: readonly string[]): void;
}

/** The installed bridge, or null in an app that never loaded the jar. */
export let networkBridge: NetworkBridge | null = null;

/** The credentials mode of the request the runtime's fetch is about to make. It is set just
 *  before the host fetch is called and read at the start of the wrapper, so two requests in
 *  flight can't take each other's mode. */
let pendingCredentials = "same-origin";

export function noteCredentials(value: string): void {
  pendingCredentials = value;
}

export function takeCredentials(): string {
  return pendingCredentials;
}

/** Records a request's credentials mode and answers the fetch to make it with: the jar's, or the
 *  host's own when no jar is installed. */
export function fetchFor(credentials: string): any {
  pendingCredentials = credentials;
  return networkBridge === null ? globalThis.fetch : networkBridge.fetch;
}

/** Installs the bridge; called once, when net-install.ts loads. */
export function installNetworkBridge(bridge: NetworkBridge): void {
  networkBridge = bridge;
}
