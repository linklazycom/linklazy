"use client";

import { useEffect, useState } from "react";
import { Field } from "@/components/ui/field";
import { Button } from "@/components/ui/button";
import { NavLinksEditor } from "@/components/dashboard/nav-links-editor";
import { FooterLinksEditor } from "@/components/dashboard/footer-links-editor";
import { SiteToggles } from "@/components/dashboard/site-toggles";

const SIMPLE_STRING_KEYS = [
  { key: "bdt_per_usd", label: "BDT per USD exchange rate (50–500; wallet top-ups and commissions use it)", placeholder: "125" },
  { key: "contact_email", label: "Contact email" },
  { key: "ga_measurement_id", label: "Google Analytics 4 Measurement ID", placeholder: "G-XXXXXXX" },
  { key: "ga4_property_id", label: "GA4 property ID (numeric, for API reports — Admin → Property Settings)", placeholder: "123456789" },
  { key: "gsc_verification_code", label: "Google Search Console verification code", placeholder: "content value from the HTML tag method" },
  { key: "gsc_site_url", label: "GSC property URL (for API reports — exactly as shown in Search Console)", placeholder: "sc-domain:linklazy.com" },
  { key: "bing_verification_code", label: "Bing Webmaster Tools verification code" },
  { key: "pinterest_verification_code", label: "Pinterest domain verification code" },
  { key: "yandex_verification_code", label: "Yandex Webmaster verification code" },
  { key: "trust_starting_order_count", label: "Trust page — starting order count", placeholder: "0" },
  { key: "trust_starting_resolved_disputes_count", label: "Trust page — starting resolved-disputes count", placeholder: "0" },
];

interface NavLink {
  label: string;
  href: string;
}

const DEFAULT_NAV_LINKS: NavLink[] = [
  { label: "Browse Sites", href: "/browse" },
  { label: "Press releases", href: "/press-releases" },
  { label: "Niches", href: "/niches" },
  { label: "How it works", href: "/how-it-works" },
  { label: "Blog", href: "/blog" },
];

const DEFAULT_FOOTER_LINKS: Record<string, NavLink[]> = {
  Company: [
    { label: "About", href: "/about" },
    { label: "Get Support", href: "/contact" },
    { label: "How it works", href: "/how-it-works" },
  ],
  Legal: [
    { label: "Privacy Policy", href: "/privacy" },
    { label: "Terms & Conditions", href: "/terms" },
    { label: "Trust & payment protection", href: "/trust" },
  ],
  Resources: [
    { label: "Niches", href: "/niches" },
    { label: "How it works", href: "/how-it-works" },
    { label: "Blog", href: "/blog" },
  ],
};

export default function AdminSettingsPage() {
  const [values, setValues] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<{ key: string; message: string } | null>(null);
  const [navLinks, setNavLinks] = useState<NavLink[] | null>(null);
  const [footerLinks, setFooterLinks] = useState<Record<string, NavLink[]> | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [settingsLoaded, setSettingsLoaded] = useState(false);

  useEffect(() => {
    async function load() {
      // Batch D: admin-only PG read route with a fixed key allowlist
      // (these fields + nav/footer links). The site toggles below keep
      // their own Batch C endpoint, where signup fails safe to closed —
      // nothing on this page reads or writes signup_open except that
      // explicit toggle. Saving a field keeps POST /api/settings.
      let data: { key: string; value: unknown }[] | null = null;
      try {
        const res = await fetch("/api/admin/reads-pages?view=settings", { cache: "no-store" });
        if (res.ok) data = (await res.json().catch(() => null))?.settings ?? null;
      } catch { /* handled below */ }
      if (!data) {
        // Do not fall through to the defaults: showing guessed nav/footer
        // links or blank fields as if they were the live settings invites
        // saving them over the real ones.
        setLoadError("Could not load platform settings. Reload the page before saving anything.");
        return;
      }

      const map: Record<string, string> = {};
      let loadedNavLinks: NavLink[] | null = null;
      let loadedFooterLinks: Record<string, NavLink[]> | null = null;

      for (const row of data) {
        if (row.key === "nav_links") {
          loadedNavLinks = Array.isArray(row.value) ? (row.value as NavLink[]) : null;
        } else if (row.key === "footer_links") {
          loadedFooterLinks =
            row.value && typeof row.value === "object" && !Array.isArray(row.value)
              ? (row.value as Record<string, NavLink[]>)
              : null;
        } else {
          map[row.key] = typeof row.value === "string" ? row.value : JSON.stringify(row.value);
        }
      }

      setValues(map);
      setNavLinks(loadedNavLinks ?? DEFAULT_NAV_LINKS);
      setFooterLinks(loadedFooterLinks ?? DEFAULT_FOOTER_LINKS);
      setSettingsLoaded(true);
    }
    load();
  }, []);

  async function handleSave(key: string) {
    setSaving(key);
    setSaved(null);
    setSaveError(null);
    const res = await fetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key, value: values[key] ?? "" }),
    });
    setSaving(null);
    if (!res.ok) {
      const body = await res.json().catch(() => null);
      setSaveError({ key, message: typeof body?.error === "string" ? body.error : "Could not save." });
      return;
    }
    setSaved(key);
  }

  return (
    <div className="max-w-2xl">
      <h1 className="mb-2 font-display text-2xl font-medium">Platform settings</h1>
      <p className="mb-8 text-sm text-muted">
        These verification codes get injected into the site&apos;s
        &lt;head&gt; on every page, so you can verify domain ownership with
        Google Search Console, Bing, Pinterest, and Yandex without touching
        code.
      </p>

      {loadError && <p className="mb-8 text-sm text-red-600">{loadError}</p>}

      {/* Only after the authorized PG read above succeeds: a banned or
          suspended admin (403) or a failed load never even mounts the
          signup switch. Its endpoint still defaults signup to closed. */}
      {settingsLoaded && <SiteToggles />}

      <div className="mb-10 rounded-chip border border-line bg-white p-5">
        <h2 className="mb-1 font-display text-lg font-medium">Navigation links</h2>
        <p className="mb-4 text-sm text-muted">
          Controls the header menu shown across the site. Changes apply
          immediately — no deploy needed.
        </p>
        {navLinks && <NavLinksEditor initialLinks={navLinks} />}
      </div>

      <div className="mb-10 rounded-chip border border-line bg-white p-5">
        <h2 className="mb-1 font-display text-lg font-medium">Footer links</h2>
        <p className="mb-4 text-sm text-muted">
          Controls the footer columns shown across the site (e.g. the
          Company/Legal/Resources columns). Changes apply immediately — no
          deploy needed.
        </p>
        {footerLinks && <FooterLinksEditor initialColumns={footerLinks} />}
      </div>

      <div className="space-y-5">
        {SIMPLE_STRING_KEYS.map(({ key, label, placeholder }) => (
          <div key={key}>
            <div className="flex items-end gap-2">
              <div className="flex-1">
                <Field
                  id={key}
                  label={label}
                  placeholder={placeholder}
                  value={values[key] ?? ""}
                  onChange={(e) => setValues((v) => ({ ...v, [key]: e.target.value }))}
                />
              </div>
              <Button size="sm" onClick={() => handleSave(key)} disabled={saving === key || !settingsLoaded}>
                {saving === key ? "Saving…" : saved === key ? "Saved" : "Save"}
              </Button>
            </div>
            {saveError?.key === key && <p className="mt-1 text-xs text-red-600">{saveError.message}</p>}
          </div>
        ))}
      </div>
    </div>
  );
}
