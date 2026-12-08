import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import puppeteer from 'puppeteer';
import { extractForms } from '../src/services/browser/formExtractor.js';
import { mapFields } from '../src/services/browser/fieldMapper.js';
import { ensureFieldsStillFilled, fillForm } from '../src/services/browser/formFiller.js';

let browser;
before(async () => { browser = await puppeteer.launch({ headless: true }); });
after(async () => { await browser?.close(); });

const html = `<form id="contact">
  <label for="n">Name*</label><input id="n" autocomplete="given-name">
  <label for="e">Email*</label><input id="e" type="email">
  <span id="l">How did you find us? *</span>
  <button type="button" id="d" data-hook="dropdown-base" role="combobox" aria-labelledby="l" onclick="document.getElementById('o').hidden=false"><span></span></button>
  <div id="o" hidden>${['Facebook', 'Google Search', 'Other'].map((text) => `<div role="option" onclick="document.querySelector('#d span').textContent='${text}';this.parentElement.hidden=true">${text}</div>`).join('')}</div>
  <div><p>Would you like to receive emails from us in the future? *</p><label><input type="radio" name="m" value="Yes">Yes</label><label><input type="radio" name="m" value="No">No</label></div>
  <div><p>Are you a current customer?</p><label><input type="radio" name="c" value="Yes">Yes</label><label><input type="radio" name="c" value="No">No</label></div>
  <button>Send</button></form>`;

test('button dropdowns are filled, a lone name box gets the full name, and marketing email is declined', async () => {
  const page = await browser.newPage();
  try {
    await page.setContent(html);
    const { selectedForm } = await extractForms({ page, timeout: 1000 });
    const dropdown = selectedForm.fields.find((field) => field.type === 'combobox');
    assert.equal(dropdown.required, true);
    const { mappings } = mapFields(selectedForm.fields, { firstName: 'Ann', lastName: 'Lee', email: 'ann@example.com' });
    await fillForm({ page, mappings, form: selectedForm, timeout: 2000 });
    await ensureFieldsStillFilled({ page, mappings, settleMs: 0 });
    assert.deepEqual(await page.evaluate(() => [document.getElementById('n').value, document.querySelector('#d span').textContent, document.querySelector('[name=m]:checked')?.value, document.querySelector('[name=c]:checked')?.value ?? null]), ['Ann Lee', 'Google Search', 'No', null]);
  } finally { await page.close(); }
});