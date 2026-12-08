import assert from 'node:assert/strict';
import { test } from 'node:test';
import { extractForms, selectContactFormAction } from '../src/services/browser/formExtractor.js';
import { normalizeCandidate, rankContactCandidates, findContactPage, COMMON_CONTACT_PATHS } from '../src/services/browser/contactPageFinder.js';
import { alternateUrls, describeBrowserFailure, resolveHostWithFallback, navigateSafely } from '../src/services/browser/navigationService.js';
import { mapFields } from '../src/services/browser/fieldMapper.js';
import { phoneMatches, phoneVariants, resolveSelectOption, parsePhone, nationalVariants, selectPhoneCountry } from '../src/services/browser/formFiller.js';
import { fillForm } from '../src/services/browser/formFiller.js';
import { ManualReviewError } from '../src/services/browser/manualReview.js';
import { selectSubmitButton } from '../src/services/browser/formSubmitter.js';
import { SUCCESS } from '../src/services/browser/submissionVerifier.js';

const profile = { firstName: 'Patrick', lastName: 'Joe', email: 'a@b.co', phone: '+1 904-747-9442', message: 'Hello' };
const field = (over) => ({ index: 0, selector: '#f', tag: 'input', type: 'text', name: '', id: '', label: '', accessibleName: '', placeholder: '', required: true, disabled: false, readOnly: false, fillable: true, visible: true, options: [], ...over });

const form = {
  index: 0, selector: '#c', id: 'c', name: 'contact', action: '/contact', method: 'post', ariaLabel: 'Contact', className: '', heading: 'Contact', text: 'Contact us',
  fields: [field({ index: 0, selector: '#e', type: 'email', name: 'email', label: 'Email' }), field({ index: 1, selector: '#n', name: 'name', label: 'Name' }), field({ index: 2, selector: '#m', tag: 'textarea', type: 'textarea', name: 'message', label: 'Message' })],
  submitButtons: [{ index: 0, text: 'Send', selector: '#s' }], validationMessages: [], hasCaptcha: false, visible: true,
  multiStepSignals: { hasNextControl: false, stepContainerCount: 0, hasProgress: false, hiddenRequiredCount: 0 },
};

test('a detached iframe (frameElement() === null) no longer crashes extraction with "reading dispose"', async () => {
  const frame = { url: () => 'about:blank', name: () => '', frameElement: async () => null };
  const main = {};
  const page = { mainFrame: () => main, frames: () => [main, frame], url: () => 'https://x.test/contact', evaluate: async () => ({ forms: [form], pageHasCaptcha: false }) };
  const result = await extractForms({ page, timeout: 50 });
  assert.equal(result.selectedForm.id, 'c');
});

test('extraction retries when the page navigates mid-evaluate ("Execution context was destroyed")', async () => {
  let calls = 0;
  const page = { url: () => 'https://x.test/', evaluate: async () => { calls += 1; if (calls === 1) throw new Error('Execution context was destroyed, most likely because of a navigation.'); return { forms: [form], pageHasCaptcha: false }; } };
  const result = await extractForms({ page, timeout: 50 });
  assert.equal(result.selectedForm.id, 'c'); assert.ok(calls >= 2);
});

test('quote/contact links that point at images or PDFs are never chosen as the contact page', () => {
  assert.equal(normalizeCandidate({ href: '/wp-content/uploads/2021/03/QUOTE.jpg', text: 'Get a quote' }, 'https://www.example.com/'), null);
  assert.equal(normalizeCandidate({ href: '/files/contact-sheet.pdf', text: 'Contact' }, 'https://www.example.com/'), null);
  const ranked = rankContactCandidates([{ href: '/uploads/QUOTE.jpg', text: 'Quote' }, { href: '/contact-us', text: 'Contact us' }], 'https://www.example.com/');
  assert.deepEqual(ranked.map((candidate) => new URL(candidate.url).pathname), ['/contact-us']);
});

test('www and bare domains are treated as the same site; other domains are not', () => {
  assert.ok(normalizeCandidate({ href: 'https://example.com/contact', text: 'Contact' }, 'https://www.example.com/'));
  assert.ok(normalizeCandidate({ href: 'http://www.example.com/contact', text: 'Contact' }, 'https://example.com/'));
  assert.equal(normalizeCandidate({ href: 'https://evil.example/contact', text: 'Contact' }, 'https://www.example.com/'), null);
});

test('a common path that just redirects to the homepage is not accepted as the contact page', async () => {
  const page = {
    current: 'https://example.com/', url() { return this.current; }, waitForFunction: async () => {}, evaluate: async () => [],
    goto: async function (url) { this.current = new URL(url).pathname === '/contact-us' ? 'https://example.com/contact-us' : 'https://example.com/'; return { status: () => 200 }; },
  };
  const result = await findContactPage({ page, baseUrl: 'https://example.com/', commonPaths: ['/contact', '/contact-us'] });
  assert.equal(result.url, 'https://example.com/contact-us');
  assert.ok(COMMON_CONTACT_PATHS.includes('/contact.html'));
});

test('buttons that only open the form include quote / message calls to action', () => {
  const pick = (text) => selectContactFormAction([{ index: 7, tag: 'BUTTON', type: 'button', text, visible: true }]);
  for (const text of ['Get a Free Quote', 'Request a quote', 'Send us a message', 'Contact', "Let's talk"]) assert.equal(pick(text), 7, text);
  assert.equal(pick('Learn more'), null);
});

test('http/https and www/bare alternates are generated', () => {
  const alternates = alternateUrls('http://www.example.com/');
  assert.ok(alternates.includes('https://www.example.com/')); assert.ok(alternates.includes('http://example.com/'));
  assert.ok(!alternates.includes('http://www.example.com/'));
});

test('bare website domains are normalized to HTTPS before navigation', async () => {
  const seen = [];
  const page = { current: '', url() { return this.current; }, goto: async function (url) { seen.push(url); this.current = url; return { status: () => 200, request: () => ({ redirectChain: () => [] }) }; } };
  await navigateSafely({ page, url: 'www.example.com', resolveHost: async () => [{ address: '93.184.216.34' }] });
  assert.equal(seen[0], 'https://www.example.com/');
});

test('browser network errors map to specific, honest reasons', () => {
  assert.equal(describeBrowserFailure(new Error('net::ERR_NAME_NOT_RESOLVED at https://x')).code, 'DNS_FAILED');
  assert.match(describeBrowserFailure(new Error('net::ERR_CERT_DATE_INVALID at https://x')).message, /SSL certificate/);
  assert.match(describeBrowserFailure(new Error('net::ERR_CONNECTION_REFUSED at https://x')).message, /ERR_CONNECTION_REFUSED/);
});

test('a failing system resolver falls back to public DNS before reporting failure', async () => {
  const ok = await resolveHostWithFallback('example.com', { system: async () => { throw new Error('ESERVFAIL'); }, publicResolve: async () => [{ address: '93.184.216.34', family: 4 }] });
  assert.equal(ok[0].address, '93.184.216.34');
  await assert.rejects(() => resolveHostWithFallback('nope.invalid', { system: async () => { throw new Error('ENOTFOUND'); }, publicResolve: async () => [] }), /ENOTFOUND/);
});

test('a site that is blocked (403) on https but open on the alternate address is opened', async () => {
  const seen = [];
  const page = { current: '', url() { return this.current; }, goto: async function (url) { seen.push(url); this.current = url; return { status: () => (url.startsWith('https://') ? 403 : 200), request: () => ({ redirectChain: () => [] }) }; } };
  const result = await navigateSafely({ page, url: 'https://www.example.com/', resolveHost: async () => [{ address: '93.184.216.34' }], blockedRetryDelayMs: 1 });
  assert.equal(result.status, 200); assert.ok(seen.some((url) => url.startsWith('http://')));
});

test('a form field simply labelled "Name" (or only a placeholder) maps to the full name', () => {
  for (const f of [field({ label: 'Name', accessibleName: 'Name' }), field({ placeholder: 'Name', accessibleName: 'Name' })]) {
    const { mappings, unresolved } = mapFields([f], profile);
    assert.equal(unresolved.length, 0); assert.equal(mappings[0].profileKey, 'fullName'); assert.equal(mappings[0].value, 'Patrick Joe');
  }
  const split = mapFields([field({ index: 0, label: 'First Name' }), field({ index: 1, selector: '#l', label: 'Last Name' })], profile);
  assert.deepEqual(split.mappings.map((m) => m.profileKey), ['firstName', 'lastName']);
});

test('"How did you hear about us?" is mapped and a neutral option is chosen', () => {
  const how = field({ tag: 'select', type: 'select', label: 'How did you hear about us?*', options: [{ value: '', text: '—Please choose an option—' }, { value: 'sm', text: 'Social Media' }, { value: 'tv', text: 'Trade Show' }, { value: 'ws', text: 'Other Website' }] });
  const { mappings, unresolved } = mapFields([how], profile);
  assert.equal(unresolved.length, 0); assert.equal(mappings[0].profileKey, 'leadSource');
  assert.equal(resolveSelectOption(mappings[0])?.value, 'ws');
});

test('phone numbers are retried in common formats and masked values are accepted', () => {
  const variants = phoneVariants('+1 904-747-9442');
  for (const expected of ['904-747-9442', '(904) 747-9442', '9047479442', '+19047479442']) assert.ok(variants.includes(expected), expected);
  assert.ok(phoneMatches('(904) 747-9442', '+1 904-747-9442')); assert.ok(phoneMatches('+19047479442', '+1 904-747-9442'));
  assert.ok(!phoneMatches('', '+1 904-747-9442')); assert.ok(!phoneMatches('(904) 747-94', '+1 904-747-9442'));
});

test('duplicate identical Send buttons and initially-disabled Send buttons are handled', () => {
  const duplicate = selectSubmitButton({ submitButtons: [{ selector: '#a', text: 'Send' }, { selector: '#b', text: 'Send' }] });
  assert.equal(duplicate.selector, '#a');
  const disabledFirst = selectSubmitButton({ submitButtons: [{ selector: '#a', text: 'Submit', disabled: true }] });
  assert.equal(disabledFirst.selector, '#a');
  assert.equal(selectSubmitButton({ submitButtons: [{ selector: '#a', text: 'Send message' }, { selector: '#b', text: 'Request a quote' }] }), null);
});

test('more real-world confirmation messages are recognised as success', () => {
  for (const text of ['Thanks for submitting!', 'Your message has been successfully sent', 'Message sent', 'Form submitted successfully', 'One of our team members will contact you soon', "We've received your details"]) assert.ok(SUCCESS.test(text), text);
  assert.ok(!SUCCESS.test('Please fill in the required fields'));
});

test('optional payment / upload fields are never mapped (so they stay empty), mandatory ones still block', () => {
  const optional = [field({ index: 0, selector: '#b', label: 'Billing address' }), field({ index: 1, selector: '#z', label: 'Billing zip code' }), field({ index: 2, selector: '#e', type: 'email', label: 'Email' })].map((f) => ({ ...f, required: f.label !== 'Billing address' && f.label !== 'Billing zip code' }));
  const { mappings } = mapFields(optional, profile);
  assert.deepEqual(mappings.map((m) => m.selector), ['#e']);
});

test('phone numbers are split into country code + local number for country dropdowns', () => {
  assert.deepEqual(parsePhone('+1 904-747-9442'), { dial: '1', country: 'United States', national: '9047479442' });
  assert.equal(parsePhone('+91 98765 43210').dial, '91'); assert.equal(parsePhone('+91 98765 43210').national, '9876543210');
  assert.equal(parsePhone('+44 7911 123456').country, 'United Kingdom');
  assert.deepEqual(parsePhone('904-747-9442'), { dial: null, country: null, national: '9047479442' });
  assert.deepEqual(nationalVariants('9047479442'), ['9047479442', '904-747-9442', '(904) 747-9442']);
});

test('without a country control next to the phone input nothing is clicked', async () => {
  const clicks = [];
  const page = { evaluate: async () => ({ kind: 'none' }), click: async (selector) => clicks.push(selector), type: async () => {} };
  assert.equal(await selectPhoneCountry(page, '#phone', parsePhone('+1 904-747-9442')), false);
  assert.deepEqual(clicks, []);
  assert.equal(await selectPhoneCountry(page, '#phone', parsePhone('9047479442')), false);
});

test('a mandatory phone field the site rejects goes to MANUAL REVIEW (not Failed) so a value can be approved', async () => {
  const phone = { selector: '#phone', value: '+1 904-747-9442', profileKey: 'phone', field: { tag: 'input', type: 'tel', required: true, label: 'Phone Number' } };
  const page = { waitForSelector: async () => {}, click: async () => { throw new Error('covered'); }, type: async () => {}, keyboard: { press: async () => {} }, evaluate: async (fn, arg) => (arg && typeof arg === 'object' && 'desiredValue' in arg ? { status: 'failed', reason: 'value-rejected' } : []) };
  await assert.rejects(() => fillForm({ page, mappings: [phone], timeout: 50 }), (error) => error instanceof ManualReviewError && error.code === 'MANUAL_REVIEW'
    && error.reasons[0].code === 'AMBIGUOUS_REQUIRED_FIELD' && error.reasons[0].selector === '#phone' && /Detected field suggestions/.test(error.message));
});

test('a rejected OPTIONAL phone field is not fatal and a non-phone required failure still fails normally', async () => {
  const page = { waitForSelector: async () => {}, click: async () => { throw new Error('covered'); }, type: async () => {}, keyboard: { press: async () => {} }, evaluate: async (fn, arg) => (arg && typeof arg === 'object' && 'desiredValue' in arg ? { status: 'failed', reason: 'value-rejected' } : []) };
  const optional = { selector: '#phone', value: '+1 904-747-9442', profileKey: 'phone', field: { tag: 'input', type: 'tel', required: false } };
  const result = await fillForm({ page, mappings: [optional], timeout: 50 });
  assert.equal(result.failed.length, 1);
  const other = { selector: '#c', value: 'Acme', profileKey: 'company', field: { tag: 'input', type: 'text', required: true } };
  await assert.rejects(() => fillForm({ page, mappings: [other], timeout: 50 }), (error) => error.code === 'FORM_FILL_FAILED');
});
