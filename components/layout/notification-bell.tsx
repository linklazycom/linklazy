"use client";

import { useEffect, useState } from "react";
import Link from "next/link";

export interface Notification {
  id: string;
  // notifications.type is a plain text column ("order" | "match" |
  // "review" | "message" today); keep it a string so AdminBolt PG rows
  // (lib/db/queries/dashboard dbNotifications) drop in unchanged.
  type: string;
  title: string;
  body: string | null;
  link: string | null;
  read: boolean;
  created_at: string;
}

/** Polling only: reads and mark-read are AdminBolt PG. */
const POLL_INTERVAL_MS = 30_000;

export function NotificationBell({
  userId,
  initialNotifications,
}: {
  userId: string;
  /** Server-fetched first page, passed by the dashboard layout. When
   *  present the initial fetch is skipped; polls still run. */
  initialNotifications?: Notification[];
}) {
  const [notifications, setNotifications] = useState<Notification[]>(initialNotifications ?? []);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let stopped = false;
    let inFlight = false;
    async function load() {
      if (stopped || inFlight) return;
      inFlight = true;
      try {
        const res = await fetch("/api/notifications", { cache: "no-store", signal: controller.signal });
        if (!res.ok || stopped) return; // keep the current list; next poll retries
        const data = (await res.json()) as { notifications?: Notification[] };
        if (Array.isArray(data.notifications) && !stopped) setNotifications(data.notifications);
      } catch { /* offline/aborted/transient — keep the current list */ }
      finally { inFlight = false; }
    }
    if (!initialNotifications) void load();
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void load();
    }, POLL_INTERVAL_MS);
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      controller.abort();
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  const unreadCount = notifications.filter((n) => !n.read).length;

  async function handleOpen() {
    setOpen((prev) => !prev);
    if (!open && unreadCount > 0) {
      const unreadIds = notifications.filter((n) => !n.read).map((n) => n.id);
      try {
        const res = await fetch("/api/notifications", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ids: unreadIds }),
        });
        if (!res.ok) return; // stay unread; the poll shows the truth
      } catch {
        return;
      }
      setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
    }
  }
  return (
    <div className="relative">
      <button
        type="button"
        onClick={handleOpen}
        aria-label="Notifications"
        className="relative flex h-9 w-9 items-center justify-center rounded-chip border border-line bg-white"
      >
        <svg width="16" height="18" viewBox="0 0 16 18" fill="none" xmlns="http://www.w3.org/2000/svg">
          <path
            d="M8 1C5.5 1 3.5 3 3.5 5.5V8.5L2 12H14L12.5 8.5V5.5C12.5 3 10.5 1 8 1Z"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeLinejoin="round"
          />
          <path d="M6 14.5C6.3 15.6 7.1 16.5 8 16.5C8.9 16.5 9.7 15.6 10 14.5" stroke="currentColor" strokeWidth="1.3" />
        </svg>
        {unreadCount > 0 && (
          <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-brand-gradient px-1 text-[10px] font-semibold text-white">
            {unreadCount > 9 ? "9+" : unreadCount}
          </span>
        )}
      </button>

      {open && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
          <div className="absolute right-0 top-11 z-50 max-h-96 w-80 overflow-y-auto rounded-chip border border-line bg-white shadow-lg">
            <div className="border-b border-line px-4 py-3 text-sm font-medium">Notifications</div>
            {!notifications.length && (
              <p className="px-4 py-6 text-center text-sm text-muted">No notifications yet.</p>
            )}
            <ul className="divide-y divide-line">
              {notifications.map((n) => (
                <li key={n.id}>
                  <Link
                    href={n.link ?? "#"}
                    onClick={() => setOpen(false)}
                    className={`block px-4 py-3 text-sm hover:bg-paper ${!n.read ? "bg-brand-soft" : ""}`}
                  >
                    <p className="font-medium text-ink">{n.title}</p>
                    {n.body && <p className="mt-0.5 text-xs text-muted line-clamp-2">{n.body}</p>}
                    <p className="mt-1 text-[11px] text-muted">
                      {new Date(n.created_at).toLocaleString()}
                    </p>
                  </Link>
                </li>
              ))}
            </ul>
          </div>
        </>
      )}
    </div>
  );
}
