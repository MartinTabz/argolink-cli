import { closeSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { CliError, EXIT } from "./config.js";

export type MediaType = "image" | "video" | "audio";

/** A local file inside a request. The worker turns it into a URL just before sending. */
export interface LocalFile {
  $file: string;
  type: MediaType;
  mime: string;
  as: "inline" | "base64" | "upload";
}

const MB = 1024 * 1024;
const LIMITS: Record<MediaType, { mimes: string[]; names: string; bytes: number }> = {
  image: { mimes: ["image/jpeg", "image/png"], names: "JPG or PNG", bytes: 20 * MB },
  video: { mimes: ["video/mp4", "video/quicktime"], names: "MP4 or MOV", bytes: 100 * MB },
  audio: { mimes: ["audio/mpeg", "audio/wav"], names: "MP3 or WAV", bytes: 15_000_000 },
};

/** Looks at the content, because file extensions are often wrong. */
export function sniff(head: Buffer): { mime: string; ext: string } | undefined {
  const ascii = (from: number, to: number) => head.toString("latin1", from, to);
  if (head[0] === 0xff && head[1] === 0xd8) return { mime: "image/jpeg", ext: "jpg" };
  if (ascii(1, 4) === "PNG") return { mime: "image/png", ext: "png" };
  if (ascii(0, 4) === "GIF8") return { mime: "image/gif", ext: "gif" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return { mime: "image/webp", ext: "webp" };
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE") return { mime: "audio/wav", ext: "wav" };
  if (ascii(4, 8) === "ftyp") {
    // The same container holds iPhone photos (HEIC), AVIF pictures and M4A audio. Its brand tells them apart.
    const brand = ascii(8, 12);
    if (/^(heic|heix|hevc|heim|heis|mif1|msf1)$/.test(brand)) return { mime: "image/heic", ext: "heic" };
    if (/^avi[fs]$/.test(brand)) return { mime: "image/avif", ext: "avif" };
    if (/^M4[AB] $/.test(brand)) return { mime: "audio/mp4", ext: "m4a" };
    return brand.startsWith("qt") ? { mime: "video/quicktime", ext: "mov" } : { mime: "video/mp4", ext: "mp4" };
  }
  if (ascii(0, 3) === "ID3" || (head[0] === 0xff && (head[1]! & 0xe6) === 0xe2)) return { mime: "audio/mpeg", ext: "mp3" };
  if (ascii(0, 4) === "OggS") return { mime: "audio/ogg", ext: "ogg" };
  if (/^\s*(<\?xml[^>]*>\s*)?(<!--.*?-->\s*)?<svg/s.test(head.toString("utf8"))) return { mime: "image/svg+xml", ext: "svg" };
  return undefined;
}

export function readHead(path: string, bytes = 512): Buffer {
  const fd = openSync(path, "r");
  try {
    const head = Buffer.alloc(bytes);
    return head.subarray(0, readSync(fd, head, 0, bytes, 0));
  } finally {
    closeSync(fd);
  }
}

/** Accepts a local path or an https link, and refuses anything the API would reject. */
export function reference(input: string, type: MediaType, as: LocalFile["as"], webp = false): string | LocalFile {
  if (/^https:\/\//i.test(input)) return input;
  if (/^http:\/\//i.test(input)) throw new CliError(`Links must start with https:// (${input})`, EXIT.input);
  const path = resolve(input);
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile()) throw new CliError(`File not found: ${path}`, EXIT.input);
  const limit = LIMITS[type];
  const mime = sniff(readHead(path))?.mime;
  if (!mime || !(limit.mimes.includes(mime) || (webp && mime === "image/webp"))) {
    throw new CliError(`${path} must be a ${limit.names} file.`, EXIT.input, "Convert the file first.");
  }
  if (stat.size > limit.bytes) {
    throw new CliError(`${path} is too large. The limit for ${type} is ${Math.round(limit.bytes / MB)} MB.`, EXIT.input);
  }
  return { $file: path, type, mime, as };
}

/** Length of a local MP4/MOV in seconds, read from its header, or undefined when unknown. */
export function videoSeconds(ref: string | LocalFile): number | undefined {
  if (typeof ref === "string") return undefined;
  const data = readFileSync(ref.$file);
  const at = data.indexOf("mvhd");
  if (at < 0 || at + 36 > data.length) return undefined;
  const long = data[at + 4] === 1;
  const scale = data.readUInt32BE(at + (long ? 24 : 16));
  const length = long ? Number(data.readBigUInt64BE(at + 28)) : data.readUInt32BE(at + 20);
  return scale ? length / scale : undefined;
}
