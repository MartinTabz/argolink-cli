import { join } from "node:path";
import { CliError, EXIT, home, readJson, writePrivate } from "./config.js";
import { findModel, type Kind, type Model, type Mode } from "./catalog.js";
import { reference, videoSeconds } from "./media.js";

export interface Input {
  kind: Kind;
  prompt: string;
  model?: string;
  ratio?: string;
  resolution?: string;
  quality?: string;
  format?: string;
  count?: number;
  duration?: number;
  start?: string;
  end?: string;
  edit?: string;
  extend?: string;
  images: string[];
  videos: string[];
  audios: string[];
  silent?: boolean;
  subtitles?: boolean;
  speed?: number;
  pitch?: number;
  params: Record<string, unknown>;
}

export interface Request {
  kind: Kind;
  model: string;
  endpoint: string;
  body: Record<string, unknown>;
  /** USD, rounded up where the final price depends on the result. Undefined when it cannot be known. */
  estimate?: number;
}

/** Good results at a low price, so that a first try never costs a surprising amount. */
export const DEFAULTS: Record<Kind, string> = {
  image: "nano-banana-3",
  video: "gemini-omni-1.2-flash",
  audio: "seed-audio-1.5",
};
const IMAGE_WITH_FORMATS = "gpt-image-2.6-sunburst-token";

const settingsFile = () => join(home(), "settings.json");
const chosenDefaults = () => readJson<{ defaults?: Partial<Record<Kind, string>> }>(settingsFile())?.defaults ?? {};

/** The built-in defaults, with the user's own choices on top. */
export const currentDefaults = (): Record<Kind, string> => ({ ...DEFAULTS, ...chosenDefaults() });
export const setDefault = (kind: Kind, id: string) => writePrivate(settingsFile(), { defaults: { ...chosenDefaults(), [kind]: id } });
export const resetDefaults = () => writePrivate(settingsFile(), { defaults: {} });

const fail = (message: string, next?: string) => new CliError(message, EXIT.input, next);

function oneOf(name: string, value: string | undefined, allowed: string[] | undefined, model: Model): string | undefined {
  if (value === undefined) return undefined;
  if (!allowed?.length) throw fail(`${model.id} has no --${name} option.`);
  const match = allowed.find((option) => option.toLowerCase() === value.toLowerCase());
  if (!match) throw fail(`${model.id} does not support --${name} ${value}. Use one of: ${allowed.join(", ")}`);
  return match;
}

const tierOf = (model: Model, label: string) =>
  model.pricing.effective.tiers?.find((tier) => tier.label.toLowerCase() === label.toLowerCase());

export function build(input: Input, models: Model[]): Request {
  if (!input.prompt.trim()) throw fail("Describe what to make.", `Example: argolink ${input.kind} "a lighthouse at dawn"`);
  const id = input.model ?? currentDefaults()[input.kind];
  let model = findModel(models, id, input.kind);
  // Few models can make SVG or GIF. Unless the user named a model for this job, use one that can.
  if (!input.model && input.kind === "image" && input.format && !model.image?.output_formats) {
    model = findModel(models, IMAGE_WITH_FORMATS, "image");
  }
  const request = { image: buildImage, video: buildVideo, audio: buildAudio }[input.kind](input, model);
  const extra = Object.keys(input.params);
  const managed = extra.find((key) => key in request.body || MANAGED.includes(key));
  if (managed) throw fail(`--param ${managed} is set by the command itself.`, `See: argolink ${input.kind} --help`);
  Object.assign(request.body, input.params);
  // Any other field may change what the job costs, so the estimate no longer holds.
  if (extra.length) request.estimate = undefined;
  return request;
}

/** Fields the command builds from its own options. Through --param they would skip the price check. */
const MANAGED = [
  "model", "prompt", "n", "size", "aspect_ratio", "resolution", "quality", "output_format", "response_format", "images",
  "duration", "generate_audio", "image", "start_image", "last_frame", "end_image", "reference_images", "reference_videos",
  "reference_audios", "omni_reference_task_type", "text_prompt", "references", "audio_config", "content", "include",
];

function buildImage(input: Input, model: Model): Request {
  const spec = model.image;
  if (!spec) throw fail(`${model.id} is not supported yet.`);
  const count = input.count ?? 1;
  if (count < 1 || count > spec.max_outputs) throw fail(`${model.id} makes 1 to ${spec.max_outputs} images at once.`);
  if (input.images.length > spec.max_references) throw fail(`${model.id} takes at most ${spec.max_references} reference images.`);
  const formats = spec.output_formats;
  if (input.format && !formats) throw fail(`${model.id} cannot choose a format.`, `Leave out --format, or use --model ${IMAGE_WITH_FORMATS}`);

  const body: Record<string, unknown> = { model: model.id, prompt: input.prompt, n: count, response_format: "url" };
  const resolution = oneOf("resolution", input.resolution, spec.resolutions, model);
  const tier = resolution ?? spec.default_resolution ?? spec.resolutions[0]!;
  if (spec.frame === "size") {
    if (input.ratio || resolution) {
      const ratio = oneOf("ratio", input.ratio ?? "1:1", spec.sizes?.map((size) => size.aspect_ratio), model);
      body.size = spec.sizes!.find((size) => size.aspect_ratio === ratio)!.pixels[tier];
    }
  } else {
    body.aspect_ratio = oneOf("ratio", input.ratio, spec.aspect_ratios, model);
    body.resolution = resolution;
  }
  body.quality = oneOf("quality", input.quality, spec.quality, model);
  body.output_format = oneOf("format", input.format, formats, model);
  if (input.images.length) {
    body.images = input.images.map((image) => ({ image_url: reference(image, "image", "inline", true) }));
  }
  const price = tierOf(model, tier)?.price;
  return {
    kind: "image",
    model: model.id,
    endpoint: input.images.length ? "/v1/images/edits" : "/v1/images/generations",
    body,
    estimate: price === undefined ? undefined : price * count,
  };
}

function pickMode(input: Input): { name: string; label: string } {
  const references = input.images.length + input.videos.length + input.audios.length;
  if (input.edit && input.extend) throw fail("Use either --edit or --extend, not both.");
  if ((input.start || input.end) && (references || input.edit || input.extend)) {
    throw fail("--start and --end cannot be combined with reference files, --edit or --extend.", "Pass the pictures with --image instead.");
  }
  if (input.end && !input.start) throw fail("--end needs --start as well.");
  if (input.edit) return { name: "video_edit", label: "editing a video" };
  if (input.extend) return { name: "video_extend", label: "extending a video" };
  if (input.end) return { name: "first_last_frames", label: "a first and a last frame" };
  if (input.start) return { name: "start_image", label: "a start image" };
  if (references) return { name: "multimodal_reference", label: "reference files" };
  return { name: "text", label: "text to video" };
}

function checkReferences(model: Model, mode: Mode, files: Record<"image" | "video" | "audio", number>): void {
  const limits = { image: mode.max_images, video: mode.max_videos, audio: mode.max_audios };
  for (const type of ["image", "video", "audio"] as const) {
    const limit = limits[type] ?? 0;
    if (files[type] > limit) {
      throw fail(limit ? `${model.id} takes at most ${limit} ${type} files here.` : `${model.id} does not take ${type} files here.`);
    }
  }
}

function buildVideo(input: Input, model: Model): Request {
  const spec = model.video;
  if (!spec) throw fail(`${model.id} is not supported yet.`);
  const grok = model.id.startsWith("grok-");
  const { name, label } = pickMode(input);
  const mode = spec.modes.find((candidate) => candidate.mode === name);
  if (!mode) throw fail(`${model.id} does not support ${label}.`, "See what each model can do: argolink models --video");

  const tiers = model.pricing.effective.tiers ?? [];
  // The built-in default model charges the same for 1080p as for its own default of 720p.
  const preferred = !input.model && model.id === DEFAULTS.video ? "1080p" : spec.default_resolution;
  const resolution = oneOf("resolution", input.resolution, tiers.map((t) => t.label), model) ?? preferred;
  const body: Record<string, unknown> = { model: model.id, prompt: input.prompt, resolution };

  const followsVideo = name === "video_edit";
  if (followsVideo && (input.duration || input.ratio)) throw fail("An edited video keeps its length and shape. Leave out --duration and --ratio.");
  const duration = input.duration ?? Math.max(spec.default_duration, mode.min_duration ?? 0);
  if (!followsVideo) {
    const { min_duration: min = 1, max_duration: max = 15 } = mode;
    if (!Number.isInteger(duration) || duration < min || duration > max) {
      throw fail(`${model.id} makes videos of ${min} to ${max} whole seconds.`);
    }
    body.duration = duration;
    const shapes = mode.aspect_ratios ?? [];
    if (input.ratio && shapes.length === 1 && shapes[0] === "adaptive") {
      throw fail("The video takes its shape from the file you gave. Leave out --ratio.");
    }
    const adaptive = name !== "multimodal_reference" && shapes.includes("adaptive") ? "adaptive" : undefined;
    const ratio = oneOf("ratio", input.ratio, shapes, model) ?? adaptive;
    if (!(grok && ratio === "adaptive")) body.aspect_ratio = ratio;
  }
  if (input.silent) {
    if (spec.generate_audio === "always") throw fail(`${model.id} always adds sound.`);
    body.generate_audio = false;
  }

  const main = input.edit ?? input.extend;
  const videoInputs = main ? [main, ...input.videos] : input.videos;
  if (name !== "start_image" && name !== "first_last_frames") {
    checkReferences(model, mode, { image: input.images.length, video: videoInputs.length, audio: input.audios.length });
  }
  const as = grok ? "inline" : "upload";
  const link = (path: string, type: "image" | "video" | "audio") => ({ url: reference(path, type, as) });
  const videos = videoInputs.map((path) => link(path, "video"));
  if (input.start) body[grok ? "image" : "start_image"] = link(input.start, "image");
  if (input.end) body[grok ? "last_frame" : "end_image"] = link(input.end, "image");
  if (input.images.length) body.reference_images = input.images.map((path) => link(path, "image"));
  if (videos.length) body.reference_videos = videos;
  if (input.audios.length) body.reference_audios = input.audios.map((path) => link(path, "audio"));
  if (main) body.omni_reference_task_type = input.edit ? "edit" : "extend";

  return {
    kind: "video",
    model: model.id,
    endpoint: "/v1/videos",
    body,
    estimate: estimateVideo(model, resolution, followsVideo ? undefined : duration, videos.map((v) => videoSeconds(v.url))),
  };
}

/** Models bill reference videos differently, so this takes the most expensive rule. */
function estimateVideo(model: Model, resolution: string, duration: number | undefined, references: (number | undefined)[]) {
  const tier = tierOf(model, resolution);
  if (!tier) return undefined;
  if (!references.length) return tier.price * duration!;
  if (references.some((seconds) => seconds === undefined)) return undefined;
  const input = Math.ceil((references as number[]).reduce((sum, seconds) => sum + seconds, 0));
  const output = duration ?? Math.ceil(references[0]!);
  const rate = tier.price * (tier.reference_video_multiplier ?? model.pricing.effective.reference_video_multiplier ?? 1);
  return rate * Math.max(output * 2, output + input);
}

const AUDIO_FORMATS = ["mp3", "wav", "ogg_opus", "pcm"];

function buildAudio(input: Input, model: Model): Request {
  const old = model.id === "seed-audio-1.0";
  if (!old && model.id !== "seed-audio-1.5") throw fail(`${model.id} is not supported yet.`, "Update with: npm install -g argolink-cli@latest");
  const [maxText, maxVoices] = old ? [3000, 3] : [10_000, 6];
  if (input.prompt.length > maxText) throw fail(`${model.id} takes at most ${maxText} characters. Split the text into parts.`);
  if (input.audios.length > maxVoices) throw fail(`${model.id} takes at most ${maxVoices} voice samples.`);
  if (old && input.subtitles) throw fail(`${model.id} cannot make subtitles.`, "Use --model seed-audio-1.5");
  const format = oneOf("format", input.format ?? "mp3", AUDIO_FORMATS, model);
  // The API names voice samples in Chinese. People and agents write @Audio 1, as for video.
  const text = input.prompt.replace(/@audio\s?(\d)/gi, "@音频$1");
  const voices = input.audios.map((path) => reference(path, "audio", old ? "base64" : "inline"));
  const config: Record<string, unknown> = { speech_rate: input.speed, pitch_rate: input.pitch };

  // About 12 characters a second when read aloud; 8 leaves room for pauses. Music and sound effects
  // are as long as the prompt asks, but at this rate only minutes of audio would reach $1.
  const seconds = Math.max(10, Math.ceil(input.prompt.length / 8));
  const estimate = (model.pricing.effective.generation_per_unit ?? 0) * seconds || undefined;

  if (old) {
    const body = { model: model.id, text_prompt: text, references: voices.length ? voices.map((v) => (typeof v === "string" ? { audio_url: v } : { audio_data: v })) : undefined, audio_config: { ...config, format } };
    return { kind: "audio", model: model.id, endpoint: "/api/v3/tts/create", body, estimate };
  }
  const body: Record<string, unknown> = {
    model: model.id,
    output_format: format,
    content: [{ type: "text", text }, ...voices.map((url) => ({ type: "audio_url", audio_url: { url }, role: "reference_audio" }))],
  };
  if (input.speed !== undefined || input.pitch !== undefined) body.audio_config = config;
  if (input.subtitles) body.include = ["subtitles.srt"];
  return { kind: "audio", model: model.id, endpoint: "/api/v3/contents/generations", body, estimate };
}
