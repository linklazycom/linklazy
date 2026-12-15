import { redirect } from "next/navigation";
import { getGuardUser } from "@/lib/auth/guard";
import { getBonusSettings } from "@/lib/deposit-bonus-server";
import { CRONS, cronHealth } from "@/lib/cron-schedule";
import { TEST_MONEY_THRESHOLD, evaluateLaunchReadiness, summarize } from "@/lib/launch-readiness";

export const metadata = { title: "Admin · Launch readiness" };
export const dynamic = "force-dynamic";

/** Time N days ago (kept outside the page so the render stays pure). */
function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 86_400_000);
}

const ICON = { pass: "✅", warn: "⚠️", fail: "❌" } as const;
const MANUAL = [
  "AdminBolt প্যানেলে সব cron job নির্ধারিত আছে এবং প্রথম রানগুলো সফল হয়েছে",
  "AdminBolt PostgreSQL-এর নির্ধারিত ব্যাকআপ আছে; প্রথম ডাম্প ও রিস্টোর মহড়া হয়েছে (docs/BACKUP_PLAN.md)",
  "আইনজীবী Terms/Privacy দেখেছেন; LEGAL_UPDATED তারিখ বদলানো (docs/LEGAL_REVIEW_CHECKLIST.md)",
  "Resend-এ SPF/DKIM ✅ ও টেস্ট ইমেইল ইনবক্সে এসেছে (Admin > Operations > Email)",
  "PayPal লাইভ: একটি ছোট আসল টপ-আপ ও একটি আসল অর্ডার নিজের কার্ডে/অ্যাকাউন্টে দিয়ে পরীক্ষা (পরে ফেরত)",
  "Google Search Console-এ সাইট ও সাইটম্যাপ জমা",
  "§৫-এর পুরো টেস্ট তালিকা চালানো হয়েছে ও ফেল ঠিক হয়েছে",
  "ছোট প্রাইভেট বিটা (৫–১০ জন) শেষে বড় সমস্যা নেই",
  "সাইনআপ খোলার সঙ্গে সঙ্গে public/llms.txt-এর Status হালনাগাদ (এখন লেখা আছে beta ও \"new signups are temporarily closed\") — সাইনআপ খোলা লিখে ডিপ্লয় করে /llms.txt খুলে যাচাই; না বদলালে AI সার্চ/অ্যাসিস্ট্যান্টরা লঞ্চের পরও বন্ধ বলবে",
];

export default async function LaunchReadinessPage() {
  const { user } = await getGuardUser();
  if (!user) redirect("/login?next=/admin");
  const { dbAdminLaunchData, isActiveAdminPg } = await import("@/lib/db/queries/admin-core");
  if (!(await isActiveAdminPg(user))) redirect("/dashboard");
  const bonus = await getBonusSettings();
  const data = await dbAdminLaunchData(user, TEST_MONEY_THRESHOLD, daysAgo(7));

  const crons = cronHealth(CRONS, data.cronRows, new Date());
  const checks = evaluateLaunchReadiness({
    env: process.env,
    data: {
      approvedSites: data.approvedSites,
      verifiedSites: data.verifiedSites,
      testMoneyAccounts: data.testMoneyAccounts,
      pendingWithdrawals: data.pendingWithdrawals,
      failedTasks7d: data.failedTasks7d,
      cronProblems: crons.filter((x) => x.state === "late" || x.state === "failing").length,
      cronNever: crons.filter((x) => x.state === "never").length,
      depositBonusOn: bonus.enabled,
      signupOpen: data.signupOpen,
      enabledAiProvidersWithKey: data.enabledAiProvidersWithKey,
    },
  });
  const sum = summarize(checks);
  const groups = Array.from(new Set(checks.map((c) => c.group)));

  return (
    <div className="max-w-4xl space-y-8">
      <div>
        <h1 className="font-display text-2xl font-medium">Launch readiness</h1>
        <p className="text-sm text-muted">লঞ্চের আগে সিস্টেম নিজেই যা যাচাই করতে পারে। গোপন চাবির মান কখনো দেখানো হয় না — শুধু সেট আছে কিনা।</p>
      </div>
      <p className={`rounded-chip p-3 text-sm font-medium ${sum.ready ? "bg-green-50 text-green-900" : "bg-red-50 text-red-900"}`}>
        {sum.ready ? "✅ কোনো ❌ নেই — স্বয়ংক্রিয় চেকে লঞ্চযোগ্য।" : `❌ ${sum.fail}টি বাধা আছে — লঞ্চের আগে ঠিক করুন।`} (⚠️ {sum.warn}, ✅ {sum.pass})
      </p>
      {groups.map((g) => (
        <section key={g} className="space-y-2">
          <h2 className="font-display text-lg font-medium">{g}</h2>
          {checks.filter((c) => c.group === g).map((c) => (
            <div key={c.id} className="rounded-chip border border-line bg-white p-3 text-sm">
              <p className="font-medium">{ICON[c.status]} {c.label}</p>
              <p className="text-xs text-muted">{c.detail}</p>
            </div>
          ))}
        </section>
      ))}
      <section className="space-y-2">
        <h2 className="font-display text-lg font-medium">হাতে-যাচাইয়ের তালিকা (সিস্টেম নিজে জানে না)</h2>
        <ul className="space-y-1 rounded-chip border border-line bg-white p-3 text-sm">
          {MANUAL.map((m) => (
            <li key={m}>☐ {m}</li>
          ))}
        </ul>
      </section>
    </div>
  );
}
