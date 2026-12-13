import { getGuardUser, type GuardSupabase } from "@/lib/auth/guard";
import { isAuthPgEnabled } from "@/lib/db/flag";

/**
 * Returns the calling admin's user id if they're authenticated and have
 * role='admin', otherwise returns a ready-to-send error. Every admin
 * route starts with this so the "who can do this" check lives in one
 * place instead of being copy-pasted (and drifting) across routes.
 *
 * Batch 7: identity/role come from lib/auth/guard.ts — Supabase session
 * + profiles while AUTH_PG is off (unchanged), better-auth session + PG
 * profiles when AUTH_PG=on. In PG mode a banned admin is also refused
 * (matching lib/auth/session.ts requireAdmin); the flag-off path keeps
 * its historical role-only check. `supabase` is still returned for data
 * access, but carries no session in PG mode. `adminEmail` is additive
 * so callers no longer need supabase.auth.getUser() for the address.
 */
export async function requireAdmin(): Promise<
  | { error: { message: string; status: 401 | 403 } }
  | { adminId: string; adminEmail: string | null; supabase: GuardSupabase }
> {
  const { user, supabase } = await getGuardUser();

  if (!user) {
    return { error: { message: "Not authenticated", status: 401 as const } };
  }

  if (user.role !== "admin" || (isAuthPgEnabled() && user.isBanned)) {
    return { error: { message: "Forbidden", status: 403 as const } };
  }

  return { adminId: user.id, adminEmail: user.email, supabase };
}
