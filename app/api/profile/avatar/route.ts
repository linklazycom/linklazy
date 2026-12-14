import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { profiles } from "@/lib/db/schema";
import { AVATAR_MAX_BYTES, avatarUrl, localAvatarFilename, sniffAvatar, stripAvatarMetadata } from "@/lib/uploads/avatar-rules";
import { deleteAvatar, saveAvatar } from "@/lib/uploads/avatars";

export const runtime = "nodejs";

/**
 * Batch F avatar upload (was browser -> Supabase Storage + a profile
 * PATCH with a client-supplied URL). Auth required, banned/suspended
 * refused, and only the SESSION user's profile row is ever updated —
 * no user id is accepted from the client. 3MB cap, type by magic bytes
 * (PNG/JPEG/WebP, no SVG), random server-generated filename, stored
 * outside the app root (lib/uploads/avatars.ts). A legacy Supabase
 * avatar_url keeps rendering until the user uploads here (or Batch G
 * migrates the files); a replaced LOCAL file is deleted best-effort.
 */
export async function POST(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  // Refuse an oversize body before buffering it (small multipart slack).
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (declared > AVATAR_MAX_BYTES + 64 * 1024) {
    return NextResponse.json({ error: "Image must be under 3MB." }, { status: 413 });
  }
  const form = await request.formData().catch(() => null);
  const file = form?.get("file");
  if (!(file instanceof File)) return NextResponse.json({ error: "No image was uploaded." }, { status: 400 });
  if (file.size === 0 || file.size > AVATAR_MAX_BYTES) {
    return NextResponse.json({ error: "Image must be under 3MB." }, { status: 413 });
  }
  const bytes = new Uint8Array(await file.arrayBuffer());
  const kind = sniffAvatar(bytes);
  if (!kind) {
    return NextResponse.json({ error: "Please upload a PNG, JPEG, or WebP image." }, { status: 400 });
  }

  const clean = stripAvatarMetadata(bytes, kind); // EXIF/GPS/XMP/comments out
  if (!clean) {
    return NextResponse.json({ error: "Please upload a PNG, JPEG, or WebP image." }, { status: 400 });
  }
  const filename = `${randomUUID()}.${kind.ext}`;
  try {
    await saveAvatar(filename, clean);
  } catch {
    return NextResponse.json({ error: "Could not save your photo. Please try again." }, { status: 500 });
  }
  try {
    const db = getDb();
    const [before] = await db.select({ avatarUrl: profiles.avatarUrl }).from(profiles)
      .where(eq(profiles.id, user.id)).limit(1);
    const updated = await db.update(profiles)
      .set({ avatarUrl: avatarUrl(filename), updatedAt: new Date() })
      .where(eq(profiles.id, user.id))
      .returning({ id: profiles.id });
    if (!updated.length) throw new Error("profile row missing");
    const old = localAvatarFilename(before?.avatarUrl);
    if (old && old !== filename) await deleteAvatar(old);
  } catch {
    await deleteAvatar(filename); // no orphan the profile never pointed at
    return NextResponse.json({ error: "Could not save your photo. Please try again." }, { status: 500 });
  }
  return NextResponse.json({ ok: true, url: avatarUrl(filename) });
}
