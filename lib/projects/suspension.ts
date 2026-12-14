import { sendEmail } from "@/lib/email";

/**
 * A project an admin has paused (Batch 23B). A paused project cannot start new work that costs us money or reaches outside
 * (Opportunity searches, AI drafts, new backlink monitors) and cannot be deleted until it is restored. What the owner already saved
 * stays visible. The mark lives in projects.suspended_at (SQL 071).
 *
 * Batch E2: AdminBolt PostgreSQL. The old first argument was a legacy
 * database client; it is accepted (and ignored) so callers in other
 * subsystems keep compiling while they are converted separately.
 */
export const PROJECT_PAUSED_MESSAGE = "This project was paused by the LinkLazy team. Please contact support if you think this is a mistake.";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True only when the project is paused. Any error counts as "not paused": the tools keep working (unchanged). */
export async function isProjectSuspended(dbOrId: unknown, maybeId?: string): Promise<boolean> {
  const projectId = maybeId ?? (typeof dbOrId === "string" ? dbOrId : "");
  if (!UUID_RE.test(projectId)) return false;
  try {
    // Lazy so the pure email builder stays unit-testable without pg.
    const [{ eq }, { getDb }, { projects }] = await Promise.all([
      import("drizzle-orm"), import("@/lib/db/client"), import("@/lib/db/schema"),
    ]);
    const [row] = await getDb()
      .select({ suspendedAt: projects.suspendedAt })
      .from(projects)
      .where(eq(projects.id, projectId))
      .limit(1);
    return Boolean(row?.suspendedAt);
  } catch {
    return false;
  }
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Pure: the email a project owner gets when an admin pauses or restores a project. */
export function buildProjectNoticeEmail(kind: "suspend" | "restore", input: { name: string; note?: string | null; siteUrl: string }): { subject: string; html: string } {
  const name = escapeHtml(input.name);
  const note = input.note ? `<p><strong>Reason:</strong> ${escapeHtml(input.note)}</p>` : "";
  if (kind === "suspend") {
    return {
      subject: "One of your projects was paused",
      html: `<p>Your project <strong>${name}</strong> was paused by the LinkLazy team. While it is paused it cannot run new searches, drafts or monitors.</p>${note}<p>If you think this was a mistake, please contact us and we will review it.</p><p><a href="${input.siteUrl}/dashboard/support">Contact support</a></p>`,
    };
  }
  return { subject: "Your project is active again", html: `<p>Your project <strong>${name}</strong> is active again after review.</p>${note}` };
}

/** Best-effort email to the project owner. Never throws; returns whether it was sent. */
export async function notifyProjectOwner(userId: string, kind: "suspend" | "restore", input: { name: string; note?: string | null }): Promise<boolean>;
export async function notifyProjectOwner(legacyClient: unknown, userId: string, kind: "suspend" | "restore", input: { name: string; note?: string | null }): Promise<boolean>;
export async function notifyProjectOwner(...args: unknown[]): Promise<boolean> {
  const [userId, kind, input] = (args.length === 4 ? args.slice(1) : args) as [
    string,
    "suspend" | "restore",
    { name: string; note?: string | null },
  ];
  try {
    if (!UUID_RE.test(userId)) return false;
    const [{ eq }, { getDb }, { authUser }] = await Promise.all([
      import("drizzle-orm"), import("@/lib/db/client"), import("@/lib/auth/schema"),
    ]);
    const [row] = await getDb().select({ email: authUser.email }).from(authUser).where(eq(authUser.id, userId)).limit(1);
    if (!row?.email) return false;
    const mail = buildProjectNoticeEmail(kind, { ...input, siteUrl: process.env.NEXT_PUBLIC_SITE_URL ?? "https://linklazy.com" });
    return (await sendEmail({ to: row.email, subject: mail.subject, html: mail.html })).ok;
  } catch {
    return false;
  }
}
