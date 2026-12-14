import { NextResponse } from "next/server";
import { authRedirectTarget } from "@/lib/auth/redirect";

/**
 * Legacy callback URL kept as a safe internal redirect. Better-auth
 * handles its own callbacks under /api/auth/*; no code exchange here.
 */
export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const redirectTo = authRedirectTarget(searchParams);
  return NextResponse.redirect(`${origin}${redirectTo}`);
}
