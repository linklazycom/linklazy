import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { pressReleaseProductSchema } from "@/lib/validators/press-release-product";

/** Admin catalog edit (Batch E4b: PG, admin re-checked and row locked in the write transaction). */
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const parsed = pressReleaseProductSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  const { id } = await params;
  try {
    const { updatePressProductPg, PressError } = await import("@/lib/press-release-db");
    try {
      return NextResponse.json(await updatePressProductPg(admin.adminId, id, parsed.data));
    } catch (err) {
      if (err instanceof PressError) return NextResponse.json({ error: err.message }, { status: err.status });
      throw err;
    }
  } catch {
    return NextResponse.json({ error: "Could not save the package." }, { status: 500 });
  }
}
