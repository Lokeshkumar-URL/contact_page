import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  COMMON_CONTACT_PATHS,
  ContactPageNotFoundError,
  findAlternateFormPage,
  findContactPage,
  rankContactCandidates,
  scoreContactCandidate,
  validateSelectedCandidate,
} from '../src/services/browser/contactPageFinder.js';
import { resolveContactLink } from '../src/services/claude/contactLinkResolver.js';

function mockPage({ baseUrl = 'https://example.com/', links = [], paths = {} } = {}) {
  let currentUrl = baseUrl; const calls = { evaluate: 0, goto: [] };
  return {
    calls,
    url: () => currentUrl,
    evaluate: async () => { calls.evaluate += 1; return links; },
    goto: async (url) => {
      calls.goto.push(url); const outcome = paths[new URL(url).pathname];
      if (!outcome) throw new Error('404');
      currentUrl = outcome.redirect ?? url;
      return { status: () => outcome.status ?? 200 };
    },
  };
}

test('candidate ranking prefers same-site contact navigation and removes unsafe links', () => {
  const ranked = rankContactCandidates([
    { href: '/about', text: 'About', context: 'nav' },
    { href: '/contact-us', text: 'Contact us', context: 'footer' },
    { href: 'https://evil.example/contact', text: 'Contact', context: 'nav' },
    { href: 'mailto:test@example.com', text: 'Email us', context: 'footer' },
  ], 'https://example.com/');
  assert.equal(ranked.length, 2);
  assert.equal(ranked[0].url, 'https://example.com/contact-us');
  assert.ok(ranked[0].score >= 55);
  assert.ok(scoreContactCandidate({ url: 'https://example.com/careers', text: 'Careers', context: 'footer' }).score < 0);
});

test('rule-based discovery selects a strong link without Claude or path probes', async () => {
  const page = mockPage({ links: [{ href: '/contact', text: 'Contact', context: 'nav' }] });
  let claudeCalls = 0;
  const result = await findContactPage({ page, resolveWithClaude: async () => { claudeCalls += 1; } });
  assert.equal(result.url, 'https://example.com/contact'); assert.equal(result.method, 'rules');
  assert.equal(claudeCalls, 0); assert.equal(page.calls.goto.length, 0);
});

test('common paths are tried when scanned links are not reliable', async () => {
  const page = mockPage({ links: [], paths: { '/contact-us': { status: 200 } } });
  const result = await findContactPage({ page, commonPaths: ['/missing', '/contact-us'] });
  assert.equal(result.url, 'https://example.com/contact-us'); assert.equal(result.method, 'common-path');
  assert.equal(page.calls.goto.length, 2);
});

test('default common paths discover the configured quote and service routes', async () => {
  const paths = ['/request-quote', '/get-a-quote', '/free-quote', '/quote', '/request-service', '/book-service', '/schedule-service', '/service-request', '/services/contact', '/estimate'];
  for (const path of paths) {
    assert.ok(COMMON_CONTACT_PATHS.includes(path), `${path} should be included in the default paths`);
    const page = mockPage({ paths: { [path]: {} } });
    const result = await findContactPage({ page });
    assert.equal(new URL(result.url).pathname, path);
    assert.equal(result.method, 'common-path');
  }
});

test('service and estimate links receive contact-form scores', () => {
  for (const path of ['/request-service', '/book-service', '/schedule-service', '/service-request', '/services/contact', '/estimate']) {
    const candidate = scoreContactCandidate({ url: `https://example.com${path}`, text: '', context: 'nav' });
    assert.ok(candidate.score >= 55, `${path} should be ranked as a reliable contact-form link`);
  }
});

test('Claude is used only for uncertain candidates and its choice is validated', async () => {
  const page = mockPage({ links: [{ href: '/sales', text: 'Sales', context: 'body' }] });
  const result = await findContactPage({ page, commonPaths: [], resolveWithClaude: async (candidates) => ({ url: candidates[0].url }) });
  assert.equal(result.method, 'claude'); assert.equal(result.url, 'https://example.com/sales');
  assert.equal(validateSelectedCandidate('https://evil.example/contact', [result], 'https://example.com/'), null);
});

test('discovery records a typed failure when no reliable page exists', async () => {
  const page = mockPage({ links: [{ href: '/about', text: 'About', context: 'nav' }] });
  await assert.rejects(() => findContactPage({ page, commonPaths: [], resolveWithClaude: async () => ({ url: 'https://evil.example/contact' }) }), (error) => error instanceof ContactPageNotFoundError && error.code === 'CONTACT_PAGE_NOT_FOUND' && error.retryable === false);
});

test('Claude resolver sends only candidates and rejects invented selections', async () => {
  const candidates = [{ url: 'https://example.com/sales', text: 'Sales', context: 'body', score: 25 }];
  let request;
  const client = { messages: { create: async (input) => { request = input; return { content: [{ type: 'text', text: '{"url":"https://example.com/sales","confidence":"medium"}' }] }; } } };
  const selection = await resolveContactLink({ client, model: 'test-model', candidates });
  assert.equal(selection.url, candidates[0].url); assert.doesNotMatch(request.messages[0].content, /<html/i);
  const badClient = { messages: { create: async () => ({ content: [{ type: 'text', text: '{"url":"https://evil.example/contact","confidence":"high"}' }] }) } };
  await assert.rejects(() => resolveContactLink({ client: badClient, model: 'test-model', candidates }), /outside the validated candidate list/);
});

test('alternate form discovery follows a Demo or Quote CTA after a contact page has no form', async () => {
  const page = mockPage({ baseUrl: 'https://example.com/contact', links: [
    { href: '/about', text: 'About us', context: 'nav' },
    { href: '/book-a-demo', text: 'Book a Demo', context: 'body' },
  ] });
  const result = await findAlternateFormPage({ page, baseUrl: 'https://example.com/contact' });
  assert.equal(result.url, 'https://example.com/book-a-demo'); assert.equal(result.method, 'alternate-rules');
});

test('alternate discovery reports a missing form rather than a missing contact page', async () => {
  const url = 'https://example.com/schedule-a-demo';
  const page = mockPage({ baseUrl: url, links: [{ href: '/privacy', text: 'Privacy', context: 'footer' }] });
  await assert.rejects(
    () => findAlternateFormPage({ page, baseUrl: url }),
    (error) => error.code === 'FORM_NOT_FOUND' && error.stage === 'form_detection' && /no form/i.test(error.message),
  );
});