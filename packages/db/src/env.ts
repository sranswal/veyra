import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

/**
 * Finds the workspace root containing pnpm-workspace.yaml, starting from startDir.
 */
export function findWorkspaceRoot(startDir: string): string {
  let current = resolve(startDir);
  let parent = dirname(current);
  while (parent !== current) {
    if (existsSync(resolve(current, "pnpm-workspace.yaml"))) {
      return current;
    }
    current = parent;
    parent = dirname(current);
  }
  return existsSync(resolve(current, "pnpm-workspace.yaml"))
    ? current
    : resolve(startDir);
}

/**
 * Loads root .env into targetEnv without overwriting already-exported variables.
 * Never prints or logs secret values.
 */
export function loadRootEnv(options?: {
  startDir?: string;
  targetEnv?: NodeJS.ProcessEnv;
  allowKeys?: readonly string[];
}): { loadedPath: string | null; loadedKeys: string[] } {
  const root = findWorkspaceRoot(options?.startDir ?? process.cwd());
  const envPath = resolve(root, ".env");
  if (!existsSync(envPath)) {
    return { loadedPath: null, loadedKeys: [] };
  }
  const target = options?.targetEnv ?? process.env;
  const allowSet = options?.allowKeys ? new Set(options.allowKeys) : null;
  const content = readFileSync(envPath, "utf8");
  const loadedKeys: string[] = [];

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIndex = line.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = line.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    if (allowSet && !allowSet.has(key)) continue;
    // Exported environment variables always take precedence over .env.
    if (target[key] !== undefined && target[key] !== "") continue;

    let value = line.slice(eqIndex + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
      (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
    ) {
      value = value.slice(1, -1);
    }
    target[key] = value;
    loadedKeys.push(key);
  }

  return { loadedPath: envPath, loadedKeys };
}
