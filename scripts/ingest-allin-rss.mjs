// ingest-allin-rss.mjs — 直接摄入 All-In 中文精读 RSS feed（已有完整中文内容，无需 Whisper/翻译）
// 用法: node scripts/ingest-allin-rss.mjs [--dry]
// 产出: src/data/episodes/all-in-zh/<slug>.json + _index.json
//
// feed: https://allin.qiaomu.ai/feed.xml
// 格式: content:encoded 为结构化 HTML（h2/p/blockquote），解析为 ArticleBlock[]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const SHOW_SLUG = 'all-in-zh';
const FEED_URL = 'https://allin.qiaomu.ai/feed.xml';
const OUT_DIR = path.join(ROOT, 'src', 'data', 'episodes', SHOW_SLUG);
const DRY = process.argv.includes('--dry');

// ===== HTML → ArticleBlock[] =====
function stripTags(html) {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function htmlToBlocks(html) {
  const blocks = [];
  // 成对块级标签必须要求闭合标签（否则非贪婪 [\s\S]*? 会匹配空串）；img 单独作为可能自闭合的分支。
  const re = /<(h2|h3|p|blockquote|li)\b[^>]*>([\s\S]*?)<\/\1\s*>|<img\b([^>]*?)\/?>/gi;
  let m;
  while ((m = re.exec(html)) !== null) {
    // img 分支：m[1] 为 undefined，属性在 m[3]
    if (m[1] === undefined) {
      const attrs = m[3] || '';
      const src = (attrs.match(/src="([^"]+)"/) || [])[1] || '';
      const alt = (attrs.match(/alt="([^"]+)"/) || [])[1] || '';
      if (src) blocks.push({ type: 'img', text: '', src, alt });
      continue;
    }
    const tag = m[1].toLowerCase();
    const inner = m[2] || '';
    const text = stripTags(inner);
    if (!text) continue;
    if (tag === 'h2') blocks.push({ type: 'h2', text });
    else if (tag === 'h3') blocks.push({ type: 'h3', text });
    else if (tag === 'blockquote') {
      // attribution in trailing（人名）
      const attrM = text.match(/（([^）]+)）\s*$/);
      if (attrM) {
        blocks.push({ type: 'quote', text: text.replace(/（[^）]+）\s*$/, '').trim(), attr: attrM[1] });
      } else {
        blocks.push({ type: 'quote', text });
      }
    } else if (tag === 'li') blocks.push({ type: 'li', text });
    else blocks.push({ type: 'p', text });
  }
  return blocks;
}

// ===== RSS parsing (minimal, no deps) =====
function parseFeed(xml) {
  const items = [];
  const raw = xml.split(/<item[\s>]/).slice(1);
  for (const chunk of raw) {
    const body = chunk.split('</item>')[0];
    const get = (tag) => {
      const m = body.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`));
      return m ? m[1].trim() : '';
    };
    const getCdata = (tag) => {
      const raw = get(tag);
      const m = raw.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
      return m ? m[1] : raw;
    };
    const title = getCdata('title');
    const guid = get('guid') || get('link');
    const link = get('link');
    const pubDate = get('pubDate');
    const enclosureUrl = (body.match(/<enclosure[^>]*url="([^"]+)"/) || [])[1] || '';
    const content = getCdata('content:encoded');
    const description = getCdata('description');
    items.push({ title, guid, link, pubDate, enclosureUrl, content, description });
  }
  return items;
}

// ===== slug =====
function slugify(title, date, id) {
  const s = title
    .replace(/^第\s*\d+\s*期\s*[·•]\s*/, '') // strip "第 N 期 · "
    .replace(/[^\w\u4e00-\u9fff]+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
    .slice(0, 50);
  const hash = id.slice(-6);
  return `${date}-${s}-${hash}`;
}

function dateFromPubDate(pubDate) {
  if (!pubDate) return new Date().toISOString().slice(0, 10);
  const d = new Date(pubDate);
  return isNaN(d) ? new Date().toISOString().slice(0, 10) : d.toISOString().slice(0, 10);
}

function shortId(guid) {
  // extract e299 or last path segment
  const m = guid.match(/\/(e\d+)/i);
  if (m) return m[1];
  return guid.split('/').filter(Boolean).pop() || 'x';
}

// ===== main =====
async function main() {
  console.log(`Fetching ${FEED_URL} ...`);
  const res = await fetch(FEED_URL, { headers: { 'User-Agent': 'Mozilla/5.0 podcast-reader' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching feed`);
  const xml = await res.text();
  const items = parseFeed(xml);
  console.log(`Parsed ${items.length} items from feed`);

  if (!fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

  const index = [];
  let created = 0, skipped = 0;

  for (const item of items) {
    const date = dateFromPubDate(item.pubDate);
    const id = shortId(item.guid || item.link);
    const slug = slugify(item.title, date, id);
    const outFile = path.join(OUT_DIR, `${slug}.json`);

    if (fs.existsSync(outFile)) {
      skipped++;
      // still add to index
      const existing = JSON.parse(fs.readFileSync(outFile, 'utf8'));
      index.push(existing);
      continue;
    }

    const blocks = htmlToBlocks(item.content || '');
    if (!blocks.length) {
      console.log(`  ⚠ ${item.title} — content:encoded 为空，跳过`);
      skipped++;
      continue;
    }

    // summary: first 2-3 paragraphs, truncated to ~300 chars
    const paras = blocks.filter(b => b.type === 'p').slice(0, 3).map(b => b.text).join('');
    const summary_zh = paras.length > 300 ? paras.slice(0, 297) + '…' : paras;

    // word_count (Chinese chars)
    const allText = blocks.map(b => b.text).join('');
    const word_count = allText.length;
    const read_minutes = Math.max(1, Math.round(word_count / 400));

    const ep = {
      show: SHOW_SLUG,
      kind: 'article',
      id,
      guid: item.guid || item.link,
      slug,
      date,
      title_en: '',
      title_zh: item.title,
      description: item.description || '',
      episode_url: item.link,
      audio_url: item.enclosureUrl || '',
      subtitle_zh: '',
      summary_zh,
      word_count,
      read_minutes,
      blocks,
    };

    if (!DRY) fs.writeFileSync(outFile, JSON.stringify(ep, null, 2), 'utf8');
    index.push(ep);
    created++;
    console.log(`  ✓ ${slug} (${blocks.length} blocks, ${word_count} chars, ${read_minutes}min)`);
  }

  // sort index by date desc
  index.sort((a, b) => b.date.localeCompare(a.date));

  if (!DRY) {
    fs.writeFileSync(path.join(OUT_DIR, '_index.json'), JSON.stringify({ episodes: index }, null, 2), 'utf8');
    console.log(`\nDone: ${created} created, ${skipped} skipped (existing/empty). Index: ${index.length} episodes.`);
  } else {
    console.log(`\n[DRY] Would create ${created}, skip ${skipped}.`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
