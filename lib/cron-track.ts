import { createServiceClient } from "@/lib/supabase/service";
import { isDbWritesEnabled } from "@/lib/db/flag";

/**
 * Wraps a cron handler: after it answers, records when it finished and whether it succeeded in cron_runs
 * (shown in Admin > Operations). Recording is best effort and can never change the cron's own response.
 * Unauthorised calls (401/403) are NOT recorded, so a stranger cannot make a job look healthy or broken.
 * If a job is killed by a timeout it never gets to record, which correctly shows up as "late".
 */
export async function trackCron(name: string, run: () => Promise<Response>): Promise<Response> {
  const started = Date.now();
  let response: Response | null = null;
  let thrown: unknown = null;
  try {
    response = await run();
  } catch (error) {
    thrown = error;
  }
  const status = response ? response.status : 500;
  if (status !== 401 && status !== 403) {
    try {
      const now = new Date().toISOString();
      const ok = response !== null && response.ok;
      // Batch 9B: with DB_WRITES=on the cron jobs run on PG, so their
      // bookkeeping row goes to PG cron_runs too (lazy import; pg never
      // loads on the Supabase path).
      if (isDbWritesEnabled()) {
        const { recordCronRunPg } = await import("@/lib/db/cron");
        await recordCronRunPg({
          name,
          startedAt: new Date(started),
          finishedAt: new Date(now),
          ok,
          httpStatus: status,
          durationMs: Date.now() - started,
        });
        if (thrown) throw thrown;
        return response as Response;
      }
      await createServiceClient()
        .from("cron_runs")
        .upsert({
          name,
          last_started_at: new Date(started).toISOString(),
          last_finished_at: now,
          last_status: ok ? "ok" : "failed",
          last_http: status,
          last_duration_ms: Date.now() - started,
          ...(ok ? { last_ok_at: now } : {}),
        }, { onConflict: "name" });
    } catch {
      // never break the job because of bookkeeping
    }
  }
  if (thrown) throw thrown;
  return response as Response;
}
