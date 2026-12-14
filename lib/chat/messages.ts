/** Shared chat message shape + merge rules (Batch F polling).
 *
 * The server returns this exact allowlist (never original_body, never a
 * sender name/avatar — the UI only needs sender_id to align bubbles, so
 * a seller stays "Verified Seller" in chat too). Polls re-request from
 * the last seen timestamp INCLUSIVE (gte) so a message sharing that
 * timestamp is never skipped; merging dedupes by id.
 */
export interface ChatMessage {
  id: string;
  sender_id: string;
  body: string;
  was_filtered: boolean;
  created_at: string;
}

/** Chat poll cadence while the tab is visible. */
export const CHAT_POLL_INTERVAL_MS = 5_000;

export function mergeMessages(prev: ChatMessage[], incoming: ChatMessage[]): ChatMessage[] {
  if (!incoming.length) return prev;
  const byId = new Map(prev.map((m) => [m.id, m]));
  let changed = false;
  for (const m of incoming) {
    if (m && typeof m.id === "string" && !byId.has(m.id)) { byId.set(m.id, m); changed = true; }
  }
  if (!changed) return prev;
  return [...byId.values()].sort(
    (a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)
  );
}

/** Cursor for the next poll: newest created_at seen, or null for history. */
export function latestCreatedAt(messages: ChatMessage[]): string | null {
  let latest: string | null = null;
  for (const m of messages) if (!latest || m.created_at > latest) latest = m.created_at;
  return latest;
}

/** Parse a client poll cursor; null = no/invalid cursor (full history). */
export function parsePollCursor(raw: string | null): Date | null {
  if (!raw || raw.length > 64) return null;
  const d = new Date(raw);
  return Number.isNaN(d.getTime()) ? null : d;
}
