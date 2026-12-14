import { NextResponse } from "next/server";
import { createClient } from "@/lib/supabase/server";
import { authRedirectTarget } from "@/lib/auth/redirect";

export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const code = searchParams.get("code");
  // ?next= and ?redirect= both work; internal paths only.
  const redirectTo = authRedirectTarget(searchParams);

  if (code) {
    const supabase = await createClient();
    await supabase.auth.exchangeCodeForSession(code);
  }

  return NextResponse.redirect(`${origin}${redirectTo}`);
}
