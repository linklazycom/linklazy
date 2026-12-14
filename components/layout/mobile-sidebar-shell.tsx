"use client";

import { useEffect, useId, useRef, useState } from "react";
import { usePathname } from "next/navigation";

export function MobileSidebarShell({ children }: { children: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const drawerId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLElement>(null);

  // Drawer dialog behaviour: focus in on open, Escape closes and
  // returns focus to the hamburger, no background scroll.
  useEffect(() => {
    if (!open) return;
    closeRef.current?.focus();
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    function onKeyDown(e: KeyboardEvent) {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
      if (e.key === "Tab" && dialogRef.current) {
        const focusable = dialogRef.current.querySelectorAll<HTMLElement>(
          'a[href], button:not([disabled]), input, summary, select, textarea, [tabindex]:not([tabindex="-1"])',
        );
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    }
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  // FIX: previously the whole drawer content was wrapped in a single
  // `onClick={() => setOpen(false)}` div. That meant tapping the
  // <summary> toggle inside AdminSidebarNav (used to expand a nav
  // group) bubbled up and closed the entire drawer before the group
  // could open — making the admin menu feel unresponsive on mobile.
  // Auto-closing on route change (actual navigation) instead fixes
  // that while still closing the drawer once a link is followed.
  useEffect(() => {
    setOpen(false);
  }, [pathname]);

  return (
    <>
      {/* Mobile top bar with hamburger — only visible below md */}
      <div className="flex items-center justify-between border-b border-line bg-white px-4 py-3 md:hidden">
        <button
          ref={triggerRef}
          type="button"
          onClick={() => setOpen(true)}
          aria-label="Open menu"
          aria-haspopup="dialog"
          aria-expanded={open}
          aria-controls={drawerId}
          className="flex h-11 w-11 items-center justify-center rounded-chip border border-line active:bg-paper"
        >
          <svg width="18" height="14" viewBox="0 0 18 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
            <path d="M0 1H18M0 7H18M0 13H18" stroke="currentColor" strokeWidth="1.5" />
          </svg>
        </button>
      </div>

      {/* Desktop sidebar — always visible at md+ */}
      <aside className="hidden w-56 shrink-0 flex-col border-r border-line bg-white p-6 md:flex">
        {children}
      </aside>

      {/* Mobile off-canvas drawer */}
      {open && (
        <div className="fixed inset-0 z-50 md:hidden">
          <div className="absolute inset-0 bg-ink/40" onClick={() => setOpen(false)} />
          <aside ref={dialogRef} id={drawerId} role="dialog" aria-modal="true" aria-label="Menu" className="relative flex h-full w-72 max-w-[85vw] flex-col overflow-y-auto bg-white p-6">
            <button
              ref={closeRef}
              type="button"
              onClick={() => { setOpen(false); triggerRef.current?.focus(); }}
              aria-label="Close menu"
              className="mb-4 flex h-11 w-11 items-center justify-center self-end rounded-chip border border-line active:bg-paper"
            >
              <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
                <path d="M1 1L13 13M13 1L1 13" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </button>
            {children}
          </aside>
        </div>
      )}
    </>
  );
}
