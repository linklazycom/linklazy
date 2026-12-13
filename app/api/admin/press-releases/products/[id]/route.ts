import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";
import { pressReleaseProductSchema } from "@/lib/validators/press-release-product";

async function requireAdmin() {
  const { user, supabase } = await getGuardUser();
  if (!user) return { supabase, error: NextResponse.json({ error: "Not authenticated" }, { status: 401 }) };
  if (user.role !== "admin") return { supabase, error: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
  return { supabase };
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const access = await requireAdmin(); if (access.error) return access.error;
  const parsed = pressReleaseProductSchema.safeParse(await request.json());
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  const { id } = await params;
  const { data, error } = await access.supabase.from("press_release_products").update(parsed.data).eq("id", id).select("*").single();
  if (error) return NextResponse.json({ error: error.message }, { status: 500 });
  return NextResponse.json(data);
}
