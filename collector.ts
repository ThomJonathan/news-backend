import { Hono } from "hono";
import { cors } from "hono/cors";
import { neon } from "@neondatabase/serverless";

const app = new Hono();
const sql = neon(process.env.DATABASE_URL!);

// Enable CORS so Flutter Web works alongside native Mobile and Desktop apps.
// In production, you can replace "*" with your specific web domain(s), e.g.:
// origin: ["https://your-web-domain.com", "http://localhost:8080"]
app.use(
  "*",
  cors({
    origin: "*",
    allowMethods: ["GET", "POST", "OPTIONS"],
    allowHeaders: ["Content-Type", "Authorization"],
    maxAge: 86400,
  }),
);

interface ParsedItem {
  url: string;
  title: string;
  summary: string | null;
  imageUrl: string | null;
  publishedAt: string | null;
  author: string | null;
  tags: string[];
}

function stripHtml(value: string | null | undefined): string | null {
  if (!value) return null;
  const text = value
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16)),
    )
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text || null;
}

function resolveUrl(rawUrl: string, baseUrl: string): string | null {
  try {
    const resolved = new URL(rawUrl, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

function extractTag(block: string, tagName: string): string | null {
  const escaped = tagName.replace(":", "\\:");
  const re = new RegExp(`<${escaped}[^>]*>([\\s\\S]*?)</${escaped}>`, "i");
  const m = block.match(re);
  return m ? m[1].trim() : null;
}

function extractAllTags(block: string, tagName: string): string[] {
  const escaped = tagName.replace(":", "\\:");
  const re = new RegExp(`<${escaped}[^>]*>([\\s\\S]*?)</${escaped}>`, "gi");
  const out: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(block)) !== null) {
    const cleaned = stripHtml(m[1]);
    if (cleaned) out.push(cleaned);
  }
  return out;
}

function extractImageFromRss(
  itemXml: string,
  descriptionRaw: string | null,
  feedUrl: string,
): string | null {
  const candidates: string[] = [];

  // 1. Standard RSS media/enclosure tags
  const tagMatches = itemXml.matchAll(
    /<(?:media:content|media:thumbnail|enclosure|image)[^>]*>([\s\S]*?)<\/(?:media:content|media:thumbnail|enclosure|image)>|<(?:media:content|media:thumbnail|enclosure)[^>]+>/gi,
  );
  for (const m of tagMatches) {
    const fullTag = m[0];
    const innerText = stripHtml(m[1]);
    const attrUrl =
      fullTag.match(/\b(?:url|href)=["']([^"']+)["']/i)?.[1]?.trim() ?? null;
    if (attrUrl) candidates.push(attrUrl);
    if (innerText) candidates.push(innerText);
  }

  // 2. HTML <img> tags inside description / content:encoded (including escaped entities)
  if (descriptionRaw) {
    const unescaped = descriptionRaw
      .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
      .replace(/&#(\d+);/g, (_, c) => String.fromCharCode(Number(c)))
      .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
        String.fromCharCode(parseInt(hex, 16)),
      )
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&amp;/g, "&");

    const imgTags = unescaped.matchAll(/<img\b[^>]*>/gi);
    for (const img of imgTags) {
      const tagStr = img[0];
      const src =
        tagStr
          .match(/\b(?:data-lazy-src|data-src|src)=["']([^"']+)["']/i)?.[1]
          ?.trim() ?? null;
      if (src) candidates.push(src);
    }
  }

  for (const rawUrl of candidates) {
    const resolved = resolveUrl(rawUrl, feedUrl);
    if (!resolved) continue;
    if (/1x1|pixel|tracking|gravatar\.com\/avatar/i.test(resolved)) continue;
    return resolved;
  }

  return null;
}

function toIsoDate(raw: string | null): string | null {
  if (!raw) return null;
  const cleaned = stripHtml(raw);
  if (!cleaned) return null;
  const d = new Date(cleaned);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function parseRssItems(xml: string, feedUrl: string): ParsedItem[] {
  const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
  const items: ParsedItem[] = [];

  for (const block of itemMatches) {
    const rawLink = stripHtml(extractTag(block, "link"));
    const url = rawLink ? resolveUrl(rawLink, feedUrl) : null;
    const title = stripHtml(extractTag(block, "title"));
    if (!url || !title) continue;

    const descRaw =
      extractTag(block, "content:encoded") ?? extractTag(block, "description");
    const author = stripHtml(
      extractTag(block, "dc:creator") ?? extractTag(block, "author"),
    );
    const pubRaw = extractTag(block, "pubDate") ?? extractTag(block, "dc:date");
    const tags = extractAllTags(block, "category");

    items.push({
      url,
      title,
      summary: stripHtml(descRaw),
      imageUrl: extractImageFromRss(block, descRaw, feedUrl),
      publishedAt: toIsoDate(pubRaw),
      author,
      tags,
    });
  }
  return items;
}

function parseJsonItems(rawJson: string, feedUrl: string): ParsedItem[] {
  const parsed = JSON.parse(rawJson);
  const rows: unknown[] = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.items)
      ? parsed.items
      : [];

  const items: ParsedItem[] = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as Record<string, any>;
    const rawUrl = r.link ?? r.url;
    const url =
      typeof rawUrl === "string" ? resolveUrl(rawUrl, feedUrl) : null;
    const rawTitle = typeof r.title === "object" ? r.title?.rendered : r.title;
    const title = stripHtml(rawTitle);
    if (!url || !title) continue;

    const excerptSrc =
      typeof r.excerpt === "object"
        ? r.excerpt?.rendered
        : r.excerpt ?? r.summary;
    const dateSrc = r.date_gmt
      ? `${r.date_gmt}Z`
      : r.published_at ?? r.date ?? null;
    const rawImage =
      typeof r.jetpack_featured_media_url === "string"
        ? r.jetpack_featured_media_url
        : typeof r.image_url === "string"
          ? r.image_url
          : null;

    items.push({
      url,
      title,
      summary: stripHtml(excerptSrc),
      imageUrl: rawImage ? resolveUrl(rawImage, feedUrl) : null,
      publishedAt: toIsoDate(dateSrc),
      author: typeof r.author === "string" ? stripHtml(r.author) : null,
      tags: Array.isArray(r.tags)
        ? r.tags.filter((t: unknown): t is string => typeof t === "string")
        : [],
    });
  }
  return items;
}

// Health check route
app.get("/", (c) => {
  return c.json({ ok: true, service: "malawi-news-api" });
});

// 1. Scheduled collector endpoint (triggered by Neon cron or authorized manual call)
app.post("/collect", async (c) => {
  const invocationId = c.req.header("x-neon-trigger-invocation-id");
  const collectorSecret = process.env.COLLECTOR_SECRET;
  const authHeader = c.req.header("authorization");

  const isScheduledTrigger = Boolean(invocationId);
  const isAuthorizedManual =
    Boolean(collectorSecret) && authHeader === `Bearer ${collectorSecret}`;

  if (!isScheduledTrigger && !isAuthorizedManual && collectorSecret) {
    return c.json({ error: "Forbidden" }, 403);
  }

  const feeds = await sql`
    select f.*, s.slug as source_slug
    from feeds f
    join sources s on s.id = f.source_id
    where f.is_active = true
      and s.is_active = true
      and (
        f.last_fetched_at is null
        or f.last_fetched_at <= now() - (f.fetch_interval_minutes || ' minutes')::interval
      )
    order by f.id asc
  `;

  const results = [];

  for (const feed of feeds) {
    const startedAt = new Date().toISOString();
    let httpStatus: number | null = null;
    let itemsFound = 0;
    let itemsNew = 0;
    let errorMsg: string | null = null;

    try {
      const headers: Record<string, string> = {
        "User-Agent": "Mozilla/5.0 (compatible; MalawiNewsCollector/1.0)",
        Accept:
          "application/rss+xml, application/xml, text/xml, application/json",
      };
      if (feed.etag) headers["If-None-Match"] = feed.etag;
      if (feed.last_modified) headers["If-Modified-Since"] = feed.last_modified;

      const res = await fetch(feed.url, {
        headers,
        signal: AbortSignal.timeout(12000),
      });
      httpStatus = res.status;

      if (res.status === 304) {
        await sql`
          update feeds
          set last_fetched_at = now(), consecutive_failures = 0
          where id = ${feed.id}
        `;
        results.push({
          feed_id: feed.id,
          source: feed.source_slug,
          url: feed.url,
          httpStatus: 304,
          itemsFound: 0,
          itemsNew: 0,
        });
        continue;
      }

      if (!res.ok) throw new Error(`HTTP ${res.status}`);

      const bodyText = await res.text();
      const trimmed = bodyText.trim();
      const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
      const looksLikeJson =
        feed.format === "json" ||
        contentType.includes("application/json") ||
        trimmed.startsWith("[") ||
        trimmed.startsWith("{");

      const items = looksLikeJson
        ? parseJsonItems(bodyText, feed.url)
        : parseRssItems(bodyText, feed.url);

      itemsFound = items.length;

      for (const item of items) {
        const rows = await sql`
          select * from ingest_article(
            ${feed.id}::int,
            ${item.url}::text,
            ${item.title}::text,
            ${item.summary}::text,
            ${item.imageUrl}::text,
            ${item.publishedAt}::timestamptz,
            ${item.author}::text,
            ${item.tags}::text[]
          )
        `;
        if (rows[0]?.out_is_new) itemsNew += 1;
      }

      await sql`
        update feeds
        set etag = ${res.headers.get("etag") ?? feed.etag},
            last_modified = ${res.headers.get("last-modified") ?? feed.last_modified},
            last_fetched_at = now(),
            last_success_at = now(),
            consecutive_failures = 0
        where id = ${feed.id}
      `;
    } catch (err) {
      errorMsg = err instanceof Error ? err.message : String(err);
      await sql`
        update feeds
        set last_fetched_at = now(),
            consecutive_failures = consecutive_failures + 1
        where id = ${feed.id}
      `;
    } finally {
      await sql`
        insert into fetch_logs (feed_id, started_at, finished_at, http_status, items_found, items_new, error)
        values (${feed.id}, ${startedAt}::timestamptz, now(), ${httpStatus}, ${itemsFound}, ${itemsNew}, ${errorMsg})
      `;
    }

    results.push({
      feed_id: feed.id,
      source: feed.source_slug,
      url: feed.url,
      httpStatus,
      itemsFound,
      itemsNew,
      errorMsg,
    });
  }

  return c.json({ processed: feeds.length, results });
});

// 2. Public read endpoint for Flutter (Web, Mobile, and Desktop)
app.get("/articles", async (c) => {
  const sourceIdsRaw = c.req.query("source_ids");
  const sourceIds = sourceIdsRaw
    ? sourceIdsRaw
        .split(",")
        .map((id) => Number(id.trim()))
        .filter((n) => Number.isInteger(n))
    : null;

  const sourceType = c.req.query("source_type") || null;
  const category = c.req.query("category") || null;
  const day = c.req.query("day") || null;
  const query = c.req.query("q") || null;
  const beforePublished = c.req.query("before_published") || null;
  const beforeId = c.req.query("before_id")
    ? Number(c.req.query("before_id"))
    : null;
  const limit = c.req.query("limit") ? Number(c.req.query("limit")) : 20;

  if ((beforePublished === null) !== (beforeId === null)) {
    return c.json(
      { error: "before_published and before_id must be provided together" },
      400,
    );
  }

  const rows = await sql`
    select * from get_articles(
      ${sourceIds && sourceIds.length > 0 ? sourceIds : null}::int[],
      ${sourceType}::text,
      ${category}::text,
      ${day}::date,
      ${query}::text,
      ${beforePublished}::timestamptz,
      ${beforeId}::bigint,
      ${limit}::int
    )
  `;

  return c.json(rows);
});

export default app;