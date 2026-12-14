import { NextResponse } from "next/server";
import { and, eq } from "drizzle-orm";
import { requireAdmin } from "@/lib/require-admin";
import { getDb } from "@/lib/db/client";
import { adminLogs, tasks } from "@/lib/db/schema";
import { recheckAdminPg, UUID_RE } from "@/lib/projects/queries";

/**
 * Retry a failed background task: back to the queue with fresh attempts.
 * Only "failed" tasks can be retried. Batch E2: AdminBolt PG, PG admin
 * re-check, retry + audit log in one transaction.
 */
export async function POST(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  if (!(await recheckAdminPg(admin.adminId))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const { id } = await params;
  if (!UUID_RE.test(id)) return NextResponse.json({ error: "Invalid id." }, { status: 400 });

  let retried: boolean;
  try {
    retried = await getDb().transaction(async (tx) => {
      const rows = await tx
        .update(tasks)
        .set({ status: "queued", attempts: 0, runAt: new Date(), lockedAt: null, finishedAt: null, lastError: null, updatedAt: new Date() })
        .where(and(eq(tasks.id, id), eq(tasks.status, "failed")))
        .returning({ id: tasks.id });
      if (rows.length === 0) return false;
      await tx.insert(adminLogs).values({ adminId: admin.adminId, action: "task_retry", targetTable: "tasks", targetId: id, metadata: {} });
      return true;
    });
  } catch {
    return NextResponse.json({ error: "Could not retry this task." }, { status: 500 });
  }
  if (!retried) return NextResponse.json({ error: "Only a failed task can be retried." }, { status: 409 });
  return NextResponse.json({ ok: true });
}
