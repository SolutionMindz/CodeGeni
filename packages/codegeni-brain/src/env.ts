import fs from "node:fs";
import path from "node:path";

/**
 * Loads KEY=VALUE pairs from the repo-root .env (or CODEGENI_ENV_FILE) without
 * overriding variables that are already set. Bun only auto-loads .env from the
 * current directory, which is the package folder when run via `--cwd`.
 */
export function loadEnvFile(): string | undefined {
  const candidates = [
    process.env.CODEGENI_ENV_FILE,
    path.resolve(import.meta.dir, "../../../.env"),
    path.resolve(process.cwd(), ".env")
  ].filter((p): p is string => Boolean(p));

  for (const file of candidates) {
    if (!fs.existsSync(file)) {
      continue;
    }
    for (const line of fs.readFileSync(file, "utf-8").split(/\r?\n/)) {
      const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
      if (!match) {
        continue;
      }
      let value = match[2];
      if (/^(['"]).*\1$/.test(value)) {
        value = value.slice(1, -1);
      } else {
        value = value.replace(/\s+#.*$/, "");
      }
      if (process.env[match[1]] === undefined) {
        process.env[match[1]] = value;
      }
    }
    return file;
  }
  return undefined;
}
