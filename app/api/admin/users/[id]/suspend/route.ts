import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { isAuthPgEnabled } from "@/lib/db/flag";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: targetId } = await params;
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const { adminId, supabase } = admin;

  const { suspended } = await request.json();

  // Batch 9B: AUTH_PG=on updates PG profiles + admin_logs.
  if (isAuthPgEnabled()) {
    const { setUserSuspendedPg } = await import("@/lib/db/admin-users");
    await setUserSuspendedPg({ adminId, targetId, suspended: Boolean(suspended) });
    return NextResponse.json({ ok: true });
  }

  const { error } = await supabase
    .from("profiles")
    .update({ is_suspended: Boolean(suspended) })
    .eq("id", targetId);

  if (error) return NextResponse.json({ error: error.message }, { status: 500 });

  await supabase.from("admin_logs").insert({
    admin_id: adminId,
    action: suspended ? "user_suspended" : "user_unsuspended",
    target_table: "profiles",
    target_id: targetId,
  });

  return NextResponse.json({ ok: true });
}
