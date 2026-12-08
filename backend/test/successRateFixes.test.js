import assert from 'node:assert/strict';
import http from 'node:http';
import { after, before, test } from 'node:test';
import puppeteer from 'puppeteer';
import { executeWithRetry } from '../src/services/automation/retryPolicy.js';
import { extractForms } from '../src/services/browser/formExtractor.js';
import { mapFields } from '../src/services/browser/fieldMapper.js';
import { fillForm } from '../src/services/browser/formFiller.js';
import { assertSafePublicUrl } from '../src/services/browser/navigationService.js';
import { countSuccessPhrases, markFilledForm, verifySubmission } from '../src/services/browser/submissionVerifier.js';

const form = (onsubmit) => `<!doctype html><form id="f" onsubmit="event.preventDefault();${onsubmit}"><input name="name"><input name="email" type="email"><textarea name="message"></textarea><button>Send</button></form>`;
const pages = {
  '/reset': form('this.reset()'),
  '/reset-then-error': form("this.reset();setTimeout(()=>this.insertAdjacentHTML('beforeend','<div role=alert>Sending failed, please try again.</div>'),1000)"),
  '/alert-success': form("this.insertAdjacentHTML('beforeend','<div role=alert>Thanks! Your message has been sent.</div>')"),
  '/reload': `<!doctype html><form id="f" action="/reload" method="post"><input name="name"><input name="email" type="email"><button>Send</button></form>`,
  '/lazy': `<!doctype html><div style="height:3000px">Contact us</div><div id="slot" style="height:300px"></div><script>new IntersectionObserver((entries, observer)=>{if(!entries[0].isIntersecting)return;observer.disconnect();document.getElementById('slot').innerHTML='<form id="contact"><input name="name"><input name="email" type="email"><textarea name="message"></textarea><button>Send</button></form>';}).observe(document.getElementById('slot'))</script>`,
};
let browser; let browserError; let server; let baseUrl;
before(async () => {
  try { browser = await puppeteer.launch({ headless: true }); } catch (error) { browserError = error; }
  server = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html'); res.end(pages[req.url.split('?')[0]] ?? '<p>404</p>'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve)); baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await browser?.close(); server?.close(); });
async function open(t, path) { if (!browser) { t.skip(`Chrome unavailable: ${browserError?.message}`); return null; } const page = await browser.newPage(); await page.goto(baseUrl + path); return page; }

async function fillAndSend(page, timeout = 8000) {
  await page.type('[name="name"]', 'Test'); await page.type('[name="email"]', 'test@example.com');
  const baselineSuccessCount = await countSuccessPhrases(page); const filledBefore = await markFilledForm(page, '#f'); const initialUrl = page.url();
  await page.click('button');
  return verifySubmission(page, { formSelector: '#f', initialUrl, timeout, baselineSuccessCount, filledBefore });
}

test('"First", "Last" and "Msg" labels are mapped, but longer text containing them is not', () => {
  const field = (label, index) => ({ index, selector: `#f${index}`, tag: 'input', type: 'text', fillable: true, label, groupLabel: index < 2 ? 'Name' : '' });
  const { mappings } = mapFields(['First', 'Last(required)', 'Msg', 'Last visit date'].map(field), { firstName: 'Ann', lastName: 'Lee', message: 'Hello' });
  assert.deepEqual(mappings.map((mapping) => mapping.profileKey), ['firstName', 'lastName', 'message']);
});

test('a phone mask that moves the cursor after focus does not scramble the digits', async (t) => {
  if (!browser) { t.skip(`Chrome unavailable: ${browserError?.message}`); return; }
  const page = await browser.newPage();
  try {
    await page.setContent('<input id="p" type="tel"><script>const p=document.getElementById("p");p.addEventListener("focus",()=>setTimeout(()=>p.setSelectionRange(0,0),60))</script>');
    const field = { selector: '#p', tag: 'input', type: 'tel', required: true, fillable: true, label: 'Phone' };
    await fillForm({ page, mappings: [{ selector: '#p', value: '202-555-0143', profileKey: 'phone', confidence: 'high', field }], form: { fields: [field] }, timeout: 3000 });
    assert.equal((await page.$eval('#p', (element) => element.value)).replace(/\D/g, ''), '2025550143');
  } finally { await page.close(); }
});

test('transparent floating-label fields are found, other transparent fields stay untouched', async (t) => {
  if (!browser) { t.skip(`Chrome unavailable: ${browserError?.message}`); return; }
  const page = await browser.newPage();
  try {
    const wrap = (inner) => `<div class="es-text-control-base-input-wrapper" style="opacity:0">${inner}</div>`;
    await page.setContent(`<form id="contact">${wrap('<input type="shortText" aria-label="First name">')}${wrap('<input type="email" aria-label="Email">')}${wrap('<textarea aria-label="Message"></textarea>')}<div style="opacity:0"><input name="website"></div><button>Send</button></form>`);
    const { selectedForm } = await extractForms({ page, timeout: 1000 });
    assert.deepEqual(selectedForm.fields.map((field) => [field.type, field.fillable]), [['text', true], ['email', true], ['textarea', true], ['text', false]]);
  } finally { await page.close(); }
});

test('a DNS failure is retried after a longer pause', async () => {
  const waits = []; let attempts = 0;
  await executeWithRetry(async () => {
    attempts += 1;
    if (attempts < 3) await assertSafePublicUrl('https://example.com', async () => { throw new Error('ENOTFOUND'); });
    return 'ok';
  }, undefined, async (ms) => { waits.push(ms); });
  assert.deepEqual(waits, [15000, 30000]);
});

test('a form cleared in place with no error counts as sent', async (t) => {
  const page = await open(t, '/reset'); if (!page) return;
  try { assert.equal((await fillAndSend(page)).signal, 'form-reset'); } finally { await page.close(); }
});

test('an error shown shortly after the form clears is not counted as success', async (t) => {
  const page = await open(t, '/reset-then-error'); if (!page) return;
  try { assert.equal((await fillAndSend(page)).outcome, 'validation-error'); } finally { await page.close(); }
});

test('a success message inside a role="alert" box is success, not a validation error', async (t) => {
  const page = await open(t, '/alert-success'); if (!page) return;
  try { assert.equal((await fillAndSend(page)).outcome, 'success'); } finally { await page.close(); }
});

test('a page reload that shows an empty form is not counted as success', async (t) => {
  const page = await open(t, '/reload'); if (!page) return;
  try { await assert.rejects(() => fillAndSend(page, 5000)); } finally { await page.close(); }
});

test('a form that only loads when scrolled into view is found', async (t) => {
  const page = await open(t, '/lazy'); if (!page) return;
  try { assert.equal((await extractForms({ page, timeout: 1000 })).selectedForm.id, 'contact'); } finally { await page.close(); }
});
