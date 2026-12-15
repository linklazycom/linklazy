import test from "node:test";
import assert from "node:assert/strict";
import { buildBlogRss, escapeXml } from "@/lib/blog-rss";

test("escapeXml escapes markup and drops XML-illegal characters", () => {
  assert.equal(escapeXml(`A & B <c> "d" 'e'`), "A &amp; B &lt;c&gt; &quot;d&quot; &apos;e&apos;");
  assert.equal(escapeXml("a\u0000b\u0007c"), "abc");
});

test("feed carries published fields only, escaped, with a real pubDate", () => {
  const xml = buildBlogRss(
    [{
      slug: "links & co",
      title: "Links <script> & more",
      meta_description: "A \"guide\"",
      category: "SEO Basics",
      published_at: "2026-12-01T10:00:00.000Z",
    }],
    "https://www.linklazy.com/",
  );
  assert.match(xml, /^<\?xml version="1\.0" encoding="UTF-8"\?>/);
  assert.ok(xml.includes("<title>Links &lt;script&gt; &amp; more</title>"));
  assert.ok(xml.includes("<link>https://www.linklazy.com/blog/links%20%26%20co</link>"));
  assert.ok(xml.includes("<description>A &quot;guide&quot;</description>"));
  assert.ok(xml.includes("<category>SEO Basics</category>"));
  assert.ok(xml.includes("<pubDate>Tue, 01 Dec 2026 10:00:00 GMT</pubDate>"));
  assert.ok(xml.includes('href="https://www.linklazy.com/blog/rss.xml" rel="self"'));
  assert.ok(!xml.includes("<author>") && !xml.includes("dc:creator"));
});

test("missing or bad dates and empty rows are omitted, never invented", () => {
  const xml = buildBlogRss(
    [
      { slug: "a", title: "A", published_at: null },
      { slug: "b", title: "B", published_at: "not a date", meta_description: "  " },
      { slug: "", title: "No slug" },
      { slug: "c", title: " " },
    ],
    "https://www.linklazy.com",
  );
  assert.equal(xml.match(/<item>/g)?.length, 2);
  assert.ok(!xml.includes("<pubDate>"));
  // Only the channel description remains.
  assert.equal(xml.match(/<description>/g)?.length, 1);
});

test("an empty feed is still valid channel XML", () => {
  const xml = buildBlogRss([], "https://www.linklazy.com");
  assert.ok(xml.includes("<channel>") && xml.endsWith("</rss>\n") && !xml.includes("<item>"));
});
