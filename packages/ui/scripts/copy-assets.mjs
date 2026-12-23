import { cpSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const src = resolve(here, "../src/styles");
const dest = resolve(here, "../dist/styles");
mkdirSync(dest, { recursive: true });
cpSync(src, dest, { recursive: true });
