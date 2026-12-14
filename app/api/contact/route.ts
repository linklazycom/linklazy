import { NextResponse } from "next/server";
import { z } from "zod";
import { checkRateLimit, getRequestIp } from "@/lib/rate-limit";
import { getDb } from "@/lib/db/client";
import { contactMessages } from "@/lib/db/schema";

const contactSchema = z.object({
  name: z.string().trim().min(1).max(200),
  email: z.string().trim().email(),
  message: z.string().trim().min(1).max(3000),
});

/** Batch C: AdminBolt PG, no Supabase fallback (flags are on in production). */
export async function POST(request: Request) {
  const ip = getRequestIp(request);
  const { allowed } = await checkRateLimit("contact", ip, { max: 5, windowMinutes: 60 });
  if (!allowed) return NextResponse.json({ error: "Too many messages sent. Please try again later." }, { status: 429 });
  const parsed = contactSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  try {
    await getDb().insert(contactMessages).values(parsed.data);
  } catch {
    return NextResponse.json({ error: "Could not send your message. Please try again." }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
