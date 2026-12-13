/** @type {import('next').NextConfig} */
const nextConfig = {
  serverExternalPackages: ["pg", "drizzle-orm", "better-auth"],
  images: { remotePatterns: [{ protocol: "https", hostname: "**.supabase.co" }, { protocol: "https", hostname: "images.pexels.com" }] },
  async redirects() { return [
      { source: "/pricing", destination: "/about", permanent: true },
      { source: "/blog/guest-posting-vs-link-exchange", destination: "/blog/link-exchange-vs-guest-posting", permanent: true },
      { source: "/blog/dofollow-vs-nofollow-backlinks-explained", destination: "/blog/dofollow-vs-nofollow-backlinks", permanent: true },
    ]; },
  async headers() { return [{ source: "/(.*)", headers: [
    { key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "X-Frame-Options", value: "SAMEORIGIN" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
  ]}]; },
};
module.exports = nextConfig;
