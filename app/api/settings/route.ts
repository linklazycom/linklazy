import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";
import { validateSetting } from "@/lib/setting-rules";

export async function POST(request: Request) {
  const { user, supabase } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });

  if (user.role !== "admin") return NextResponse.json({ error: "Forbidden" }, { status: 403 });

  const { key, value } = await request.json();
  if (!key) return NextResponse.json({ error: "Missing key" }, { status: 400 });
  const checked = validateSetting(String(key), value);
  if (!checked.ok) return NextResponse.json({ error: checked.error }, { status: 400 });

  const { error } = await supabase
    .from("site_settings")
    .upsert({ key, value: checked.value, updated_by: user.id, updated_at: new Date().toISOString() });

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json({ ok: true });
}
