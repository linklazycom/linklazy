import { NextResponse } from "next/server";
import { getGuardUser } from "@/lib/auth/guard";
import { createPressReleaseOrderSchema } from "@/lib/validators/press-release";

/**
 * Creates a press-release request (Batch E4b: AdminBolt PG).
 * Identity from getGuardUser(); the order, its items and the total are
 * written in one transaction in lib/press-release-db.ts, with the buyer
 * and product rows locked FOR UPDATE and every price read from the DB
 * rows — the client sends product ids only, so total_amount/unit_price
 * cannot be forged. An exact retry inside two minutes returns the first
 * order instead of a duplicate. Errors are sanitized: no raw DB message
 * reaches the client.
 */
export async function POST(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Please log in to place an order" }, { status: 401 });
  if (user.isBanned || user.isSuspended) {
    return NextResponse.json({ error: "Your account cannot place an order." }, { status: 403 });
  }

  const parsed = createPressReleaseOrderSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });

  try {
    const { createPressOrderPg, PressError } = await import("@/lib/press-release-db");
    try {
      const id = await createPressOrderPg(user.id, parsed.data);
      return NextResponse.json({ id });
    } catch (err) {
      if (err instanceof PressError) return NextResponse.json({ error: err.message }, { status: err.status });
      throw err;
    }
  } catch {
    return NextResponse.json({ error: "Could not create the order" }, { status: 500 });
  }
}
