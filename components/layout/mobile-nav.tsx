"use client";

import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import Link from "next/link";
import { Button } from "@/components/ui/button";
import { GlobalSearch } from "@/components/search/global-search";
import { CurrencyToggle } from "@/components/currency/currency-provider";
import type { NavLink } from "@/lib/site-settings";

export function MobileNav({ navLinks, isLoggedIn, signupOpen = true }: { navLinks: NavLink[]; isLoggedIn: boolean; signupOpen?: boolean }) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Full-screen dialog behaviour: move focus in on open, Escape closes
  // and returns focus to the hamburger, and the page behind cannot
  // scroll while it is up.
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

  return (
    <div>
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setOpen(true)}
        aria-label="Open menu"
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls="mobile-menu"
        className="flex h-11 w-11 items-center justify-center rounded-chip border border-line active:bg-white"
      >
        <svg width="18" height="14" viewBox="0 0 18 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
          <path d="M0 1H18M0 7H18M0 13H18" stroke="currentColor" strokeWidth="1.5" />
        </svg>
      </button>

      {open &&
        // FIX: previously rendered inline here, nested inside <SiteHeader>
        // which has `backdrop-blur`. backdrop-filter/filter/transform on an
        // ancestor creates a new containing block for `position: fixed`
        // descendants — so this "fullscreen" overlay was actually being
        // sized/positioned relative to the ~64px header box, not the
        // viewport. createPortal renders it directly under <body>,
        // completely outside that containing block.
        createPortal(
          <div ref={dialogRef} id="mobile-menu" role="dialog" aria-modal="true" aria-label="Menu" className="fixed inset-0 z-[100] overflow-y-auto bg-paper">
            <div className="flex items-center justify-between border-b border-line px-6 py-4">
              <span className="font-display text-lg font-semibold text-ink">Menu</span>
              <button
                ref={closeRef}
                type="button"
                onClick={() => { setOpen(false); triggerRef.current?.focus(); }}
                aria-label="Close menu"
                className="flex h-9 w-9 items-center justify-center rounded-chip border border-line"
              >
                <svg width="14" height="14" viewBox="0 0 14 14" fill="none" aria-hidden="true" xmlns="http://www.w3.org/2000/svg">
                  <path d="M1 1L13 13M13 1L1 13" stroke="currentColor" strokeWidth="1.5" />
                </svg>
              </button>
            </div>
            <div className="px-6 pt-4">
              <GlobalSearch browseHref="/browse" className="max-w-none" placeholder="Search sites…" />
            </div>
            <nav aria-label="Primary" className="flex flex-col gap-1 px-6 py-6">
              {navLinks.map((link) => (
                <Link
                  key={link.href}
                  href={link.href}
                  onClick={() => setOpen(false)}
                  className="rounded-chip px-3 py-3 text-base text-ink hover:bg-white"
                >
                  {link.label}
                </Link>
              ))}
              {!navLinks.some((link) => link.href === "/press-releases") && (
                <Link href="/press-releases" onClick={() => setOpen(false)} className="rounded-chip px-3 py-3 text-base text-ink hover:bg-white">
                  Press releases
                </Link>
              )}
            </nav>
            <div className="flex flex-col gap-4 border-t border-line px-6 py-6">
              <div className="flex items-center justify-between">
                <span className="text-sm text-muted">Currency</span>
                <CurrencyToggle />
              </div>
              {isLoggedIn ? (
                <Link href="/dashboard" onClick={() => setOpen(false)}>
                  <Button className="w-full">Go to dashboard</Button>
                </Link>
              ) : (
                <>
                  <Link href="/login" onClick={() => setOpen(false)}>
                    <Button variant="secondary" className="w-full">
                      Log in
                    </Button>
                  </Link>
                  <Link href={signupOpen ? "/register" : "/browse"} onClick={() => setOpen(false)}>
                    <Button className="w-full">{signupOpen ? "Get started" : "Browse sites"}</Button>
                  </Link>
                </>
              )}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}
