// The build reads the Metal language version a library records, so it can refuse a toolchain
// library that asks for a version newer than the app supports: such a library is rejected when an
// older macOS opens it, and the app silently compiles its shaders at every launch.
//   npm test --fast

import { METAL_LANGUAGE_VERSION, metallibTooNew, metallibVers } from "../compiler/native-host.ts";

let failed = 0;
function ok(name: string, cond: boolean, detail = ""): void {
  if (!cond) failed++;
  console.log(`${cond ? "ok  " : "FAIL"} ${name}${cond || detail === "" ? "" : ` (${detail})`}`);
}

/** A buffer whose VERS records are the ones given, each as its own 8-byte payload. */
function library(records: { language: [number, number]; target: number; platform?: number }[]): Buffer {
  const bytes = Buffer.alloc(records.length * 16);
  records.forEach((record, i) => {
    const at = i * 16;
    bytes.write("VERS", at, "latin1");
    bytes.writeUInt16LE(8, at + 4);
    bytes.writeUInt16LE(record.platform ?? 2, at + 6);
    bytes.writeUInt16LE(record.target, at + 8);
    bytes.writeUInt16LE(record.language[0], at + 10);
    bytes.writeUInt16LE(record.language[1], at + 12);
  });
  return bytes;
}

ok("the app compiles the shaders at Metal 3.0", METAL_LANGUAGE_VERSION.major === 3 && METAL_LANGUAGE_VERSION.minor === 0);

const empty = metallibVers(Buffer.alloc(0));
ok("a buffer with no VERS record reads as none", empty.language === null && empty.deployment === null && empty.records === 0);
ok("a buffer with no VERS record is not too new", !metallibTooNew(Buffer.alloc(0)));

const builtOn27 = library([{ language: [4, 1], target: 9 }]);
const read27 = metallibVers(builtOn27);
ok("reads a macOS 27 library's language", read27.language?.major === 4 && read27.language?.minor === 1,
   JSON.stringify(read27.language));
ok("reads a macOS 27 library's deployment target", read27.deployment === 9, String(read27.deployment));
ok("a Metal 4.1 library is too new for the app", metallibTooNew(builtOn27));

const pinned = library([{ language: [3, 0], target: 8 }]);
ok("a Metal 3.0 library built on macOS 26 is not too new", !metallibTooNew(pinned));

const mixed = library([
  { language: [3, 0], target: 8 },
  { language: [3, 1], target: 9 },
  { language: [9, 9], target: 30, platform: 3 },
]);
const readMixed = metallibVers(mixed);
ok("the newest language version across the macOS records is reported", readMixed.language?.major === 3 && readMixed.language?.minor === 1,
   JSON.stringify(readMixed.language));
ok("the newest macOS deployment target is reported", readMixed.deployment === 9, String(readMixed.deployment));
ok("a non-macOS record is not counted", readMixed.records === 2, String(readMixed.records));

console.log(failed === 0 ? "\nall passed" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
