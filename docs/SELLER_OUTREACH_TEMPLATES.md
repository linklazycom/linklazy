# সেলার অনবোর্ডিং ও আউটরিচ টেমপ্লেট — Batch 21 (হালনাগাদ ১৪ ডিসেম্বর ২০২৬)

> লক্ষ্য: সম্মতি/আইনি ভিত্তি মেনে আসল সাইট-মালিকদের কাছে পৌঁছানো। পথ: (১) অনুমতিযোগ্য আউটরিচ ইমেইল → (২) আগ্রহী হলে অ্যাকাউন্ট/অ্যাডমিন বাল্ক ইমপোর্ট → (৩) মালিকানা-যাচাই (নিজে তালিকাভুক্ত করলে) → (৪) অনুমোদন।
> ⚠️ **Signup এখন বন্ধ (closed beta)।** মালিক নিজে signup না খোলা পর্যন্ত কাউকে "এখনই সাইনআপ/লিস্ট করুন" বলা যাবে না, আর নিচের টেমপ্লেটগুলো সেই অবস্থায় পাঠানো যাবে না যেভাবে লেখা আছে — হয় signup খোলা পর্যন্ত অপেক্ষা করুন, নয় লেখা বদলে স্পষ্ট বলুন যে পাবলিক signup বন্ধ এবং শুধু আগ্রহ জানতে চাইছেন। অনবোর্ডিং ইমেইল (ঘ–চ) শুধু যাদের অ্যাকাউন্ট সত্যিই আছে তাদের জন্য।
> ⚠️ **স্প্যাম নয়:** কেনা/স্ক্র্যাপ-করা তালিকা নয়; EU/EEA, UK ও সুইজারল্যান্ডের কন্ট্যাক্ট সিস্টেমে "held" থাকে (সম্মতি বা কঠোর আইনি ভিত্তি ছাড়া ছাড়বেন না)। প্রতিটি ইমেইলে আসল প্রেরকের নাম, কার্যকর আনসাবস্ক্রাইব, আর "না" বললেই থামার উপায় থাকতে হবে; আনসাবস্ক্রাইব/বাউন্স/অভিযোগ করা ঠিকানায় আর কখনো নয় (suppression তালিকা)। বিষয়-লাইন বিভ্রান্তিকর নয়, প্রেরক ছদ্মনামে নয়। **প্রকাশিত ঠিকানা এখন শুধু Bronx, NY, USA — যাচাই করা রাস্তা/পোস্টাল কোড নেই।** বাণিজ্যিক ইমেইলের ফুটারে পূর্ণ ডাক-ঠিকানা লাগে কিনা আইনজীবী দিয়ে নিশ্চিত না করে ক্যাম্পেইন চালাবেন না, আর ঠিকানা বানিয়ে বসাবেন না (`docs/LEGAL_REVIEW_CHECKLIST.md`)।
> ⚠️ **বানানো দাবি নয়:** চাহিদা ("আপনার niche-এ চাহিদা বেশি"), আয়, অর্ডার-সংখ্যা, ক্রেতা-সংখ্যা, টিম, রিভিউ, সময়সীমা বা ফলাফলের গ্যারান্টি লিখবেন না, যদি না সেদিনের আসল ডাটা দিয়ে যাচাই করা থাকে। এসক্রো মানে টাকা LinkLazy ধরে রাখে (আলাদা এসক্রো-প্রোভাইডার/লাইসেন্সের কথা নয়); PPV মানে তালিকার পূর্ণ তথ্য আনলকে বিক্রেতার নির্ধারিত ওয়ালেট চার্জ, ট্রাফিক নয়। Custom domain এখন পাওয়া যায় না।
> ইমেইল ইংরেজিতে (সাইট-মালিকদের কাছে)। `{{first_name}}`, `{{domain}}`, `{{niche}}` — Admin > Outreach-এ ভেরিয়েবল হিসেবে বসান। `outreach-push` cron ইচ্ছাকৃতভাবে unscheduled: ব্যাচ যায় হাতে "Send now" চাপলে।

## ক. প্রথম ইমেইল (Day 0) — শুধু signup খোলা থাকলে
**Subject:** Would you like to list {{domain}} on LinkLazy?

Hi {{first_name}},

I found {{domain}} through its public {{niche}} pages. I run LinkLazy, a marketplace where site owners can offer guest posts and link placements at a price and on rules they set themselves.

For a paid order, the buyer's money is held by LinkLazy and is released to the seller, minus the platform commission, after the buyer confirms delivery or a dispute decision requires release. If an order is rejected, cancelled before acceptance, or a dispute is decided for the buyer, the amount goes back to the buyer's wallet. Listing does not promise any number of orders or any income.

If you are interested, reply and I will send the steps. If not, reply "no thanks" or use the unsubscribe link and we will not email you again.

Thanks,
{{sender_name}} — LinkLazy
{{unsubscribe_line}}

## খ. ফলো-আপ ১ (Day 4) — শুধু যারা "না" বলেননি/আনসাবস্ক্রাইব করেননি
**Subject:** Re: Would you like to list {{domain}} on LinkLazy?

Hi {{first_name}}, one short follow-up. On LinkLazy you set your own price and decide which orders to accept; a listing you add yourself goes through an ownership check and review before buyers can see it. If it helps, I can explain the steps in a reply. Not interested? Just say so, or unsubscribe, and I will not email again.

{{unsubscribe_line}}

## গ. ফলো-আপ ২ — শেষ (Day 10)
**Subject:** Last note about {{domain}}

Hi {{first_name}}, this is my last email about this. If you ever want the details, you can read how LinkLazy works at https://linklazy.com/how-it-works or reply to this email. Thank you for your time.

{{unsubscribe_line}}

## ঘ. অনবোর্ডিং — স্বাগত ইমেইল (শুধু আসল অ্যাকাউন্ট থাকলে)
**Subject:** Welcome to LinkLazy — listing your first site

1. Add your site (domain, niche, language).
2. Verify ownership (the page shows you how).
3. Set your price, link type and turnaround, then submit it for review.

A site you list yourself is visible to buyers only after ownership is verified and it is approved. For paid orders, the buyer's money is held by LinkLazy and released after the buyer confirms delivery or a dispute decision requires release. Questions? Reply to this email.

## ঙ. সাইট অনুমোদিত হলে
**Subject:** {{domain}} is approved on LinkLazy

{{domain}} is approved and listed. Clear guidelines and a turnaround you can really meet make a listing easier for buyers to judge; we cannot promise orders. You can edit your price from your dashboard.

## চ. মালিকানা-যাচাই আটকে গেলে
**Subject:** Need help verifying {{domain}}?

Hi {{first_name}}, {{domain}} is not verified yet, so a listing you added yourself cannot be approved for buyers. If something is not working, reply with what you see and we will help.

---

## কাজের পদ্ধতি (আপনার করণীয়)
1. **তালিকা বানান আইন মেনে:** সম্ভাব্য সাইট-মালিক শুধু তাদের সাইটের পাবলিক "Contact/Write for us" ঠিকানা বা যেখানে যোগাযোগের সম্মতি/আইনি ভিত্তি স্পষ্ট, সেখান থেকে; কেনা বা স্ক্র্যাপ-করা তালিকা নয়। উৎস ও দেশ লিখে রাখুন (EU/EEA, UK, সুইজারল্যান্ড = held)।
2. **Admin > Outreach**-এ CSV ইমপোর্ট → ক্যাম্পেইন তৈরি → উপরের টেমপ্লেট বসিয়ে **প্রথমে নিজেকে টেস্ট পাঠান** (আনসাবস্ক্রাইব সত্যিই কাজ করে কিনা দেখুন)। Signup বন্ধ থাকলে ক্যাম্পেইন পাঠাবেন না।
3. দিনে ছোট ব্যাচ, রিপ্লাই/বাউন্স/অভিযোগ দেখে থামান বা কমান — ডোমেইন-খ্যাতি ও আইন দুটোই রক্ষা করুন। পাঠানো হাতে ("Send now"); cron নিজে থেকে পাঠায় না।
4. যারা রাজি হয় কিন্তু নিজে করবে না: তাদের লিখিত সম্মতি (ইমেইল রিপ্লাই) রেখে **Admin > Sites > Bulk import**। মনে রাখুন: অ্যাডমিন-যোগ/বাল্ক-ইমপোর্ট করা লিস্টিংয়ে মালিকানা-যাচাইয়ের রেকর্ড তৈরি হয় না, তাই সেগুলোকে "ownership-verified" বলা যাবে না।
5. প্রতি সপ্তাহে Admin > Outreach/Sites দেখে আসল সংখ্যাগুলো এই ফাইলের নিচে লিখুন (অনুমান নয়)।

| সপ্তাহ | পাঠানো | রিপ্লাই | আনসাবস্ক্রাইব/বাউন্স | অনুমোদিত লিস্টিং (মোট) |
|---|---|---|---|---|
| | | | | |
