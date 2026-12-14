import { parseAvatarFilename } from "@/lib/uploads/avatar-rules";
import { readAvatar } from "@/lib/uploads/avatars";

export const runtime = "nodejs";

/**
 * Serve a stored avatar (Batch F). Public, like the old Supabase public
 * bucket: avatars render on public profiles, names are unguessable
 * random UUIDs with no user id in them, and public seller surfaces
 * already pass avatar_url: null (Verified Seller), so this route
 * reveals nothing those pages hide. Only the exact `<uuid>.<png|jpg|
 * webp>` shape is accepted — traversal, SVG and anything else 404.
 * Random names never change content, hence immutable caching.
 */
export async function GET(_request: Request, { params }: { params: Promise<{ file: string }> }) {
  const { file } = await params;
  const kind = parseAvatarFilename(file);
  const bytes = kind ? await readAvatar(file) : null;
  if (!kind || !bytes) return new Response("Not found", { status: 404 });
  return new Response(new Uint8Array(bytes), {
    headers: {
      "Content-Type": kind.contentType,
      "Content-Length": String(bytes.length),
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
}
