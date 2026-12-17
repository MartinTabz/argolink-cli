import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, statSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyKey } from "./api.js";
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
  if (!state || !isAlive(state.pid)) {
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

/** The background process that serves the page. */
export function serveLogin(): void {
  const path = `/${randomBytes(16).toString("hex")}`;
  const nonce = randomBytes(16).toString("base64");
  const server = createServer(async (request, response) => {
    const { port } = server.address() as { port: number };
    const origin = `http://127.0.0.1:${port}`;
    const headers = {
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "x-content-type-options": "nosniff",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    };
    const reply = (status: number, type: string, body: string) => response.writeHead(status, { ...headers, "content-type": type }).end(body);
    if (request.headers.host !== `127.0.0.1:${port}` || request.url !== path) return reply(404, "text/plain", "Not found");
    if (request.method === "GET") return reply(200, "text/html; charset=utf-8", page(nonce));
    if (request.method !== "POST" || request.headers.origin !== origin) return reply(403, "text/plain", "Forbidden");
    try {
      const key = String(JSON.parse(await readBody(request)).key ?? "").trim();
      if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new CliError("That does not look like an API key. Copy the whole key and try again.");
      const balance = await verifyKey(key);
      saveKey(key);
      reply(200, "application/json", JSON.stringify({ available: balance.available }));
      setTimeout(stop, 1500);
    } catch (error) {
      const message = error instanceof CliError ? error.message : "Something went wrong. Please try again.";
      reply(400, "application/json", JSON.stringify({ error: message }));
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

const page = (nonce: string) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Connect ArgoLink</title>
<style nonce="${nonce}">
  :root { color-scheme: light dark; --bg: #f4f5f7; --card: #fff; --text: #16181d; --muted: #5b616e; --line: #d5d9e0; --accent: #2456d6; --on: #fff; --bad: #b42318; }
  @media (prefers-color-scheme: dark) { :root { --bg: #121419; --card: #1b1e25; --text: #eceef2; --muted: #a2a9b6; --line: #3a3f4b; --accent: #8fb0ff; --on: #10131a; --bad: #ff9b90; } }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: var(--bg); color: var(--text); font: 17px/1.5 system-ui, sans-serif; }
  main { width: 100%; max-width: 480px; padding: 32px; background: var(--card); border-radius: 12px; }
  h1 { margin: 0 0 20px; font-size: 26px; line-height: 1.2; }
  ol { margin: 0 0 24px; padding-left: 22px; } li { margin-bottom: 8px; }
  a { color: var(--accent); }
  label { display: block; margin-bottom: 6px; font-weight: 600; }
  input { width: 100%; padding: 12px; border: 1px solid var(--line); border-radius: 8px; background: var(--bg); color: inherit; font: inherit; }
  button { width: 100%; margin-top: 12px; padding: 13px; border: 0; border-radius: 8px; background: var(--accent); color: var(--on); font: inherit; font-weight: 600; cursor: pointer; }
  button:disabled { opacity: .6; cursor: default; }
  :focus-visible { outline: 3px solid var(--accent); outline-offset: 2px; }
  #error { margin: 12px 0 0; color: var(--bad); } #error:empty { display: none; }
  small { display: block; margin-top: 20px; color: var(--muted); font-size: 14px; }
</style>
<main>
  <div id="form-view">
    <h1>Connect ArgoLink</h1>
    <ol>
      <li><a href="${KEYS_URL}" target="_blank" rel="noreferrer">Open your ArgoLink keys</a> and sign in.</li>
      <li>Create a key. Set a <b>quota</b>, such as $5, so your AI can never spend more than that.</li>
      <li>Copy the key and paste it here.</li>
    </ol>
    <form>
      <label for="key">API key</label>
      <input id="key" type="password" autocomplete="off" spellcheck="false" required autofocus>
      <button>Connect</button>
      <p id="error" role="alert"></p>
    </form>
    <small>The key is saved on this computer only and sent only to ArgoLink. This is an unofficial tool, not made by ArgoLink.</small>
  </div>
  <div id="done-view" hidden>
    <h1 id="done" tabindex="-1">You're connected</h1>
    <p id="balance"></p>
    <p id="topup" hidden><a href="${WALLET_URL}" target="_blank" rel="noreferrer">Add money to your ArgoLink wallet</a> before you start.</p>
    <p>Close this page and go back to your AI assistant.</p>
  </div>
</main>
<script nonce="${nonce}">
  const $ = (id) => document.getElementById(id);
  document.querySelector("form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = document.querySelector("button");
    $("error").textContent = "";
    button.disabled = true;
    button.textContent = "Checking…";
    try {
      const response = await fetch(location.pathname, { method: "POST", body: JSON.stringify({ key: $("key").value }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      $("balance").textContent = "Your balance is $" + result.available.toFixed(2) + ".";
      $("topup").hidden = result.available > 0;
      $("form-view").hidden = true;
      $("done-view").hidden = false;
      $("done").focus();
    } catch (error) {
      $("error").textContent = error instanceof TypeError ? "This page has expired. Ask your AI to log in again." : error.message;
      button.disabled = false;
      button.textContent = "Connect";
    }
  });
</script>
</html>`;
