import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
}

export function repoFile(...parts: string[]): string {
  return join(repoRoot(), ...parts);
}

export function readRepoText(...parts: string[]): string {
  return readFileSync(repoFile(...parts), "utf8");
}

export function repoFileExists(...parts: string[]): boolean {
  return existsSync(repoFile(...parts));
}

export function hasUtf8Bom(path: string): boolean {
  const bytes = readFileSync(path);
  return bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
}

export function assertNoRealCredentialEnv(): void {
  const forbidden = [
    "GOOGLE_CLIENT_SECRET",
    "GOOGLE_REFRESH_TOKEN",
    "GOOGLE_ACCESS_TOKEN",
    "AGY_OAUTH_TOKEN",
    "ANTIGRAVITY_TOKEN",
    "OMNIPROXY_GOOGLE_CREDENTIALS",
  ];
  for (const key of forbidden) {
    if (process.env[key]) throw new Error(`real credential environment variable present: ${key}`);
  }
}

export function installConsoleCapture(): { logs: string[]; restore: () => void } {
  const logs: string[] = [];
  const original = {
    log: console.log,
    warn: console.warn,
    error: console.error,
    info: console.info,
    debug: console.debug,
  };
  const capture = (...args: unknown[]) => {
    logs.push(args.map((value) => (typeof value === "string" ? value : safeJson(value))).join(" "));
  };
  console.log = capture;
  console.warn = capture;
  console.error = capture;
  console.info = capture;
  console.debug = capture;
  return {
    logs,
    restore: () => {
      console.log = original.log;
      console.warn = original.warn;
      console.error = original.error;
      console.info = original.info;
      console.debug = original.debug;
    },
  };
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}
