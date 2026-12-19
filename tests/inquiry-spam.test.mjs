// 联系表挡推销：全部离线，fetch 是假的，不会碰 GitHub / Telegram / Resend 真接口。
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { assessSpam } = require('../api/_spam.js');

function setEnv() {
  process.env.GITHUB_DATA_REPO = 'owner/fake-data';
  process.env.GITHUB_TOKEN = 'fake-token';
  process.env.TELEGRAM_BOT_TOKEN = 'fake-bot';
  process.env.TELEGRAM_CHAT_ID = '1';
  process.env.RESEND_API_KEY = 'fake-resend';
  delete process.env.TURNSTILE_SECRET_KEY;
  delete process.env.DATABASE_URL;
  delete process.env.CRM_WEBHOOK_URL;
}

function mockFetch() {
  const calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), body: init.body ? JSON.parse(init.body) : null });
    return { ok: true, status: 201, json: async () => ({ ok: true }), text: async () => '' };
  };
  return calls;
}

let ipCounter = 0;
async function post(body) {
  const handler = require('../api/inquiries.js');
  const res = {
    statusCode: 0, headers: {}, body: '',
    setHeader(k, v) { this.headers[k] = v; },
    end(chunk) { this.body = chunk; },
  };
  ipCounter += 1;
  const req = { method: 'POST', body, headers: { 'x-forwarded-for': `10.0.0.${ipCounter}`, 'user-agent': 'test' }, socket: {} };
  await handler(req, res);
  await new Promise(r => setTimeout(r, 20)); // 让不等待的 CRM / 自动回复跑完
  return { status: res.statusCode, json: JSON.parse(res.body) };
}

const base = { source: 'contact-form', page: '/contact.html', name: '测试客户', phone: '9490000000', email: 'client@example.invalid', serviceNeeded: '物业管理 Property Management', city: 'Irvine 尔湾' };

test('真客户中文咨询：201，Telegram 原样不加标记，自动回复照发', async () => {
  setEnv(); const calls = mockFetch();
  const r = await post({ ...base, notes: '尔湾三房 townhouse 想托管，明年一月出租，这个房源 https://www.zillow.com/homedetails/xyz 是我的', website: '', formElapsedMs: 95000 });
  assert.equal(r.status, 201); assert.equal(r.json.ok, true);
  const tg = calls.find(c => c.url.includes('api.telegram.org'));
  assert.ok(tg, 'Telegram 要发');
  assert.ok(tg.body.text.startsWith('📋 New Inquiry'));
  assert.ok(!tg.body.text.includes('疑似推销'));
  const issue = calls.find(c => c.url.includes('api.github.com'));
  assert.ok(!issue.body.title.includes('疑似推销'));
  assert.ok(calls.some(c => c.url.includes('api.resend.com')), '真客户要发自动回复');
});

test('英文 SEO 推销带链接：照样存档、照样 Telegram（前面标疑似推销），不发自动回复，访客仍看到成功', async () => {
  setEnv(); const calls = mockFetch();
  const r = await post({ ...base, name: 'Mark Lee', notes: 'Hi, I noticed your website is not on the first page of Google. Our SEO team can get you quality backlinks. See https://best-seo-agency.example.com/offer', website: '', formElapsedMs: 40000 });
  assert.equal(r.status, 201); assert.equal(r.json.ok, true);
  const tg = calls.find(c => c.url.includes('api.telegram.org'));
  assert.ok(tg.body.text.startsWith('🚫 疑似推销'));
  assert.match(tg.body.text, /SEO/); assert.match(tg.body.text, /backlinks/);
  const issue = calls.find(c => c.url.includes('api.github.com'));
  assert.ok(issue.body.title.includes('疑似推销'));
  assert.match(issue.body.body, /"suspectedSpam": true/);
  assert.ok(!calls.some(c => c.url.includes('api.resend.com')), '疑似推销不发自动回复');
});

test('隐藏栏被填：照样存档和通知（带标记），不发自动回复，访客仍看到成功', async () => {
  setEnv(); const calls = mockFetch();
  const r = await post({ ...base, notes: '', website: 'http://bot.example', formElapsedMs: 1200 });
  assert.equal(r.status, 201);
  const tg = calls.find(c => c.url.includes('api.telegram.org'));
  assert.ok(tg.body.text.startsWith('🚫 疑似推销'));
  assert.match(tg.body.text, /隐藏栏被填写/); assert.match(tg.body.text, /提交过快/);
  assert.ok(!calls.some(c => c.url.includes('api.resend.com')));
});

test('旧版页面没传隐藏栏和用时：不判，照常通过', async () => {
  setEnv(); const calls = mockFetch();
  const r = await post({ ...base, notes: '' });
  assert.equal(r.status, 201);
  assert.ok(calls.find(c => c.url.includes('api.telegram.org')).body.text.startsWith('📋 New Inquiry'));
});

test('规则本身：拿不准的不标记', () => {
  const clean = [
    '想了解一下 school ranking 好的区域，预算 3500',
    'Looking for a 3b2b near Irvine High, budget $3,800. Listing: https://www.redfin.com/CA/Irvine/abc',
    'My email is someone@gmail.com, please call after 6pm',
    '房子在 Arcadia，想请你们帮我推广一下出租，看这个 https://example-house-photos.com/album',
    'Seo-yeon here, need property management for my condo',
    '',
  ];
  for (const message of clean) assert.equal(assessSpam({ message }).flagged, false, message);

  const spam = [
    'We run Tourist, a catalogue for travelers, and we want to add your business to it. Reply "yes" to me or add it yourself here: touristgrove.com',
    'Check out https://cheap-links.example.net for guest post opportunities',
    '我们提供网站推广和代运营服务，帮您获客',
  ];
  for (const message of spam) assert.equal(assessSpam({ message }).flagged, true, message);
  assert.equal(assessSpam({ message: '', honeypot: 'x' }).flagged, true);
  assert.equal(assessSpam({ message: '', elapsedMs: 800 }).flagged, true);
  assert.equal(assessSpam({ message: '', elapsedMs: 4000 }).flagged, false);
});
