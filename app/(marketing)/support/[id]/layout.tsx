// No ticket subject or name here: metadata is public even though the
// thread itself needs its private link.
export const metadata = {
  title: "Support ticket",
  description: "Your LinkLazy support ticket.",
  robots: { index: false, follow: false },
};

/** A support ticket is private: keep it out of search results. */
export default function SupportTicketLayout({ children }: { children: React.ReactNode }) {
  return children;
}
