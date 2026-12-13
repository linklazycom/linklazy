import { NextResponse, type NextRequest } from "next/server";
import { decideGate, toolForPath } from "@/lib/features/registry";
import { getToolFlags } from "@/lib/features/gate";

/**
 * Proxy (middleware) gate for AUTH_PG mode — migration Batch 7.
 *
 * Deliberately lightweight and pg-free: this runs on EVERY request, and
 * pulling pg/drizzle/better-auth into the proxy bundle is what caused
 * deploy-bundle 500s earlier in the migration. So the proxy only checks
 * that a better-auth session cookie is PRESENT (cookie name from
 * better-auth defaults: "<prefix>.session_token", "__Secure-" prefixed
 * on https). It does NOT validate the session, role, or ban state —
 * that full check happens in the dashboard/admin layouts and in every
 * API guard via lib/auth/guard.ts, which lazy-loads better-auth there.
 * A forged/expired cookie therefore only gets as far as the layout,
 * which redirects to /login; no data is served on cookie presence alone.
 *
 * Known trade-off: the tool on/off gate below cannot exempt admins
 * (role is unknown here), so in AUTH_PG mode a switched-off tool is
 * closed to admins too at the proxy. Ordinary users are gated exactly
 * as before.
 */

const SESSION_COOKIE_NAMES = [
  "better-auth.session_token",
  "__Secure-better-auth.session_token",
] as const;

export function hasBetterAuthSessionCookie(request: NextRequest): boolean {
  return SESSION_COOKIE_NAMES.some((name) => {
    const value = request.cookies.get(name)?.value;
    return typeof value === "string" && value.length > 0;
  });
}

export async function authPgProxyGate(request: NextRequest): Promise<NextResponse> {
  const path = request.nextUrl.pathname;
  const isDashboard = path.startsWith("/dashboard");
  const isAdmin = path.startsWith("/admin");
  const hasSessionCookie = hasBetterAuthSessionCookie(request);

  if ((isDashboard || isAdmin) && !hasSessionCookie) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("redirect", path);
    return NextResponse.redirect(url);
  }

  // Tool switches: same decision as the Supabase path, except role is
  // unknown here so admins are not exempted (see header note).
  if (hasSessionCookie && toolForPath(path)) {
    const flags = await getToolFlags();
    const hit = toolForPath(path)!;
    if (flags[hit.tool.flagKey] === false) {
      const gate = decideGate(path, undefined, flags);
      if (gate.action === "redirect") {
        const url = request.nextUrl.clone();
        url.pathname = "/dashboard/unavailable";
        url.search = "";
        url.searchParams.set("tool", hit.tool.id);
        return NextResponse.redirect(url);
      }
      if (gate.action === "block") {
        return NextResponse.json(
          { error: "This tool is currently switched off.", unavailable: true },
          { status: 503 }
        );
      }
    }
  }

  return NextResponse.next();
}
