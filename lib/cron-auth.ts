import { NextResponse } from "next/server";
import { verifyCronAuth } from "@/lib/cron-secret";

/**
 * Guard for every /api/cron/* route. Usage at the top of the handler:
 *
 *   const denied = requireCron(request);
 *   if (denied) return denied;
 *
 * The AdminBolt panel cron command must send the header itself, e.g.
 *   curl -fsS -H "Authorization: Bearer $CRON_SECRET" https://.../api/cron/<name>
 * Nothing adds it automatically. verifyCronAuth (lib/cron-secret.ts) fails
 * closed when CRON_SECRET is unset and compares fixed-length SHA-256
 * digests with timingSafeEqual, so the check is constant-time and never
 * leaks the secret or its length.
 */
export function requireCron(request: Request): NextResponse | null {
  const result = verifyCronAuth(request.headers.get("authorization"), process.env.CRON_SECRET);
  if (result === "ok") return null;

  if (result === "unconfigured") {
    // Fail closed, and say why in the server log (never the secret itself).
    console.error("Cron request rejected: CRON_SECRET is not configured on this deployment.");
    return NextResponse.json({ error: "Cron is not configured" }, { status: 500 });
  }
  return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
}
