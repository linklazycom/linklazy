import { getAuth } from "@/lib/auth";

/**
 * better-auth handler (migration Batch 2). Additive route: the live
 * Supabase login/register pages are unchanged until cutover. Requests
 * here fail closed until DATABASE_URL + BETTER_AUTH_SECRET are set on
 * AdminBolt and the auth tables exist.
 */
export async function GET(request: Request) {
  return getAuth().handler(request);
}

export async function POST(request: Request) {
  return getAuth().handler(request);
}
