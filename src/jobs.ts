import { spawn } from "node:child_process";
import { closeSync, createWriteStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, utimesSync } from "node:fs";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { randomBytes } from "node:crypto";
import { createUpload, free, paid, uncertain } from "./api.js";
import type { Request } from "./build.js";
import { loadModels } from "./catalog.js";
import { baseUrl, CliError, EXIT, home, isAlive, readJson, requireKey, sleep, writePrivate } from "./config.js";
import { readHead, sniff, type LocalFile } from "./media.js";

/**
 * Every generation is a job: a small file on disk plus a background process that does the work.
 * An AI assistant's shell is often killed after two minutes, while an image can take ten. The job
 * survives that, so nobody pays for a result that got lost.
 */
export interface Job {
  id: string;
  status: "starting" | "submitting" | "running" | "downloading" | "done" | "failed" | "uncertain";
  created: string;
  pid?: number;
  /** The worker's turn: see claim(). */
  worker?: number;
  request: Request;
  /** Where to save: a folder and a name without extension, or with the one the user asked for. */
  folder: string;
  name: string;
  remote_id?: string;
  progress?: number;
  urls?: string[];
  files: string[];
  cost?: number;
  /** The path a file is being moved to, so a restarted worker knows whether it got there. */
  placing?: string;
  /** retry: saving failed after the job was made and paid for, so `wait` may try saving again. */
  error?: { message: string; exit: number; next?: string; retry?: boolean };
}

/** The result was made and paid for, but could not be saved. */
class SaveError extends CliError {}

const folder = () => join(home(), "jobs");
const fileOf = (id: string) => join(folder(), `${id}.json`);

/**
 * Workers take a job in numbered turns. Turn N is the file <id>.worker-N, created with "wx", so only
 * one process can ever hold a turn, even when two `wait` commands start a worker at the same moment.
 * The holder touches its file every two seconds: a process number alone does not prove a worker is
 * alive, since after a restart it may belong to another program.
 */
const turnOf = (id: string, turn: number) => join(folder(), `${id}.worker-${turn}`);
const BEAT = 2000;
const STALE = 10_000;
const lastBeat = (job: Job) => (job.worker ? statSync(turnOf(job.id, job.worker), { throwIfNoEntry: false })?.mtimeMs ?? 0 : 0);
const fresh = (mtime: number) => Date.now() - mtime < STALE;
const beating = (job: Job) => fresh(lastBeat(job));

/** Takes the next free turn, or returns undefined while a live worker holds the job. */
function claim(job: Job): number | undefined {
  if (job.worker && beating(job) && isAlive(job.pid)) return undefined;
  for (let turn = (job.worker ?? 0) + 1; ; turn++) {
    try {
      closeSync(openSync(turnOf(job.id, turn), "wx"));
      return turn;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      // Another worker took this turn. If it still beats, it has the job; if not, it died early.
      if (fresh(statSync(turnOf(job.id, turn), { throwIfNoEntry: false })?.mtimeMs ?? 0)) return undefined;
    }
  }
}

function startHeartbeat(id: string, turn: number): void {
  setInterval(() => {
    // A newer turn means this worker was given up for dead, as after a long sleep: leave the job to it.
    if (existsSync(turnOf(id, turn + 1))) process.exit(0);
    try {
      const now = new Date();
      utimesSync(turnOf(id, turn), now, now);
    } catch {
      // A missed beat only makes the worker look slower.
    }
  }, BEAT).unref();
}

function endTurns(id: string): void {
  try {
    for (const name of readdirSync(folder())) if (name.startsWith(`${id}.worker-`)) rmSync(join(folder(), name), { force: true });
  } catch {
    // Nothing to clean up.
  }
}
const save = (job: Job) => writePrivate(fileOf(job.id), job);
export const isFinished = (job: Job) => job.status === "done" || job.status === "failed" || job.status === "uncertain";

export function listJobs(): Job[] {
  let names: string[] = [];
  try {
    names = readdirSync(folder()).filter((name) => name.endsWith(".json"));
  } catch {
    // No jobs yet.
  }
  return names
    .map((name) => readJson<Job>(join(folder(), name)))
    .filter((job): job is Job => !!job)
    .sort((a, b) => b.created.localeCompare(a.created));
}

export function getJob(id?: string): Job {
  if (id && !/^[a-z0-9-]+$/.test(id)) throw new CliError(`"${id}" is not a job ID.`, EXIT.input, "See: argolink jobs");
  const job = id ? readJson<Job>(fileOf(id)) : listJobs()[0];
  if (!job) throw new CliError(id ? `There is no job ${id}.` : "Nothing has been made yet.", EXIT.input, "See: argolink jobs");
  return job;
}

const slug = (text: string) =>
  text.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").slice(0, 6).join("-").slice(0, 60);

export function startJob(request: Request, prompt: string, output?: string): Job {
  const isFolder = output && (/[\\/]$/.test(output) || statSync(output, { throwIfNoEntry: false })?.isDirectory());
  const target = resolve(!output ? "argolink-output" : output);
  const job: Job = {
    id: `${request.kind}-${randomBytes(4).toString("hex")}`,
    status: "starting",
    created: new Date().toISOString(),
    request,
    folder: output && !isFolder ? dirname(target) : target,
    name: output && !isFolder ? basename(target) : slug(prompt) || request.kind,
    files: [],
  };
  try {
    // Before paying for anything, make sure the result can be saved.
    mkdirSync(job.folder, { recursive: true });
    const probe = join(job.folder, `.${job.id}`);
    closeSync(openSync(probe, "wx"));
    rmSync(probe);
  } catch {
    throw new CliError(`Cannot save files in ${job.folder}`, EXIT.input, "Choose another place with -o.");
  }
  save(job);
  launch(job.id);
  return job;
}

function launch(id: string): void {
  const cli = fileURLToPath(new URL("./cli.js", import.meta.url));
  spawn(process.execPath, [cli, "__work", id], { detached: true, stdio: "ignore", windowsHide: true, cwd: home() }).unref();
}

/** Follows a job until it finishes or `seconds` run out. Restarts the worker if it died at a safe point. */
export async function follow(id: string, seconds: number, onChange?: (job: Job) => void): Promise<Job> {
  const deadline = Date.now() + seconds * 1000;
  let launched = Date.now();
  let seen = "";
  let stale: { beat: number; since: number } | undefined;
  for (;;) {
    const job = getJob(id);
    if (isFinished(job)) return job;
    const state = `${job.status} ${job.progress ?? ""}`;
    if (state !== seen) onChange?.(job);
    seen = state;
    let dead: boolean;
    if (!job.pid) {
      dead = Date.now() - Math.max(launched, Date.parse(job.created)) > 10_000;
    } else if (!isAlive(job.pid)) {
      dead = true;
    } else if (!beating(job)) {
      // Its process number is in use, but the heartbeat stopped. Right after the computer wakes
      // from sleep a live worker beats again within two seconds, so watch the beat for a while
      // before giving up on it.
      const beat = lastBeat(job);
      if (stale?.beat !== beat) stale = { beat, since: Date.now() };
      dead = Date.now() - stale.since > 3 * BEAT;
    } else {
      stale = undefined;
      dead = false;
    }
    if (dead && Date.now() - launched > 2000) {
      const latest = getJob(id);
      if (isFinished(latest)) return latest;
      if (latest.status === "submitting") return finish(latest, uncertain());
      launch(id);
      launched = Date.now();
    }
    if (Date.now() >= deadline) return job;
    await sleep(Math.min(400, Math.max(1, deadline - Date.now())));
  }
}

function finish(job: Job, error?: unknown): Job {
  if (error) {
    const known = error instanceof CliError ? error : new CliError(String((error as Error)?.message ?? error));
    job.status = known.exit === EXIT.uncertain ? "uncertain" : "failed";
    job.error = { message: known.message, exit: known.exit, next: known.next, ...(error instanceof SaveError ? { retry: true } : {}) };
  } else {
    job.status = "done";
  }
  save(job);
  endTurns(job.id);
  return job;
}

/** Lets `argolink wait` try again to save a result that was made but could not be saved. */
export function retrySave(job: Job): Job {
  if (job.status !== "failed" || !job.error?.retry) return job;
  job.status = "downloading";
  job.error = undefined;
  save(job);
  launch(job.id);
  return job;
}

/** The background process. */
export async function work(id: string): Promise<void> {
  const seen = getJob(id);
  if (isFinished(seen)) return;
  const turn = claim(seen);
  if (!turn) return;
  startHeartbeat(id, turn);
  // Read it again: the worker before this one may have got further before it stopped.
  const job = getJob(id);
  if (isFinished(job)) return endTurns(id);
  job.pid = process.pid;
  job.worker = turn;
  save(job);
  try {
    if (job.status === "starting") await submit(job);
    if (job.status === "running") await pollVideo(job);
    if (job.status === "downloading") await download(job);
    finish(job);
  } catch (error) {
    finish(job, error);
  }
}

async function submit(job: Job): Promise<void> {
  const { request } = job;
  const body = await attachFiles(request.body, request.model);
  try {
    // A lock that only one process can ever take: a job is paid for once.
    closeSync(openSync(join(folder(), `${job.id}.sent`), "wx"));
  } catch {
    throw uncertain();
  }
  job.status = "submitting";
  save(job);
  const answer = await paid(request.endpoint, body);
  if (request.kind === "video") {
    if (!answer.request_id) throw uncertain();
    job.remote_id = answer.request_id;
    job.status = "running";
  } else {
    job.urls = request.kind === "image" ? answer.data?.map(imageUrl) : audioUrls(answer);
    if (!job.urls?.length || job.urls.some((url) => typeof url !== "string")) throw uncertain();
    job.cost = request.kind === "image" ? imageCost(job) : await perSecond(job, audioSeconds(answer));
    job.status = "downloading";
  }
  save(job);
}

/** Pictures come as links, but some models answer with the picture itself, which must not be lost. */
const imageUrl = (item: any) => item?.url ?? (typeof item?.b64_json === "string" ? `data:image/png;base64,${item.b64_json}` : undefined);

const audioUrls = (answer: any): string[] =>
  answer.content ? [...(answer.content.audios ?? []), ...(answer.content.subtitles ?? [])].map((item: any) => item.url) : [answer.url];

const audioSeconds = (answer: any) => (answer.usage?.duration_ms ? answer.usage.duration_ms / 1000 : answer.original_duration);

const imageCost = (job: Job) =>
  job.request.estimate === undefined ? undefined : (job.request.estimate / Number(job.request.body.n || 1)) * job.urls!.length;

async function perSecond(job: Job, seconds: unknown): Promise<number | undefined> {
  if (typeof seconds !== "number") return undefined;
  const models = await loadModels().catch(() => []);
  const rate = models.find((model) => model.id === job.request.model)?.pricing.effective.generation_per_unit;
  return rate ? rate * Math.ceil(seconds) : undefined;
}

async function attachFiles(value: unknown, model: string): Promise<unknown> {
  if (Array.isArray(value)) return Promise.all(value.map((item) => attachFiles(item, model)));
  if (!value || typeof value !== "object") return value;
  const file = value as LocalFile;
  if (file.$file) {
    const data = readFileSync(file.$file);
    if (file.as === "base64") return data.toString("base64");
    if (file.as === "inline") return `data:${file.mime};base64,${data.toString("base64")}`;
    const ticket = await createUpload(requireKey(), model, file.type, file.mime, data.length);
    for (let attempt = 1; ; attempt++) {
      const put = await fetch(ticket.upload_url, { method: "PUT", headers: ticket.upload_headers, body: data }).catch(() => undefined);
      if (put?.ok) return ticket.media_url;
      if (attempt === 3) throw new CliError(`Could not upload ${file.$file} (nothing was charged).`, EXIT.failed, "Try again.");
      await sleep(attempt * 1000);
    }
  }
  const entries = await Promise.all(Object.entries(value).map(async ([key, item]) => [key, await attachFiles(item, model)]));
  return Object.fromEntries(entries);
}

async function pollVideo(job: Job): Promise<void> {
  const deadline = Date.now() + 2 * 3600_000;
  const path = `/v1/videos/${encodeURIComponent(job.remote_id!)}`;
  for (let errors = 0; ; ) {
    let state: any;
    try {
      state = await free("GET", path, { key: requireKey() });
      errors = 0;
    } catch (error) {
      if (++errors > 20) throw stillRemote(job, (error as Error).message);
    }
    const status = state?.status;
    if (status === "done" || status === "completed") {
      const seconds = state.usage?.billed_seconds;
      const planned = Number(job.request.body.duration);
      const plain = !job.request.body.reference_videos && planned;
      if (plain && job.request.estimate) job.cost = (job.request.estimate / planned) * (seconds ?? planned);
      job.urls = [state.video?.url ?? `${baseUrl()}${path}/content`];
      job.status = "downloading";
      return save(job);
    }
    if (status === "failed" || status === "expired") {
      const reason = state.error?.message ?? state.error ?? "no reason given";
      throw new CliError(`ArgoLink could not make this video: ${reason} (nothing was charged)`, EXIT.failed, "Change the prompt or the files and try again.");
    }
    if (Date.now() > deadline) throw stillRemote(job, "The video is taking unusually long.");
    if (state?.progress !== undefined && state.progress !== job.progress) {
      job.progress = state.progress;
      save(job);
    }
    await sleep(Number(process.env.ARGOLINK_POLL_MS) || 10_000);
  }
}

const stillRemote = (job: Job, reason: string) =>
  new CliError(`${reason} The video ${job.remote_id} may still finish.`, EXIT.uncertain, "Do not start it again. Ask the user to look at https://argolink.io/app/dashboard");

async function download(job: Job): Promise<void> {
  if (job.placing) {
    // The worker before stopped while moving a file into place. The move is atomic, and the name was
    // reserved with an empty file, so a file with content got there.
    if (statSync(job.placing, { throwIfNoEntry: false })?.size) job.files.push(job.placing);
    else rmSync(job.placing, { force: true });
    job.placing = undefined;
    save(job);
  }
  const media = job.urls!.filter((url) => !/\.(srt|jsonl)(\?|$)/.test(url));
  for (let index = job.files.length; index < job.urls!.length; index++) {
    const url = job.urls![index]!;
    const tmp = join(job.folder, `.${job.id}-${index}.part`);
    try {
      await fetchFile(url, tmp);
      const name = media.length > 1 && media.includes(url) ? numbered(job.name, index + 1) : job.name;
      const path = place(tmp, job.folder, name, url, (reserved) => {
        job.placing = reserved;
        save(job);
      });
      job.files.push(path);
      job.placing = undefined;
      save(job);
    } catch {
      rmSync(tmp, { force: true });
      const link = url.startsWith("data:") ? "" : ` You can also download it from: ${url}`;
      throw new SaveError(
        `It was made and paid for, but could not be saved in ${job.folder}.${link}`,
        EXIT.failed,
        `Do not generate it again. Fix the folder (space, permissions), then run: argolink wait ${job.id}`,
      );
    }
  }
}

const numbered = (name: string, number: number) => {
  const ext = knownExt(name);
  return `${ext ? name.slice(0, -ext.length - 1) : name}-${number}${ext ? `.${ext}` : ""}`;
};

async function fetchFile(url: string, path: string): Promise<void> {
  // The key goes only to ArgoLink's own content endpoint. Other links are already signed.
  const own = url.startsWith(`${baseUrl()}/v1/videos/`) && url.endsWith("/content");
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { headers: own ? { authorization: `Bearer ${requireKey()}` } : {} });
      if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
      await pipeline(Readable.fromWeb(response.body as any), createWriteStream(path));
      return;
    } catch (error) {
      // Errors from this computer's disk (they name a system call) do not go away by waiting.
      if (attempt === 5 || (error as NodeJS.ErrnoException).syscall) throw error;
      await sleep(attempt * 2000);
    }
  }
}

const EXTENSIONS = ["jpg", "jpeg", "png", "webp", "gif", "svg", "mp4", "mov", "mp3", "wav", "ogg", "pcm", "srt", "jsonl"];
const knownExt = (name: string) => EXTENSIONS.find((ext) => extname(name).toLowerCase() === `.${ext}`);

/** Gives the file its true extension and a free name. Never overwrites anything. */
function place(tmp: string, dir: string, name: string, url: string, reserved: (path: string) => void): string {
  const fromLink = url.startsWith("data:") ? "" : extname(new URL(url).pathname).slice(1).toLowerCase();
  const real = sniff(readHead(tmp))?.ext ?? (fromLink || "bin");
  const asked = knownExt(name);
  const stem = asked ? name.slice(0, -asked.length - 1) : name;
  const ext = asked && asked.replace("jpeg", "jpg") === real ? extname(name).slice(1) : real;
  for (let copy = 1; ; copy++) {
    const path = `${dir.endsWith(sep) ? dir : dir + sep}${stem}${copy > 1 ? `-v${copy}` : ""}.${ext}`;
    try {
      closeSync(openSync(path, "wx"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    reserved(path);
    renameSync(tmp, path);
    return path;
  }
}
