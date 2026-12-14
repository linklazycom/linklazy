import { NextResponse } from "next/server";
import { after } from "next/server";
import { revalidatePath } from "next/cache";
import { captureArchiveSnapshot } from "@/lib/archive-snapshot";
import { orderErrorResponse, requireOrderUser } from "@/lib/api/order-guard";
import { z } from "zod";

const deliverSchema = z.object({
  proof_url: z.string().url(),
  proof_screenshot_url: z.string().url().optional(),
});

/** Seller delivery on PG; seller/status checked against the locked row. */
export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const gate = await requireOrderUser();
  if ("response" in gate) return gate.response;

  const body = await request.json().catch(() => null);
  const parsed = deliverSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten().fieldErrors }, { status: 400 });
  }

  try {
    const { deliverOrderPg } = await import("@/lib/db/orders");
    await deliverOrderPg({
      orderId: id,
      sellerId: gate.user.id,
      proofUrl: parsed.data.proof_url,
      proofScreenshotUrl: parsed.data.proof_screenshot_url,
    });
  } catch (err) {
    return orderErrorResponse(err, "Could not mark this order delivered. Please try again.");
  }

  revalidatePath("/dashboard/orders");
  revalidatePath(`/dashboard/orders/${id}`);
  revalidatePath("/admin/orders");

  // PERF: the Wayback Machine "save" endpoint routinely takes 5-20s.
  // Marking delivery must not block on it — the archive snapshot is
  // best-effort proof, captured after the response via after().
  after(async () => {
    try {
      const archiveUrl = await captureArchiveSnapshot(parsed.data.proof_url);
      if (archiveUrl) {
        const { setOrderArchiveUrlPg } = await import("@/lib/db/orders");
        await setOrderArchiveUrlPg({ orderId: id, sellerId: gate.user.id, archiveUrl });
      }
    } catch {
      // Best-effort only; delivery already stands.
    }
  });

  return NextResponse.json({ ok: true });
}
