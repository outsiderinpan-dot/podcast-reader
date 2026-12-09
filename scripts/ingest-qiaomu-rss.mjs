// ingest-qiaomu-rss.mjs — 直接摄入 qiaomu.ai 系列的「中文精读」RSS feed（已有完整中文稿，无需 Whisper/翻译）
// 用法:
//   node scripts/ingest-qiaomu-rss.mjs                 # 摄入全部配置的 feed
//   node scripts/ingest-qiaomu-rss.mjs --slug=lex-zh   # 只摄入指定 show
//   node scripts/ingest-qiaomu-rss.mjs --dry           # 只打印，不落盘
// 产出: src/data/episodes/<slug>/<ep-slug>.json + _index.json
//
// feed 结构（all-in / lex 等一致）: content:encoded 为结构化中文 HTML（p/h2/blockquote/li），
// blockquote 结尾常带「（人名）」归属。解析为 ArticleBlock[]，写成 kind=article 的 episode。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

// ===== 可摄入的 qiaomu 系列 feed（新增源在此登记，并在 shows.json 加对应 show 条目）=====
const FEEDS = [
  { slug: 'all-in-zh', feedUrl: 'https://allin.qiaomu.ai/feed.xml' },
  { slug: 'lex-zh', feedUrl: 'https://lex.qiaomu.ai/feed.xml' },
];

const DRY = process.argv.includes('--dry');
const slugArg = (process.argv.find((a) => a.startsWith('--slug=')) || '').slice(7);
const TARGETS = slugArg ? FEEDS.filter((f) => f.slug === slugArg) : FEEDS;
if (slugArg && !TARGETS.length) {
  console.error(`未知 slug: ${slugArg}（可选: ${FEEDS.map((f) => f.slug).join(', ')}）`);
  process.exit(1);
}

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
      // 结尾「（人名）」抽为引用归属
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
      const r = get(tag);
      const m = r.match(/<!\[CDATA\[([\s\S]*?)\]\]>/);
      return m ? m[1] : r;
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

// ===== id / slug =====
// 不同源标题风格：all-in「第 299 期 · ...」+ guid .../ep/e299/；lex「#506 ...」+ guid .../ep/<guest>/。
function shortId(guid, title) {
  const hash = (title || '').match(/#(\d+)/);           // lex: #506
  if (hash) return hash[1];
  const ep = (guid || '').match(/\/(e\d+)/i);           // all-in: /e299/
  if (ep) return ep[1];
  return (guid || '').split('/').filter(Boolean).pop() || 'x';
}

function slugify(title, date, id) {
  const s = (title || '')
    .replace(/^第\s*\d+\s*期\s*[·•]\s*/, '') // strip all-in「第 N 期 · 」
    .replace(/^#\d+\s*/, '')                 // strip lex「#NNN 」
    .replace(/[^\w\u4e00-\u9fff]+/g, '-')
    .replace(/^-|-$/g, '')
    .toLowerCase()
    .slice(0, 50);
  const tail = String(id).slice(-6);
  return `${date}-${s}-${tail}`;
}

function dateFromPubDate(pubDate) {
  if (!pubDate) return new Date().toISOString().slice(0, 10);
  const d = new Date(pubDate);
  return isNaN(d) ? new Date().toISOString().slice(0, 10) : d.toISOString().slice(0, 10);
}

// ===== 单个 feed =====
async function ingestFeed({ slug, feedUrl }) {
  const OUT_DIR = path.join(ROOT, 'src', 'data', 'episodes', slug);
  console.log(`\n[${slug}] Fetching ${feedUrl} ...`);
  const res = await fetch(feedUrl, { headers: { 'User-Agent': 'Mozilla/5.0 podcast-reader' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching feed`);
  const xml = await res.text();
  const items = parseFeed(xml);
  console.log(`[${slug}] Parsed ${items.length} items`);

  if (!DRY && !fs.existsSync(OUT_DIR)) fs.mkdirSync(OUT_DIR, { recursive: true });

  const index = [];
  let created = 0, skipped = 0;

  for (const item of items) {
    const date = dateFromPubDate(item.pubDate);
    const id = shortId(item.guid || item.link, item.title);
    const slugEp = slugify(item.title, date, id);
    const outFile = path.join(OUT_DIR, `${slugEp}.json`);

    if (fs.existsSync(outFile)) {
      skipped++;
      index.push(JSON.parse(fs.readFileSync(outFile, 'utf8')));
      continue;
    }

    const blocks = htmlToBlocks(item.content || '');
    if (!blocks.length) {
      console.log(`  ⚠ ${item.title} — content:encoded 为空，跳过`);
      skipped++;
      continue;
    }

    const paras = blocks.filter((b) => b.type === 'p').slice(0, 3).map((b) => b.text).join('');
    const summary_zh = paras.length > 300 ? paras.slice(0, 297) + '…' : paras;
    const word_count = blocks.reduce((n, b) => n + (b.text || '').length, 0);
    const read_minutes = Math.max(1, Math.round(word_count / 400));

    const ep = {
      show: slug,
      kind: 'article',
      id,
      guid: item.guid || item.link,
      slug: slugEp,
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
    console.log(`  ✓ ${slugEp} (${blocks.length} blocks, ${word_count} chars, ${read_minutes}min)`);
  }

  index.sort((a, b) => b.date.localeCompare(a.date));
  if (!DRY) {
    fs.writeFileSync(path.join(OUT_DIR, '_index.json'), JSON.stringify({ episodes: index }, null, 2), 'utf8');
    console.log(`[${slug}] Done: ${created} created, ${skipped} skipped. Index: ${index.length} episodes.`);
  } else {
    console.log(`[${slug}] [DRY] would create ${created}, skip ${skipped}.`);
  }
}

async function main() {
  for (const feed of TARGETS) await ingestFeed(feed);
}

main().catch((e) => { console.error(e); process.exit(1); });
