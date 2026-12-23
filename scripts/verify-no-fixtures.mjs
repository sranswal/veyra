import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const distDir = resolve(process.cwd(), "apps/admin/dist");
const forbiddenTokens = [
  "R-4821",
  "R-4819",
  "R-4816",
  "sampleActivity",
  "Your ₹349 refund is on its way.",
  "check_eligibility",
  "sess-refund-4821",
  "rcpt-9042",
];

function collectFiles(dir) {
  const results = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      results.push(...collectFiles(full));
    } else if (/\.(js|mjs|css|html|json)$/.test(entry)) {
      results.push(full);
    }
  }
  return results;
}

const files = collectFiles(distDir);
if (files.length === 0) {
  console.error(`No built assets found in ${distDir}`);
  process.exit(1);
}

let leaks = 0;
for (const file of files) {
  const content = readFileSync(file, "utf8");
  for (const token of forbiddenTokens) {
    if (content.includes(token)) {
      console.error(`FIXTURE LEAK DETECTED: "${token}" found in ${file}`);
      leaks += 1;
    }
  }
}

if (leaks > 0) {
  process.exit(1);
}

console.log(
  `Verified ${files.length} production assets in apps/admin/dist — 0 fixture leaks found.`,
);
