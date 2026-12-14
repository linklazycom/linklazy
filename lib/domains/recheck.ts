import type { TaskRow } from "@/lib/tasks";
import type { TxtCheck } from "@/lib/domains/dns";
import { txtRecordName, txtRecordValue } from "@/lib/domains/hostname";

/**
 * Daily re-check that the owner of a custom domain still controls it (Batch 23B).
 *
 * Why: ownership is proven once, when the domain is added. A domain can later expire and be bought by somebody else, and until now it
 * would stay "active" for the old owner for ever (and nobody else could claim it). The re-check puts such a domain back to "pending".
 *
 * Fairness: the page never told owners to keep the TXT record, so many will have deleted it. A domain therefore passes when EITHER the
 * ownership record is still there OR the domain still points at our hosting. Only when both are missing does it count as a miss, and
 * only 3 misses in a row (3 days) move the domain back to "pending". A failed DNS lookup is never a miss. The owner gets an email at
 * the first miss and again when the domain goes back to pending.
 *
 * Batch E1: provisioning is disabled (lib/domains/availability.ts), so the
 * queue and the handler below are no-ops. Running the re-check now would
 * downgrade preserved rows and email owners to press a button that answers
 * 503. The pure decision and email builders stay, tested, for the future
 * flow in docs/custom-domains-adminbolt.md.
 */
export const DOMAIN_RECHECK_TASK = "domain.recheck";
export const RECHECK_AFTER_HOURS = 20;
export const MISSES_BEFORE_PENDING = 3;

export type RecheckDecision = { outcome: "ok" | "unknown" | "miss"; failures: number; action: "none" | "warn" | "downgrade" };

/** Pure. `pointing` only matters when the TXT record was definitely not found. */
export function decideRecheck(input: { failures: number; txt: TxtCheck; pointing: boolean }): RecheckDecision {
  const before = Math.max(0, Math.floor(input.failures) || 0);
  if (input.txt.ok) return { outcome: "ok", failures: 0, action: "none" };
  if (input.txt.reason === "dns_error") return { outcome: "unknown", failures: before, action: "none" };
  if (input.pointing) return { outcome: "ok", failures: 0, action: "none" };
  const failures = before + 1;
  return { outcome: "miss", failures, action: failures >= MISSES_BEFORE_PENDING ? "downgrade" : failures === 1 ? "warn" : "none" };
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Pure: the email the owner gets at the first miss ("warn") and when the domain goes back to pending ("downgrade"). */
export function buildDomainRecheckEmail(kind: "warn" | "downgrade", input: { hostname: string; token: string; siteUrl: string }): { subject: string; html: string } {
  const host = escapeHtml(input.hostname);
  const record = `<p>Ownership record (TXT)<br>Name: <code>${escapeHtml(txtRecordName(input.hostname))}</code><br>Value: <code>${escapeHtml(txtRecordValue(input.token))}</code></p>`;
  const link = `<p><a href="${input.siteUrl}/dashboard/domains">Open your domains</a></p>`;
  if (kind === "warn") {
    return {
      subject: `We could not confirm ownership of ${input.hostname}`,
      html: `<p>Our daily check could not find the ownership record for <strong>${host}</strong>, and the domain no longer seems to point to LinkLazy.</p>${record}<p>Please keep this record in your DNS (or keep the domain pointed at LinkLazy). If we still cannot confirm it for ${MISSES_BEFORE_PENDING} days in a row, the domain goes back to pending and your short links stop using it. They keep working on linklazy.com.</p>${link}`,
    };
  }
  return {
    subject: `${input.hostname} was set back to pending`,
    html: `<p>We could not confirm ownership of <strong>${host}</strong> for ${MISSES_BEFORE_PENDING} days in a row, so it was set back to pending. Your short links no longer use this domain; they keep working on linklazy.com.</p><p>To use it again, add the record below and press &quot;Check again&quot;.</p>${record}${link}`,
  };
}

/** Disabled with provisioning: nothing is queued, no row is read or changed. */
export async function enqueueDueDomainRechecks(_limit = 100): Promise<{ due: number; enqueued: number; skipped?: string }> {
  return { due: 0, enqueued: 0, skipped: "provisioning_unavailable" };
}

/** Disabled with provisioning: a task queued before the disable is skipped, never acted on. */
export async function handleDomainRecheckTask(_task: TaskRow): Promise<Record<string, unknown>> {
  return { skipped: "provisioning_unavailable" };
}
