import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import puppeteer from 'puppeteer';
import { resetSubmissionLocksForTests, submitForm } from '../src/services/browser/formSubmitter.js';

let browser; let browserError;
before(async () => { try { browser = await puppeteer.launch({ headless: true }); } catch (error) { browserError = error; } });
after(async () => { await browser?.close(); });

const form = { selector: '#f', submitButtons: [{ selector: '#send', text: 'Send' }] };
async function submit(t, html) {
  if (!browser) { t.skip(`Chrome unavailable: ${browserError?.message}`); return null; }
  resetSubmissionLocksForTests();
  const page = await browser.newPage(); t.after(() => page.close());
  await page.setContent(html);
  return submitForm({ page, form, dryRun: false, liveConfirmed: true, timeout: 4000, capture: async () => '' });
}

test('a popup covering the submit button is cleared before the click', async (t) => {
  const result = await submit(t, `<form id="f" onsubmit="event.preventDefault();document.body.insertAdjacentHTML('beforeend','<p>Your message has been sent.</p>')"><input name="n"><button id="send">Send</button></form>
    <div style="position:fixed;inset:0;background:#0008">Join our newsletter</div>`);
  if (!result) return;
  assert.equal(result.status, 'Success');
});

test('an error shown after submit is reported in the result', async (t) => {
  if (!browser) { t.skip(`Chrome unavailable: ${browserError?.message}`); return; }
  await assert.rejects(
    () => submit(t, `<form id="f" onsubmit="event.preventDefault();this.insertAdjacentHTML('beforeend','<div role=alert>Forbidden. Your IP is high spam risk.</div>')"><input name="n"><button id="send">Send</button></form>`),
    (error) => /probably not sent: "Forbidden\. Your IP is high spam risk\."/.test(error.message),
  );
});
