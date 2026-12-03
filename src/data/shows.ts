// 节目注册表 —— 唯一数据源是 ./shows.json（Astro 与 scripts/scrape.mjs 共用）
import raw from './shows.json';

export interface Show {
  slug: string;
  title: string;
  title_zh: string;
  publisher: string;
  source: 'iheart' | 'rss' | 'official' | 'wechat';
  iheartId?: number;
  appleId?: number;
  omnyOrgId?: string;
  homeUrl: string;
  rssUrl?: string;
  feedUrl?: string;
  exclude_feed?: string; // 姊妹节目 feed：其标题命中的单集从本节目剔除（同网络交叉发布去重）
  description_zh: string;
  accent: string; // 主题色
  default_host?: string;
  content_style?: 'transcript' | 'article'; // 节目默认内容形态
  transcript_quality?: 'official' | 'whisper' | 'rss-or-whisper';
  category?: string; // 内容主题分类，取值见 ./categories.ts 的 id
  coverage_since?: string; // 保证收录起始日 YYYY-MM-DD：此后发布的集都必须进队列；未设则按滚动 lookback（见 enqueue.mjs COVERAGE_LOOKBACK_DAYS）
  // —— 微信公众号专属 ——
  avatar_url?: string; // 公众号头像（用于卡片代替播客封面）
  account_biz?: string; // 公众号 biz 编号（十进制字符串）
}

export const SHOWS: Show[] = raw as Show[];

export function getShow(slug: string): Show | undefined {
  return SHOWS.find((s) => s.slug === slug);
}

// —— 信息架构：公众号与播客两个视图 ——
// 公众号内容有自己的入口（/wechat/），不混入播客侧列表（首页最新更新 / 节目页 / 全站时间线）。
// 判定只看 source 字段，未来新增公众号账号无需改任何页面代码。
export function isWechatShow(s: Show): boolean {
  return s.source === 'wechat';
}
export const WECHAT_SHOWS: Show[] = SHOWS.filter(isWechatShow);
export const PODCAST_SHOWS: Show[] = SHOWS.filter((s) => !isWechatShow(s));
