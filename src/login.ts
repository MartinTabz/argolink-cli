import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyKey } from "./api.js";
import { DEFAULTS } from "./build.js";
import { CliError, credentialsFile, home, isAlive, KEYS_URL, readJson, saveKey, sleep, WALLET_URL, writePrivate } from "./config.js";

/**
 * Login happens on a small page served from this computer, so the key goes from the user's
 * clipboard straight to ArgoLink and a private file. It never passes through the AI chat.
 */
const LIFETIME = 15 * 60_000;
const stateFile = () => join(home(), "login.json");
const savedAt = () => statSync(credentialsFile(), { throwIfNoEntry: false })?.mtimeMs ?? 0;

interface State {
  url: string;
  pid: number;
  opened: number;
}

/** Opens the page and waits. Returns false if the user has not finished yet; the page stays open. */
export async function login(seconds: number, say: (text: string) => void): Promise<boolean> {
  let state = readJson<State>(stateFile());
  // The page closes itself after LIFETIME, so an older state file is left over (after a restart,
  // its process number may belong to another program).
  if (!state || !isAlive(state.pid) || Date.now() - state.opened > LIFETIME) {
    rmSync(stateFile(), { force: true });
    mkdirSync(home(), { recursive: true, mode: 0o700 });
    const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
    spawn(process.execPath, [cli, "__login"], { detached: true, stdio: "ignore", windowsHide: true, cwd: home() }).unref();
    for (let i = 0; i < 100 && !(state = readJson<State>(stateFile())); i++) await sleep(100);
    if (!state) throw new CliError("Could not open the login page.", 1, "Run this in a terminal instead: argolink login --stdin");
    openBrowser(state.url);
  }
  say(`A page has opened in the browser. Paste your ArgoLink API key there.\nIf you don't see it, open: ${state.url}`);
  const deadline = Date.now() + seconds * 1000;
  while (Date.now() < deadline) {
    if (savedAt() >= state.opened) return true;
    if (!isAlive(state.pid)) throw new CliError("The login page was closed.", 1, "Run: argolink login");
    await sleep(300);
  }
  return savedAt() >= state.opened;
}

function openBrowser(url: string): void {
  if (process.env.ARGOLINK_NO_BROWSER) return;
  const [command, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["rundll32", ["url.dll,FileProtocolHandler", url]] : ["xdg-open", [url]];
  const child = spawn(command as string, args as string[], { detached: true, stdio: "ignore" });
  child.on("error", () => {});
  child.unref();
}

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 4096) throw new Error("Too long");
  }
  return body;
}

const asset = (name: string) => readFileSync(new URL(`../assets/${name}`, import.meta.url));

function explain(error: unknown): string {
  if (!(error instanceof CliError)) return "Something went wrong. Please try again.";
  if (error.message.startsWith("ArgoLink refused")) return `${error.message.replace(/\.$/, "")}. Copy the whole key again, or create a new one.`;
  return error.message;
}

/** The background process that serves the page. */
export function serveLogin(): void {
  const path = `/${randomBytes(16).toString("hex")}`;
  const nonce = randomBytes(16).toString("base64");
  const values: Record<string, string> = { path, nonce, keysUrl: KEYS_URL, walletUrl: WALLET_URL };
  const page = asset("login.html").toString().replace(/\{\{(\w+)\}\}/g, (_, name: string) => values[name]!);
  const fonts = new Map(["manrope", "plus-jakarta-sans"].map((name) => [`${path}/${name}.woff2`, asset(`fonts/${name}.woff2`)]));
  const server = createServer(async (request, response) => {
    const { port } = server.address() as { port: number };
    const origin = `http://127.0.0.1:${port}`;
    const headers = {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    };
    const reply = (status: number, type: string, body: string | Buffer) => response.writeHead(status, { ...headers, "content-type": type }).end(body);
    if (request.headers.host !== `127.0.0.1:${port}`) return reply(404, "text/plain", "Not found");
    const font = fonts.get(request.url ?? "");
    if (font && request.method === "GET") return reply(200, "font/woff2", font);
    if (request.url !== path) return reply(404, "text/plain", "Not found");
    if (request.method === "GET") return reply(200, "text/html; charset=utf-8", page);
    if (request.method !== "POST" || request.headers.origin !== origin) return reply(403, "text/plain", "Forbidden");
    try {
      const key = String(JSON.parse(await readBody(request)).key ?? "").trim();
      if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new CliError("That does not look like an API key. Copy the whole key and try again.");
      const balance = await verifyKey(key, DEFAULTS.video);
      saveKey(key);
      reply(200, "application/json", JSON.stringify({ available: balance.available }));
      setTimeout(stop, 1500);
    } catch (error) {
      reply(400, "application/json", JSON.stringify({ error: explain(error) }));
    }
  });
  const stop = () => {
    rmSync(stateFile(), { force: true });
    process.exit(0);
  };
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address() as { port: number };
    writePrivate(stateFile(), { url: `http://127.0.0.1:${port}${path}`, pid: process.pid, opened: Date.now() } satisfies State);
  });
  setTimeout(stop, LIFETIME);
}
