import { baseUrl, CliError, EXIT, KEYS_URL, requireKey, sleep, WALLET_URL } from "./config.js";

export interface Balance {
  available: number;
  held: number;
}

/** Connection errors that happen before anything was sent, so a paid request cannot have started. */
const NOT_SENT = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "UND_ERR_CONNECT_TIMEOUT"]);

const neverSent = (error: unknown) => {
  const cause = (error as { cause?: { code?: string; errors?: { code?: string }[] } }).cause;
  return NOT_SENT.has(cause?.code ?? cause?.errors?.[0]?.code ?? "");
};

const OFFLINE = "Could not reach ArgoLink. Check the internet connection (or the sandbox's network access).";

/** ArgoLink answers {code, message} or {error: {code, message}}, depending on which check refused. */
function readError(body: any): { code: string; message: string } | undefined {
  const error = body?.error ?? (body?.code && body?.message ? body : undefined);
  if (!error) return undefined;
  if (typeof error === "string") return { code: "", message: error };
  return { code: String(error.code ?? ""), message: String(error.message ?? "Unknown error") };
}

export function toCliError(status: number, code: string, message: string): CliError {
  if (status === 402 || code === "INSUFFICIENT_BALANCE") {
    return new CliError("Not enough ArgoLink balance for this.", EXIT.money, `Top up at ${WALLET_URL}`);
  }
  if (code === "API_KEY_QUOTA_EXHAUSTED") {
    return new CliError("This API key has used up its spending limit.", EXIT.money, `Raise its quota at ${KEYS_URL}`);
  }
  if (status === 401 || code.startsWith("API_KEY_") || code === "ACCESS_DENIED") {
    return new CliError(`ArgoLink refused the API key: ${message}`, EXIT.login, `Check the key at ${KEYS_URL}, then run: argolink login`);
  }
  if (status >= 400 && status < 500 && status !== 429) return new CliError(message, EXIT.input);
  return new CliError(`${message} (nothing was charged)`, EXIT.failed, "Try again in a moment, or use another model.");
}

async function send(method: string, path: string, key: string | undefined, body?: unknown) {
  const response = await fetch(baseUrl() + path, {
    method,
    headers: {
      accept: "application/json",
      "user-agent": "argolink-cli",
      ...(key ? { authorization: `Bearer ${key}` } : {}),
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = undefined;
  }
  return { status: response.status, json, retryAfter: Number(response.headers.get("retry-after")) || 5 };
}

/** A request that costs nothing, so it is safe to repeat. */
export async function free(method: string, path: string, options: { key?: string; body?: unknown } = {}): Promise<any> {
  for (let attempt = 1; ; attempt++) {
    let result;
    try {
      result = await send(method, path, options.key, options.body);
    } catch (error) {
      if (error instanceof CliError) throw error;
      if (attempt === 3) throw new CliError(OFFLINE);
      await sleep(attempt * 1000);
      continue;
    }
    if (result.status < 400 && result.json) return result.json;
    if (attempt < 3 && (result.status >= 500 || result.status === 429)) {
      await sleep(Math.min(result.retryAfter, 15) * 1000);
      continue;
    }
    const error = readError(result.json);
    throw toCliError(result.status, error?.code ?? "", error?.message ?? `ArgoLink answered ${result.status}.`);
  }
}

/**
 * A request that costs money. ArgoLink's REST API does not deduplicate repeated requests,
 * so it is sent again only when ArgoLink said it did not accept the first one.
 */
export async function paid(path: string, body: unknown): Promise<any> {
  const key = requireKey();
  for (let attempt = 1; ; attempt++) {
    let result;
    try {
      result = await send("POST", path, key, body);
    } catch (error) {
      if (error instanceof CliError) throw error;
      if (neverSent(error)) throw new CliError(OFFLINE);
      throw uncertain();
    }
    const error = readError(result.json);
    if (result.status === 429 && error?.code !== "API_KEY_QUOTA_EXHAUSTED" && attempt < 4) {
      await sleep(Math.min(result.retryAfter, 60) * 1000);
      continue;
    }
    // A 4xx answer, or a refusal of the key or the balance, means ArgoLink did not take the job.
    if (result.status >= 400 && result.status < 500) {
      throw toCliError(result.status, error?.code ?? "", error?.message ?? `ArgoLink answered ${result.status}.`);
    }
    if (error && refused(error.code)) throw toCliError(result.status, error.code, error.message);
    // Anything else may have been charged: a server error can arrive after the work was done, and
    // long requests answer 200 first and report a failure in the body later.
    if (error) throw uncertain(`ArgoLink reported a problem after the request was sent: ${error.message.replace(/\.$/, "")}.`);
    if (result.status >= 500) throw uncertain(`ArgoLink answered ${result.status} after the request was sent.`);
    if (!result.json) throw uncertain();
    return result.json;
  }
}

const refused = (code: string) => code === "INSUFFICIENT_BALANCE" || code === "ACCESS_DENIED" || code.startsWith("API_KEY_");

export const uncertain = (reason = "The connection was lost after the request was sent.") =>
  new CliError(
    `${reason} It may have finished and been charged.`,
    EXIT.uncertain,
    "Do not run it again yet. Ask the user to look under Generation Tasks at https://argolink.io/app/dashboard first.",
  );

export const getBalance = (key = requireKey()): Promise<Balance> => free("GET", "/v1/account/balance", { key });

export const createUpload = (key: string, model: string, type: string, mime: string, size: number) =>
  free("POST", "/v1/media/uploads", { key, body: { model, type, content_type: mime, size_bytes: size } });

/**
 * Checks a key without spending anything. Read-only keys can read the balance but not ask for an
 * upload. The upload is asked for with `model`, the default video model, which takes uploads for its
 * first frame: if it ever stops existing, the answer says nothing about the key, so other errors are
 * let through and a read-only key shows up at its first job instead.
 */
export async function verifyKey(key: string, model: string): Promise<Balance> {
  const balance = await getBalance(key);
  try {
    await createUpload(key, model, "image", "image/png", 1);
  } catch (error) {
    if (error instanceof CliError && error.exit === EXIT.login) {
      throw new CliError("This key is read-only. Create a standard key instead.", EXIT.login);
    }
  }
  return balance;
}
