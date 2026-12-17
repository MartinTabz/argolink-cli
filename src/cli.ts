#!/usr/bin/env node
import { cpSync, existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs, type ParseArgsConfig } from "node:util";
import { getBalance, verifyKey } from "./api.js";
import { build, currentDefaults, DEFAULTS, resetDefaults, setDefault } from "./build.js";
import { findModel, loadModels, priceText, type Kind } from "./catalog.js";
import { CliError, deleteKey, EXIT, findKey, KEYS_URL, requireKey, saveKey, WALLET_URL } from "./config.js";
import { follow, getJob, isFinished, listJobs, retrySave, startJob, work, type Job } from "./jobs.js";
import { login, serveLogin } from "./login.js";

const HELP = `argolink - make images, videos and audio with ArgoLink (unofficial)

Start here
  argolink setup                     Connect your account and teach your AI assistant

Make something
  argolink image "a lighthouse at dawn"
  argolink image "make the sky pink" --image photo.jpg
  argolink video "waves roll in slowly" --start photo.jpg
  argolink audio "A calm voice says: Welcome back."

Other commands
  argolink wait [job]                Get a result that was still being made
  argolink jobs                      Recent results
  argolink models [name]             Models, options and prices
  argolink default [name]            Show or change the model used when none is named
  argolink balance                   Money left
  argolink login | logout            Change or remove the API key

Add --help to image, video or audio to see every option.
Files are saved in ./argolink-output unless you use -o.`;

const COMMON = `  -o, --output <path>      File or folder to save to (default: ./argolink-output)
  -m, --model <name>       Use another model this time (see: argolink models)
      --yes                Allow a job that costs more than $1 or has an unknown price
      --dry-run            Check the options and show the price without paying
      --no-wait            Start it and return at once
      --wait <seconds>     How long to wait (default: 90, or until done in a terminal)
      --prompt-file <path> Read the prompt from a file, or - for standard input
      --param <key=value>  Send any other API field (the price is then unknown: add --yes)
      --json               Print the result as JSON`;

const USAGE: Record<Kind, string> = {
  image: `argolink image "what to make" [options]

  -i, --image <file|link>  Picture to edit or follow (repeat for more)
      --ratio <w:h>        Shape, such as 16:9 or 9:16
      --resolution <size>  1k, 2k or 4k
      --quality <level>    low, medium or high (GPT Image and Grok models)
  -n, --count <number>     How many pictures
      --format <type>      png, jpeg, webp, gif (animated) or svg
${COMMON}
`,
  video: `argolink video "what happens" [options]

      --start <file|link>  First frame
      --end <file|link>    Last frame (with --start)
  -i, --image <file|link>  Picture of a person, product or style to follow (repeat for more)
      --video <file|link>  Video to follow (repeat for more)
      --audio <file|link>  Sound to follow (repeat for more)
      --edit <file|link>   Video to change
      --extend <file|link> Video to continue
      --duration <seconds> Length (default: 5)
      --ratio <w:h>        Shape, such as 16:9 or 9:16
      --resolution <size>  480p, 720p, 1080p or 4k
      --silent             No sound
${COMMON}
`,
  audio: `argolink audio "A calm voice says: Hello." [options]

Speech, sound effects and music. Describe the voice, then what it says.

      --voice <file|link>  Voice sample to copy (repeat for more). Use @Audio 1 in the prompt
      --subtitles          Also save an .srt file
      --speed <number>     -50 (slow) to 100 (fast). Write negative numbers as --speed=-20
      --pitch <number>     -12 (low) to 12 (high)
      --format <type>      mp3, wav, ogg_opus or pcm
${COMMON}
`,
};

const text = { type: "string" } as const;
const many = { type: "string", multiple: true } as const;
const flag = { type: "boolean" } as const;
const SHARED = {
  json: flag,
  help: { type: "boolean", short: "h" },
} satisfies ParseArgsConfig["options"];
const WAIT = { wait: text, "no-wait": flag } satisfies ParseArgsConfig["options"];
const CREATE = {
  ...SHARED,
  ...WAIT,
  output: { type: "string", short: "o" },
  model: { type: "string", short: "m" },
  "prompt-file": text,
  param: many,
  yes: flag,
  "dry-run": flag,
} satisfies ParseArgsConfig["options"];
const PICTURES = { image: { type: "string", multiple: true, short: "i" }, ratio: text, resolution: text } satisfies ParseArgsConfig["options"];
const OPTIONS: Record<string, NonNullable<ParseArgsConfig["options"]>> = {
  image: { ...CREATE, ...PICTURES, quality: text, count: { type: "string", short: "n" }, format: text },
  video: { ...CREATE, ...PICTURES, start: text, end: text, video: many, audio: many, edit: text, extend: text, duration: text, silent: flag },
  audio: { ...CREATE, voice: many, subtitles: flag, speed: text, pitch: text, format: text },
  models: { ...SHARED, image: flag, video: flag, audio: flag },
  wait: { ...SHARED, ...WAIT },
  login: { ...SHARED, stdin: flag },
};

const json = process.argv.includes("--json");
const note = (message: string) => void process.stderr.write(`${message}\n`);
const print = (data: unknown, message: string) => void process.stdout.write(`${json ? JSON.stringify(data, null, 2) : message}\n`);
const usd = (amount: number) => `$${amount < 0.1 ? Number(amount.toFixed(4)) : amount.toFixed(2)}`;
const exact = (amount?: number) => (amount === undefined ? null : Number(amount.toFixed(6)));

type Values = Record<string, any>;

function number(values: Values, name: string, min: number, max: number, whole = false): number | undefined {
  if (values[name] === undefined) return undefined;
  const value = Number(values[name]);
  if (!Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value))) {
    throw new CliError(`--${name} must be a ${whole ? "whole " : ""}number from ${min} to ${max}.`, EXIT.input);
  }
  return value;
}

/** AI assistants often stop a command after two minutes, so without a terminal it returns before that. */
function patience(values: Values): number {
  if (values["no-wait"]) return 0;
  return number(values, "wait", 0, 86_400) ?? (process.stdout.isTTY ? 86_400 : 90);
}

/** These change the price, so they must go through the options that check it. */
const PRICED: Record<string, string> = { model: "model", prompt: "prompt-file", n: "count", size: "ratio", duration: "duration", resolution: "resolution", quality: "quality" };

function readParams(list: string[] = []): Record<string, unknown> {
  return Object.fromEntries(
    list.map((item) => {
      const at = item.indexOf("=");
      if (at < 1) throw new CliError(`--param needs key=value, not "${item}".`, EXIT.input);
      const option = PRICED[item.slice(0, at)];
      if (option) throw new CliError(`Use --${option} instead of --param ${item}`, EXIT.input);
      const value = item.slice(at + 1);
      try {
        return [item.slice(0, at), JSON.parse(value)];
      } catch {
        return [item.slice(0, at), value];
      }
    }),
  );
}

const readInput = (path: string) => {
  try {
    return readFileSync(path === "-" ? 0 : path, "utf8").trim();
  } catch {
    throw new CliError(`Cannot read ${path}`, EXIT.input);
  }
};

async function create(kind: Kind, values: Values, words: string[]): Promise<number> {
  const prompt = values["prompt-file"] ? readInput(values["prompt-file"]) : words.join(" ");
  const request = build(
    {
      kind,
      prompt,
      model: values.model,
      ratio: values.ratio,
      resolution: values.resolution,
      quality: values.quality,
      format: values.format,
      count: number(values, "count", 1, 100, true),
      duration: number(values, "duration", 1, 600),
      start: values.start,
      end: values.end,
      edit: values.edit,
      extend: values.extend,
      images: values.image ?? [],
      videos: values.video ?? [],
      audios: values.audio ?? values.voice ?? [],
      silent: values.silent,
      subtitles: values.subtitles,
      speed: number(values, "speed", -50, 100),
      pitch: number(values, "pitch", -12, 12),
      params: readParams(values.param),
    },
    await loadModels(),
  );
  const price = request.estimate === undefined ? "unknown" : `${kind === "audio" ? "about" : "up to about"} ${usd(request.estimate)}`;
  if (values["dry-run"]) {
    print({ ok: true, dry_run: true, model: request.model, estimate_usd: exact(request.estimate), request: request.body }, `Model: ${request.model}\nPrice: ${price}\nNothing was sent.`);
    return 0;
  }
  requireKey();
  if (!values.yes && (request.estimate === undefined || request.estimate > 1)) {
    throw new CliError(`The price is ${price}. Nothing was sent.`, EXIT.money, "Ask the user if that is OK, then run the same command with --yes");
  }
  const job = startJob(request, prompt, values.output);
  note(`Making ${kind === "audio" ? "audio" : `${kind === "image" ? "an" : "a"} ${kind}`} with ${request.model} (price: ${price})…`);
  return report(await follow(job.id, patience(values), progress));
}

const progress = (job: Job) => {
  if (process.stderr.isTTY && job.progress) note(`${job.progress}%`);
};

function report(job: Job): number {
  const data = {
    ok: job.status === "done",
    job: job.id,
    status: isFinished(job) ? job.status : "running",
    model: job.request.model,
    files: job.files,
    cost_usd: exact(job.cost),
    // A picture that came as data instead of a link has no link worth printing.
    ...(job.urls?.some((url) => !url.startsWith("data:")) ? { links: job.urls.filter((url) => !url.startsWith("data:")) } : {}),
    ...(job.error ? { error: job.error.message, next: job.error.next } : {}),
  };
  if (job.status === "done") {
    print(data, job.files.map((file) => `Saved: ${file}`).join("\n") + (job.cost === undefined ? "" : `\nCost: ${usd(job.cost)}`));
    return 0;
  }
  if (job.error) {
    if (json) print(data, "");
    else note(`Error: ${job.error.message}${job.error.next ? `\n${job.error.next}` : ""}`);
    return job.error.exit;
  }
  const next = `argolink wait ${job.id}`;
  print({ ...data, next: `Run: ${next}` }, `Still working, nothing is wrong. Do not start it again.\nRun: ${next}`);
  return EXIT.running;
}

async function showModels(values: Values, words: string[]): Promise<number> {
  const models = await loadModels();
  if (words.length) {
    const model = findModel(models, words.join("-"));
    const lines = [
      `${model.display_name} (${model.id}): makes ${model.category}`,
      model.summary?.en ?? "",
      `Price: ${priceText(model)}`,
      model.note?.en ? `Details: ${model.note.en}` : "",
      ...(model.image
        ? [
            `Shapes: ${(model.image.aspect_ratios ?? model.image.sizes?.map((size) => size.aspect_ratio) ?? []).join(", ")}`,
            `Resolutions: ${model.image.resolutions.join(", ")}`,
            `Up to ${model.image.max_outputs} pictures at once, from up to ${model.image.max_references} reference pictures`,
          ]
        : []),
      ...(model.video?.modes ?? []).map((mode) => `${MODES[mode.mode] ?? mode.mode}: ${mode.min_duration ? `${mode.min_duration}-${mode.max_duration} seconds` : "same length as the video"}`),
    ];
    print(model, lines.filter(Boolean).join("\n"));
    return 0;
  }
  const kinds = (["image", "video", "audio"] as const).filter((kind) => values[kind]);
  const shown = models.filter((model) => !kinds.length || kinds.includes(model.category as Kind));
  const defaults = Object.values(currentDefaults());
  const rows = shown.map((model) => `${model.category}  ${model.id.padEnd(30)} ${priceText(model)}${defaults.includes(model.id) ? "  (default)" : ""}`);
  print(shown.map((model) => ({ id: model.id, kind: model.category, price: priceText(model), summary: model.summary?.en })), rows.join("\n"));
  return 0;
}

async function defaults(words: string[]): Promise<number> {
  if (words.join() === "reset") {
    resetDefaults();
  } else if (words.length) {
    const model = findModel(await loadModels(), words.join("-"));
    setDefault(model.category as Kind, model.id);
  }
  const now = currentDefaults();
  const rows = Object.entries(now).map(([kind, id]) => `${kind}  ${id}`);
  print({ ok: true, defaults: now }, `Default models\n${rows.join("\n")}\nChange one: argolink default <model>   Undo all changes: argolink default reset`);
  return 0;
}

const MODES: Record<string, string> = {
  text: "From text",
  start_image: "From a first frame (--start)",
  first_last_frames: "From a first and last frame (--start --end)",
  multimodal_reference: "With references (--image, --video, --audio)",
  video_edit: "Change a video (--edit)",
  video_extend: "Continue a video (--extend)",
};

async function connect(values: Values): Promise<number> {
  if (values.stdin) {
    const key = readInput("-");
    if (!key) throw new CliError("No key on standard input.", EXIT.input);
    await verifyKey(key, DEFAULTS.video);
    saveKey(key);
  } else if (!(await login(process.stdout.isTTY ? 900 : 90, note))) {
    print({ ok: false, status: "waiting" }, "Still waiting for the key. The page stays open.\nWhen the user has pasted it, run: argolink balance");
    return EXIT.running;
  }
  if (process.env.ARGOLINK_API_KEY) note("Note: ARGOLINK_API_KEY is set on this computer and is used instead of the saved key.");
  return balance("Connected. ");
}

async function balance(prefix = ""): Promise<number> {
  const { available, held } = await getBalance();
  const low = available < 0.1 ? `\nAdd money at ${WALLET_URL}` : "";
  print({ ok: true, available_usd: available, held_usd: held }, `${prefix}Balance: ${usd(available)}${held ? ` (${usd(held)} reserved for running videos)` : ""}${low}`);
  return 0;
}

/** ~/.agents/skills is shared by Codex, Cursor and others. Claude Code has its own folder. */
async function setup(): Promise<number> {
  const source = fileURLToPath(new URL("../skills/argolink", import.meta.url));
  const targets = [join(homedir(), ".agents", "skills", "argolink")];
  if (existsSync(join(homedir(), ".claude"))) targets.push(join(homedir(), ".claude", "skills", "argolink"));
  for (const target of targets) {
    cpSync(source, target, { recursive: true });
    note(`Skill installed: ${target}`);
  }
  const connected = findKey() ? await balance("Connected. ") : await connect({});
  if (connected === 0) note('Ready. Ask your AI assistant: "Make a picture of a lighthouse at dawn."\nIf it does not know how, start a new chat first.');
  return connected;
}

async function main(argv: string[]): Promise<number> {
  const [command = "help", ...rest] = argv;
  if (command === "__work") return work(rest[0]!).then(() => 0);
  if (command === "__login") return serveLogin(), new Promise<number>(() => {});
  if (command === "--version" || command === "-v" || command === "version") {
    print(...((v: string) => [{ version: v }, v] as const)(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version));
    return 0;
  }
  if (command === "--help" || command === "-h" || command === "help") return print({ help: HELP }, HELP), 0;

  let parsed;
  try {
    parsed = parseArgs({ args: rest, options: OPTIONS[command] ?? SHARED, allowPositionals: true });
  } catch (error) {
    throw new CliError((error as Error).message, EXIT.input, `See: argolink ${command} --help`);
  }
  const values = parsed.values as Values;
  const words = parsed.positionals;
  if (values.help) {
    const help = USAGE[command as Kind] ?? HELP;
    return print({ help }, help), 0;
  }
  switch (command) {
    case "image":
    case "video":
    case "audio":
      return create(command, values, words);
    case "wait":
      if (words.length > 1) throw new CliError("Wait for one job at a time.", EXIT.input);
      return report(await follow(retrySave(getJob(words[0])).id, patience(values), progress));
    case "jobs": {
      const jobs = listJobs().slice(0, 20);
      const rows = jobs.map((job) => `${job.id}  ${(isFinished(job) ? job.status : "running").padEnd(9)}  ${job.request.model}  ${job.files.join(", ") || job.error?.message || ""}`);
      print(jobs.map(({ id, status, created, request, files, cost, error }) => ({ job: id, status, created, model: request.model, files, cost_usd: exact(cost), error: error?.message })), rows.join("\n") || "Nothing has been made yet.");
      return 0;
    }
    case "models":
      return showModels(values, words);
    case "default":
      return defaults(words);
    case "balance":
      return balance();
    case "login":
      return connect(values);
    case "logout": {
      deleteKey();
      const env = process.env.ARGOLINK_API_KEY?.trim();
      const still = env ? "\nARGOLINK_API_KEY is still set, so that key is still used. Remove it from your shell settings too." : "";
      print({ ok: true, env_key_still_set: !!env }, `The saved key was removed from this computer. To cancel it completely, delete it at ${KEYS_URL}${still}`);
      return 0;
    }
    case "setup":
      return setup();
    default:
      throw new CliError(`Unknown command "${command}".`, EXIT.input, "See: argolink help");
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error) => {
    const known = error instanceof CliError ? error : new CliError(`Unexpected problem: ${error?.message ?? error}`);
    if (json) print({ ok: false, error: known.message, exit: known.exit, next: known.next }, "");
    else note(`Error: ${known.message}${known.next ? `\n${known.next}` : ""}`);
    process.exitCode = known.exit;
  },
);
