import type { MetadataRoute } from "next";
import { siteUrl as siteUrlOf } from "@/lib/seo";

export default function robots(): MetadataRoute.Robots {
  // lib/seo strips any trailing slash, so the sitemap URL never doubles it.
  const siteUrl = siteUrlOf();

  return {
    rules: [
      {
        userAgent: "*",
        allow: "/",
        // Private app, auth screens and redirect/token endpoints only.
        // Public SEO surfaces (/, /browse, /niches, /blog, /bio/<slug>,
        // tools, marketing pages) stay crawlable; /bio/*/go/ is the
        // outbound click redirect, not the bio page itself.
        disallow: [
          // No trailing slash on the app roots: "/dashboard/" alone
          // would leave "/dashboard" itself crawlable.
          "/dashboard",
          "/admin",
          "/api/",
          "/auth/",
          "/login",
          "/register",
          "/forgot-password",
          "/reset-password",
          "/suspended",
          "/l/",
          "/d/",
          "/bio/*/go/",
          "/unsubscribe/",
        ],
      },
    ],
    sitemap: `${siteUrl}/sitemap.xml`,
  };
}
