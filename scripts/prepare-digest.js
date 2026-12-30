#!/usr/bin/env node

// ============================================================================
// Follow Builders — Prepare Digest
// ============================================================================
// Gathers everything the LLM needs to produce a digest:
// - Fetches the central feeds (tweets + podcasts)
// - Fetches the user's custom sources locally (RSS/Atom feeds and blogs)
// - Fetches the latest prompts from GitHub
// - Reads the user's config (language, delivery method)
// - Outputs a single JSON blob to stdout
//
// The LLM's ONLY job is to read this JSON, remix the content, and output
// the digest text. Everything else is handled here deterministically.
//
// Usage: node prepare-digest.js
// Output: JSON to stdout
// ============================================================================

import { readFile, writeFile, mkdir } from 'fs/promises';
import { existsSync } from 'fs';
import { join } from 'path';
import { homedir } from 'os';

// -- Constants ---------------------------------------------------------------

const USER_DIR = join(homedir(), '.follow-builders');
const CONFIG_PATH = join(USER_DIR, 'config.json');

// Custom sources are fetched locally (no API keys needed) and deduplicated
// against a local state file — same mechanism as the central state-feed.json.
const CUSTOM_STATE_PATH = join(USER_DIR, 'state-custom.json');
const CUSTOM_LOOKBACK_HOURS = 168; // 7 days — custom blogs may publish infrequently
const MAX_ITEMS_PER_SOURCE = 3;
const MAX_CONTENT_CHARS = 15000; // cap article text so the JSON stays digest-sized

const FEED_X_URL = 'https://raw.githubusercontent.com/zarazhangrui/follow-builders/main/feed-x.json';
const FEED_PODCASTS_URL = 'https://raw.githubusercontent.com/zarazhangrui/follow-builders/main/feed-podcasts.json';
const FEED_BLOGS_URL = 'https://raw.githubusercontent.com/zarazhangrui/follow-builders/main/feed-blogs.json';

const PROMPTS_BASE = 'https://raw.githubusercontent.com/zarazhangrui/follow-builders/main/prompts';
const PROMPT_FILES = [
  'summarize-podcast.md',
  'summarize-tweets.md',
  'summarize-blogs.md',
  'digest-intro.md',
  'translate.md'
];

// -- Fetch helpers -----------------------------------------------------------

async function fetchJSON(url) {
  const res = await fetch(url);
  if (!res.ok) return null;
  return res.json();
}

async function fetchText(url) {
  const res = await fetch(url);
  if (!res.ok) return null;
  return res.text();
}

// -- Custom Source State -----------------------------------------------------

// Tracks which article URLs we've already included so content is never
// repeated across digest runs. Same idea as the central state-feed.json,
// but local to the user's machine.
async function loadCustomState() {
  if (!existsSync(CUSTOM_STATE_PATH)) return { seenArticles: {} };
  try {
    const state = JSON.parse(await readFile(CUSTOM_STATE_PATH, 'utf-8'));
    if (!state.seenArticles) state.seenArticles = {};
    return state;
  } catch {
    return { seenArticles: {} };
  }
}

async function saveCustomState(state) {
  // Prune entries older than 7 days to prevent the file from growing forever
  const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
  for (const [url, ts] of Object.entries(state.seenArticles)) {
    if (ts < cutoff) delete state.seenArticles[url];
  }
  await mkdir(USER_DIR, { recursive: true });
  await writeFile(CUSTOM_STATE_PATH, JSON.stringify(state, null, 2));
}

// -- RSS/Atom Parsing --------------------------------------------------------

// Minimal regex-based parser for RSS 2.0 and Atom feeds — no dependencies,
// matching the style of the HTML scrapers in generate-feed.js.

function decodeEntities(text) {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&nbsp;/g, ' ');
}

function stripHtml(html) {
  return decodeEntities(
    html
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/<style[\s\S]*?<\/style>/gi, '')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
  ).trim();
}

// Extracts the text content of an XML tag from a feed entry/item block.
function tagText(block, tagName) {
  const match = block.match(new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)</${tagName}>`, 'i'));
  return match ? decodeEntities(match[1]).trim() : '';
}

// Parses RSS 2.0 (<item>) and Atom (<entry>) feeds into a common shape.
function parseFeed(xml) {
  const items = [];
  const isAtom = /<feed[\s>]/i.test(xml);
  const entryRegex = isAtom
    ? /<entry[\s>]([\s\S]*?)<\/entry>/gi
    : /<item[\s>]([\s\S]*?)<\/item>/gi;

  let match;
  while ((match = entryRegex.exec(xml)) !== null) {
    const block = match[1];
    let url = '';
    if (isAtom) {
      // Atom links live in <link href="..."/>; prefer rel="alternate"
      const links = [...block.matchAll(/<link[^>]*href="([^"]+)"[^>]*\/?>/gi)];
      const alternate = links.find(l => !/rel="(self|hub)"/i.test(l[0])) || links[0];
      url = alternate ? alternate[1] : '';
    } else {
      url = tagText(block, 'link');
    }
    if (!url) continue;

    items.push({
      title: tagText(block, 'title'),
      url: decodeEntities(url),
      publishedAt: tagText(block, 'pubDate') || tagText(block, 'published') || tagText(block, 'updated') || tagText(block, 'dc:date') || null,
      content: stripHtml(
        tagText(block, 'content:encoded') || tagText(block, 'content') ||
        tagText(block, 'description') || tagText(block, 'summary') || ''
      ).slice(0, MAX_CONTENT_CHARS)
    });
  }
  return items;
}

// -- Blog Scraping (generic) -------------------------------------------------

// First path segments that are navigation/listing pages, never articles.
const NON_ARTICLE_SEGMENTS = new Set([
  'tag', 'tags', 'category', 'categories', 'author', 'authors',
  'page', 'search', 'about', 'contact', 'archive', 'archives',
  'newsletter', 'newsletters', 'feed', 'feeds', 'atom', 'rss'
]);

// Discovers article links on a blog index page. Only keeps links on the
// same host whose path looks like an article (a heuristic to skip
// navigation links like /about or /tags).
function parseBlogIndex(html, baseUrl) {
  const base = new URL(baseUrl);
  const articles = [];
  const seen = new Set();

  const linkRegex = /<a\s[^>]*href="([^"#]+)"[^>]*>/gi;
  let match;
  while ((match = linkRegex.exec(html)) !== null) {
    let url;
    try {
      url = new URL(match[1], base);
    } catch {
      continue;
    }
    if (url.host !== base.host) continue;
    url.hash = '';
    const href = url.href;
    const path = url.pathname.replace(/\/+$/, '');
    const segments = path.split('/').filter(Boolean);
    if (segments.length < 2) continue; // looks like a nav link, not an article
    // Skip feed URLs and listing/navigation pages
    if (/\.(xml|rss|atom|json)$/i.test(path)) continue;
    if (segments.some(s => NON_ARTICLE_SEGMENTS.has(s.toLowerCase()))) continue;
    if (seen.has(href)) continue;
    seen.add(href);
    // Date-like paths (/2026/12/30/slug, /2026/Dec/30/slug) are the
    // strongest signal of an article URL
    const dateLike = /^\d{4}$/.test(segments[0]) || /\/\d{4}\/\d{2}\//.test(path);
    articles.push({ title: '', url: href, publishedAt: null, dateLike });
  }

  // If the blog uses date-like article URLs, keep only those — this drops
  // any remaining nav links that slipped through the blocklist
  const dated = articles.filter(a => a.dateLike);
  return (dated.length > 0 ? dated : articles).map(({ dateLike, ...a }) => a);
}

// Extracts title and readable text from an article page.
function extractArticleContent(html) {
  let title = '';
  // Open Graph meta tags are the most reliable source on modern blogs
  const ogTitle = html.match(/<meta[^>]*property="og:title"[^>]*content="([^"]+)"/i)
    || html.match(/<meta[^>]*content="([^"]+)"[^>]*property="og:title"/i);
  if (ogTitle) title = decodeEntities(ogTitle[1]).trim();
  if (!title) {
    const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
    if (h1Match) title = stripHtml(h1Match[1]);
  }

  const publishedMatch =
    html.match(/<meta[^>]*property="article:published_time"[^>]*content="([^"]+)"/i) ||
    html.match(/<time[^>]*datetime="([^"]+)"/i) ||
    html.match(/"(?:datePublished|publishedAt|date)"\s*:\s*"([^"]+)"/i);
  const publishedAt = publishedMatch ? publishedMatch[1] : null;

  const articleMatch = html.match(/<article[^>]*>([\s\S]*?)<\/article>/i)
    || html.match(/<main[^>]*>([\s\S]*?)<\/main>/i);
  const bodyHtml = articleMatch ? articleMatch[1] : html;

  const content = stripHtml(bodyHtml).slice(0, MAX_CONTENT_CHARS);
  return { title, publishedAt, content };
}

// -- Custom Source Fetching --------------------------------------------------

// Fetches the user's custom sources (RSS feeds and plain blog pages) locally.
// No API keys required — these are plain HTTP fetches. Articles are deduped
// against the local state file so each post appears in a digest only once.
async function fetchCustomSources(sources, errors) {
  const results = [];
  if (!sources || sources.length === 0) return results;

  const state = await loadCustomState();
  const cutoff = new Date(Date.now() - CUSTOM_LOOKBACK_HOURS * 60 * 60 * 1000);

  for (const source of sources) {
    console.error(`  Custom source: ${source.name} (${source.type})...`);
    try {
      const res = await fetch(source.url, {
        headers: { 'User-Agent': 'FollowBuilders/1.0 (personal digest)' }
      });
      if (!res.ok) {
        errors.push(`Custom: Failed to fetch ${source.name}: HTTP ${res.status}`);
        continue;
      }
      const body = await res.text();

      // Candidates: newest-first entries from the feed or index page.
      // Feeds and index pages both list newest first; we only scan the first
      // few entries to avoid digesting a source's entire backlog on first run.
      const candidates = source.type === 'rss'
        ? parseFeed(body)
        : parseBlogIndex(body, source.url);

      const newArticles = [];
      for (const article of candidates.slice(0, MAX_ITEMS_PER_SOURCE)) {
        if (state.seenArticles[article.url]) continue;
        if (article.publishedAt && new Date(article.publishedAt) < cutoff) continue;
        newArticles.push(article);
      }

      if (newArticles.length === 0) {
        console.error(`    No new articles found`);
        continue;
      }

      for (const article of newArticles) {
        let { title, publishedAt, content } = article;

        // Blog index entries have no content — fetch the article page
        if (source.type === 'blog') {
          try {
            const articleRes = await fetch(article.url, {
              headers: { 'User-Agent': 'FollowBuilders/1.0 (personal digest)' }
            });
            if (!articleRes.ok) {
              errors.push(`Custom: Failed to fetch article ${article.url}: HTTP ${articleRes.status}`);
              continue;
            }
            const extracted = extractArticleContent(await articleRes.text());
            title = extracted.title || title;
            publishedAt = extracted.publishedAt || publishedAt;
            content = extracted.content;
            await new Promise(r => setTimeout(r, 500));
          } catch (err) {
            errors.push(`Custom: Error fetching article ${article.url}: ${err.message}`);
            continue;
          }
        }

        if (!content) {
          errors.push(`Custom: No content extracted from ${article.url}`);
          state.seenArticles[article.url] = Date.now();
          continue;
        }

        results.push({
          source: 'custom',
          name: source.name,
          title: title || 'Untitled',
          url: article.url,
          publishedAt,
          content
        });

        // Mark as seen
        state.seenArticles[article.url] = Date.now();
      }
      console.error(`    Found ${newArticles.length} new article(s)`);
    } catch (err) {
      errors.push(`Custom: Error processing ${source.name}: ${err.message}`);
    }
  }

  await saveCustomState(state);
  return results;
}

// -- Main --------------------------------------------------------------------

async function main() {
  const errors = [];

  // 1. Read user config
  let config = {
    language: 'en',
    frequency: 'daily',
    delivery: { method: 'stdout' }
  };
  if (existsSync(CONFIG_PATH)) {
    try {
      config = JSON.parse(await readFile(CONFIG_PATH, 'utf-8'));
    } catch (err) {
      errors.push(`Could not read config: ${err.message}`);
    }
  }

  // 2. Fetch all three feeds
  const [feedX, feedPodcasts, feedBlogs] = await Promise.all([
    fetchJSON(FEED_X_URL),
    fetchJSON(FEED_PODCASTS_URL),
    fetchJSON(FEED_BLOGS_URL)
  ]);

  if (!feedX) errors.push('Could not fetch tweet feed');
  if (!feedPodcasts) errors.push('Could not fetch podcast feed');
  if (!feedBlogs) errors.push('Could not fetch blog feed');

  // 3. Fetch the user's custom sources locally (RSS feeds + blogs)
  const customPosts = await fetchCustomSources(config.customSources, errors);

  // 4. Load prompts with priority: user custom > remote (GitHub) > local default
  //
  // If the user has a custom prompt at ~/.follow-builders/prompts/<file>,
  // use that (they personalized it — don't overwrite with remote updates).
  // Otherwise, fetch the latest from GitHub so they get central improvements.
  // If GitHub is unreachable, fall back to the local copy shipped with the skill.
  const prompts = {};
  const scriptDir = decodeURIComponent(new URL('.', import.meta.url).pathname);
  const localPromptsDir = join(scriptDir, '..', 'prompts');
  const userPromptsDir = join(USER_DIR, 'prompts');

  for (const filename of PROMPT_FILES) {
    const key = filename.replace('.md', '').replace(/-/g, '_');
    const userPath = join(userPromptsDir, filename);
    const localPath = join(localPromptsDir, filename);

    // Priority 1: user's custom prompt (they personalized it)
    if (existsSync(userPath)) {
      prompts[key] = await readFile(userPath, 'utf-8');
      continue;
    }

    // Priority 2: latest from GitHub (central updates)
    const remote = await fetchText(`${PROMPTS_BASE}/${filename}`);
    if (remote) {
      prompts[key] = remote;
      continue;
    }

    // Priority 3: local copy shipped with the skill
    if (existsSync(localPath)) {
      prompts[key] = await readFile(localPath, 'utf-8');
    } else {
      errors.push(`Could not load prompt: ${filename}`);
    }
  }

  // 5. Build the output — everything the LLM needs in one blob
  const output = {
    status: 'ok',
    generatedAt: new Date().toISOString(),

    // User preferences
    config: {
      language: config.language || 'en',
      frequency: config.frequency || 'daily',
      delivery: config.delivery || { method: 'stdout' }
    },

    // Content to remix
    podcasts: feedPodcasts?.podcasts || [],
    x: feedX?.x || [],
    blogs: feedBlogs?.blogs || [],
    custom: customPosts,

    // Stats for the LLM to reference
    stats: {
      podcastEpisodes: feedPodcasts?.podcasts?.length || 0,
      xBuilders: feedX?.x?.length || 0,
      totalTweets: (feedX?.x || []).reduce((sum, a) => sum + a.tweets.length, 0),
      blogPosts: feedBlogs?.blogs?.length || 0,
      customPosts: customPosts.length,
      feedGeneratedAt: feedX?.generatedAt || feedPodcasts?.generatedAt || feedBlogs?.generatedAt || null
    },

    // Prompts — the LLM reads these and follows the instructions
    prompts,

    // Non-fatal errors
    errors: errors.length > 0 ? errors : undefined
  };

  console.log(JSON.stringify(output, null, 2));
}

main().catch(err => {
  console.error(JSON.stringify({
    status: 'error',
    message: err.message
  }));
  process.exit(1);
});
