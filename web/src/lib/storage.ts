import { createReadStream, existsSync, readdirSync } from "node:fs";
import { mkdir, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { HttpError } from "@/lib/http";

export const MAX_AUDIO_BYTES = 250 * 1024 * 1024;
export const MAX_ATTACHMENT_BYTES = 120 * 1024 * 1024;
export const MAX_IMAGE_BYTES = 12 * 1024 * 1024;

// Upload validation for audio lives in lib/audio.ts (accepts every format ffmpeg can read).
const AUDIO_EXTENSIONS = new Set([".mp3", ".wav", ".ogg", ".oga", ".opus", ".m4a", ".aac", ".flac", ".webm", ".aiff", ".aif"]);
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif"]);

const CONTENT_TYPES: Record<string, string> = {
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".oga": "audio/ogg",
  ".opus": "audio/ogg",
  ".m4a": "audio/mp4",
  ".aac": "audio/aac",
  ".flac": "audio/flac",
  ".webm": "audio/webm",
  ".aif": "audio/aiff",
  ".aiff": "audio/aiff",
  ".aifc": "audio/aiff",
  ".wave": "audio/wav",
  ".weba": "audio/webm",
  ".caf": "audio/x-caf",
  ".amr": "audio/amr",
  ".awb": "audio/amr-wb",
  ".3gp": "audio/3gpp",
  ".3gpp": "audio/3gpp",
  ".3ga": "audio/3gpp",
  ".3g2": "audio/3gpp2",
  ".m4b": "audio/mp4",
  ".m4r": "audio/mp4",
  ".wma": "audio/x-ms-wma",
  ".mka": "audio/x-matroska",
  ".ac3": "audio/ac3",
  ".spx": "audio/ogg",
  ".au": "audio/basic",
  ".mp2": "audio/mpeg",
  ".mpga": "audio/mpeg",
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".mov": "video/quicktime",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".avif": "image/avif",
  ".pdf": "application/pdf",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/plain; charset=utf-8",
  ".cho": "text/plain; charset=utf-8",
  ".chordpro": "text/plain; charset=utf-8",
  ".musicxml": "application/vnd.recordare.musicxml+xml",
  ".xml": "application/xml",
  ".mxl": "application/vnd.recordare.musicxml",
  ".mid": "audio/midi",
  ".midi": "audio/midi",
  ".gp": "application/octet-stream",
  ".gpx": "application/octet-stream",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
};

/** Types that browsers render inline safely. Everything else is forced to download. */
const INLINE_SAFE = new Set(["audio/", "image/png", "image/jpeg", "image/webp", "image/gif", "image/avif", "application/pdf", "text/plain"]);

export type UploadScope = "audio" | "songs" | "albums" | "avatars" | "ideas" | "bands";

/**
 * Extensions that browsers may execute or render as active content. Uploads are always served through the
 * authenticated route with a sandbox CSP, but these are refused outright so a stored file can never act as a page.
 */
const BLOCKED_EXTENSIONS = new Set([
  ".html", ".htm", ".xhtml", ".xht", ".shtml", ".svg", ".svgz", ".js", ".mjs", ".cjs", ".xsl", ".xslt",
  ".php", ".hta", ".swf", ".jsp", ".asp", ".aspx", ".cgi", ".pl", ".exe", ".bat", ".cmd", ".sh", ".ps1",
]);

const LEGACY_UPLOAD_ROOT = () => path.join(process.cwd(), "public", "uploads");
const DEFAULT_UPLOAD_ROOT = () => path.join(process.cwd(), "data", "uploads");

function hasEntries(directory: string): boolean {
  try {
    return readdirSync(directory).length > 0;
  } catch {
    return false;
  }
}

let cachedUploadRoot: string | null = null;

/**
 * Upload storage lives OUTSIDE of `public/`: Next.js serves everything below `public/` statically (without the
 * permission checks of the uploads route) for files that exist when the server starts.
 * Old installations that still mount their volume at `public/uploads` keep working – the `/uploads/*` URLs are
 * rewritten to the authenticated route before the static file check (see next.config.ts) – but get a warning.
 */
export function getUploadRoot(): string {
  if (process.env.UPLOAD_DIR) {
    return path.resolve(process.env.UPLOAD_DIR);
  }
  if (cachedUploadRoot) {
    return cachedUploadRoot;
  }
  const preferred = DEFAULT_UPLOAD_ROOT();
  const legacy = LEGACY_UPLOAD_ROOT();
  if (!hasEntries(preferred) && hasEntries(legacy)) {
    cachedUploadRoot = path.resolve(legacy);
  } else {
    cachedUploadRoot = path.resolve(preferred);
  }
  return cachedUploadRoot;
}

/**
 * Moves uploads from the legacy location `public/uploads` to `data/uploads` (once, at startup).
 * Falls back to the legacy directory when it is a separate mount (Docker volume of an old compose file).
 */
export async function migrateLegacyUploads(): Promise<void> {
  if (process.env.UPLOAD_DIR) {
    return;
  }
  const legacy = path.resolve(LEGACY_UPLOAD_ROOT());
  const preferred = path.resolve(DEFAULT_UPLOAD_ROOT());
  if (!existsSync(legacy) || !hasEntries(legacy) || hasEntries(preferred)) {
    return;
  }
  try {
    await mkdir(preferred, { recursive: true });
    for (const entry of await readdir(legacy)) {
      await rename(path.join(legacy, entry), path.join(preferred, entry));
    }
    cachedUploadRoot = preferred;
    console.log(`[storage] uploads moved from ${legacy} to ${preferred}`);
  } catch (error) {
    cachedUploadRoot = legacy;
    console.warn(
      `[storage] uploads are still stored in ${legacy} (${error instanceof Error ? error.message : error}). ` +
      "Mount the uploads volume at /app/data/uploads (see docker-compose.yml) or set UPLOAD_DIR.",
    );
  }
}

/** Detects common raster image formats by their magic bytes; returns the matching extension or null. */
export function detectImageExtension(bytes: Uint8Array): string | null {
  const at = (offset: number, ...values: number[]) => values.every((value, index) => bytes[offset + index] === value);
  if (at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return ".png";
  if (at(0, 0xff, 0xd8, 0xff)) return ".jpg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return ".gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return ".webp";
  if (at(4, 0x66, 0x74, 0x79, 0x70)) {
    const brand = String.fromCharCode(...bytes.slice(8, 12));
    if (brand === "avif" || brand === "avis") return ".avif";
  }
  return null;
}

export function contentTypeFor(filePath: string): string {
  return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

export function isAudioFile(file: File): boolean {
  return file.type.startsWith("audio/") || AUDIO_EXTENSIONS.has(path.extname(file.name).toLowerCase());
}

export function isImageFile(file: File): boolean {
  const ext = path.extname(file.name).toLowerCase();
  // SVG is intentionally excluded: it can carry scripts.
  return (file.type.startsWith("image/") && file.type !== "image/svg+xml" && ext !== ".svg") || IMAGE_EXTENSIONS.has(ext);
}

function safeExtension(fileName: string, fallback: string): string {
  const ext = path.extname(fileName).toLowerCase();
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : fallback;
}

/**
 * Persists an uploaded file below the upload root.
 * @returns the public URL (`/uploads/...`) that is served by the authenticated uploads route.
 */
export async function saveUpload(file: File, scope: UploadScope, entityId: string, options: {
  maxBytes: number;
  fallbackExtension?: string;
  /**
   * Verify the content is a raster image (magic bytes) and store it with the detected extension.
   * Pass a list of extensions (e.g. [".png", ".jpg"]) to restrict the accepted formats.
   */
  image?: boolean | string[];
}): Promise<string> {
  if (file.size <= 0) {
    throw new HttpError("Die Datei ist leer.", 400);
  }
  if (file.size > options.maxBytes) {
    throw new HttpError(`Datei zu groß (max. ${Math.round(options.maxBytes / 1024 / 1024)} MB).`, 413);
  }

  const bytes = Buffer.from(await file.arrayBuffer());
  let extension = safeExtension(file.name, options.fallbackExtension ?? "");
  if (options.image) {
    const detected = detectImageExtension(bytes);
    if (!detected || (Array.isArray(options.image) && !options.image.includes(detected))) {
      throw new HttpError(Array.isArray(options.image)
        ? `Bitte ein Bild im Format ${options.image.map((ext) => ext.slice(1).toUpperCase()).join(" oder ")} hochladen.`
        : "Bitte ein Bild (JPG, PNG, WebP, GIF oder AVIF) hochladen.", 415);
    }
    extension = detected;
  } else if (BLOCKED_EXTENSIONS.has(extension)) {
    throw new HttpError("Dieser Dateityp ist aus Sicherheitsgründen nicht erlaubt.", 415);
  }
  const fileName = `${Date.now()}-${randomUUID()}${extension}`;
  const directory = path.join(getUploadRoot(), scope, entityId);
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, fileName), bytes);

  return `/uploads/${scope}/${entityId}/${fileName}`;
}

function resolveUploadPath(fileUrl: string): string | null {
  if (!fileUrl.startsWith("/uploads/")) {
    return null;
  }
  const root = getUploadRoot();
  const relative = path.posix.normalize(fileUrl.slice("/uploads/".length).split("?")[0] ?? "");
  if (relative.startsWith("..") || path.posix.isAbsolute(relative)) {
    return null;
  }
  const absolute = path.resolve(root, ...relative.split("/"));
  return absolute.startsWith(`${root}${path.sep}`) ? absolute : null;
}

/** Best-effort removal of a stored upload. */
export async function deleteUpload(fileUrl: string | null | undefined): Promise<void> {
  if (!fileUrl) {
    return;
  }
  const absolute = resolveUploadPath(fileUrl);
  if (!absolute) {
    return;
  }
  try {
    await unlink(absolute);
  } catch {
    // File may already be gone – nothing to do.
  }
}

export async function deleteUploadDirectory(scope: UploadScope, entityId: string): Promise<void> {
  if (!/^[0-9a-f-]{36}$/i.test(entityId)) {
    return;
  }
  try {
    await rm(path.join(getUploadRoot(), scope, entityId), { recursive: true, force: true });
  } catch {
    // ignore
  }
}

/** Streams a file with HTTP Range support (needed for seeking in audio players on iOS/Android). */
export async function streamFile(absolutePath: string, request: Request, extraHeaders: Record<string, string> = {}): Promise<Response> {
  const info = await stat(absolutePath);
  if (!info.isFile()) {
    throw new HttpError("Datei nicht gefunden.", 404);
  }

  const contentType = contentTypeFor(absolutePath);
  const inline = Array.from(INLINE_SAFE).some((prefix) => contentType.startsWith(prefix));
  const baseHeaders: Record<string, string> = {
    "Content-Type": contentType,
    "Accept-Ranges": "bytes",
    "Cache-Control": "private, max-age=86400",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    "Last-Modified": info.mtime.toUTCString(),
    ...(inline ? {} : { "Content-Disposition": `attachment; filename="${path.basename(absolutePath)}"` }),
    ...extraHeaders,
  };

  const range = request.headers.get("range");
  const size = info.size;

  if (range) {
    const match = range.match(/bytes=(\d*)-(\d*)/);
    let start = match?.[1] ? Number(match[1]) : NaN;
    let end = match?.[2] ? Number(match[2]) : NaN;

    if (Number.isNaN(start) && !Number.isNaN(end)) {
      // suffix range: last N bytes
      start = Math.max(0, size - end);
      end = size - 1;
    } else {
      if (Number.isNaN(start)) start = 0;
      if (Number.isNaN(end) || end >= size) end = size - 1;
    }

    if (start > end || start >= size) {
      return new Response(null, { status: 416, headers: { ...baseHeaders, "Content-Range": `bytes */${size}` } });
    }

    const stream = Readable.toWeb(createReadStream(absolutePath, { start, end })) as ReadableStream;
    return new Response(stream, {
      status: 206,
      headers: {
        ...baseHeaders,
        "Content-Range": `bytes ${start}-${end}/${size}`,
        "Content-Length": String(end - start + 1),
      },
    });
  }

  const stream = Readable.toWeb(createReadStream(absolutePath)) as ReadableStream;
  return new Response(stream, {
    status: 200,
    headers: { ...baseHeaders, "Content-Length": String(size) },
  });
}

export { resolveUploadPath };
