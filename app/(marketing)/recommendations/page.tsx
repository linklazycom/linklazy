import type { Metadata } from "next";
import { Sparkles } from "lucide-react";
import { ToolShell } from "@/components/tools/shell";
import { RecommendationsForm } from "@/components/tools/recommendations-form";
import { PUBLIC_RECOMMEND_FLAG } from "@/lib/growth/rules";
import { getFlags } from "@/lib/feature-flags";

export const metadata: Metadata = {
  title: "Find sites for your website",
  description: "Enter your website address and see listed sites in the same niche, with Domain Rating and price. No account needed.",
  alternates: { canonical: "/recommendations" },
  openGraph: {
    type: "website",
    url: "/recommendations",
    title: "Find sites for your website | LinkLazy",
    description: "Enter your website address and see listed sites in the same niche, with Domain Rating and price. No account needed.",
  },
};

// The signup switch is read per revalidation (getFlags fails closed for
// signup_open), so the form never invites a free account while closed.
export const revalidate = 300;

export default async function RecommendationsPage() {
  const { signup_open: signupOpen } = await getFlags(["signup_open"]);
  return (
    <ToolShell
      flag={PUBLIC_RECOMMEND_FLAG}
      eyebrow="Recommendations"
      icon={Sparkles}
      title="Find sites for your website"
      description="Enter your website address and we'll show listed sites in the categories that match its niche."
      trail={[{ name: "Recommendations", path: "/recommendations" }]}
    >
      <RecommendationsForm signupOpen={signupOpen} />
    </ToolShell>
  );
}
