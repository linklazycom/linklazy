import { BUSINESS } from "@/lib/business";
import { isDbReadsEnabled } from "@/lib/db/flag";
import { createClient } from "@/lib/supabase/server";

export interface NavLink {
  label: string;
  href: string;
}

const DEFAULTS: Record<string, unknown> = {
  // Kept short on purpose — the header row also holds the search box, logo,
  // currency toggle, and auth buttons. Niches/Blog live in the footer's
  // Resources column instead (see footer_links below) so the header doesn't
  // overflow/wrap on smaller desktop widths. No pricing page — LinkLazy is
  // free to join (no monthly fee); "How it works" explains the commission
  // model instead.
  nav_links: [
    { label: "Browse Sites", href: "/browse" },
    { label: "How it works", href: "/how-it-works" },
    { label: "Press releases", href: "/press-releases" },
  ],
  footer_links: {
    Company: [
      { label: "About", href: "/about" },
      { label: "Get Support", href: "/support" },
      { label: "How it works", href: "/how-it-works" },
    ],
    Legal: [
      { label: "Privacy Policy", href: "/privacy" },
      { label: "Terms & Conditions", href: "/terms" },
      { label: "Trust & payment protection", href: "/trust" },
    ],
    Resources: [
      { label: "Getting started", href: "/getting-started" },
      { label: "Help center", href: "/help" },
      { label: "Free tools", href: "/tools" },
      { label: "Niches", href: "/niches" },
      { label: "How it works", href: "/how-it-works" },
      { label: "Blog", href: "/blog" },
    ],
  },
  social_links: { facebook: "", twitter: "", linkedin: "" },
  contact_email: BUSINESS.email,
  ga_measurement_id: "",
  gsc_verification_code: "",
  bing_verification_code: "",
  pinterest_verification_code: "",
  yandex_verification_code: "",
  ads_enabled: "off",
  // "on" = site shows a maintenance page to everyone except admins.
  maintenance_mode: "off",
  // "on" = /register works normally. Anything else = new signups are
  // blocked with a friendly notice (existing users can still log in).
  // Default is "off" (Batch A) so a missing row or failed read fails
  // closed, matching the better-auth server gate in lib/auth/index.ts;
  // the owner opens signup explicitly in admin.
  signup_open: "off",
  // "Starting" numbers added to the live-computed order/dispute counts on
  // /trust, so a young platform's trust stats don't read as "0 orders" —
  // set to "0" until the admin explicitly sets a baseline.
  trust_starting_order_count: "0",
  trust_starting_resolved_disputes_count: "0",
};

/**
 * Fetches every site_settings row and merges over the safe defaults.
 * Migration Batch 9C: AdminBolt PG behind DB_READS (lazy import so pg
 * never loads when the flag is off); flag off or PG error falls back to
 * the Supabase read below, unchanged.
 */
export async function getSiteSettings(): Promise<Record<string, unknown>> {
  if (isDbReadsEnabled()) {
    try {
      const { dbSiteSettings } = await import("@/lib/db/queries/public");
      return { ...DEFAULTS, ...(await dbSiteSettings()) };
    } catch { /* fall through to Supabase */ }
  }
  try {
    const supabase = await createClient();
    const { data } = await supabase.from("site_settings").select("key, value");
    const merged = { ...DEFAULTS };
    for (const row of data ?? []) {
      merged[row.key] = row.value;
    }
    return merged;
  } catch {
    return DEFAULTS;
  }
}
