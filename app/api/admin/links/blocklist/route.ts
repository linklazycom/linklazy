import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";
import { adminBlocklistAddPg, adminBlocklistRemovePg, LinkDbError } from "@/lib/links/db";
import { readJson } from "@/lib/links/http";
import { validateSlug } from "@/lib/links/slug";
import { cleanText } from "@/lib/links/fields";
import { clearLinkConfigCache } from "@/lib/links/server";
import { normalizeBlockDomain } from "@/lib/links/blocklist";

const addSchema = z.object({
  kind: z.enum(["domain", "slug"]),
  value: z.string().min(1).max(200),
  reason: z.string().max(300).nullish(),
});

export async function POST(request: Request) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const { adminId } = admin;

  const parsed = addSchema.safeParse(await readJson(request, 10_000));
  if (!parsed.success) return NextResponse.json({ error: "Invalid request." }, { status: 400 });

  let value: string;
  if (parsed.data.kind === "domain") {
    const d = normalizeBlockDomain(parsed.data.value);
    if (!d) return NextResponse.json({ error: "Enter a valid domain, e.g. example.com." }, { status: 400 });
    value = d;
  } else {
    const s = validateSlug(parsed.data.value);
    // A reserved slug is already unusable, so blocking it again would just be noise.
    if (!s.ok && s.error !== "reserved") return NextResponse.json({ error: s.message }, { status: 400 });
    value = s.ok ? s.slug : parsed.data.value.trim().toLowerCase();
  }

  try {
    await adminBlocklistAddPg({ adminId, kind: parsed.data.kind, value, reason: cleanText(parsed.data.reason, 300) });
  } catch (err) {
    if (err instanceof LinkDbError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not add to the blocklist." }, { status: 500 });
  }
  clearLinkConfigCache();
  return NextResponse.json({ ok: true, value });
}

export async function DELETE(request: Request) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const { adminId } = admin;

  const id = new URL(request.url).searchParams.get("id") ?? "";
  if (!z.string().uuid().safeParse(id).success) return NextResponse.json({ error: "Invalid id." }, { status: 400 });

  try {
    await adminBlocklistRemovePg(adminId, id);
  } catch (err) {
    if (err instanceof LinkDbError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not remove the entry." }, { status: 500 });
  }
  clearLinkConfigCache();
  return NextResponse.json({ ok: true });
}
