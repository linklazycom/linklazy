import { cache } from "react";
import { BUSINESS } from "@/lib/business";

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
 * Fetches every site_settings row from AdminBolt PG and merges over the
 * safe defaults. A failed read returns the defaults, which fail closed
 * (signup_open "off", maintenance "off").
 */
export async function getSiteSettings(): Promise<Record<string, unknown>> {
  if (!process.env.DATABASE_URL) return DEFAULTS;
  try {
    const { dbSiteSettings } = await import("@/lib/db/queries/public");
    return { ...DEFAULTS, ...(await dbSiteSettings()) };
  } catch {
    return DEFAULTS;
  }
}

/**
 * Per-request memoised settings for Server Components only (Batch H).
 * The root layout, marketing/blog layout and homepage each need the
 * settings; without this that is three identical PG round trips per
 * homepage request. React cache() is scoped to ONE server request --
 * nothing is shared between visitors and nothing goes stale across
 * requests, so the signup gate and maintenance toggle still take
 * effect on the very next request. Route handlers/cron keep calling
 * getSiteSettings() directly.
 */
export const getSiteSettingsCached = cache(getSiteSettings);
