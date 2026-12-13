import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";

export async function POST(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const { user, supabase } = await getGuardUser();

  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });


  if (user.role !== "admin") {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { error } = await supabase
    .from("sites")
    .update({ status: "approved", rejection_reason: null })
    .eq("id", id);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  await supabase.from("admin_logs").insert({
    admin_id: user.id,
    action: "site_approved",
    target_table: "sites",
    target_id: id,
  });

  return NextResponse.json({ ok: true });
}
