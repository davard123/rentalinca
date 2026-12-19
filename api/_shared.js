const crypto = require('crypto');
const { upsertCrmRecord, updateCrmStatus } = require('./db');

// 唯一数据源: data/rent-ranges.json -> js/rent-data.js（生成物）
// data/ 不部署到 Vercel（见 .vercelignore），所以这里读生成物。
// 改租金请改 data/rent-ranges.json 再跑 npm run sync:facts。
const RENT_DATA = require('../js/rent-data.js');

const RENTAL_DATA = RENT_DATA.cities;
const PROPERTY_TYPE_LABELS = RENT_DATA.propertyTypeLabels;
const TYPICAL_SQFT = RENT_DATA.typicalSqft;

function sendJson(res, statusCode, payload) {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

const RATE_BUCKETS = new Map();
function enforceRateLimit(req, key = 'public', limit = 12, windowMs = 10 * 60 * 1000) {
  const now = Date.now();
  const ip = String(req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
  const bucketKey = `${key}:${ip}`;
  const item = RATE_BUCKETS.get(bucketKey);
  if (!item || now - item.start > windowMs) {
    RATE_BUCKETS.set(bucketKey, { start: now, count: 1 });
    return;
  }
  item.count += 1;
  if (item.count > limit) {
    const error = new Error('Too many requests. Please try again later.');
    error.statusCode = 429;
    throw error;
  }
}

async function verifyTurnstile(token, req) {
  const secret = String(process.env.TURNSTILE_SECRET_KEY || '').trim();
  if (!secret) return;
  if (!token) {
    const error = new Error('Turnstile verification is required');
    error.statusCode = 400;
    throw error;
  }
  const body = new URLSearchParams({ secret, response: String(token), remoteip: String(req.headers['x-forwarded-for'] || '') });
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', { method: 'POST', body });
  const result = await response.json().catch(() => ({}));
  if (!result.success) {
    const error = new Error('Bot verification failed');
    error.statusCode = 403;
    throw error;
  }
}

/**
 * Constant-time string comparison for secrets.
 * A plain `!==` leaks the token byte-by-byte through response timing, and the
 * admin endpoint has no rate limiting in front of it.
 */
function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  // timingSafeEqual throws on length mismatch, so hash first to equalise length.
  const hashA = crypto.createHash('sha256').update(bufA).digest();
  const hashB = crypto.createHash('sha256').update(bufB).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

function getClientMeta(req) {
  return {
    ip: req.headers['x-forwarded-for'] || req.socket.remoteAddress || '',
    userAgent: req.headers['user-agent'] || ''
  };
}

function sanitizeString(value, maxLength = 2000) {
  if (value === undefined || value === null) return '';
  return String(value).trim().slice(0, maxLength);
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function roundToNearest50(value) {
  return Math.round(value / 50) * 50;
}

function createEstimate(input, req) {
  const cityKey = sanitizeString(input.city, 80);
  const propertyType = sanitizeString(input.propertyType, 20);
  const areaSqft = Number(input.areaSqft);
  const city = RENTAL_DATA[cityKey];

  if (!city || !city[propertyType] || !Number.isFinite(areaSqft) || areaSqft < 300 || areaSqft > 10000) {
    const error = new Error('Invalid rental estimate input');
    error.statusCode = 400;
    throw error;
  }

  const baseRange = city[propertyType];
  const areaFactor = clamp(Math.sqrt(areaSqft / TYPICAL_SQFT[propertyType]), 0.8, 1.25);
  const minRent = roundToNearest50(baseRange[0] * areaFactor);
  const maxRent = roundToNearest50(baseRange[1] * areaFactor);

  return {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    ...getClientMeta(req),
    cityKey,
    cityName: city.name,
    propertyType,
    propertyTypeLabel: PROPERTY_TYPE_LABELS[propertyType],
    areaSqft,
    minRent,
    maxRent,
    displayRange: `$${minRent.toLocaleString()} - $${maxRent.toLocaleString()}/mo`
  };
}

function sanitizeInquiry(input, req) {
  // The endpoint is public and unauthenticated (it backs the contact form), and
  // it previously accepted a bare {} — creating a stored record, a Telegram ping
  // and an auto-reply attempt for an empty payload. Require enough to be a real
  // enquiry before anything is persisted.
  const name = sanitizeString(input.name, 120);
  const phone = sanitizeString(input.phone, 80);
  const email = sanitizeString(input.email, 160);

  const reject = (message) => {
    const error = new Error(message);
    error.statusCode = 400;
    throw error;
  };

  if (!name) reject('Name is required');
  if (!phone && !email) reject('A phone number or an email address is required');
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) reject('Email address looks invalid');
  if (phone && (phone.replace(/\D/g, '').length < 7)) reject('Phone number looks invalid');

  return {
    id: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
    ...getClientMeta(req),
    source: sanitizeString(input.source, 80),
    name,
    phone,
    email,
    serviceNeeded: sanitizeString(input.serviceNeeded, 200),
    city: sanitizeString(input.city, 160),
    notes: sanitizeString(input.notes, 2000),
    propertyType: sanitizeString(input.propertyType, 120),
    areaSqft: sanitizeString(input.areaSqft, 40),
    estimatedRent: sanitizeString(input.estimatedRent, 120),
    estimateId: sanitizeString(input.estimateId, 120),
    appointmentSlot: sanitizeString(input.appointmentSlot, 120),
    status: sanitizeString(input.status, 40) || 'new',
    page: sanitizeString(input.page, 300)
  };
}

function getGithubRepoConfig() {
  const repo = process.env.GITHUB_DATA_REPO;
  const token = process.env.GITHUB_TOKEN;

  if (!repo || !token) {
    const error = new Error('Missing GitHub storage configuration');
    error.statusCode = 500;
    throw error;
  }

  return { repo, token };
}

function getRecordKind(filePath) {
  return filePath.includes('rental-estimates') ? 'rental-estimate' : 'inquiry';
}

async function createGithubRecord(recordKind, record) {
  const { repo, token } = getGithubRepoConfig();
  const titleName = record.name || record.cityName || record.city || 'New record';
  const title = `[rentalinca:${recordKind}] ${record.suspectedSpam ? '疑似推销 · ' : ''}${titleName}`;
  const body = [
    'Private backend record generated by rentalinca.com.',
    '',
    '```json',
    JSON.stringify(record, null, 2),
    '```'
  ].join('\n');

  const response = await fetch(`https://api.github.com/repos/${repo}/issues`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json',
      'User-Agent': 'rentalinca-api'
    },
    body: JSON.stringify({ title, body })
  });

  if (!response.ok) {
    const error = new Error(`GitHub issue write failed: ${response.status}`);
    error.statusCode = 502;
    throw error;
  }
}

function parseRecordFromIssue(issue) {
  const match = String(issue.body || '').match(/```json\s*([\s\S]*?)\s*```/);
  if (!match) return null;
  try {
    return JSON.parse(match[1]);
  } catch {
    return null;
  }
}

async function readGithubJson(filePath) {
  const { repo, token } = getGithubRepoConfig();
  const recordKind = getRecordKind(filePath);
  const url = new URL(`https://api.github.com/repos/${repo}/issues`);
  url.searchParams.set('state', 'all');
  url.searchParams.set('per_page', '100');

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'rentalinca-api'
    }
  });

  if (!response.ok) {
    const error = new Error(`GitHub issue read failed: ${response.status}`);
    error.statusCode = 502;
    throw error;
  }

  const issues = await response.json();
  const data = issues
    .filter(issue => String(issue.title || '').startsWith(`[rentalinca:${recordKind}]`))
    .map(issue => {
      const record = parseRecordFromIssue(issue);
      if (!record) return null;
      record.issueNumber = issue.number;
      record.status = record.status || 'new';
      return record;
    })
    .filter(Boolean);
  return { data, sha: null };
}

async function updateGithubRecordStatus(recordId, status) {
  const { repo, token } = getGithubRepoConfig();
  const response = await fetch(`https://api.github.com/repos/${repo}/issues?state=all&per_page=100`, {
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'User-Agent': 'rentalinca-api' }
  });
  if (!response.ok) throw Object.assign(new Error('GitHub issue read failed'), { statusCode: 502 });
  const issues = await response.json();
  const issue = issues.find(item => {
    const record = parseRecordFromIssue(item);
    return record && record.id === recordId;
  });
  if (!issue) throw Object.assign(new Error('Record not found'), { statusCode: 404 });
  const patch = await fetch(`https://api.github.com/repos/${repo}/issues/${issue.number}`, {
    method: 'PATCH',
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/vnd.github+json', 'Content-Type': 'application/json', 'User-Agent': 'rentalinca-api' },
    body: JSON.stringify({ labels: ['rentalinca', status] })
  });
  if (!patch.ok) throw Object.assign(new Error('GitHub issue update failed'), { statusCode: 502 });
  return { id: recordId, status };
}

async function prependGithubRecord(filePath, record, message) {
  await createGithubRecord(getRecordKind(filePath), record, message);
  try { await upsertCrmRecord(getRecordKind(filePath), record); } catch (error) { console.error('CRM database write failed:', error.message); }
}

function formatTelegramRecord(recordKind, record) {
  let text = formatTelegramBody(recordKind, record);
  // 疑似推销：照常通知，只在最前面标出来，并说明没发自动回复。真客户的消息不变。
  if (record.suspectedSpam) {
    const why = (record.spamReasons || []).join('；');
    text = `🚫 疑似推销（${why}）\n已存档，没发自动回复邮件。如果其实是真客户，请直接联系。\n\n${text}`;
  }
  return record._unsaved ? `⚠️ 未存入 GitHub 记录库，请手动保存这条\n${text}` : text;
}

function formatTelegramBody(recordKind, record) {
  if (recordKind === 'rental-estimate') {
    return [
      '🏠 New Rental Estimate',
      `City: ${record.cityName || record.cityKey || ''}`,
      `Type: ${record.propertyTypeLabel || record.propertyType || ''}`,
      `Area: ${record.areaSqft || ''} sqft`,
      `Range: ${record.displayRange || ''}`,
      `Time: ${record.createdAt || ''}`
    ].join('\n');
  }

  return [
    '📋 New Inquiry',
    `Name: ${record.name || ''}`,
    `Phone: ${record.phone || ''}`,
    `Email: ${record.email || ''}`,
    `Service: ${record.serviceNeeded || record.source || ''}`,
    `City: ${record.city || ''}`,
    `Type/Area: ${[record.propertyType, record.areaSqft ? `${record.areaSqft} sqft` : ''].filter(Boolean).join(' / ')}`,
    `Estimate: ${record.estimatedRent || ''}`,
    `Preferred time: ${record.appointmentSlot || ''}`,
    `Notes: ${record.notes || ''}`,
    `Time: ${record.createdAt || ''}`
  ].join('\n');
}

async function sendResendAutoReply(inquiry) {
  const apiKey = String(process.env.RESEND_API_KEY || '').trim();
  if (!apiKey || !inquiry.email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(inquiry.email)) return;

  const from = String(process.env.RESEND_FROM || 'onboarding@resend.dev').trim();
  const name = inquiry.name || '您'
  const service = inquiry.serviceNeeded || '物业管理咨询'
  const city = inquiry.city ? ` · ${inquiry.city}` : ''

  const html = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8"/>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8"/>
</head>
<body style="margin:0;padding:0;background:#f5f5f0;font-family:'Helvetica Neue',Arial,sans-serif;">
<table width="100%" cellpadding="0" cellspacing="0" style="background:#f5f5f0;padding:32px 0;">
  <tr><td align="center">
    <table width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#fff;border-radius:4px;overflow:hidden;box-shadow:0 2px 8px rgba(0,0,0,.06);">
      <tr>
        <td style="background:#1c2b1a;padding:28px 40px;text-align:center;">
          <p style="margin:0;color:#a8c49a;font-size:13px;letter-spacing:.3em;text-transform:uppercase;font-weight:500;">RentalInCA</p>
          <p style="margin:4px 0 0;color:#888;font-size:11px;letter-spacing:.15em;">南加州华人物业管理 · David Dai</p>
        </td>
      </tr>
      <tr>
        <td style="padding:40px;">
          <p style="margin:0 0 4px;color:#999;font-size:12px;letter-spacing:.2em;text-transform:uppercase;">咨询确认</p>
          <h1 style="margin:0 0 24px;font-size:22px;font-weight:400;color:#1c2b1a;">已收到您的物业咨询</h1>
          <p style="margin:0 0 16px;color:#444;font-size:15px;line-height:1.8;">${name} 您好，</p>
          <p style="margin:0 0 20px;color:#666;font-size:14px;line-height:1.8;">
            我已收到您关于 <strong>${service}${city}</strong> 的咨询，会尽快与您联系。
          </p>
          <table cellpadding="0" cellspacing="0" style="width:100%;background:#f8faf7;border:1px solid #e0e8de;border-radius:3px;margin-bottom:24px;">
            <tr><td style="padding:12px 20px;border-bottom:1px solid #e0e8de;">
              <span style="color:#999;font-size:12px;letter-spacing:.1em;text-transform:uppercase;margin-right:12px;">服务类型</span>
              <span style="color:#333;font-size:14px;">${service}</span>
            </td></tr>
            ${inquiry.city ? `<tr><td style="padding:12px 20px;border-bottom:1px solid #e0e8de;">
              <span style="color:#999;font-size:12px;letter-spacing:.1em;text-transform:uppercase;margin-right:12px;">城市</span>
              <span style="color:#333;font-size:14px;">${inquiry.city}</span>
            </td></tr>` : ''}
            <tr><td style="padding:12px 20px;">
              <span style="color:#999;font-size:12px;letter-spacing:.1em;text-transform:uppercase;margin-right:12px;">联系电话</span>
              <span style="color:#333;font-size:14px;">${inquiry.phone || '未填写'}</span>
            </td></tr>
          </table>
          <p style="margin:0 0 16px;color:#666;font-size:14px;line-height:1.8;">
            如需更快响应，欢迎直接微信联系 David，DRE# 02202763。
          </p>
          <p style="margin:24px 0 0;text-align:center;">
            <a href="https://rentalinca.com/contact.html" style="display:inline-block;background:#1c2b1a;color:#fff;text-decoration:none;font-size:12px;letter-spacing:.2em;padding:12px 32px;text-transform:uppercase;">访问 RentalInCA</a>
          </p>
        </td>
      </tr>
      <tr>
        <td style="background:#f8faf7;padding:20px 40px;text-align:center;border-top:1px solid #e0e8de;">
          <p style="margin:0;color:#999;font-size:11px;line-height:1.6;">
            此邮件由 <a href="https://rentalinca.com" style="color:#a8c49a;text-decoration:none;">rentalinca.com</a> 自动发送。
            David Dai · DRE# 02202763 · Universal Elite Realty
          </p>
        </td>
      </tr>
    </table>
  </td></tr>
</table>
</body>
</html>`

  // 发不出去时不能悄悄失败：记日志，并在 Telegram 上提醒（只带状态码和 Resend 给的原因，不带客户信息）
  let failure = '';
  try {
    const mailRes = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json; charset=utf-8',
      },
      body: JSON.stringify({
        from,
        to: inquiry.email,
        subject: `已收到您的物业管理咨询 | RentalInCA`,
        html,
      }),
    });
    if (!mailRes.ok) {
      const detail = (await mailRes.text().catch(() => '')).slice(0, 300);
      failure = `HTTP ${mailRes.status} ${detail}`;
    }
  } catch (error) {
    failure = `请求出错：${error.message}`;
  }
  if (!failure) return;
  console.error('Auto-reply email failed:', failure);
  const botToken = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!botToken || !chatId) return;
  await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      chat_id: chatId,
      text: `⚠️ RentalInCA 给客户的自动回复邮件没发出去（咨询本身已收到）
原因：${failure}`,
    }),
  }).catch(() => {});
}

async function sendTelegramNotification(recordKind, record) {
  const botToken = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chatId = String(process.env.TELEGRAM_CHAT_ID || '').trim();
  if (!botToken || !chatId) {
    console.error('Telegram notification skipped: TELEGRAM_BOT_TOKEN / TELEGRAM_CHAT_ID not configured');
    return false;
  }

  try {
    const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: formatTelegramRecord(recordKind, record),
        disable_web_page_preview: true
      })
    });
    if (!response.ok) {
      console.error(`Telegram notification failed: ${response.status}`);
      return false;
    }
    return true;
  } catch (error) {
    console.error('Telegram notification failed:', error.message);
    return false;
  }
}

// 先存 GitHub 再发 Telegram；存失败也照发 Telegram，两边都失败才算提交失败，避免客户咨询静默丢失。
async function storeAndNotify(path, recordKind, record, commitMessage) {
  let stored = true;
  try {
    await prependGithubRecord(path, record, commitMessage);
  } catch (error) {
    stored = false;
    console.error(`GitHub record write failed for ${recordKind} ${record.id}:`, error.message);
  }
  const notified = await sendTelegramNotification(recordKind, stored ? record : { ...record, _unsaved: true });
  if (!stored && !notified) {
    const error = new Error('Unable to save your request right now. Please try again or contact us directly.');
    error.statusCode = 502;
    throw error;
  }
}

async function sendCrmRecord(recordKind, record) {
  try { await upsertCrmRecord(recordKind, record); } catch (error) { console.error('CRM database write failed:', error.message); }
  const endpoint = String(process.env.CRM_WEBHOOK_URL || '').trim();
  if (!endpoint) return;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${String(process.env.CRM_WEBHOOK_TOKEN || '').trim()}` },
    body: JSON.stringify({ kind: recordKind, record })
  });
  if (!response.ok) console.error(`CRM webhook failed: ${response.status}`);
}

module.exports = {
  createEstimate,
  prependGithubRecord,
  readGithubJson,
  sendTelegramNotification,
  storeAndNotify,
  sendResendAutoReply,
  sanitizeInquiry,
  sendJson,
  safeEqual,
  enforceRateLimit,
  verifyTurnstile,
  updateGithubRecordStatus
  ,sendCrmRecord
  ,updateCrmStatus
};
