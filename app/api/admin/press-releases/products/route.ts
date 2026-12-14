import { NextResponse } from "next/server";
import { requireAdmin } from "@/lib/require-admin";
import { pressReleaseProductSchema } from "@/lib/validators/press-release-product";

/**
 * Admin press-release catalog (Batch E4b: AdminBolt PG). requireAdmin
 * first, then lib/press-release-db.ts re-checks the admin in PG
 * (banned/suspended refused); writes lock the profile row. Errors are
 * sanitized.
 */
export async function GET() {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  try {
    const { dbAdminPressProducts, PressError } = await import("@/lib/press-release-db");
    try {
      return NextResponse.json(await dbAdminPressProducts(admin.adminId));
    } catch (err) {
      if (err instanceof PressError) return NextResponse.json({ error: err.message }, { status: err.status });
      throw err;
    }
  } catch {
    return NextResponse.json({ error: "Could not load the packages." }, { status: 500 });
  }
}

export async function POST(request: Request) {
  const admin = await requireAdmin();
  if ("error" in admin) return NextResponse.json({ error: admin.error.message }, { status: admin.error.status });
  const parsed = pressReleaseProductSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  try {
    const { createPressProductPg, PressError } = await import("@/lib/press-release-db");
    try {
      return NextResponse.json(await createPressProductPg(admin.adminId, parsed.data));
    } catch (err) {
      if (err instanceof PressError) return NextResponse.json({ error: err.message }, { status: err.status });
      throw err;
    }
  } catch {
    return NextResponse.json({ error: "Could not save the package." }, { status: 500 });
  }
}
