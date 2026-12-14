import { permanentRedirect } from "next/navigation";

// /contact is now /support — this permanent (308) redirect keeps any
// existing bookmarks, backlinks, or indexed search results working and
// tells search engines to index /support instead. Batch H: was
// redirect() (307, temporary), which contradicted this comment.
export default function ContactRedirectPage() {
  permanentRedirect("/support");
}
