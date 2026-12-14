import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { profiles } from "@/lib/db/schema";

export const dynamic = "force-dynamic";

// avatar_url is deliberately NOT here: POST /api/profile/avatar owns it
// (server-generated filename, session user's row only), so a client can
// no longer point a profile at an arbitrary URL. Zod strips the unknown
// key, so an avatar_url in the body is ignored — and a body carrying
// nothing else is refused below as "Nothing to update."
const profileSchema = z.object({
  full_name: z.string().trim().min(1).max(200).optional(),
  bio: z.string().trim().max(1000).optional(),
  country: z.string().trim().max(100).optional(),
  display_name: z.string().trim().max(100).optional(),
});

/**
 * Batch F: the dashboard profile page's own read, on AdminBolt PG (was a
 * browser Supabase query). Session user only — no id is accepted from the
 * client — and only the fields that page renders, avatar_url included
 * exactly as stored in PG (a legacy URL keeps rendering until replaced
 * through the avatar upload route).
 */
export async function GET() {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  let profile;
  try {
    [profile] = await getDb()
      .select({
        full_name: profiles.fullName,
        display_name: profiles.displayName,
        avatar_url: profiles.avatarUrl,
        bio: profiles.bio,
        country: profiles.country,
        role: profiles.role,
        seller_tier: profiles.sellerTier,
        buyer_plan: profiles.buyerPlan,
      })
      .from(profiles)
      .where(eq(profiles.id, user.id))
      .limit(1);
  } catch {
    return NextResponse.json({ error: "Could not load your profile." }, { status: 500 });
  }
  if (!profile) return NextResponse.json({ error: "Profile not found." }, { status: 404 });
  return NextResponse.json({ user: { id: user.id, email: user.email }, profile });
}

/** Batch C: self only — always the session user's row, allowlisted fields only. */
export async function PATCH(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const parsed = profileSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  const d = parsed.data;
  const set = {
    ...(d.full_name !== undefined ? { fullName: d.full_name } : {}),
    ...(d.bio !== undefined ? { bio: d.bio } : {}),
    ...(d.country !== undefined ? { country: d.country } : {}),
    ...(d.display_name !== undefined ? { displayName: d.display_name } : {}),
  };
  if (!Object.keys(set).length) return NextResponse.json({ error: "Nothing to update." }, { status: 400 });
  try {
    await getDb().update(profiles).set({ ...set, updatedAt: new Date() }).where(eq(profiles.id, user.id));
  } catch {
    return NextResponse.json({ error: "Could not update your profile." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
