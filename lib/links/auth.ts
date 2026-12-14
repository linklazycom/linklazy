import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";
import { isLinkFeatureOn } from "@/lib/links/server";

export interface LinkUserCtx {
  userId: string;
  isAdmin: boolean;
  createdAt: string | null;
}

/**
 * Gate for every logged-in link API: authenticated, not banned/suspended, and the
 * Link Management kill-switch is on. Returns a ready-made error response otherwise.
 */
export async function requireLinkUser(): Promise<{ error: NextResponse } | { ctx: LinkUserCtx }> {
  // Identity/role from lib/auth/guard.ts (better-auth + PG profiles);
  // data access is PostgreSQL via lib/links/db.ts. Checks unchanged.
  const { user } = await getGuardUser();
  if (!user) return { error: NextResponse.json({ error: "Not authenticated" }, { status: 401 }) };

  if (user.isBanned || user.isSuspended) {
    return { error: NextResponse.json({ error: "Your account cannot use this feature." }, { status: 403 }) };
  }
  if (!(await isLinkFeatureOn())) {
    return { error: NextResponse.json({ error: "Link management is currently turned off." }, { status: 403 }) };
  }
  return {
    ctx: { userId: user.id, isAdmin: user.role === "admin", createdAt: user.createdAt },
  };
}
