import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { requireAdmin } from "@/lib/require-admin";

/**
 * Admin user list + admin-created accounts (Batch D part 3: AdminBolt
 * PostgreSQL only). Both answer 503 with no DATABASE_URL — never
 * another database. requireAdmin runs
 * first; the PG check then also refuses a banned/suspended admin
 * (inside the creation transaction, standalone for the read).
 */
export async function GET() {
  const check = await requireAdmin();
  if ("error" in check) return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "Users are temporarily unavailable." }, { status: 503 });
  }
  const { assertActiveAdminPg, MoneyError } = await import("@/lib/db/admin-money");
  try {
    await assertActiveAdminPg(check.adminId);
    const { listUsersPg } = await import("@/lib/db/admin-users");
    return NextResponse.json({ users: await listUsersPg() });
  } catch (err) {
    if (err instanceof MoneyError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not load users." }, { status: 500 });
  }
}

// Allowlisted fields only: no profile column can be set from the body
// beyond name and this role enum. Creating another admin is the
// original, deliberate capability, exercised only by an active admin
// re-checked inside the transaction and recorded in admin_logs.
const createUserSchema = z.object({
  email: z.string().trim().email().max(254),
  full_name: z.string().trim().min(1).max(120),
  role: z.enum(["buyer", "seller", "both", "admin"]).default("buyer"),
});

export async function POST(request: Request) {
  const check = await requireAdmin();
  if ("error" in check) return NextResponse.json({ error: check.error.message }, { status: check.error.status });
  if (!process.env.DATABASE_URL) {
    return NextResponse.json({ error: "User creation is temporarily unavailable." }, { status: 503 });
  }
  const parsed = createUserSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }
  const { email, full_name, role } = parsed.data;

  // Random temporary password shown once to the admin, exactly the
  // original contract — but from crypto randomness, not Math.random.
  // It is returned in this no-store response only: never logged, never
  // put in admin_logs (createUserPg stores only its better-auth hash).
  // The admin shares it however they normally would; the user can
  // change it later. Public signup stays closed: createUserPg inserts
  // the better-auth rows directly, so the signup gate in
  // lib/auth/index.ts is neither opened nor consulted for an admin.
  const tempPassword = `${randomBytes(12).toString("base64url")}!9`;

  const { MoneyError } = await import("@/lib/db/admin-money");
  try {
    const { createUserPg } = await import("@/lib/db/admin-users");
    const created = await createUserPg({ adminId: check.adminId, email, fullName: full_name, role, tempPassword });
    if ("error" in created) return NextResponse.json({ error: created.error }, { status: 400 });
    return NextResponse.json(
      { ok: true, userId: created.userId, tempPassword },
      { headers: { "Cache-Control": "no-store" } }
    );
  } catch (err) {
    if (err instanceof MoneyError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not create user." }, { status: 500 });
  }
}
