import { getGuardUser } from "@/lib/auth/guard";

/**
 * Returns the calling admin's user id if they're authenticated and have
 * role='admin' and are not banned, otherwise a ready-to-send error.
 * Identity/role come from lib/auth/guard.ts (better-auth + PG profiles).
 * Routes that write re-check the admin inside their PG transaction.
 */
export async function requireAdmin(): Promise<
  | { error: { message: string; status: 401 | 403 } }
  | { adminId: string; adminEmail: string | null }
> {
  const { user } = await getGuardUser();
  if (!user) {
    return { error: { message: "Not authenticated", status: 401 as const } };
  }
  if (user.role !== "admin" || user.isBanned) {
    return { error: { message: "Forbidden", status: 403 as const } };
  }
  return { adminId: user.id, adminEmail: user.email };
}
