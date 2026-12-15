import { safeJsonLd, siteUrl } from "@/lib/seo";
import { JsonLd } from "@/components/seo/json-ld";
import { organizationSchema } from "@/lib/business";
import type { Metadata } from "next";
import localFont from "next/font/local";
import Script from "next/script";
import { Suspense } from "react";
import "./globals.css";
import { getSiteSettingsCached } from "@/lib/site-settings";
import { getGuardUser } from "@/lib/auth/guard";
import { MaintenancePage } from "@/components/layout/maintenance-page";
import { PageViewTracker } from "@/components/analytics/page-view-tracker";
import { NavigationProgress } from "@/components/layout/navigation-progress";
import { headers } from "next/headers";
import { CurrencyProvider } from "@/components/currency/currency-provider";

// Fonts are self-hosted (app/fonts) so the build does not depend on downloading from Google.
// Batch H font trim (the audit counted 9 preloads): the two Fraunces
// italics are gone -- no element combines font-display with italic
// anywhere in app/components/globals.css (the only italics are article
// blockquotes and one badge, both body font, synthesised as before) --
// and JetBrains Mono is no longer preloaded. Mono is small eyebrow/chip
// text, never the largest paint, so display:"swap" loading it on first
// use costs nothing visible and frees bandwidth for the hero. That
// leaves 5 preloads (Fraunces 500/600, Inter 400/500/600), all of which
// render above the fold. The italic .woff2 files stay in app/fonts in
// case a display italic is ever designed in; unreferenced, they are
// not bundled or served.
const llDisplay = localFont({
  src: [
    { path: "./fonts/fraunces-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/fraunces-latin-600-normal.woff2", weight: "600", style: "normal" },
  ],
  variable: "--font-display",
  display: "swap",
});

const llBody = localFont({
  src: [
    { path: "./fonts/inter-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/inter-latin-500-normal.woff2", weight: "500", style: "normal" },
    { path: "./fonts/inter-latin-600-normal.woff2", weight: "600", style: "normal" },
  ],
  variable: "--font-body",
  display: "swap",
});

const llMono = localFont({
  src: [
    { path: "./fonts/jetbrains-mono-latin-400-normal.woff2", weight: "400", style: "normal" },
    { path: "./fonts/jetbrains-mono-latin-500-normal.woff2", weight: "500", style: "normal" },
  ],
  variable: "--font-mono",
  display: "swap",
  preload: false,
});

export const metadata: Metadata = {
  title: {
    default: "LinkLazy — Verified sites, effortless backlink exchange",
    template: "%s | LinkLazy",
  },
  description:
    "LinkLazy is a vetted marketplace for exchanging and buying backlinks between verified sites, with transparent metrics and escrow-protected orders.",
  metadataBase: new URL(siteUrl()),
  openGraph: {
    type: "website",
    siteName: "LinkLazy",
    // Real size of public/logo.png (1254x1254) -- it was declared as a
    // 1200x630 banner it is not, which makes previews crop/letterbox it.
    images: [{ url: "/logo.png", width: 1254, height: 1254, alt: "LinkLazy" }],
  },
  twitter: {
    card: "summary_large_image",
    images: ["/logo.png"],
  },
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // CACHING (Batch H, deliberate): pages under this layout stay
  // private/no-store and must NOT be given public Cache-Control, ISR
  // revalidate or a Cloudflare "cache everything" rule. The HTML is
  // personalised per request: the currency default comes from the
  // cf-ipcountry header below, maintenance mode and the admin bypass
  // read live settings/session, and the marketing/blog layouts render
  // the header from getGuardUser() (logged-in dashboard button vs
  // log-in links, signup-open state). A shared cache could serve one
  // visitor's logged-in header, currency or a stale maintenance page
  // to everyone. Safe speed wins are taken instead: fewer font
  // preloads, per-request settings memoisation, long-lived hashed
  // /_next/static and optimised-image caching (next.config.js). If
  // public HTML caching is ever wanted, the header identity and geo
  // currency must move to client-side islands first.
  const settings = await getSiteSettingsCached();
  const gaId = settings.ga_measurement_id as string;

  // Geo-based currency default: Cloudflare, in front of the AdminBolt
  // app, injects the visitor's country on every request via this
  // header (no extra API call, no client-side flash of the wrong
  // currency). Bangladesh -> BDT, everywhere else -> USD. If the
  // header is missing (local dev, direct-to-origin request) we fall
  // back to BDT since that's the primary audience. A returning visitor's
  // explicit toggle choice (saved in localStorage inside CurrencyProvider)
  // always overrides this default.
  const headersList = await headers();
  const country = headersList.get("cf-ipcountry");
  const initialCurrency: "BDT" | "USD" = country && country !== "BD" ? "USD" : "BDT";

  // Maintenance mode: block every route for everyone except logged-in
  // admins, so the admin can still get in to flip the toggle back off.
  const maintenanceOn = settings.maintenance_mode === "on";
  let isAdmin = false;
  if (maintenanceOn) {
    // getGuardUser() resolves the better-auth (PG) session and carries
    // profiles.role, so no separate profile lookup is needed.
    const { user } = await getGuardUser();
    isAdmin = user?.role === "admin";
  }

  return (
    <html lang="en" className={`${llDisplay.variable} ${llBody.variable} ${llMono.variable}`}>
      <head>
        {(settings.gsc_verification_code as string) && (
          <meta name="google-site-verification" content={settings.gsc_verification_code as string} />
        )}
        {(settings.bing_verification_code as string) && (
          <meta name="msvalidate.01" content={settings.bing_verification_code as string} />
        )}
        {(settings.pinterest_verification_code as string) && (
          <meta name="p:domain_verify" content={settings.pinterest_verification_code as string} />
        )}
        {(settings.yandex_verification_code as string) && (
          <meta name="yandex-verification" content={settings.yandex_verification_code as string} />
        )}
        <JsonLd data={organizationSchema(siteUrl())} />
        <script
          type="application/ld+json"
          dangerouslySetInnerHTML={{
            __html: safeJsonLd({
              "@context": "https://schema.org",
              "@type": "WebSite",
              name: "LinkLazy",
              url: siteUrl(),
            }),
          }}
        />
      </head>
      <body>
        {/* FIX: NavigationProgress uses useSearchParams(), which Next.js
            requires to be wrapped in <Suspense> — without this the build
            throws "useSearchParams() should be wrapped in a suspense
            boundary". */}
        <Suspense fallback={null}>
          <NavigationProgress />
        </Suspense>
        {maintenanceOn && !isAdmin ? (
          <MaintenancePage />
        ) : (
          <CurrencyProvider initialCurrency={initialCurrency}>{children}</CurrencyProvider>
        )}
        <Suspense fallback={null}>
          <PageViewTracker />
        </Suspense>
        {gaId && (
          <>
            <Script src={`https://www.googletagmanager.com/gtag/js?id=${gaId}`} strategy="afterInteractive" />
            <Script id="ga-init" strategy="afterInteractive">
              {`
                window.dataLayer = window.dataLayer || [];
                function gtag(){dataLayer.push(arguments);}
                gtag('js', new Date());
                gtag('config', '${gaId}');
              `}
            </Script>
          </>
        )}
      </body>
    </html>
  );
}
