import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";
import type { UserCtx } from "@/lib/links/service";
import { isBacklinkMonitorOn } from "@/lib/backlinks/feature";

/** Gate for every logged-in backlink API (Batch 13): signed in, not banned/suspended, feature switch on. */
export async function requireBacklinkUser(): Promise<{ error: NextResponse } | { ctx: UserCtx }> {
  // Identity/role from lib/auth/guard.ts (better-auth + PG profiles).
  const { user } = await getGuardUser();
  if (!user) return { error: NextResponse.json({ error: "Not authenticated" }, { status: 401 }) };

  if (user.isBanned || user.isSuspended) {
    return { error: NextResponse.json({ error: "Your account cannot use this feature." }, { status: 403 }) };
  }
  if (!(await isBacklinkMonitorOn())) {
    return { error: NextResponse.json({ error: "Backlink monitoring is currently turned off." }, { status: 403 }) };
  }
  return { ctx: { userId: user.id, isAdmin: user.role === "admin", createdAt: user.createdAt } };
}
