// Opens the app's own storage under its bundle identifier before anything reads it.
//
// The runtime's localStorage, IndexedDB and cookie jar open their data directory lazily, on the
// first use. An app that uses one of them (or the network) links this module, whose one job is to
// open the store first with the identifier `app-data.ts` resolves, so every later `hostStorageOpen`
// — the runtime's own call when localStorage is first touched — finds the directory already in
// place and keeps it. Only apps that store something link this; others pay nothing.

import { hostStorageOpen } from "./host.ts";
import { appDataName } from "./app-data.ts";
import { setStorageInstall } from "./storage-boot.ts";

// Opened when the page mounts — the bundle identifier needs the bundle's path — not when this
// module loads, which for net-all.ts is before the mount.
setStorageInstall(() => {
  hostStorageOpen(appDataName());
});
