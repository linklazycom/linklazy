"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  CHAT_POLL_INTERVAL_MS, latestCreatedAt, mergeMessages, type ChatMessage,
} from "@/lib/chat/messages";

/**
 * Batch F: chat history + new messages by polling a guarded PG route
 * (was a Supabase realtime channel; AdminBolt PG has no realtime).
 * Polls every 5s only while the tab is visible, refetches at once when
 * it becomes visible again, never overlaps requests, dedupes by id
 * (mergeMessages), and aborts/cleans up on unmount or endpoint change.
 * A failed poll keeps the current list — the next poll retries.
 */
export function usePolledMessages(endpoint: string) {
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const messagesRef = useRef<ChatMessage[]>([]);
  const inFlight = useRef(false);

  const apply = useCallback((incoming: ChatMessage[]) => {
    const next = mergeMessages(messagesRef.current, incoming);
    if (next !== messagesRef.current) { messagesRef.current = next; setMessages(next); }
  }, []);

  useEffect(() => {
    messagesRef.current = [];
    // Endpoint changed: never show the previous chat while loading.
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setMessages([]);
    const controller = new AbortController();
    let stopped = false;

    async function poll() {
      if (stopped || inFlight.current) return;
      inFlight.current = true;
      try {
        const since = latestCreatedAt(messagesRef.current);
        const url = since ? `${endpoint}?since=${encodeURIComponent(since)}` : endpoint;
        const res = await fetch(url, { cache: "no-store", signal: controller.signal });
        if (!res.ok || stopped) return;
        const data = (await res.json().catch(() => null)) as { messages?: ChatMessage[] } | null;
        if (Array.isArray(data?.messages) && !stopped) apply(data.messages);
      } catch { /* offline/aborted/transient — keep the list, next poll retries */ }
      finally { inFlight.current = false; }
    }

    void poll();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void poll();
    }, CHAT_POLL_INTERVAL_MS);
    const onVisible = () => { if (document.visibilityState === "visible") void poll(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [endpoint, apply]);

  /** Render a just-sent message at once; the next poll dedupes it by id. */
  const appendOwn = useCallback((m: ChatMessage) => apply([m]), [apply]);
  return { messages, appendOwn };
}
