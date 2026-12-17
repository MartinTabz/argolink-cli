import { chmodSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

/** Exit codes. They are part of the public interface: agents decide what to do by them. */
export const EXIT = { failed: 1, input: 2, login: 3, money: 4, running: 5, uncertain: 6 } as const;

export class CliError extends Error {
  constructor(message: string, readonly exit: number = EXIT.failed, readonly next?: string) {
    super(message);
  }
}

export const KEYS_URL = "https://argolink.io/app/keys";
export const WALLET_URL = "https://argolink.io/app/wallet";

export const home = () => process.env.ARGOLINK_HOME || join(homedir(), ".argolink");

/** The key is only ever sent to ArgoLink, or to this computer in tests. */
export function baseUrl(): string {
  const custom = process.env.ARGOLINK_BASE_URL;
  if (!custom) return "https://argolink.io";
  const url = new URL(custom);
  if (url.hostname !== "127.0.0.1" && url.origin !== "https://argolink.io") {
    throw new CliError("ARGOLINK_BASE_URL may only point to https://argolink.io or 127.0.0.1.", EXIT.input);
  }
  return url.origin;
}

export function writePrivate(file: string, data: unknown): void {
  mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export function readJson<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export const credentialsFile = () => join(home(), "credentials.json");
export const saveKey = (key: string) => writePrivate(credentialsFile(), { api_key: key });
export const deleteKey = () => rmSync(credentialsFile(), { force: true });

export const findKey = (): string | undefined =>
  process.env.ARGOLINK_API_KEY?.trim() || readJson<{ api_key?: string }>(credentialsFile())?.api_key;

export function requireKey(): string {
  const key = findKey();
  if (!key) throw new CliError("Not connected to ArgoLink yet.", EXIT.login, "Run: argolink login");
  return key;
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function isAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
