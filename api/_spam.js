// 推销/垃圾咨询识别（保守版）。
// 原则：误判真客户比漏掉推销更糟。拿不准就不标记。
// 被标记的咨询照样存档、照样发 Telegram（前面加「疑似推销」），只是不发自动回复邮件。

// 提交太快：从页面加载到点提交不到这个毫秒数，才算可疑。没传这个值就不判。
const MIN_FILL_MS = 3000;

// 推销话术。只收真客户几乎不会写的说法。
// 「SEO」区分大小写，避免把韩国名字 Seo 当成推销；只查留言，不查姓名。
// 单独一个「推广」不算（房东可能写「帮我推广房子」），只收「推广服务」「帮您推广」这类卖服务的说法。
const PITCH_PATTERNS = [
  [/\bSEO\b/, 'SEO'],
  [/\bback-?links?\b/i, 'backlinks'],
  [/\blink[\s-]?building\b/i, 'link building'],
  [/\bguest[\s-]?post/i, 'guest post'],
  // 不收单独的 ranking：租客常问 school ranking（学区排名）。
  [/\b(?:google|search|seo|keyword|website) rankings?\b|\brank (?:higher|#?1|first|on (?:the first page|google))\b/i, 'ranking'],
  [/first page (?:of|on) google/i, 'Google 首页'],
  [/\bmarketing (?:services?|agency|company|solutions?)\b/i, 'marketing services'],
  [/\bdigital marketing\b/i, 'digital marketing'],
  [/\blead generation\b/i, 'lead generation'],
  [/\bweb(?:site)? (?:design|redesign|development) (?:services?|agency|company)\b/i, 'web design services'],
  [/\b(?:add|list|feature) your business\b/i, 'add your business'],
  [/\bincrease (?:your )?(?:website |site )?traffic\b/i, 'traffic pitch'],
  [/\bsponsored (?:post|article|content)\b/i, 'sponsored post'],
  [/\bunsubscribe\b/i, 'unsubscribe'],
  [/\breply\s+["“'‘](?:yes|stop|no)["”'’]/i, 'reply "yes"'],
  [/代运营/, '代运营'],
  [/网站推广|推广服务|推广合作|付费推广|[帮为]您推广|[帮为]你推广/, '推广服务'],
  [/引流|获客|精准客户|精准粉丝/, '引流获客'],
  [/关键词排名|网站排名|搜索排名|百度排名|谷歌排名|Google ?排名|外链/i, '排名/外链'],
  [/涨粉|刷单|刷粉/, '涨粉刷单'],
  [/广告投放|代投广告/, '广告投放'],
];

// 真客户常贴的网址（房源、地图、邮箱服务商、自家网站），出现这些不算可疑。
const SAFE_LINK_DOMAINS = [
  'zillow.com', 'redfin.com', 'realtor.com', 'trulia.com', 'apartments.com', 'hotpads.com',
  'craigslist.org', 'homes.com', 'loopnet.com', 'rent.com', 'zumper.com', 'compass.com',
  'google.com', 'goo.gl', 'apple.com', 'yelp.com',
  'gmail.com', 'yahoo.com', 'hotmail.com', 'outlook.com', 'icloud.com', 'qq.com', '163.com', '126.com',
  'rentalinca.com', 'loaninca.com',
];

const EMAIL_RE = /[^\s@<>()]+@[^\s@<>()]+\.[a-z]{2,}/gi;
const LINK_RE = /\bhttps?:\/\/[^\s<>"']+|\bwww\.[^\s<>"']+|\b[a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)*\.(?:com|net|org|io|co|biz|info|xyz|online|site|top|shop|store|agency|digital|ai|app|me|us|ca|uk|in|cn|ru)\b[^\s<>"']*/gi;
const CJK_RE = /[㐀-鿿]/;

function linkHost(link) {
  const withScheme = /^https?:\/\//i.test(link) ? link : `http://${link}`;
  try { return new URL(withScheme).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; }
}

function isSafeHost(host) {
  return SAFE_LINK_DOMAINS.some(domain => host === domain || host.endsWith(`.${domain}`));
}

/**
 * @param {object} input
 * @param {string} input.message  访客自己写的留言（不含系统自动拼进去的内容也行，含了也不影响）
 * @param {string} [input.honeypot] 隐藏字段的值，真人看不到，填了就是机器
 * @param {number|string} [input.elapsedMs] 从页面加载到提交的毫秒数（前端传，没传就不判）
 * @returns {{ flagged: boolean, reasons: string[] }}
 */
function assessSpam({ message = '', honeypot = '', elapsedMs } = {}) {
  const reasons = [];
  const text = String(message || '');

  if (String(honeypot || '').trim()) reasons.push('隐藏栏被填写');

  const elapsed = Number(elapsedMs);
  if (elapsedMs !== undefined && elapsedMs !== null && elapsedMs !== '' && Number.isFinite(elapsed) && elapsed >= 0 && elapsed < MIN_FILL_MS) {
    reasons.push(`提交过快（${Math.round(elapsed / 100) / 10} 秒）`);
  }

  for (const [pattern, label] of PITCH_PATTERNS) {
    if (pattern.test(text)) reasons.push(`推销词：${label}`);
  }

  // 留言里有陌生网址，并且整段没有一个中文字，才算可疑。中文留言里贴链接不算。
  const links = (text.replace(EMAIL_RE, ' ').match(LINK_RE) || [])
    .map(linkHost)
    .filter(host => host && !isSafeHost(host));
  if (links.length && !CJK_RE.test(text)) reasons.push(`英文留言带外部链接（${[...new Set(links)].slice(0, 3).join(', ')}）`);

  return { flagged: reasons.length > 0, reasons };
}

module.exports = { assessSpam, MIN_FILL_MS };
