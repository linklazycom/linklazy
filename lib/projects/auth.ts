import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";
import type { UserCtx } from "@/lib/links/service";

/**
 * Gate for every logged-in projects API (Batch 12): authenticated and not banned/suspended.
 * Deliberately NOT tied to the Link Management kill-switch: projects are a workspace of their own.
 */
export async function requireProjectUser(): Promise<{ error: NextResponse } | { ctx: UserCtx }> {
  // Identity/role from lib/auth/guard.ts (better-auth + PG profiles).
  const { user } = await getGuardUser();
  if (!user) return { error: NextResponse.json({ error: "Not authenticated" }, { status: 401 }) };

  if (user.isBanned || user.isSuspended) {
    return { error: NextResponse.json({ error: "Your account cannot use this feature." }, { status: 403 }) };
  }
  return { ctx: { userId: user.id, isAdmin: user.role === "admin", createdAt: user.createdAt } };
}
