import { NextResponse } from "next/server";
import { eq } from "drizzle-orm";
import { checkRateLimit, getRequestIp } from "@/lib/rate-limit";
import { getFlags } from "@/lib/feature-flags";
import { getDb } from "@/lib/db/client";
import { profiles } from "@/lib/db/schema";

/** Batch C: PG lookup; rate limit and feature flag unchanged. */
export async function GET(request: Request) {
  const code = new URL(request.url).searchParams.get("code");
  if (!code || code.length > 64) return NextResponse.json({ referrerId: null });
  const { allowed } = await checkRateLimit("referral_resolve", getRequestIp(request), { max: 60, windowMinutes: 10 });
  if (!allowed) return NextResponse.json({ referrerId: null }, { status: 429 });
  const flags = await getFlags(["feature_tool_referrals"]);
  if (flags["feature_tool_referrals"] === false) return NextResponse.json({ referrerId: null });
  try {
    const [row] = await getDb().select({ id: profiles.id }).from(profiles).where(eq(profiles.referralCode, code)).limit(1);
    return NextResponse.json({ referrerId: row?.id ?? null });
  } catch {
    return NextResponse.json({ referrerId: null }, { status: 500 });
  }
}
