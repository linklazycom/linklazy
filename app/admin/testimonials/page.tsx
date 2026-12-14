import { getGuardUser } from "@/lib/auth/guard";
import { TestimonialManager, type TestimonialRow } from "@/components/admin/testimonial-manager";

export const metadata = { title: "Admin · Testimonials" };
export const dynamic = "force-dynamic";

export default async function AdminTestimonialsPage() {
  const { user } = await getGuardUser();
  if (!user) return null;

  // Batch D: AdminBolt PG only (lazy import), no legacy fallback. The
  // query re-checks the admin role in PG and refuses banned/suspended
  // admins, on top of the admin layout gate.
  const { dbAdminTestimonials } = await import("@/lib/db/queries/admin-pages");
  const data = await dbAdminTestimonials(user);
  if (!data) return null;

  return (
    <div className="max-w-3xl space-y-6">
      <div>
        <h1 className="font-display text-2xl font-medium">Testimonials</h1>
        <p className="text-sm text-muted">
          সত্যিকারের ব্যবহারকারীদের মতামত, যা About পেজে দেখানো হয়। কোনো testimonial বানানো বা অনুমতি ছাড়া প্রকাশ করা যাবে না: প্রকাশ করতে হলে আগে “অনুমতি নিশ্চিত” টিক দিতে হয়, আর ডাটাবেসও অনুমতি ছাড়া প্রকাশ আটকায়। কোনোটি প্রকাশিত না থাকলে পাবলিক পেজে এই অংশ একেবারেই দেখানো হয় না।
        </p>
      </div>
      <TestimonialManager rows={data as TestimonialRow[]} />
    </div>
  );
}
