/**
 * Unified auth guard — PostgreSQL only (Batch G).
 * Identity comes from the better-auth session (lib/auth/session.ts,
 * lazy-imported so pg/drizzle/better-auth stay out of bundles that only
 * need the types) and role/ban state from `profiles` in AdminBolt PG.
 * The guard never rejects on its own: banned/suspended/role decisions
 * stay with each caller. Without DATABASE_URL there is no session to
 * resolve, so the caller sees a guest rather than a crash.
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

export interface GuardResult {
  user: GuardUser | null;
}

export async function getGuardUser(): Promise<GuardResult> {
  if (!process.env.DATABASE_URL) return { user: null };
  const { getSessionUser } = await import("./session");
  const sessionUser = await getSessionUser();
  if (!sessionUser) return { user: null };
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
  };
}

/**
 * Explicit ownership check for user-owned resources: the owner, or an
 * admin. Identity comes from better-auth; there is no RLS to rely on.
 */
export function canAccessOwned(user: GuardUser, ownerId: string | null | undefined): boolean {
  return ownerId != null && (user.id === ownerId || user.role === "admin");
}
