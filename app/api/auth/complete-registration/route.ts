import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { profiles } from "@/lib/db/schema";
import { getFlags } from "@/lib/feature-flags";

export const dynamic = "force-dynamic";

/**
 * Batch A: role + referral for a just-created better-auth account.
 *
 * better-auth's user.create hook (lib/auth/index.ts) only creates a
 * profiles row with the default "buyer" role; it never sees the
 * register form's role choice or ?ref= code. The form therefore calls
 * this route immediately after signUp (auto sign-in means the session
 * cookie is already set), replacing the old client-side
 * `profiles.update` + /api/referral/resolve pair.
 *
 * Explicit checks, since PG has no RLS to lean on:
 * - PostgreSQL only (503 with no DATABASE_URL); caller identity from
 *   the server session, never the body.
 * - This route cannot create an account: signup itself is gated
 *   server-side in lib/auth/index.ts (site_settings.signup_open must
 *   be "on"; a missing row or a read error means closed), and this
 *   only completes a just-created session user's profile.
 * - Self only: the row updated is always the session user's.
 * - New accounts only (profile created within the window below), so
 *   this cannot become a general role/referral editing endpoint.
 * - Role is buyer|seller|both — "admin" is not accepted, and an
 *   existing admin row is never touched.
 * - Referral code resolved server-side in PG, feature flag honoured,
 *   self-referral rejected, referred_by set at most once.
 * - Response does not reveal whether a referral code matched.
 */

const NEW_ACCOUNT_WINDOW_MS = 15 * 60 * 1000;

const bodySchema = z.object({
  role: z.enum(["buyer", "seller", "both"]),
  referralCode: z.string().trim().min(1).max(64).optional(),
});

export async function POST(request: Request) {
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "Registration is temporarily unavailable." }, { status: 503 });
  }

  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid registration details." }, { status: 400 });
  }

  const db = getDb();
  const [profile] = await db
    .select({
      id: profiles.id,
      role: profiles.role,
      referredBy: profiles.referredBy,
      createdAt: profiles.createdAt,
    })
    .from(profiles)
    .where(eq(profiles.id, user.id))
    .limit(1);

  if (!profile) {
    // The user.create hook should have made this row; do not fabricate
    // one here — surface the failure so it is visible, not silent.
    return NextResponse.json({ error: "Profile not found." }, { status: 409 });
  }
  if (profile.role === "admin") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }
  if (Date.now() - profile.createdAt.getTime() > NEW_ACCOUNT_WINDOW_MS) {
    return NextResponse.json(
      { error: "Registration details can only be set right after sign-up." },
      { status: 403 },
    );
  }

  let referredBy: string | undefined;
  if (parsed.data.referralCode && !profile.referredBy) {
    const flags = await getFlags(["feature_tool_referrals"]);
    if (flags["feature_tool_referrals"] !== false) {
      const [referrer] = await db
        .select({ id: profiles.id })
        .from(profiles)
        .where(eq(profiles.referralCode, parsed.data.referralCode))
        .limit(1);
      if (referrer && referrer.id !== user.id) referredBy = referrer.id;
    }
  }

  await db
    .update(profiles)
    .set({
      role: parsed.data.role,
      ...(referredBy ? { referredBy } : {}),
      updatedAt: new Date(),
    })
    .where(eq(profiles.id, user.id));

  return NextResponse.json({ ok: true });
}
