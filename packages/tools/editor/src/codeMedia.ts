const BINARY_MEDIA_MIME: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  avif: "image/avif",
  gif: "image/gif",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  aac: "audio/aac",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
};

/** Returns the Content-Type for previewable binary media files, or `null` for non-media/text files. */
export function previewMediaMime(file: string): string | null {
  const dot = file.lastIndexOf(".");
  const slash = Math.max(file.lastIndexOf("/"), file.lastIndexOf("\\"));
  if (dot <= slash + 1 || dot === file.length - 1) return null;
  const ext = file.slice(dot + 1).toLowerCase();
  return BINARY_MEDIA_MIME[ext] ?? null;
}

/** Builds the authenticated-by-host project raw media preview URL for files outside `public/assets/`. */
export function rawCodeMediaUrl(file: string): string {
  return `/_editor/code/raw?file=${encodeURIComponent(file)}`;
}
