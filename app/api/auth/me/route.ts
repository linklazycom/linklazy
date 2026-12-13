import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";
export const dynamic = "force-dynamic";
export async function GET() {
  const { user } = await getGuardUser();
  return NextResponse.json({ user });
}
