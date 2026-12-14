import { NextResponse } from "next/server";
import { z } from "zod";
import { eq } from "drizzle-orm";
import { requireAdmin } from "@/lib/require-admin";
import { getDb } from "@/lib/db/client";
import { adminLogs, projects } from "@/lib/db/schema";
import { recheckAdminPg } from "@/lib/projects/queries";
import { readJson } from "@/lib/links/http";
import { cleanText } from "@/lib/links/fields";
import { notifyProjectOwner } from "@/lib/projects/suspension";

const schema = z.object({ action: z.enum(["suspend", "restore"]), note: z.string().max(500).nullish() });

/**
 * Admin pause / restore of one project (Batch 23B).
 * Batch E2: AdminBolt PG. requireAdmin plus a PG role re-check
 * (banned/suspended refused); the pause and its audit log commit in
 * one transaction, the owner email stays best-effort after it.
 */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Project not found." }, { status: 404 });
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  if (!(await recheckAdminPg(admin.adminId))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const parsed = schema.safeParse(await readJson(request, 10_000));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });
  const { action } = parsed.data;
  const note = cleanText(parsed.data.note, 500);

  let project: { id: string; userId: string; name: string; domain: string } | null;
  try {
    project = await getDb().transaction(async (tx) => {
      const [row] = await tx
        .select({ id: projects.id, userId: projects.userId, name: projects.name, domain: projects.domain })
        .from(projects)
        .where(eq(projects.id, id))
        .limit(1)
        .for("update");
      if (!row) return null;
      const patch =
        action === "suspend"
          ? { suspendedAt: new Date(), suspendedReason: note, suspendedBy: admin.adminId, updatedAt: new Date() }
          : { suspendedAt: null, suspendedReason: null, suspendedBy: null, updatedAt: new Date() };
      await tx.update(projects).set(patch).where(eq(projects.id, id));
      await tx.insert(adminLogs).values({
        adminId: admin.adminId,
        action: action === "suspend" ? "project_suspend" : "project_restore",
        targetTable: "projects",
        targetId: id,
        metadata: { domain: row.domain, note },
      });
      return row;
    });
  } catch {
    return NextResponse.json({ error: "Could not update the project." }, { status: 500 });
  }
  if (!project) return NextResponse.json({ error: "Project not found." }, { status: 404 });

  // Tell the owner (best effort; the pause itself never depends on the email).
  const emailSent = await notifyProjectOwner(project.userId, action, { name: project.name, note });
  return NextResponse.json({ ok: true, emailSent });
}
