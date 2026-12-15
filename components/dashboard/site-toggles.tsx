"use client";

import { useEffect, useState } from "react";
import { cn } from "@/lib/utils";

interface ToggleDef {
  key: "maintenance_mode" | "signup_open" | "order_chat_enabled";
  label: string;
  description: string;
  /** The setting's "value" string that means the toggle is ON/active. */
  onValue: string;
  offValue: string;
  /** Whether ON should render as green (safe) or amber (caution). */
  tone: "safe" | "caution";
}

const TOGGLES: ToggleDef[] = [
  {
    key: "maintenance_mode",
    label: "Maintenance mode",
    description:
      "When on, the whole site shows visitors a maintenance page — only logged-in admins can browse the site normally.",
    onValue: "on",
    offValue: "off",
    tone: "caution",
  },
  {
    key: "signup_open",
    label: "New signups",
    description:
      "Turn off to close new account creation on the /register page — existing users can still log in as normal.",
    onValue: "on",
    offValue: "off",
    tone: "safe",
  },
  {
    key: "order_chat_enabled",
    label: "Buyer–seller messaging",
    description:
      "Controls the in-order chat between buyers and sellers. Turn off to pause messaging platform-wide — existing messages stay visible, but no new ones can be sent, on orders and on pre-order inquiries.",
    onValue: "on",
    offValue: "off",
    // ON is the normal, safe state for messaging; the caution warning
    // below is for it being OFF. (Was "caution", which wrongly showed
    // the maintenance-mode warning when messaging was on.)
    tone: "safe",
  },
];

export function SiteToggles() {
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    async function load() {
      // Batch C: admin-only PG endpoint; defaults there fail safe
      // (signup closed), and a failed load shows nothing rather than
      // switches in a guessed state.
      try {
        const res = await fetch("/api/admin/site-toggles", { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json().catch(() => null);
        if (!data?.values) return;
        setValues(data.values);
        setLoaded(true);
      } catch { /* leave unloaded */ }
    }
    load();
  }, []);

  async function handleToggle(toggle: ToggleDef) {
    const isOn = values[toggle.key] === toggle.onValue;
    const nextValue = isOn ? toggle.offValue : toggle.onValue;

    setSaving(toggle.key);
    // Optimistic update so the switch feels instant.
    setValues((v) => ({ ...v, [toggle.key]: nextValue }));

    const res = await fetch("/api/admin/site-toggles", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: toggle.key, value: nextValue }),
    });

    if (!res.ok) {
      // Revert on failure.
      setValues((v) => ({ ...v, [toggle.key]: isOn ? toggle.onValue : toggle.offValue }));
    }
    setSaving(null);
  }

  if (!loaded) return null;

  return (
    <div className="mb-10 rounded-chip border border-line bg-white p-5">
      <h2 className="mb-1 font-display text-lg font-medium">Site controls</h2>
      <p className="mb-4 text-sm text-muted">
        Takes effect instantly — flipping a toggle applies to the live site right away, no deploy
        needed.
      </p>

      <div className="divide-y divide-line">
        {TOGGLES.map((toggle) => {
          const isOn = values[toggle.key] === toggle.onValue;
          return (
            <div key={toggle.key} className="flex items-start justify-between gap-4 py-4 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <p className="text-sm font-medium text-ink">{toggle.label}</p>
                <p className="mt-0.5 text-xs text-muted">{toggle.description}</p>
                {isOn && toggle.key === "maintenance_mode" && (
                  <p className="mt-1.5 text-xs font-medium text-amber-dark">
                    ⚠ Currently on — visitors can&apos;t view the site
                  </p>
                )}
                {!isOn && toggle.key === "signup_open" && (
                  <p className="mt-1.5 text-xs font-medium text-amber-dark">
                    ⚠ Currently off — no one can sign up right now
                  </p>
                )}
                {!isOn && toggle.key === "order_chat_enabled" && (
                  <p className="mt-1.5 text-xs font-medium text-amber-dark">
                    ⚠ Currently off — buyers and sellers can&apos;t message each other right now
                  </p>
                )}
              </div>
              <button
                type="button"
                role="switch"
                aria-checked={isOn}
                disabled={saving === toggle.key}
                onClick={() => handleToggle(toggle)}
                className={cn(
                  "relative h-6 w-11 shrink-0 rounded-full transition-colors disabled:opacity-60",
                  isOn ? "bg-signal" : "bg-line"
                )}
              >
                <span
                  className={cn(
                    "absolute top-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-transform",
                    isOn ? "translate-x-[22px]" : "translate-x-0.5"
                  )}
                />
              </button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
