import { and, asc, eq, isNull, lt, or, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { backlinks, profiles } from "@/lib/db/schema";
import { isProjectSuspended } from "@/lib/projects/suspension";
import { enqueueTask, type TaskRow } from "@/lib/tasks";
import { isBacklinkMonitorOn } from "@/lib/backlinks/feature";
import { backlinkFields, runAndStoreCheck, toBacklinkRow } from "@/lib/backlinks/service";
import { decideBacklinkNotice, sendBacklinkNotice } from "@/lib/backlinks/notify";

/** Scheduled monitoring on top of the background-task queue (Batch 13; Batch E2: AdminBolt PG). */
export const BACKLINK_TASK = "backlink.check";
/** A monitored backlink is due when its last check is older than this (the cron runs once a day). */
export const DUE_AFTER_HOURS = 20;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Queues one task per due backlink. The idempotency key (backlink + day) means a double cron run never double-checks. */
export async function enqueueDueBacklinkChecks(limit = 150): Promise<{ due: number; enqueued: number }> {
  const bounded = Math.min(500, Math.max(1, Math.floor(limit)));
  const before = new Date(Date.now() - DUE_AFTER_HOURS * 3_600_000);
  const data = await getDb()
    .select({ id: backlinks.id, userId: backlinks.userId, projectId: backlinks.projectId })
    .from(backlinks)
    .where(and(eq(backlinks.monitoring, true), or(isNull(backlinks.lastCheckedAt), lt(backlinks.lastCheckedAt, before))))
    .orderBy(sql`${backlinks.lastCheckedAt} asc nulls first`, asc(backlinks.id))
    .limit(bounded);
  const day = new Date().toISOString().slice(0, 10);
  let enqueued = 0;
  for (const b of data) {
    try {
      const r = await enqueueTask({
        type: BACKLINK_TASK,
        userId: b.userId,
        projectId: b.projectId ?? null,
        payload: { backlinkId: b.id },
        idempotencyKey: `backlink:${b.id}:${day}`,
        maxAttempts: 2,
      });
      if (r.created) enqueued++;
    } catch {
      /* one bad insert must not stop the others */
    }
  }
  return { due: data.length, enqueued };
}

let featureCache: { at: number; on: boolean } | null = null;
async function featureOn(): Promise<boolean> {
  if (featureCache && Date.now() - featureCache.at < 60_000) return featureCache.on;
  const on = await isBacklinkMonitorOn();
  featureCache = { at: Date.now(), on };
  return on;
}

/** Task handler: checks one backlink. Expected failures (page down, blocked...) are results, not errors. */
export async function handleBacklinkCheckTask(task: TaskRow): Promise<Record<string, unknown>> {
  const id = typeof task.payload?.backlinkId === "string" ? task.payload.backlinkId : null;
  if (!id || !UUID_RE.test(id)) return { skipped: "no_backlink_id" };
  if (!(await featureOn())) return { skipped: "feature_off" };

  const db = getDb();
  const [found] = await db
    .select({ ...backlinkFields, lostNotifiedAt: backlinks.lostNotifiedAt })
    .from(backlinks)
    .where(eq(backlinks.id, id))
    .limit(1);
  if (!found) return { skipped: "deleted" };
  const { lostNotifiedAt: lostAt, ...fields } = found;
  const row = toBacklinkRow(fields);
  // A task queued for one owner never checks a row that is no longer theirs.
  if (task.user_id && task.user_id !== row.user_id) return { skipped: "owner_mismatch" };
  if (!row.monitoring) return { skipped: "monitoring_off" };
  // A paused project makes no outside requests until an admin restores it.
  if (row.project_id && (await isProjectSuspended(row.project_id))) return { skipped: "project_paused" };

  const [profile] = await db
    .select({ isBanned: profiles.isBanned, isSuspended: profiles.isSuspended })
    .from(profiles)
    .where(eq(profiles.id, row.user_id))
    .limit(1);
  if (profile?.isBanned || profile?.isSuspended) return { skipped: "owner_restricted" };

  const r = await runAndStoreCheck(row, "scheduled");

  // Tell the owner when a link is lost (2 misses in a row) or comes back. Never affects the check itself.
  let notice: string | null = null;
  const kind = decideBacklinkNotice({ prevStatus: row.status, newStatus: r.outcome.status, lostNotifiedAt: lostAt?.toISOString() ?? null });
  if (kind) {
    await sendBacklinkNotice(row, kind);
    try {
      await db
        .update(backlinks)
        .set({ lostNotifiedAt: kind === "lost" ? new Date() : null })
        .where(and(eq(backlinks.id, id), eq(backlinks.userId, row.user_id)));
    } catch {
      /* the notice marker can be retried by the next check */
    }
    notice = kind;
  }
  return { status: r.outcome.status, reason: r.outcome.reason, ...(notice ? { notice } : {}) };
}
