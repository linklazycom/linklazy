import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { parseAvatarFilename } from "./avatar-rules";

/**
 * Avatar files on AdminBolt disk (Batch F, was Supabase Storage).
 *
 * PERSISTENCE: deploys extract the bundle into the app root
 * (/home/linklazy/linklazy.com/app, `public/` included in the tar), so
 * uploads must NOT live under the app. Default is `../uploads` from the
 * app cwd = /home/linklazy/linklazy.com/uploads in production, outside
 * anything a deploy overwrites. Set UPLOADS_DIR in the panel to pin it
 * explicitly (recommended, and required locally where ../uploads would
 * sit beside the repo). The directory must be writable by the app user
 * and included in backups — the PG backup alone does not cover it.
 */
export function uploadsDir(): string {
  return process.env.UPLOADS_DIR
    ? path.resolve(process.env.UPLOADS_DIR)
    : path.join(process.cwd(), "..", "uploads");
}

export const avatarsDir = () => path.join(uploadsDir(), "avatars");

/** Absolute path for a validated stored name, or null. Defence in depth:
 *  the name regex already excludes separators; the prefix check keeps
 *  that true even if the regex is ever loosened. */
export function avatarPath(filename: string): string | null {
  if (!parseAvatarFilename(filename)) return null;
  const dir = avatarsDir();
  const full = path.resolve(dir, filename);
  return full.startsWith(dir + path.sep) ? full : null;
}

export async function saveAvatar(filename: string, bytes: Uint8Array): Promise<void> {
  const full = avatarPath(filename);
  if (!full) throw new Error("invalid avatar filename");
  await mkdir(avatarsDir(), { recursive: true });
  await writeFile(full, bytes, { flag: "wx" }); // random name: never overwrite
}

export async function readAvatar(filename: string): Promise<Buffer | null> {
  const full = avatarPath(filename);
  if (!full) return null;
  try { return await readFile(full); } catch { return null; }
}

/** Best-effort removal of a replaced local avatar. */
export async function deleteAvatar(filename: string): Promise<void> {
  const full = avatarPath(filename);
  if (full) await unlink(full).catch(() => {});
}
