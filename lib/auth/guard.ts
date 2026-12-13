import { isAuthPgEnabled } from "@/lib/db/flag";
import { createClient } from "@/lib/supabase/server";

/**
 * Unified auth guard for migration Batch 7 (session + auth guards).
 *
 * This module is pg-free at import time: the only static imports are the
 * flag check (lib/db/flag.ts, no imports of its own) and the existing
 * Supabase server client. better-auth / drizzle / pg are pulled in via
 * dynamic import() inside the AUTH_PG-on branch only, so with the flag
 * off nothing about the bundle or the request path changes — the guard
 * runs exactly the old Supabase `auth.getUser()` + `profiles` lookup.
 *
 * With AUTH_PG=on the identity comes from the better-auth session
 * (lib/auth/session.ts) and role/ban state from `profiles` in AdminBolt
 * PG. A Supabase client is still returned for callers that use it for
 * data access, but it carries NO Supabase session in that mode, so
 * RLS-scoped queries through it will see an anonymous caller. Routes
 * whose data layer has not moved to PG yet must not rely on it once
 * AUTH_PG is switched on (see the Batch 7 report).
 *
 * The guard never rejects on its own: banned/suspended/role decisions
 * stay with each caller, exactly as before, so flag-off behaviour is
 * unchanged route by route.
 */

export interface GuardUser {
  id: string;
  email: string | null;
  /** Display name: profiles.full_name, falling back to the auth name. */
  name: string | null;
  role: string;
  isBanned: boolean;
  isSuspended: boolean;
  emailVerified: boolean;
  createdAt: string | null;
}

export type GuardSupabase = Awaited<ReturnType<typeof createClient>>;

export interface GuardResult {
  user: GuardUser | null;
  supabase: GuardSupabase;
}

/**
 * Resolve the signed-in user for a page layout or API route.
 * AUTH_PG off = Supabase session (unchanged); AUTH_PG on = better-auth
 * session + PG profiles row.
 */
export async function getGuardUser(): Promise<GuardResult> {
  const supabase = await createClient();

  if (isAuthPgEnabled()) {
    // Lazy: pg/drizzle/better-auth load only in this branch.
    const { getSessionUser } = await import("./session");
    const sessionUser = await getSessionUser();
    if (!sessionUser) return { user: null, supabase };
    return {
      user: {
        id: sessionUser.id,
        email: sessionUser.email,
        name: sessionUser.fullName ?? sessionUser.name ?? null,
        role: sessionUser.role,
        isBanned: sessionUser.isBanned,
        isSuspended: sessionUser.isSuspended,
        emailVerified: sessionUser.emailVerified,
        createdAt: sessionUser.createdAt,
      },
      supabase,
    };
  }

  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) return { user: null, supabase };

  const { data: profile } = await supabase
    .from("profiles")
    .select("full_name, role, is_banned, is_suspended")
    .eq("id", user.id)
    .single();

  return {
    user: {
      id: user.id,
      email: user.email ?? null,
      name: profile?.full_name ?? null,
      role: profile?.role ?? "buyer",
      isBanned: profile?.is_banned === true,
      isSuspended: profile?.is_suspended === true,
      emailVerified: Boolean(user.email_confirmed_at),
      createdAt: user.created_at ?? null,
    },
    supabase,
  };
}

/**
 * Explicit ownership check for user-owned resources: the owner, or an
 * admin. Use instead of relying on RLS alone once identity comes from
 * better-auth (the Supabase client then has no session to enforce RLS).
 */
export function canAccessOwned(user: GuardUser, ownerId: string | null | undefined): boolean {
  return ownerId != null && (user.id === ownerId || user.role === "admin");
}
