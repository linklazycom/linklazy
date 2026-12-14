import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { recheckAdminPg } from "@/lib/projects/queries";
import { runDueTasks } from "@/lib/tasks";
import "@/lib/backlinks/register";
import "@/lib/domains/register";

// Manual trigger for the background-task runner (admin only). The scheduled
// version is /api/cron/run-tasks (Batch 13).
export const maxDuration = 60;

export async function POST() {
  const auth = await requireAdmin();
  if ("error" in auth) return NextResponse.json({ error: auth.error.message }, { status: auth.error.status });
  if (!(await recheckAdminPg(auth.adminId))) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  try {
    return NextResponse.json({ ok: true, summary: await runDueTasks({ limit: 5, maxMs: 45_000 }) });
  } catch {
    // Never echo a raw DB/handler error to the client.
    return NextResponse.json({ error: "Task run failed" }, { status: 500 });
  }
}
