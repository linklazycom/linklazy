import { headers } from "next/headers";
import { eq } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { profiles } from "@/lib/db/schema";
import { getAuth } from "./index";

/**
 * Session helpers for the post-cutover app (migration Batch 2).
 * Role/ban state stays in `profiles` (single source of truth shared
 * with the legacy schema), not in better-auth user fields.
 */

export interface SessionUser {
  id: string;
  email: string;
  name: string;
  /** profiles.full_name (PG), null when unset/no profile row yet. */
  fullName: string | null;
  role: string;
  isBanned: boolean;
  isSuspended: boolean;
  emailVerified: boolean;
  /** ISO timestamp of the better-auth account creation, when known. */
  createdAt: string | null;
}

export async function getSessionUser(): Promise<SessionUser | null> {
  const session = await getAuth().api.getSession({ headers: await headers() });
  if (!session?.user) return null;
  const rows = await getDb()
    .select({
      fullName: profiles.fullName,
      role: profiles.role,
      isBanned: profiles.isBanned,
      isSuspended: profiles.isSuspended,
    })
    .from(profiles)
    .where(eq(profiles.id, session.user.id))
    .limit(1);
  const profile = rows[0];
  return {
    id: session.user.id,
    email: session.user.email,
    name: session.user.name,
    fullName: profile?.fullName ?? null,
    role: profile?.role ?? "buyer",
    isBanned: profile?.isBanned ?? false,
    isSuspended: profile?.isSuspended ?? false,
    emailVerified: session.user.emailVerified ?? false,
    createdAt: session.user.createdAt ? new Date(session.user.createdAt).toISOString() : null,
  };
}

export class AuthError extends Error {
  status: 401 | 403;
  constructor(message: string, status: 401 | 403) {
    super(message);
    this.status = status;
  }
}

/** Throws AuthError(401) when signed out, AuthError(403) when banned. */
export async function requireUser(): Promise<SessionUser> {
  const user = await getSessionUser();
  if (!user) throw new AuthError("Not authenticated", 401);
  if (user.isBanned) throw new AuthError("Account banned", 403);
  return user;
}

/** Throws AuthError(401/403) unless the caller is a non-banned admin. */
export async function requireAdmin(): Promise<SessionUser> {
  const user = await requireUser();
  if (user.role !== "admin") throw new AuthError("Forbidden", 403);
  return user;
}
