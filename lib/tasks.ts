import { and, asc, eq, inArray, lte, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { taskLogs, tasks } from "@/lib/db/schema";
import { computeBackoffMs, sanitizeError } from "@/lib/task-utils";

/**
 * Minimal background-task queue on top of the `tasks` table.
 * Features register a handler per task type; `runDueTasks` claims due
 * tasks atomically, runs them, and handles retries with exponential
 * backoff. Errors are sanitized before they are stored.
 *
 * Batch E2: AdminBolt PostgreSQL. The old claim_next_task RPC is
 * reimplemented here with the same semantics (stale "running" tasks
 * re-queued or failed, then one due task claimed FOR UPDATE SKIP
 * LOCKED) so no database function has to exist. Exports and row shape
 * are unchanged for the backlink and domain handlers and both runners
 * (admin trigger and the run-tasks cron). Raw DB errors are never
 * thrown to callers.
 */
export interface TaskRow {
  id: string;
  type: string;
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
  user_id: string | null;
  project_id: string | null;
  payload: Record<string, unknown>;
  result: Record<string, unknown> | null;
  attempts: number;
  max_attempts: number;
  run_at: string;
  idempotency_key: string | null;
  last_error: string | null;
}

export type TaskHandler = (task: TaskRow) => Promise<Record<string, unknown> | void>;

const handlers = new Map<string, TaskHandler>();

export function registerTaskHandler(type: string, handler: TaskHandler) {
  handlers.set(type, handler);
}

export interface EnqueueInput {
  type: string;
  userId?: string | null;
  projectId?: string | null;
  payload?: Record<string, unknown>;
  /** Same key => same task. Makes retries/double-clicks safe. */
  idempotencyKey?: string;
  runAt?: Date;
  maxAttempts?: number;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function pgCode(err: unknown): string | undefined {
  const e = err as { code?: string; cause?: { code?: string } } | null;
  return e?.cause?.code ?? e?.code;
}

export async function enqueueTask(input: EnqueueInput): Promise<{ id: string; created: boolean }> {
  for (const id of [input.userId, input.projectId]) {
    if (id != null && !UUID_RE.test(id)) throw new Error("Could not enqueue task");
  }
  try {
    const [row] = await getDb()
      .insert(tasks)
      .values({
        type: input.type,
        userId: input.userId ?? null,
        projectId: input.projectId ?? null,
        payload: input.payload ?? {},
        idempotencyKey: input.idempotencyKey ?? null,
        runAt: input.runAt ?? new Date(),
        maxAttempts: input.maxAttempts ?? 3,
      })
      .returning({ id: tasks.id });
    return { id: row.id, created: true };
  } catch (err) {
    // Unique violation on idempotency_key: return the task that already exists.
    if (pgCode(err) === "23505" && input.idempotencyKey) {
      const [existing] = await getDb()
        .select({ id: tasks.id })
        .from(tasks)
        .where(eq(tasks.idempotencyKey, input.idempotencyKey))
        .limit(1);
      if (existing) return { id: existing.id, created: false };
    }
    throw new Error("Could not enqueue task");
  }
}

async function logTask(taskId: string, level: "info" | "error", message: string) {
  try {
    await getDb().insert(taskLogs).values({ taskId, level, message: sanitizeError(message, 500) });
  } catch {
    /* a log failure never changes the task outcome */
  }
}

function toTaskRow(r: typeof tasks.$inferSelect): TaskRow {
  return {
    id: r.id,
    type: r.type,
    status: r.status as TaskRow["status"],
    user_id: r.userId,
    project_id: r.projectId,
    payload: (r.payload ?? {}) as Record<string, unknown>,
    result: (r.result ?? null) as Record<string, unknown> | null,
    attempts: r.attempts,
    max_attempts: r.maxAttempts,
    run_at: r.runAt.toISOString(),
    idempotency_key: r.idempotencyKey,
    last_error: r.lastError,
  };
}

/** claim_next_task, same rules: stale runners first, then SKIP LOCKED. */
async function claimNextTask(types: string[] | undefined, staleAfterMinutes = 10): Promise<TaskRow | null> {
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`
      update public.tasks
         set status      = case when attempts >= max_attempts then 'failed' else 'queued' end,
             finished_at = case when attempts >= max_attempts then now() else finished_at end,
             locked_at   = null,
             last_error  = 'Runner stopped before finishing',
             updated_at  = now()
       where status = 'running'
         and locked_at < now() - make_interval(mins => ${staleAfterMinutes})
    `);
    const [due] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.status, "queued"),
          lte(tasks.runAt, new Date()),
          types?.length ? inArray(tasks.type, types) : undefined
        )
      )
      .orderBy(asc(tasks.runAt))
      .limit(1)
      .for("update", { skipLocked: true });
    if (!due) return null;
    const [row] = await tx
      .update(tasks)
      .set({
        status: "running",
        attempts: sql`${tasks.attempts} + 1`,
        lockedAt: new Date(),
        startedAt: sql`coalesce(${tasks.startedAt}, now())`,
        updatedAt: new Date(),
      })
      .where(eq(tasks.id, due.id))
      .returning();
    return row ? toTaskRow(row) : null;
  });
}

export interface RunSummary {
  claimed: number;
  succeeded: number;
  retried: number;
  failed: number;
}

export async function runDueTasks(options: { limit?: number; maxMs?: number; types?: string[] } = {}): Promise<RunSummary> {
  const limit = Math.min(1000, Math.max(1, Math.floor(options.limit ?? 5)));
  const deadline = Date.now() + (options.maxMs ?? 50_000);
  const db = getDb();
  const summary: RunSummary = { claimed: 0, succeeded: 0, retried: 0, failed: 0 };

  while (summary.claimed < limit && Date.now() < deadline) {
    let task: TaskRow | null;
    try {
      task = await claimNextTask(options.types);
    } catch {
      throw new Error("Could not claim a task");
    }
    if (!task) break;
    summary.claimed++;

    const handler = handlers.get(task.type);
    if (!handler) {
      await db
        .update(tasks)
        .set({
          status: "failed",
          lastError: `No handler registered for task type "${task.type}"`,
          finishedAt: new Date(),
          lockedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(tasks.id, task.id));
      await logTask(task.id, "error", `No handler registered for "${task.type}"`);
      summary.failed++;
      continue;
    }

    try {
      const result = await handler(task);
      await db
        .update(tasks)
        .set({
          status: "succeeded",
          result: result ?? null,
          lastError: null,
          finishedAt: new Date(),
          lockedAt: null,
          updatedAt: new Date(),
        })
        .where(eq(tasks.id, task.id));
      await logTask(task.id, "info", "Succeeded");
      summary.succeeded++;
    } catch (err) {
      const message = sanitizeError(err);
      const outOfAttempts = task.attempts >= task.max_attempts;
      await db
        .update(tasks)
        .set(
          outOfAttempts
            ? { status: "failed", lastError: message, finishedAt: new Date(), lockedAt: null, updatedAt: new Date() }
            : {
                status: "queued",
                lastError: message,
                runAt: new Date(Date.now() + computeBackoffMs(task.attempts)),
                lockedAt: null,
                updatedAt: new Date(),
              }
        )
        .where(eq(tasks.id, task.id));
      await logTask(task.id, "error", `${outOfAttempts ? "Failed" : "Will retry"}: ${message}`);
      if (outOfAttempts) summary.failed++;
      else summary.retried++;
    }
  }

  return summary;
}
