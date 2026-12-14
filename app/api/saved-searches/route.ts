import { NextResponse } from "next/server";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { getDb } from "@/lib/db/client";
import { savedSearches } from "@/lib/db/schema";

const savedSearchSchema = z.object({
  name: z.string().trim().max(200).optional(),
  filters: z.record(z.string(), z.unknown()),
  email_alerts: z.boolean().default(true),
});

export async function POST(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  const parsed = savedSearchSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  try {
    await getDb().insert(savedSearches).values({ userId: user.id, name: parsed.data.name || null, filters: parsed.data.filters, emailAlerts: parsed.data.email_alerts });
  } catch {
    return NextResponse.json({ error: "Could not save this search." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
