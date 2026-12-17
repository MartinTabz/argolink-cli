import { join } from "node:path";
import { statSync } from "node:fs";
import { free } from "./api.js";
import { CliError, EXIT, home, readJson, writePrivate } from "./config.js";

export type Kind = "image" | "video" | "audio";

export interface Mode {
  mode: string;
  min_duration?: number;
  max_duration?: number;
  aspect_ratios?: string[];
  default_aspect_ratio?: string;
  max_images?: number;
  max_videos?: number;
  max_audios?: number;
  max_assets?: number;
}

export interface Model {
  id: string;
  display_name: string;
  category: string;
  summary?: { en?: string };
  note?: { en?: string };
  image?: {
    frame: "size" | "aspect_ratio";
    resolutions: string[];
    default_resolution?: string;
    sizes?: { aspect_ratio: string; pixels: Record<string, string> }[];
    aspect_ratios?: string[];
    quality?: string[];
    output_formats?: string[];
    max_outputs: number;
    max_references: number;
  };
  video?: {
    default_resolution: string;
    default_duration: number;
    generate_audio?: string;
    modes: Mode[];
  };
  pricing: {
    effective: {
      unit: string;
      generation_per_unit?: number | null;
      reference_video_multiplier?: number | null;
      tiers?: { label: string; price: number; reference_video_multiplier?: number | null }[] | null;
    };
  };
}

const KINDS = ["image", "video", "audio"];

/** grok-imagine-video-1.5 is the one video model the catalog does not describe. Values from its model page. */
const GROK_VIDEO: Model["video"] = {
  default_resolution: "480p",
  default_duration: 8,
  generate_audio: "switch",
  modes: ["text", "start_image", "first_last_frames", "multimodal_reference"].map((mode) => ({
    mode,
    min_duration: 1,
    max_duration: 15,
    aspect_ratios: mode.includes("_image") || mode.startsWith("first") ? ["adaptive"] : ["16:9", "9:16", "1:1", "4:3", "3:4", "3:2", "2:3"],
    max_images: 7,
  })),
};

export async function loadModels(): Promise<Model[]> {
  const file = join(home(), "models.json");
  const cached = readJson<Model[]>(file);
  if (cached && Date.now() - statSync(file).mtimeMs < 3600_000) return cached;
  try {
    const catalog = await free("GET", "/api/catalog/v1/catalog");
    const models = (catalog.models as Model[]).filter((model) => KINDS.includes(model.category));
    for (const model of models) if (model.id === "grok-imagine-video-1.5") model.video ??= GROK_VIDEO;
    writePrivate(file, models);
    return models;
  } catch (error) {
    if (cached) return cached;
    throw error;
  }
}

export function findModel(models: Model[], id: string, kind?: Kind): Model {
  const wanted = id.toLowerCase().replace(/[\s_]+/g, "-");
  const model = models.find((m) => m.id === wanted || m.display_name.toLowerCase().replace(/\s+/g, "-") === wanted);
  if (model && (!kind || model.category === kind)) return model;
  const choices = models.filter((m) => !kind || m.category === kind).map((m) => m.id);
  const reason = model ? `${model.id} makes ${model.category}, not ${kind}.` : `There is no model called "${id}".`;
  throw new CliError(`${reason} Available: ${choices.join(", ")}`, EXIT.input);
}

export function priceText(model: Model): string {
  const { tiers, generation_per_unit: flat, unit } = model.pricing.effective;
  const per = unit === "generation" ? "image" : unit;
  if (tiers?.length) return tiers.map((t) => `${t.label} $${t.price}`).join(", ") + ` per ${per}`;
  return flat ? `$${flat} per ${per}` : "billed by tokens";
}
