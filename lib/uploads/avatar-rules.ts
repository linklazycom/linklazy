/** Pure avatar upload rules (Batch F) — no fs, unit-testable.
 *
 * Type is decided by MAGIC BYTES, never the client's filename or
 * Content-Type: PNG/JPEG/WebP only. SVG (scriptable), GIF, HTML and
 * everything else are refused. Stored names are server-generated
 * `<uuid>.<ext>`; the serving route accepts exactly that shape, which
 * makes path traversal impossible before any path is built.
 */
export const AVATAR_MAX_BYTES = 3 * 1024 * 1024;
export type AvatarKind = { ext: "png" | "jpg" | "webp"; contentType: string };

const KINDS: Record<AvatarKind["ext"], AvatarKind> = {
  png: { ext: "png", contentType: "image/png" },
  jpg: { ext: "jpg", contentType: "image/jpeg" },
  webp: { ext: "webp", contentType: "image/webp" },
};

export function sniffAvatar(bytes: Uint8Array): AvatarKind | null {
  const b = bytes;
  if (b.length >= 8 && b[0]===0x89 && b[1]===0x50 && b[2]===0x4e && b[3]===0x47 &&
      b[4]===0x0d && b[5]===0x0a && b[6]===0x1a && b[7]===0x0a) return KINDS.png;
  if (b.length >= 3 && b[0]===0xff && b[1]===0xd8 && b[2]===0xff) return KINDS.jpg;
  // RIFF....WEBP
  if (b.length >= 12 && b[0]===0x52 && b[1]===0x49 && b[2]===0x46 && b[3]===0x46 &&
      b[8]===0x57 && b[9]===0x45 && b[10]===0x42 && b[11]===0x50) return KINDS.webp;
  return null;
}

const FILE_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(png|jpg|webp)$/;

/** Exact stored-name check; returns the kind or null (rejects ../, %2f, SVG, ...). */
export function parseAvatarFilename(name: string): AvatarKind | null {
  const m = FILE_RE.exec(name);
  return m ? KINDS[m[1] as AvatarKind["ext"]] : null;
}

export const avatarUrl = (filename: string) => `/api/avatars/${filename}`;

/** Filename if a stored avatar_url is one of ours, else null (e.g. a
 *  legacy Supabase Storage URL — left alone; data migration is Batch G). */
export function localAvatarFilename(url: string | null | undefined): string | null {
  if (!url || !url.startsWith("/api/avatars/")) return null;
  const name = url.slice("/api/avatars/".length);
  return parseAvatarFilename(name) ? name : null;
}

/**
 * Drop embedded metadata (EXIF GPS, XMP, comments, PNG text) without an
 * image library: JPEG APP1-APP15/COM segments, PNG tEXt/iTXt/zTXt/eXIf/
 * tIME chunks, WebP EXIF/XMP chunks. Pixel data is copied untouched.
 * Returns null on a malformed container, so the upload is refused rather
 * than stored unexamined.
 */
export function stripAvatarMetadata(bytes: Uint8Array, kind: AvatarKind): Uint8Array | null {
  const b = bytes;
  if (kind.ext === "jpg") {
    const out: number[] = [0xff, 0xd8];
    let i = 2;
    while (i < b.length) {
      if (b[i] !== 0xff) return null;
      let marker = b[i + 1];
      while (marker === 0xff) { i++; marker = b[i + 1]; } // padding
      if (marker === undefined) return null;
      if (marker === 0xda) { out.push(...b.subarray(i)); return new Uint8Array(out); } // SOS: rest is scan data
      if (marker === 0xd9) { out.push(0xff, 0xd9); return new Uint8Array(out); }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { out.push(0xff, marker); i += 2; continue; }
      const len = (b[i + 2] << 8) | b[i + 3];
      if (len < 2 || i + 2 + len > b.length) return null;
      const isMetadata = (marker >= 0xe1 && marker <= 0xef) || marker === 0xfe; // keep APP0/JFIF
      if (!isMetadata) out.push(...b.subarray(i, i + 2 + len));
      i += 2 + len;
    }
    return null; // no scan/EOI
  }
  if (kind.ext === "png") {
    const drop = new Set(["tEXt", "iTXt", "zTXt", "eXIf", "tIME"]);
    const parts: Uint8Array[] = [b.subarray(0, 8)];
    let i = 8;
    while (i + 8 <= b.length) {
      const len = ((b[i] << 24) | (b[i+1] << 16) | (b[i+2] << 8) | b[i+3]) >>> 0;
      const type = String.fromCharCode(b[i+4], b[i+5], b[i+6], b[i+7]);
      const end = i + 12 + len;
      if (end > b.length) return null;
      if (!drop.has(type)) parts.push(b.subarray(i, end));
      i = end;
      if (type === "IEND") return concat(parts);
    }
    return null;
  }
  // WebP (RIFF)
  const parts: Uint8Array[] = [];
  let i = 12;
  while (i + 8 <= b.length) {
    const type = String.fromCharCode(b[i], b[i+1], b[i+2], b[i+3]);
    const len = (b[i+4] | (b[i+5] << 8) | (b[i+6] << 16) | (b[i+7] << 24)) >>> 0;
    const end = i + 8 + len + (len % 2);
    if (end > b.length) return null;
    if (type !== "EXIF" && type !== "XMP ") parts.push(b.subarray(i, end));
    i = end;
  }
  if (!parts.length) return null;
  const body = concat(parts);
  const head = new Uint8Array(12);
  head.set(b.subarray(0, 12));
  const riffSize = 4 + body.length;
  head[4] = riffSize & 0xff; head[5] = (riffSize >> 8) & 0xff;
  head[6] = (riffSize >> 16) & 0xff; head[7] = (riffSize >> 24) & 0xff;
  return concat([head, body]);
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let i = 0;
  for (const p of parts) { out.set(p, i); i += p.length; }
  return out;
}
