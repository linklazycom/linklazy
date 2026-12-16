# LinkLazy — সেটআপ গাইড (AdminBolt + PostgreSQL, Batch G)

## ১. কাঠামো
- `app/` — Next.js পেজ ও API route; `components/`, `lib/` — UI ও লজিক
- `proxy.ts` — হোস্ট রাউটিং/সেশন (আলাদা `middleware.ts` রাখবেন না)
- `lib/db/` — Drizzle স্কিমা ও PostgreSQL কোয়েরি; `lib/auth/` — better-auth
- `server.js` — AdminBolt Node অ্যাপের এন্ট্রি; `scripts/cutover/triggers.sql`
  — PG ট্রিগার/ফাংশনের রেফারেন্স (idempotent)
- `supabase/sql/` — **ঐতিহাসিক আর্কাইভ মাত্র**, বিল্ডে নেই, চালাবেন না

## ২. ডাটাবেস ও হোস্টিং
- AdminBolt PostgreSQL `linklazy_db` (localhost:5432), Cloudflare সামনে।
  স্কিমা Drizzle-এ; চেক-কনস্ট্রেইন্ট/ইনডেক্স/ট্রিগার SQL-এ — প্রোডাকশনে
  ব্যাকআপ ছাড়া `drizzle-kit push` নয় (`docs/BACKUP_PLAN.md`)।
- Env নামের পূর্ণ তালিকা `.env.example`; মান শুধু প্যানেলে। বিল্ডে
  `DATABASE_URL` লাগে না; CI-তে কোনো সিক্রেট লাগে না।
- ডিপ্লয়: GitHub Actions (push main → বিল্ড → AdminBolt → রিস্টার্ট)।
  Avatar `UPLOADS_DIR`-এ — ডিপ্লয় যেন সেটি না ছোঁয়।
- Cron: AdminBolt প্যানেলের জব `/api/cron/*`-এ
  `Authorization: Bearer $CRON_SECRET` পাঠায়। রুট যোগ/বাদ দিলে প্যানেলও
  মেলান; Admin > Operations-এ শেষ সফল রান দেখুন।
  **প্যানেলের timezone `America/Chicago` — UTC নয়** (২০২৬-১২-১৫
  টেস্ট ক্রনে প্রমাণিত; access log UTC-তে থাকে, তাই লগের সময় প্যানেলের
  সময়ের চেয়ে ৫–৬ ঘণ্টা এগিয়ে দেখায়)। দৈনিক ০৩:০০–০৭:০০ Chicago =
  শীতে (CST) ১৫:০০–১৯:০০ ঢাকা; daylight saving-এ (CDT) ঢাকার হিসাবে
  এক ঘণ্টা আগে সরে। উৎস: `lib/cron-schedule.ts` (`CRON_TIMEZONE`)।
  প্যানেলের ৮টি জব (সব America/Chicago):

  | জব | Expression |
  |---|---|
  | `search-alerts` | `0 3 * * *` |
  | `link-checker` | `0 4 * * *` |
  | `run-tasks` | `30 4 * * *` |
  | `rollup-link-clicks` | `0 5 * * *` |
  | `release-ppv-earnings` | `0 7 * * *` |
  | `dr-refresh` | `0 2 * * 1` (সোমবার) |
  | `seller-metrics` | `0 3 * * 1` (সোমবার) |
  | `weekly-digest` | `0 12 * * 5` (শুক্রবার ১২:০০ Chicago = শীতে শনিবার ০০:০০ ঢাকা) |

  `ping-search-engines` **retired** (২০২৬-১২-১৬): Google ২০২৩-এ ও Bing
  sitemap ping বন্ধ করেছে (Bing endpoint 410 Gone, যাচাই করা); robots.txt-এ
  sitemap ঘোষণা আছে, সেটাই পথ। প্যানেলে এই জব রাখবেন না।
  `outreach-push` ইচ্ছাকৃতভাবে **unscheduled** ("Send now" বাটনে হাতে
  পাঠানো হয়); কখনো শিডিউল করলে প্যানেলের সময় America/Chicago ধরে
  বাছতে হবে, UTC ধরে নয়।
- কাস্টম ডোমেইন প্রভিশনিং বন্ধ: `docs/custom-domains-adminbolt.md`।

## ৩. পেমেন্ট (লাইভ চেকলিস্ট)
- `PAYPAL_BASE_URL=https://api-m.paypal.com` ও লাইভ client id/secret/webhook id
- `BKASH_BASE_URL` লাইভ URL ও লাইভ credentials
- `NEXT_PUBLIC_SITE_URL` production ডোমেইন (callback এখান থেকে)
- ছোট টাকার টপ-আপ টেস্ট করে ওয়ালেট লেজারে এন্ট্রি মিলিয়ে দেখুন

## ৪. ইমেইল (Resend)
- ডোমেইন ভেরিফাই (SPF, DKIM), তারপর `RESEND_API_KEY` ও `EMAIL_FROM`।
  সেট না থাকলে ইমেইল নীরবে বাদ যায়।

## ৫. GitHub আপলোডের নিয়ম
- `.env.local`, `.env`, `node_modules`, `.next` কখনো নয়।
- Drag-and-drop ডিলিট করে না — ব্যাচের ডিলিট লিস্ট দেখে হাতে মুছুন।
