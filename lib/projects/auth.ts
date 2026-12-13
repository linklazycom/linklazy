import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";
import type { UserCtx } from "@/lib/links/service";

/**
 * Gate for every logged-in projects API (Batch 12): authenticated and not banned/suspended.
 * Deliberately NOT tied to the Link Management kill-switch: projects are a workspace of their own.
 */
export async function requireProjectUser(): Promise<{ error: NextResponse } | { ctx: UserCtx }> {
  // Batch 7: Supabase session while AUTH_PG is off, better-auth + PG
  // profiles when on (lib/auth/guard.ts). Checks/messages unchanged.
  const { user } = await getGuardUser();
  if (!user) return { error: NextResponse.json({ error: "Not authenticated" }, { status: 401 }) };

  if (user.isBanned || user.isSuspended) {
    return { error: NextResponse.json({ error: "Your account cannot use this feature." }, { status: 403 }) };
  }
  return { ctx: { userId: user.id, isAdmin: user.role === "admin", createdAt: user.createdAt } };
}
