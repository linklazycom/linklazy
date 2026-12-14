/** @type {import('next').NextConfig} */

/**
 * Content-Security-Policy (Batch G). Tight but working; no nonce
 * architecture, so be honest about the two compromises:
 * - script-src 'unsafe-inline': Next.js App Router emits inline bootstrap
 *   scripts and the GA init snippet (app/layout.tsx) is inline. Without
 *   per-request nonces this cannot be dropped without breaking hydration.
 *   External scripts are still limited to self + Google Tag Manager +
 *   the Cloudflare Web Analytics beacon (if enabled on the zone).
 * - style-src 'unsafe-inline': React inline style attributes throughout
 *   the app (bio pages, charts, ad slots).
 * - img-src https: blog/case-study images, Pexels/Pixabay previews and
 *   admin image_link ads come from arbitrary HTTPS hosts; plain http is
 *   not allowed (browsers block it as mixed content anyway).
 * Payments are unaffected: bKash/PayPal checkout is a top-level
 * window.location redirect (not a form post, frame or script), and
 * form-action stays 'self' because every form in the app posts same-origin.
 * Fonts are self-hosted (app/fonts); the page-view tracker beacons to
 * /api/track (self). frame-src 'self' covers only the sandboxed srcDoc
 * email preview in admin outreach.
 *
 * ADMIN ADS: image_link ads work. Raw HTML/script ad snippets
 * (components/ads/ad-html-renderer.tsx, e.g. AdSense or affiliate network
 * code) will be BLOCKED for any external script/frame/connect host not
 * listed here -- deliberately. Before enabling such a network, add its
 * exact hosts below (script/frame/connect/img) in a reviewed change;
 * do not widen this to https: scripts, that would make the CSP decorative.
 */
const isDev = process.env.NODE_ENV === "development";
const csp = [
  "default-src 'self'",
  // 'unsafe-eval' only in dev: Next.js HMR/React refresh need it; never in production.
  `script-src 'self' 'unsafe-inline'${isDev ? " 'unsafe-eval'" : ""} https://www.googletagmanager.com https://static.cloudflareinsights.com`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  `connect-src 'self' https://www.google-analytics.com https://region1.google-analytics.com https://www.googletagmanager.com https://cloudflareinsights.com${isDev ? " ws: wss:" : ""}`,
  "frame-src 'self'",
  "frame-ancestors 'self'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "media-src 'self'",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  ...(isDev ? [] : ["upgrade-insecure-requests"]),
].join("; ");

const nextConfig = {
  poweredByHeader: false,
  serverExternalPackages: ["pg", "drizzle-orm", "better-auth"],
  // New avatars are same-origin /api/avatars/* (Batch F) and avatars render
  // with a plain <img>, never next/image (which only serves Pexels + the
  // logo), so dropping the old hosted-storage pattern breaks no avatar.
  // A legacy avatar_url still loads via img-src https: until that old
  // storage is deleted -- copy/null those rows before deleting it.
  // Batch H: optimised images (hero/blog cards now go through the
  // optimizer instead of `unoptimized`) are cached for a week -- a
  // Pexels URL's pixels never change, and the default 60s TTL would
  // re-run sharp on the 1-core origin all day. WebP only: AVIF would
  // save a few KB but costs several times the CPU to encode here.
  images: {
    remotePatterns: [{ protocol: "https", hostname: "images.pexels.com" }],
    formats: ["image/webp"],
    minimumCacheTTL: 60 * 60 * 24 * 7,
  },
  async redirects() { return [
      { source: "/pricing", destination: "/about", permanent: true },
      { source: "/blog/guest-posting-vs-link-exchange", destination: "/blog/link-exchange-vs-guest-posting", permanent: true },
      { source: "/blog/dofollow-vs-nofollow-backlinks-explained", destination: "/blog/dofollow-vs-nofollow-backlinks", permanent: true },
    ]; },
  async headers() { return [{ source: "/(.*)", headers: [
    { key: "Content-Security-Policy", value: csp },
    { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "SAMEORIGIN" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  ]},
  // Batch H: the only un-hashed public assets. A week in shared/browser
  // cache with stale-while-revalidate, NOT immutable -- these filenames
  // are stable, so a future logo swap must still propagate. Everything
  // hashed (/_next/static, fonts) already gets Next's immutable header,
  // and HTML deliberately gets no public cache header at all: it is
  // personalised (session header, geo currency, maintenance) -- see
  // app/layout.tsx.
  { source: "/:file(logo.png|logo-mark.png)", headers: [
    { key: "Cache-Control", value: "public, max-age=604800, stale-while-revalidate=86400" },
  ]}]; },
};
module.exports = nextConfig;
