// When the app's storage may be opened: the identity it is keyed by needs the bundle's path, which
// the host names as the page mounts. A module that installs the store can therefore be loaded
// before or after the mount — net-all.ts loads the jar (and this thunk) before the page mounts,
// and an installer the compiler adds to an app file loads after — and either way the store opens
// with the real identity, once.

let install: (() => void) | null = null;
let ready = false;

/** Records how to open the store; it runs now if the page has mounted, else at the mount. */
export function setStorageInstall(open: () => void): void {
  install = open;
  run();
}

/** The page has mounted: the bundle's path is known, so the store may open. */
export function markStorageReady(): void {
  ready = true;
  run();
}

/** Once: opens the store and forgets the thunk. */
function run(): void {
  if (!ready || install === null) return;
  const open = install;
  install = null;
  open();
}
