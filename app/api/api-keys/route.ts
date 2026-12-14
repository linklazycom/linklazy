import { NextResponse } from "next/server";
import { z } from "zod";
import { requireLinkUser } from "@/lib/links/auth";
import { readJson } from "@/lib/links/http";
import { getLinkLimits } from "@/lib/links/server";
import { createApiKeyPg } from "@/lib/links/db";
import { cleanKeyName, cleanScopes, generateApiKey } from "@/lib/api/keys";

const schema = z.object({
  name: z.string().max(100),
  scopes: z.array(z.string().max(30)).max(5),
  expires_in_days: z.number().int().min(1).max(365).nullish(),
});

export async function POST(request: Request) {
  const gate = await requireLinkUser();
  if ("error" in gate) return gate.error;
  const parsed = schema.safeParse(await readJson(request, 5_000));
  const name = parsed.success ? cleanKeyName(parsed.data.name) : null;
  const scopes = parsed.success ? cleanScopes(parsed.data.scopes) : null;
  if (!parsed.success || !name) return NextResponse.json({ error: "Give the key a name.", field: "name" }, { status: 400 });
  if (!scopes) return NextResponse.json({ error: "Choose at least one permission.", field: "scopes" }, { status: 400 });

  let maxActive: number | null = null;
  if (!gate.ctx.isAdmin) {
    const limits = await getLinkLimits();
    if (limits.api_max_keys_per_user === 0) return NextResponse.json({ error: "API keys are not available right now." }, { status: 403 });
    maxActive = limits.api_max_keys_per_user;
  }

  const { key, prefix, hash } = generateApiKey();
  const expires = parsed.data.expires_in_days ? new Date(Date.now() + parsed.data.expires_in_days * 86_400_000) : null;
  let data;
  try {
    data = await createApiKeyPg({ userId: gate.ctx.userId, name, keyPrefix: prefix, keyHash: hash, scopes, expiresAt: expires, maxActive });
  } catch {
    return NextResponse.json({ error: "Could not create the key. Please try again." }, { status: 500 });
  }
  if (!data) {
    return NextResponse.json({ error: `You can have up to ${maxActive} active API keys. Revoke one first.` }, { status: 403 });
  }
  // The full key is returned exactly once; only its hash is stored.
  return NextResponse.json({ key, api_key: data }, { status: 201, headers: { "Cache-Control": "no-store" } });
}
