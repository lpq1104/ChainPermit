import { copyFileSync, mkdirSync } from "node:fs";
// Build-time copy keeps the independently shipped runtime self-contained.
const directory = new URL("../src/generated/", import.meta.url);
mkdirSync(directory, { recursive: true });
copyFileSync(
  new URL("../../../shared/chainpermit.ts", import.meta.url),
  new URL("chainpermit.ts", directory),
);
