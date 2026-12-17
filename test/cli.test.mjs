import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const CATALOG = readFileSync(new URL("./catalog.json", import.meta.url));
const KEY = "sk-test-secret-key";
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 16]), Buffer.from("ftypisom0000")]);
const MP3 = Buffer.from("ID3 some audio data here");

let server, base, dir, home, posts, handler;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

before(async () => {
  server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks);
    const send = (status, body, type = "application/json") =>
      res.writeHead(status, { "content-type": type }).end(Buffer.isBuffer(body) ? body : typeof body === "string" ? body : JSON.stringify(body));
    const path = req.url;
    const authorized = req.headers.authorization === `Bearer ${KEY}`;
    if (path === "/api/catalog/v1/catalog") return send(200, CATALOG);
    if (path.startsWith("/files/")) {
      assert.equal(req.headers.authorization, undefined, "the key must not be sent to file links");
      return send(200, path.endsWith("mp4") ? MP4 : path.endsWith("mp3") ? MP3 : path.endsWith("srt") ? "1\nHello" : JPG, "application/octet-stream");
    }
    if (path === "/put") return send(200, "");
    if (!authorized) return send(401, { code: "INVALID_API_KEY", message: "Invalid API key" });
    if (path === "/v1/account/balance") return send(200, { available: 4.5, held: 0, total: 4.5 });
    if (path === "/v1/media/uploads") return send(201, { upload_url: `${base}/put`, upload_headers: {}, media_url: "https://media.example/ref.jpg" });
    const body = raw.length ? JSON.parse(raw) : undefined;
    if (req.method === "POST") posts.push({ path, body });
    return handler({ path, body, send, res });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server.close());
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "argolink-"));
  home = join(dir, "home");
  posts = [];
  handler = ({ send }) => send(200, { data: [{ url: `${base}/files/a.jpg` }] });
});

const start = (args, env = {}) =>
  spawn(process.execPath, [CLI, ...args], {
    cwd: dir,
    env: { ...process.env, HOME: dir, USERPROFILE: dir, ARGOLINK_HOME: home, ARGOLINK_BASE_URL: base, ARGOLINK_API_KEY: KEY, ARGOLINK_POLL_MS: "50", ARGOLINK_NO_BROWSER: "1", ...env },
  });
function run(args, env, stdin) {
  return new Promise((resolve) => {
    const child = start(args, env);
    let out = "", err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.stdin.end(stdin);
    child.on("close", (code) => resolve({ code, out, err }));
  });
}

test("image: saves the file, reports its cost and real extension", async () => {
  const result = await run(["image", "Červená loď", "--ratio", "16:9", "--resolution", "2k", "-m", "gpt-image-2.6-sunburst", "-o", "boat.png", "--json"]);
  const data = JSON.parse(result.out);
  assert.equal(result.code, 0);
  assert.deepEqual(posts[0].body, { model: "gpt-image-2.6-sunburst", prompt: "Červená loď", n: 1, response_format: "url", size: "2048x1152" });
  assert.match(data.files[0], /boat\.jpg$/);
  assert.deepEqual(readFileSync(data.files[0]), JPG);
  assert.equal(data.cost_usd, 0.015);
});

test("image: default folder, several pictures, never overwrites", async () => {
  handler = ({ send }) => send(200, { data: [{ url: `${base}/files/a.jpg` }, { url: `${base}/files/b.jpg` }] });
  await run(["image", "Červená loď", "-n", "2"]);
  await run(["image", "Červená loď", "-n", "2"]);
  assert.deepEqual(readdirSync(join(dir, "argolink-output")).sort(), ["cervena-lod-1-v2.jpg", "cervena-lod-1.jpg", "cervena-lod-2-v2.jpg", "cervena-lod-2.jpg"]);
});

test("image: a local reference becomes an edit", async () => {
  writeFileSync(join(dir, "in.jpg"), JPG);
  const { code } = await run(["image", "make it blue", "--image", "in.jpg"]);
  assert.equal(code, 0);
  assert.equal(posts[0].path, "/v1/images/edits");
  assert.equal(posts[0].body.model, "nano-banana-3");
  assert.equal(posts[0].body.images[0].image_url, `data:image/jpeg;base64,${JPG.toString("base64")}`);
});

test("video: uploads the first frame, polls and downloads", async () => {
  writeFileSync(join(dir, "in.jpg"), JPG);
  let polls = 0;
  handler = ({ path, send }) => {
    if (path === "/v1/videos") return send(200, { request_id: "r1" });
    return ++polls < 3 ? send(200, { status: "pending", progress: polls }) : send(200, { status: "done", video: { url: `${base}/files/v.mp4` }, usage: { billed_seconds: 5 } });
  };
  const { code, out } = await run(["video", "drift", "--start", "in.jpg", "--json"]);
  assert.equal(code, 0);
  assert.deepEqual(posts[0].body, {
    model: "gemini-omni-1.2-flash", prompt: "drift", resolution: "1080p", duration: 5, aspect_ratio: "adaptive",
    start_image: { url: "https://media.example/ref.jpg" },
  });
  assert.equal(JSON.parse(out).cost_usd, 0.1075);
  assert.match(JSON.parse(out).files[0], /drift\.mp4$/);
});

test("video: a failed video is reported as not charged", async () => {
  handler = ({ path, send }) => (path === "/v1/videos" ? send(200, { request_id: "r1" }) : send(200, { status: "failed", error: { message: "blocked" } }));
  const { code, err } = await run(["video", "x"]);
  assert.equal(code, 1);
  assert.match(err, /blocked \(nothing was charged\)/);
});

test("audio: both models, subtitles and voice samples", async () => {
  writeFileSync(join(dir, "voice.mp3"), MP3);
  handler = ({ path, send }) =>
    path.includes("tts")
      ? send(200, { url: `${base}/files/a.mp3`, original_duration: 2.5 })
      : send(200, { content: { audios: [{ url: `${base}/files/a.mp3` }], subtitles: [{ url: `${base}/files/a.srt` }] }, usage: { duration_ms: 1320 } });
  const first = await run(["audio", "In the voice of @Audio 1, say: hi", "--voice", "voice.mp3", "--subtitles", "-o", "hi.mp3", "--json"]);
  assert.equal(first.code, 0);
  assert.match(posts[0].body.content[0].text, /@音频1/);
  assert.equal(JSON.parse(first.out).cost_usd, 0.004);
  assert.ok(existsSync(join(dir, "hi.mp3")) && existsSync(join(dir, "hi.srt")));
  const second = await run(["audio", "hi", "--voice", "voice.mp3", "--speed=-20", "-m", "seed-audio-1.0", "--json"]);
  assert.equal(second.code, 0);
  assert.deepEqual(posts[1].body.references, [{ audio_data: MP3.toString("base64") }]);
  assert.equal(posts[1].body.audio_config.speech_rate, -20);
});

test("a killed shell does not lose the result or pay twice", async () => {
  handler = async ({ send }) => {
    await sleep(1500);
    send(200, { data: [{ url: `${base}/files/a.jpg` }] });
  };
  const child = start(["image", "slow"]);
  while (!posts.length) await sleep(20);
  child.kill("SIGKILL");
  const { code, out } = await run(["wait", "--json"]);
  assert.equal(code, 0);
  assert.equal(JSON.parse(out).files.length, 1);
  assert.equal(posts.length, 1);
});

test("a slow job answers 'still working' and can be picked up later", async () => {
  handler = async ({ send }) => {
    await sleep(1500);
    send(200, { data: [{ url: `${base}/files/a.jpg` }] });
  };
  const first = await run(["image", "slow", "--wait", "1"]);
  assert.equal(first.code, 5);
  const id = first.out.match(/argolink wait (\S+)/)[1];
  assert.equal((await run(["wait", id])).code, 0);
  assert.equal(posts.length, 1);
});

test("a killed worker: unfinished payment is uncertain, a running video continues", async () => {
  handler = () => {};
  const image = start(["image", "lost"]);
  const closed = new Promise((resolve) => image.on("close", resolve));
  while (!posts.length) await sleep(20);
  const jobs = () => readdirSync(join(home, "jobs")).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(home, "jobs", f))));
  process.kill(jobs()[0].pid, "SIGKILL");
  assert.equal(await closed, 6);

  let done = false;
  handler = ({ path, send }) => (path === "/v1/videos" ? send(200, { request_id: "r1" }) : send(200, done ? { status: "done", video: { url: `${base}/files/v.mp4` } } : { status: "pending" }));
  const started = JSON.parse((await run(["video", "x", "--wait", "1", "--json"])).out);
  process.kill(jobs().find((job) => job.id === started.job).pid, "SIGKILL");
  done = true;
  assert.equal((await run(["wait", started.job])).code, 0);
  assert.equal(posts.length, 2);
});

test("after a restart, a running video is picked up even if its process number was reused", async () => {
  // The worker's old process number now belongs to another program (this test runner).
  mkdirSync(join(home, "jobs"), { recursive: true });
  const job = {
    id: "video-0a1b2c3d", status: "running", created: new Date().toISOString(), pid: process.pid, remote_id: "r1",
    request: { kind: "video", model: "gemini-omni-1.2-flash", endpoint: "/v1/videos", body: { duration: 5 } },
    folder: dir, name: "after-restart", files: [],
  };
  writeFileSync(join(home, "jobs", `${job.id}.json`), JSON.stringify({ ...job, worker: 1 }));
  // Its heartbeat stopped an hour ago.
  const old = new Date(Date.now() - 3600_000);
  writeFileSync(join(home, "jobs", `${job.id}.worker-1`), "");
  utimesSync(join(home, "jobs", `${job.id}.worker-1`), old, old);
  handler = ({ send }) => send(200, { status: "done", video: { url: `${base}/files/v.mp4` } });
  const { code, out } = await run(["wait", job.id, "--wait", "30", "--json"]);
  assert.equal(code, 0, out);
  assert.match(JSON.parse(out).files[0], /after-restart\.mp4$/);
  assert.equal(posts.length, 0);
});

test("a live worker with a fresh heartbeat is left alone", async () => {
  handler = ({ path, send }) => (path === "/v1/videos" ? send(200, { request_id: "r1" }) : send(200, { status: "pending" }));
  const started = JSON.parse((await run(["video", "x", "--wait", "1", "--json"])).out);
  const file = join(home, "jobs", `${started.job}.json`);
  const pid = JSON.parse(readFileSync(file)).pid;
  // Waiting longer than the stale limit must not start a second worker.
  assert.equal((await run(["wait", started.job, "--wait", "12"])).code, 5);
  assert.equal(JSON.parse(readFileSync(file)).pid, pid);
  process.kill(pid, "SIGKILL");
});

test("workers started at the same moment: one does the job, the others leave it", async () => {
  // As when two `argolink wait` commands both find the worker dead and each start a new one.
  handler = async ({ send }) => {
    await sleep(300);
    send(200, { data: [{ url: `${base}/files/a.jpg` }] });
  };
  mkdirSync(join(home, "jobs"), { recursive: true });
  const id = "image-0a1b2c3d";
  const job = {
    id, status: "starting", created: new Date().toISOString(), files: [], folder: join(dir, "out"), name: "race",
    request: { kind: "image", model: "nano-banana-3", endpoint: "/v1/images/generations", body: { model: "nano-banana-3", prompt: "x", n: 1 }, estimate: 0.02 },
  };
  mkdirSync(job.folder);
  writeFileSync(join(home, "jobs", `${id}.json`), JSON.stringify(job));
  const workers = Array.from({ length: 6 }, () => new Promise((resolve) => start(["__work", id]).on("close", resolve)));
  await Promise.all(workers);
  const { code, out } = await run(["wait", id, "--json"]);
  assert.equal(code, 0, out);
  assert.equal(posts.length, 1);
  assert.deepEqual(readdirSync(job.folder), ["race.jpg"]);
  assert.deepEqual(readdirSync(join(home, "jobs")).filter((name) => name.includes(".worker-")), []);
});

test("a worker that froze, as in sleep, leaves the job to the one that replaced it", { skip: process.platform === "win32" && "no SIGSTOP" }, async () => {
  let done = false;
  handler = ({ path, send }) => (path === "/v1/videos" ? send(200, { request_id: "r1" }) : send(200, done ? { status: "done", video: { url: `${base}/files/v.mp4` } } : { status: "pending" }));
  const started = JSON.parse((await run(["video", "frozen", "--wait", "1", "--json"])).out);
  const file = join(home, "jobs", `${started.job}.json`);
  const frozen = JSON.parse(readFileSync(file)).pid;
  process.kill(frozen, "SIGSTOP");
  const waiting = run(["wait", started.job, "--wait", "60", "--json"]);
  // Its heartbeat stops, so `wait` starts another worker.
  while (JSON.parse(readFileSync(file)).pid === frozen) await sleep(200);
  process.kill(frozen, "SIGCONT");
  await sleep(3000);
  done = true;
  const { code, out } = await waiting;
  assert.equal(code, 0, out);
  assert.throws(() => process.kill(frozen, 0), "the frozen worker has stopped");
  assert.deepEqual(readdirSync(join(dir, "argolink-output")), ["frozen.mp4"]);
});

test("a picture that comes as data instead of a link is saved", async () => {
  handler = ({ send }) => send(200, { data: [{ b64_json: JPG.toString("base64") }] });
  const { code, out } = await run(["image", "x", "-o", "pic.png", "--json"]);
  assert.equal(code, 0, out);
  const data = JSON.parse(out);
  assert.match(data.files[0], /pic\.jpg$/);
  assert.deepEqual(readFileSync(data.files[0]), JPG);
  assert.equal(data.links, undefined);
});

test("a result that could not be saved is saved later by wait, without paying again", { skip: process.platform === "win32" && "folder permissions" }, async () => {
  const out = join(dir, "out");
  mkdirSync(out);
  // The folder stops taking files after the job was paid for.
  handler = ({ send }) => {
    chmodSync(out, 0o500);
    send(200, { data: [{ url: `${base}/files/a.jpg` }] });
  };
  const first = await run(["image", "x", "-o", "out/"]);
  chmodSync(out, 0o700);
  assert.equal(first.code, 1, first.err);
  assert.match(first.err, /made and paid for, but could not be saved/);
  const id = first.err.match(/argolink wait (\S+)/)[1];
  const second = await run(["wait", id, "--json"]);
  assert.equal(second.code, 0, second.out);
  assert.equal(JSON.parse(second.out).files.length, 1);
  assert.equal(readdirSync(out).filter((name) => !name.startsWith(".")).length, 1);
  assert.equal(posts.length, 1);
});

test("a worker that stopped while moving a file into place does not save it twice", async () => {
  mkdirSync(join(home, "jobs"), { recursive: true });
  const placed = join(dir, "moved.jpg");
  writeFileSync(placed, JPG);
  const id = "image-0a1b2c3e";
  writeFileSync(join(home, "jobs", `${id}.json`), JSON.stringify({
    id, status: "downloading", created: new Date().toISOString(), folder: dir, name: "moved", files: [], placing: placed,
    urls: [`${base}/files/a.jpg`], request: { kind: "image", model: "nano-banana-3", endpoint: "/v1/images/generations", body: {} },
  }));
  const { code, out } = await run(["wait", id, "--json"]);
  assert.equal(code, 0, out);
  assert.deepEqual(JSON.parse(out).files, [placed]);
  assert.ok(!existsSync(join(dir, "moved-v2.jpg")));
});

test("logout says when ARGOLINK_API_KEY is still in use", async () => {
  const { code, out } = await run(["logout"]);
  assert.equal(code, 0);
  assert.match(out, /ARGOLINK_API_KEY is still set/);
  assert.doesNotMatch((await run(["logout"], { ARGOLINK_API_KEY: "" })).out, /still set/);
});

test("paid requests are not repeated after a lost connection or gateway error", async () => {
  handler = ({ res }) => res.destroy();
  assert.equal((await run(["image", "x"])).code, 6);
  handler = ({ send }) => send(524, "<html>timeout</html>", "text/html");
  assert.equal((await run(["image", "x"])).code, 6);
  assert.equal(posts.length, 2);
});

test("errors map to exit codes", async () => {
  const cases = [
    [403, { code: "INSUFFICIENT_BALANCE", message: "no" }, 4],
    [429, { code: "API_KEY_QUOTA_EXHAUSTED", message: "no" }, 4],
    [403, { code: "API_KEY_READ_ONLY", message: "no" }, 3],
    [400, { error: { message: "bad prompt" } }, 2],
    [200, { error: { code: "INSUFFICIENT_BALANCE", message: "no" } }, 4],
    // A server error, or a failure reported after a 200, may come after the job was charged.
    [503, { error: { message: "busy" } }, 6],
    [502, { code: "UPSTREAM", message: "bad gateway" }, 6],
    [200, { error: { message: "failed late" } }, 6],
  ];
  for (const [status, body, expected] of cases) {
    handler = ({ send }) => send(status, body);
    assert.equal((await run(["image", "x"])).code, expected, JSON.stringify(body));
  }
  assert.equal(posts.length, cases.length);
  handler = ({ send }) => send(200, { error: { message: "failed late" } });
  const { err } = await run(["image", "x"]);
  assert.match(err, /failed late\. It may have finished and been charged/);
  assert.doesNotMatch(err, /nothing was charged/);
});

test("an unknown price needs --yes, for every kind", async () => {
  const cases = [
    // Billed by tokens, so the price cannot be worked out. --format picks such a model by itself.
    [["image", "x", "--model", "gpt-image-2.6-sunburst-token"], 4],
    [["image", "x", "--format", "svg"], 4],
    // Extra fields may change the price.
    [["image", "x", "--param", "seed=1"], 4],
    [["audio", "hi", "--param", "seed=1"], 4],
    // Fields the command builds itself cannot be sent around the price check.
    [["video", "x", "--param", 'reference_videos=[{"url":"https://a.b/c.mp4"}]'], 2],
    [["audio", "hi", "--param", 'content=[{"type":"text","text":"a much longer text"}]'], 2],
    [["image", "x", "--param", "aspect_ratio=16:9"], 2],
  ];
  for (const [args, expected] of cases) assert.equal((await run(args)).code, expected, args.join(" "));
  assert.equal(posts.length, 0);
  const priced = await run(["image", "x", "--param", "seed=1", "--dry-run", "--json"]);
  assert.equal(JSON.parse(priced.out).estimate_usd, null);
  assert.equal((await run(["image", "x", "--param", "seed=1", "--yes"])).code, 0);
  assert.equal(posts[0].body.seed, 1);
  assert.equal((await run(["image", "x", "--format", "svg", "--yes"])).code, 0);
  assert.equal(posts[1].body.model, "gpt-image-2.6-sunburst-token");
});

test("wrong options and expensive jobs never reach the API", async () => {
  writeFileSync(join(dir, "note.jpg"), "just text");
  // Same container as MP4, but an iPhone photo and an audio file.
  writeFileSync(join(dir, "photo.heic"), Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypheic0000mif1heic")]));
  writeFileSync(join(dir, "voice.m4a"), Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypM4A 0000M4A isom")]));
  const cases = [
    [["image", "x", "-n", "1.5"], 2],
    [["image", "x", "--image", "photo.heic"], 2],
    [["video", "x", "--video", "voice.m4a"], 2],
    [["image"], 2],
    [["image", "x", "--ratio", "16:10"], 2],
    [["image", "x", "--model", "seedance-2.5"], 2],
    [["image", "x", "--param", "n=4"], 2],
    [["image", "x", "--image", "missing.jpg"], 2],
    [["image", "x", "--image", "note.jpg"], 2],
    [["image", "x", "--nonsense"], 2],
    [["video", "x", "--duration", "99"], 2],
    [["video", "x", "--duration", "4.5"], 2],
    [["video", "x", "--extend", "https://a.b/c.mp4"], 2],
    [["video", "x", "--end", "https://a.b/c.png"], 2],
    [["video", "x", "--model", "seedance-2.5", "--duration", "10"], 4],
    [["video", "x", "--edit", "https://a.b/c.mp4"], 4],
    [["video", "x", "--dry-run"], 0],
  ];
  for (const [args, expected] of cases) assert.equal((await run(args)).code, expected, args.join(" "));
  const error = await run(["image", "x", "--ratio", "16:10", "--json"]);
  assert.equal(JSON.parse(error.out).exit, 2);
  assert.equal(posts.length, 0);
});

test("default models can be changed and reset", async () => {
  const dry = async (...args) => JSON.parse((await run([...args, "--dry-run", "--json"])).out);
  assert.equal((await run(["default", "Seedance", "2.5"])).code, 0);
  assert.equal((await run(["default", "gpt-image-2"])).code, 0);
  const video = await dry("video", "x");
  assert.equal(video.model, "seedance-2.5");
  assert.equal(video.request.resolution, "720p");
  assert.equal((await dry("image", "x")).model, "gpt-image-2");
  assert.equal((await dry("audio", "x")).model, "seed-audio-1.5");
  assert.equal((await dry("video", "x", "--model", "wan-3")).model, "wan-3");
  assert.equal((await dry("image", "x", "--format", "svg")).model, "gpt-image-2.6-sunburst-token");
  assert.equal((await run(["default", "nonsense"])).code, 2);
  await run(["default", "reset"]);
  assert.equal((await dry("image", "x")).model, "nano-banana-3");
  assert.equal((await dry("video", "x")).request.resolution, "1080p");
});

test("every model in the catalog builds a request", async () => {
  const { models } = JSON.parse(CATALOG);
  await run(["models"]);
  for (const { id, category } of models.filter((m) => m.category !== "chat")) {
    const { code, out, err } = await run([category, "x", "--model", id, "--dry-run", "--json"]);
    assert.equal(code, 0, `${id}: ${err}`);
    if (category === "video") assert.ok(JSON.parse(out).estimate_usd > 0, id);
  }
});

test("login page: checks the request, saves the key privately and never shows it", async () => {
  const env = { ARGOLINK_API_KEY: "" };
  assert.equal((await run(["image", "x"], env)).code, 3);
  // Left over from a restart: its process number now belongs to another program.
  mkdirSync(home, { recursive: true });
  const stale = "http://127.0.0.1:9/left-over";
  writeFileSync(join(home, "login.json"), JSON.stringify({ url: stale, pid: process.pid, opened: Date.now() - 3600_000 }));
  const child = start(["login"], env);
  let text = "";
  child.stdout.on("data", (d) => (text += d));
  child.stderr.on("data", (d) => (text += d));
  const closed = new Promise((resolve) => child.on("close", resolve));
  while (!/http:\/\/\S+/.test(text)) await sleep(20);
  const url = text.match(/http:\/\/\S+/)[0];
  assert.notEqual(url, stale);
  const origin = new URL(url).origin;
  const post = (key, from = origin) => fetch(url, { method: "POST", headers: { origin: from }, body: JSON.stringify({ key }) });
  const page = await fetch(url);
  const html = await page.text();
  assert.match(html, /Connect ArgoLink/);
  assert.ok(!html.includes("{{"), "every placeholder is filled in");
  assert.match(page.headers.get("content-security-policy"), /default-src 'none'.*font-src 'self'/);
  const fonts = [...html.matchAll(/url\("([^"]+)"\)/g)].map((match) => match[1]);
  assert.equal(fonts.length, 2);
  for (const font of fonts) assert.equal(Buffer.from(await (await fetch(origin + font)).arrayBuffer()).toString("latin1", 0, 4), "wOF2");
  assert.equal((await fetch(origin)).status, 404);
  assert.equal((await post(KEY, "https://evil.example")).status, 403);
  const refused = await post("wrong-key-123");
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /Invalid API key\. Copy the whole key/);
  assert.equal((await post(KEY)).status, 200);
  assert.equal(await closed, 0);
  assert.match(text, /Connected\. Balance: \$4\.50/);
  assert.ok(!text.includes(KEY));
  if (process.platform !== "win32") assert.equal(statSync(join(home, "credentials.json")).mode & 0o777, 0o600);
  assert.equal((await run(["image", "x"], env)).code, 0);
  for (const file of readdirSync(join(home, "jobs"))) assert.ok(!readFileSync(join(home, "jobs", file), "utf8").includes(KEY));
  assert.equal((await run(["logout"], env)).code, 0);
  assert.equal((await run(["balance"], env)).code, 3);
});

test("login from standard input, and setup installs the skill", async () => {
  const env = { ARGOLINK_API_KEY: "" };
  assert.equal((await run(["login", "--stdin"], env, "bad-key-123")).code, 3);
  assert.equal((await run(["login", "--stdin"], env, `${KEY}\n`)).code, 0);
  assert.equal((await run(["setup"], env)).code, 0);
  assert.ok(existsSync(join(dir, ".agents/skills/argolink/SKILL.md")));
  assert.ok(!existsSync(join(dir, ".claude")));
});

test("the key cannot be sent to another server", async () => {
  const { code } = await run(["balance"], { ARGOLINK_BASE_URL: "https://evil.example" });
  assert.equal(code, 2);
});
