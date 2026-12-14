import { and, count, eq, gte, sql } from "drizzle-orm";
import { getDb } from "@/lib/db/client";
import { rateLimitEvents } from "@/lib/db/schema";

/**
 * Simple DB-backed rate limiter for public, unauthenticated write routes
 * (contact form, guest support tickets) where there's no user_id to key
 * off of — only a request IP. Not meant for high-traffic hot paths; this
 * is a spam-prevention floor, not a general-purpose limiter.
 * Batch G: AdminBolt PostgreSQL, same advisory-lock transaction as
 * lib/growth/server.ts so parallel requests cannot all pass the count
 * check before any records its event.
 */
export async function checkRateLimit(
  bucket: string,
  identifier: string,
  opts: { max: number; windowMinutes: number }
): Promise<{ allowed: boolean }> {
  const since = new Date(Date.now() - opts.windowMinutes * 60 * 1000);
  return getDb().transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(hashtextextended(${`${bucket}:${identifier}`}, 0))`,
    );
    const [row] = await tx
      .select({ n: count() })
      .from(rateLimitEvents)
      .where(
        and(
          eq(rateLimitEvents.bucket, bucket),
          eq(rateLimitEvents.identifier, identifier),
          gte(rateLimitEvents.createdAt, since),
        ),
      );
    if (Number(row?.n ?? 0) >= opts.max) return { allowed: false };
    await tx.insert(rateLimitEvents).values({ bucket, identifier });
    return { allowed: true };
  });
}

/**
 * Best-effort request IP extraction behind the Cloudflare/AdminBolt
 * proxy. Falls back to a constant so a missing header degrades to
 * "one shared bucket" instead of throwing.
 */
export function getRequestIp(request: Request): string {
  const forwarded = request.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim();
  return request.headers.get("x-real-ip") ?? "unknown";
}
