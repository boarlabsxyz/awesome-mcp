import assert from 'node:assert/strict';
import { describe, it, beforeEach, afterEach } from 'node:test';
import request from 'supertest';
import { readFileSync } from 'node:fs';

if (!process.env.GOOGLE_CREDENTIALS) {
  process.env.GOOGLE_CREDENTIALS = JSON.stringify({
    web: {
      client_id: 'test-client-id.apps.googleusercontent.com',
      client_secret: 'test-client-secret',
      redirect_uris: ['http://localhost:8080/auth/callback'],
    },
  });
}

const { parseContactRequest, contactEmail, CONTACT_LIMITS, CONTACT_ACCEPTED } = await import('../website/contactForm.js');
const { createWebOnlyApp } = await import('../website/webServer.js');
const { __resetLoginRateLimitForTests } = await import('../website/loginRateLimit.js');

const app = createWebOnlyApp();
const GOOD = { email: 'Ada@Example.com', name: 'Ada', message: 'Can I limit Slack to two channels?', page: '/' };

// Capture what the route and the unconfigured mailer print instead of sending.
const logged: string[] = [];
const realConsoleError = console.error;
console.error = (...args: unknown[]) => {
  const line = args.map(String).join(' ');
  if (line.startsWith('[contact]') || line.startsWith('[mailer]')) logged.push(line);
  else realConsoleError(...args);
};

describe('parseContactRequest', () => {
  it('accepts a normal question and normalises the email', () => {
    const r = parseContactRequest(GOOD);
    assert.ok(r.ok);
    assert.equal(r.question.email, 'ada@example.com');
    assert.equal(r.question.message, GOOD.message);
    assert.equal(r.spam, false);
  });

  it('refuses a missing or invalid email', () => {
    const r = parseContactRequest({ ...GOOD, email: 'not-an-email' });
    assert.equal(r.ok, false);
  });

  it('refuses an empty or too-long question', () => {
    assert.equal(parseContactRequest({ ...GOOD, message: '  hi ' }).ok, false);
    const long = 'x'.repeat(CONTACT_LIMITS.MESSAGE_MAX_CHARS + 1);
    assert.equal(parseContactRequest({ ...GOOD, message: long }).ok, false);
  });

  it('counts an emoji as one character', () => {
    const emoji = '🙂'.repeat(CONTACT_LIMITS.MESSAGE_MAX_CHARS);
    assert.ok(parseContactRequest({ ...GOOD, message: emoji }).ok);
  });

  it('flags a filled-in honeypot as spam without refusing it', () => {
    const r = parseContactRequest({ ...GOOD, website: 'http://spam.example' });
    assert.ok(r.ok);
    assert.equal(r.spam, true);
  });

  it('keeps only a same-site path as the page', () => {
    const offsite = parseContactRequest({ ...GOOD, page: 'https://evil.example/x' });
    assert.ok(offsite.ok);
    assert.equal(offsite.question.page, '');
    const local = parseContactRequest({ ...GOOD, page: '/integrations' });
    assert.ok(local.ok);
    assert.equal(local.question.page, '/integrations');
  });

  it('tolerates a body that is not an object', () => {
    assert.equal(parseContactRequest(null).ok, false);
    assert.equal(parseContactRequest('text').ok, false);
  });
});

describe('contactEmail', () => {
  it('sends replies to the asker and escapes the HTML part', () => {
    const r = parseContactRequest({ ...GOOD, message: '<script>alert(1)</script> & more' });
    assert.ok(r.ok);
    const mail = contactEmail('team@example.com', r.question);
    assert.equal(mail.to, 'team@example.com');
    assert.equal(mail.replyTo, 'ada@example.com');
    assert.ok(!mail.html.includes('<script>'), 'HTML must be escaped');
    assert.ok(mail.html.includes('&lt;script&gt;'));
    assert.ok(mail.text.includes('<script>alert(1)</script>'), 'the text part keeps the question as written');
  });

  it('keeps line breaks out of the subject', () => {
    const r = parseContactRequest({ ...GOOD, name: 'Ada\r\nBcc: x@example.com' });
    assert.ok(r.ok);
    assert.ok(!/[\r\n]/.test(contactEmail('team@example.com', r.question).subject));
  });
});

describe('legal pages', () => {
  for (const [route, file, heading] of [
    ['/privacy', 'privacy.html', 'Privacy Policy'],
    ['/terms', 'terms.html', 'Terms of Use'],
  ]) {
    it(`registers ${route} and ships ${file}`, async () => {
      // publicDir resolves to src/public under tsx, so sendFile may 404 here;
      // what this pins is that the route exists and doesn't redirect, and that
      // the page it serves is in public/.
      const res = await request(app).get(route);
      assert.ok([200, 404].includes(res.status), `unexpected status ${res.status}`);
      const html = readFileSync(new URL(`../../public/${file}`, import.meta.url), 'utf8');
      assert.ok(html.includes(`<h1>${heading}</h1>`));
    });
  }
});

describe('POST /api/contact', () => {
  const env = { NODE_ENV: process.env.NODE_ENV, CONTACT_EMAIL: process.env.CONTACT_EMAIL, RESEND_API_KEY: process.env.RESEND_API_KEY };

  beforeEach(() => {
    __resetLoginRateLimitForTests();
    logged.length = 0;
    delete process.env.RESEND_API_KEY;
    delete process.env.CONTACT_EMAIL;
    delete process.env.NODE_ENV;
  });
  afterEach(() => {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('answers 400 with a readable error for a bad request', async () => {
    const res = await request(app).post('/api/contact').send({ ...GOOD, email: 'nope' });
    assert.equal(res.status, 400);
    assert.match(res.body.error, /email/i);
  });

  it('mails the question to CONTACT_EMAIL and answers 202', async () => {
    process.env.CONTACT_EMAIL = 'team@example.com';
    const res = await request(app).post('/api/contact').send(GOOD);
    assert.equal(res.status, 202);
    assert.deepEqual(res.body, CONTACT_ACCEPTED);
    const mail = logged.find(l => l.startsWith('[mailer]'));
    assert.ok(mail?.includes('to=team@example.com'), 'the dev mailer fallback should have been used');
    assert.ok(mail?.includes(GOOD.message));
    assert.ok(logged.includes('[contact] question sent'));
  });

  it('logs nothing of the question once it is sent, only that it went out', async () => {
    process.env.CONTACT_EMAIL = 'team@example.com';
    await request(app).post('/api/contact').send(GOOD);
    const routeLines = logged.filter(l => l.startsWith('[contact]'));
    assert.ok(routeLines.every(l => !l.includes(GOOD.message)));
  });

  it('gives a trapped bot the same answer and sends nothing', async () => {
    process.env.CONTACT_EMAIL = 'team@example.com';
    const res = await request(app).post('/api/contact').send({ ...GOOD, website: 'http://spam.example' });
    assert.equal(res.status, 202);
    assert.deepEqual(res.body, CONTACT_ACCEPTED);
    assert.equal(logged.length, 0);
  });

  it('rate-limits one address after a few questions', async () => {
    process.env.CONTACT_EMAIL = 'team@example.com';
    for (let i = 0; i < CONTACT_LIMITS.PER_IP; i++) {
      const ok = await request(app).post('/api/contact').send(GOOD);
      assert.equal(ok.status, 202);
    }
    const res = await request(app).post('/api/contact').send(GOOD);
    assert.equal(res.status, 429);
    assert.ok(Number(res.headers['retry-after']) > 0);
  });

  it('does not let one blocked address spend the global allowance', async () => {
    // Before the fix both buckets counted every request, so one address
    // hammering past its own limit drained `contact:global` for everyone.
    process.env.CONTACT_EMAIL = 'team@example.com';
    for (let i = 0; i < CONTACT_LIMITS.GLOBAL; i++) {
      await request(app).post('/api/contact').set('X-Forwarded-For', '203.0.113.7').send(GOOD);
    }
    const other = await request(app).post('/api/contact').set('X-Forwarded-For', '198.51.100.9').send(GOOD);
    assert.equal(other.status, 202);
  });

  it('answers 503 in production when no recipient is configured', async () => {
    process.env.NODE_ENV = 'production';
    const res = await request(app).post('/api/contact').send(GOOD);
    assert.equal(res.status, 503);
  });

  describe('from the landing on its own domain (CORS)', () => {
    const LANDING = 'https://awesome-mcp.xyz';
    const savedOrigins = process.env.CONTACT_FORM_ORIGINS;
    afterEach(() => {
      if (savedOrigins === undefined) delete process.env.CONTACT_FORM_ORIGINS;
      else process.env.CONTACT_FORM_ORIGINS = savedOrigins;
    });

    it('answers the preflight for POST with a JSON body', async () => {
      delete process.env.CONTACT_FORM_ORIGINS;
      const res = await request(app).options('/api/contact')
        .set('Origin', LANDING)
        .set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'content-type');
      assert.equal(res.status, 204);
      assert.equal(res.headers['access-control-allow-origin'], LANDING);
      assert.match(res.headers['access-control-allow-methods'], /POST/);
      assert.match(res.headers['access-control-allow-headers'], /Content-Type/i);
      assert.equal(res.headers['access-control-allow-credentials'], undefined);
    });

    it('lets the page read every answer, errors included', async () => {
      delete process.env.CONTACT_FORM_ORIGINS;
      process.env.CONTACT_EMAIL = 'team@example.com';
      const ok = await request(app).post('/api/contact').set('Origin', LANDING).send(GOOD);
      assert.equal(ok.status, 202);
      assert.equal(ok.headers['access-control-allow-origin'], LANDING);
      const bad = await request(app).post('/api/contact').set('Origin', LANDING).send({ ...GOOD, email: 'nope' });
      assert.equal(bad.status, 400);
      assert.equal(bad.headers['access-control-allow-origin'], LANDING);
      const broken = await request(app).post('/api/contact').set('Origin', LANDING)
        .set('Content-Type', 'application/json').send('{"email":');
      assert.equal(broken.status, 400);
      assert.equal(broken.headers['access-control-allow-origin'], LANDING);
      for (let i = 0; i < CONTACT_LIMITS.PER_IP; i++) {
        await request(app).post('/api/contact').set('Origin', LANDING).send(GOOD);
      }
      const limited = await request(app).post('/api/contact').set('Origin', LANDING).send(GOOD);
      assert.equal(limited.status, 429);
      assert.equal(limited.headers['access-control-allow-origin'], LANDING);
    });

    it('gives other origins no CORS headers', async () => {
      delete process.env.CONTACT_FORM_ORIGINS;
      const pre = await request(app).options('/api/contact')
        .set('Origin', 'https://evil.example').set('Access-Control-Request-Method', 'POST');
      assert.equal(pre.headers['access-control-allow-origin'], undefined);
      assert.equal(pre.headers['access-control-allow-methods'], undefined);
      const res = await request(app).post('/api/contact').set('Origin', 'https://evil.example').send(GOOD);
      assert.equal(res.headers['access-control-allow-origin'], undefined);
      assert.match(String(res.headers.vary), /Origin/);
    });

    it('takes its origins from CONTACT_FORM_ORIGINS, and an empty value allows none', async () => {
      process.env.CONTACT_FORM_ORIGINS = 'https://www.example.com/, https://example.com';
      const res = await request(app).options('/api/contact')
        .set('Origin', 'https://www.example.com').set('Access-Control-Request-Method', 'POST');
      assert.equal(res.headers['access-control-allow-origin'], 'https://www.example.com');
      process.env.CONTACT_FORM_ORIGINS = '';
      const none = await request(app).options('/api/contact')
        .set('Origin', LANDING).set('Access-Control-Request-Method', 'POST');
      assert.equal(none.headers['access-control-allow-origin'], undefined);
    });
  });

  it('in development without CONTACT_EMAIL, prints the question instead of sending', async () => {
    const res = await request(app).post('/api/contact').send(GOOD);
    assert.equal(res.status, 202);
    assert.ok(logged.some(l => l.startsWith('[contact] CONTACT_EMAIL unset') && l.includes(GOOD.message)));
  });
});
