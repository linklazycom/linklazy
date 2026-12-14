import { NextResponse } from "next/server";
import { z } from "zod";
import { getGuardUser } from "@/lib/auth/guard";
import { validatePayout } from "@/lib/payout-methods";
import { createWithdrawalPg } from "@/lib/db/money/withdrawals";
import { MoneyError } from "@/lib/db/money/wallet";

// Payout details are checked by validatePayout (per method). "bkash_number" is
// still accepted as an alias so an old cached form keeps working.
const requestSchema = z.object({
  amount: z.number().int().positive(),
  method: z.string().max(20).optional(),
  account_number: z.string().max(60).optional(),
  account_name: z.string().max(120).optional(),
  bank_name: z.string().max(120).optional(),
  bank_branch: z.string().max(120).optional(),
  routing_number: z.string().max(20).optional(),
  bkash_number: z.string().max(30).optional(),
});

/**
 * Request a withdrawal (Batch C: better-auth identity + AdminBolt PG).
 * The user is always the session user, never an id from the body. Plan
 * (wallet first, referral credits, unspent bonus excluded) + wallet debit
 * + request row commit in one transaction under the profile row lock
 * (lib/db/money/withdrawals.ts), so concurrent requests cannot spend the
 * same balance twice.
 */
export async function POST(request: Request) {
  const { user } = await getGuardUser();
  if (!user) return NextResponse.json({ error: "Not authenticated" }, { status: 401 });
  if (user.isBanned || user.isSuspended) {
    return NextResponse.json({ error: "Your account cannot request a withdrawal." }, { status: 403 });
  }
  if (!user.emailVerified) {
    return NextResponse.json(
      { error: "Please verify your email before requesting a withdrawal." },
      { status: 403 }
    );
  }

  const body = await request.json().catch(() => null);
  const parsed = requestSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  const payout = validatePayout({
    method: parsed.data.method ?? "bkash",
    account_number: parsed.data.account_number ?? parsed.data.bkash_number,
    account_name: parsed.data.account_name,
    bank_name: parsed.data.bank_name,
    bank_branch: parsed.data.bank_branch,
    routing_number: parsed.data.routing_number,
  });
  if (!payout.ok) return NextResponse.json({ error: payout.error }, { status: 400 });

  try {
    await createWithdrawalPg({ userId: user.id, amount: parsed.data.amount, details: payout.value });
  } catch (err) {
    if (err instanceof MoneyError) return NextResponse.json({ error: err.message }, { status: err.status });
    return NextResponse.json({ error: "Could not save the request" }, { status: 500 });
  }
  return NextResponse.json({ ok: true });
}
