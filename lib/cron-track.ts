import { sanitizeError } from "@/lib/task-utils";

/**
 * Wraps a cron handler: after it answers, records when it finished and whether it succeeded in cron_runs
 * (shown in Admin > Operations). Recording is best effort and can never change the cron's own response.
 * Unauthorised calls (401/403) are NOT recorded, so a stranger cannot make a job look healthy or broken.
 * If a job is killed mid-run it never gets to record, which correctly shows up as "late".
 *
 * Batch F: AdminBolt PostgreSQL only (lazy-imported, so this wrapper stays
 * pg-free at import time), and a handler that throws is no longer rethrown
 * into the framework's error page — the sanitized message goes to the server
 * log, the run is recorded as failed, and the caller gets a plain 500 with
 * no DB or provider text in it.
 */
export async function trackCron(name: string, run: () => Promise<Response>): Promise<Response> {
  const started = Date.now();
  let response: Response;
  try {
    response = await run();
  } catch (error) {
    console.error(`cron ${name} failed:`, sanitizeError(error));
    response = Response.json({ error: "Cron job failed" }, { status: 500 });
  }
  const status = response.status;
  if (status !== 401 && status !== 403) {
    try {
      const { recordCronRunPg } = await import("@/lib/db/cron");
      await recordCronRunPg({
        name,
        startedAt: new Date(started),
        finishedAt: new Date(),
        ok: response.ok,
        httpStatus: status,
        durationMs: Date.now() - started,
      });
    } catch (error) {
      // Never break the job because of bookkeeping, but do not hide it either:
      // a missing cron_runs row is exactly what makes a job look "never run".
      console.error(`cron ${name}: could not record the run:`, sanitizeError(error));
    }
  }
  return response;
}
