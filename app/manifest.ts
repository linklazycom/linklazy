import type { MetadataRoute } from "next";

/** Web app manifest basics (Batch N). No service worker and no offline
 * claim: this only gives phones a correct name, icon and colours when a
 * visitor adds LinkLazy to their home screen. Icon sizes are the real
 * files in public/. */
export default function manifest(): MetadataRoute.Manifest {
  return {
    name: "LinkLazy — Verified sites, effortless backlink exchange",
    short_name: "LinkLazy",
    description:
      "A vetted marketplace for exchanging and buying backlinks between verified sites, with transparent metrics and escrow-protected orders.",
    start_url: "/",
    display: "standalone",
    background_color: "#FAFAFC",
    theme_color: "#6D35F9",
    icons: [
      { src: "/logo-mark.png", sizes: "480x480", type: "image/png" },
      { src: "/logo.png", sizes: "1254x1254", type: "image/png" },
    ],
  };
}
