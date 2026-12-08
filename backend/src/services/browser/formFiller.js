import { ManualReviewError, assertSafeForAutomation } from './manualReview.js';

const isPhoneMapping = (mapping) => mapping?.profileKey === 'phone' || String(mapping?.field?.type ?? '').toLowerCase() === 'tel';
const phoneReview = (items) => new ManualReviewError(items.map(({ mapping, reason }) => ({
  code: 'AMBIGUOUS_REQUIRED_FIELD', selector: mapping.selector, reason: reason ?? 'value-rejected',
  message: `Required field "${fieldName(mapping)}" could not be filled automatically (the phone number or country code was not accepted: ${reason ?? 'value-rejected'}). Approve a value for it in Settings -> Detected field suggestions, then retry.`,
})));

// Only block marketing/newsletters/promotions so terms, privacy, and consent checkboxes can be clicked automatically
const UNSAFE_CHECKBOX = /newsletter|subscribe|opt[ -]?in|updates/;

const fieldName = (mapping = {}) => { const field = mapping.field ?? {}; return field.label || field.accessibleName || field.placeholder || field.name || mapping.selector || 'field'; };

export class FormFillError extends Error {
  constructor(message, details = []) { super(message); this.name = 'FormFillError'; this.code = 'FORM_FILL_FAILED'; this.stage = 'form_filling'; this.retryable = false; this.details = details; }
}

const normalize = (value) => String(value ?? '').trim().toLowerCase().replace(/\s+/g, ' ');
const KEYBOARD_TYPES = new Set(['text','email','tel','url','search']);
let replacementFieldId = 0;

export function selectReplacementField(candidates = [], field = {}) {
  const expectedTag = normalize(field.tag);
  const expectedType = normalize(field.type);
  const identityKeys = ['id', 'name', 'autocomplete', 'ariaLabel', 'accessibleName', 'placeholder', 'label', 'groupLabel'];
  for (const key of identityKeys) {
    const expected = normalize(field[key]);
    if (!expected) continue;
    const matches = candidates.filter((candidate) =>
      (!expectedTag || normalize(candidate.tag) === expectedTag)
      && (!expectedType || normalize(candidate.type) === expectedType)
      && normalize(candidate[key]) === expected
    );
    if (matches.length === 1) return matches[0].index;
  }
  return null;
}

async function reidentifyField(page, mapping) {
  const candidates = await page.evaluate(() => {
    const visibleFields = [...document.querySelectorAll('input:not([type="hidden"]),textarea,select')].filter((element) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return !element.disabled && !element.readOnly && box.width > 0 && box.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
    });
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
    return visibleFields.map((element, index) => {
      const label = clean(element.labels?.length
        ? [...element.labels].map((item) => item.textContent).join(' ')
        : element.closest('label')?.textContent);
      const ariaLabel = clean(element.getAttribute('aria-label'));
      const labelledBy = clean((element.getAttribute('aria-labelledby') || '').split(/\s+/)
        .map((id) => document.getElementById(id)?.textContent).filter(Boolean).join(' '));
      const placeholder = clean(element.getAttribute('placeholder'));
      const name = clean(element.getAttribute('name'));
      return {
        index,
        tag: element.tagName.toLowerCase(),
        type: element.tagName === 'SELECT' ? 'select' : (element.getAttribute('type') || (element.tagName === 'TEXTAREA' ? 'textarea' : 'text')).toLowerCase(),
        id: clean(element.id),
        name,
        autocomplete: clean(element.getAttribute('autocomplete')),
        ariaLabel,
        accessibleName: ariaLabel || labelledBy || label || placeholder || name,
        placeholder,
        label,
        groupLabel: clean(element.closest('fieldset')?.querySelector('legend')?.textContent || element.closest('[role="group"],[role="radiogroup"]')?.getAttribute('aria-label')),
      };
    });
  }, { operation: 'reidentify-field-candidates' });
  const index = selectReplacementField(candidates, mapping.field);
  if (index === null) return null;

  const token = String(++replacementFieldId);
  const marked = await page.evaluate(({ index: fieldIndex, token: fieldToken }) => {
    const visibleFields = [...document.querySelectorAll('input:not([type="hidden"]),textarea,select')].filter((element) => {
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return !element.disabled && !element.readOnly && box.width > 0 && box.height > 0 && style.display !== 'none' && style.visibility !== 'hidden' && style.opacity !== '0';
    });
    const element = visibleFields[fieldIndex];
    if (!element) return false;
    element.setAttribute('data-contact-automation-field-resolved', fieldToken);
    return true;
  }, { operation: 'mark-reidentified-field', index, token });
  return marked ? `[data-contact-automation-field-resolved="${token}"]` : null;
}

export async function validateFilledValues(page, mappings = []) {
  const checks = mappings.filter((mapping) => mapping.selector && mapping.value !== undefined && mapping.value !== null && mapping.field?.type !== 'checkbox');
  if (!checks.length) return [];
  return page.evaluate((items) => items.map((item) => {
    const element = document.querySelector(item.selector);
    if (!element) return { selector: item.selector, valid: false, reason: 'field-not-found-after-fill' };
    const expected = String(item.expected ?? '').trim(); const type = String(item.type ?? '').toLowerCase();
    if (type === 'radio') {
      const selected = element.name ? [...document.querySelectorAll('input[type="radio"]')].find((radio) => radio.name === element.name && radio.checked) : element.checked ? element : null;
      return { selector: item.selector, valid: Boolean(selected) && String(selected.value).trim().toLowerCase() === expected.toLowerCase(), reason: 'radio-value-mismatch' };
    }
    // A button dropdown has no value: check that it still shows the option that was chosen.
    if (element.tagName === 'BUTTON') { const chosen = element.getAttribute('data-ca-chosen'); return { selector: item.selector, valid: Boolean(chosen) && element.textContent.includes(chosen), reason: 'value-mismatch' }; }
    const actual = String(element.value ?? '').trim();
    const digits = (value) => String(value ?? '').replace(/\D/g, '');
    if (type === 'tel' && digits(expected).length >= 10) return { selector: item.selector, valid: digits(actual).length >= 10 && digits(actual).endsWith(digits(expected).slice(-10)), reason: 'value-mismatch', actual };
    return { selector: item.selector, valid: actual === expected || (element.tagName === 'SELECT' && String(element.selectedOptions?.[0]?.textContent ?? '').trim().toLowerCase() === expected.toLowerCase()), reason: 'value-mismatch', actual };
  }), checks.map((mapping) => ({ selector: mapping.selector, expected: mapping.field?.tag === 'select' ? (resolveSelectOption(mapping)?.value ?? mapping.value) : mapping.value, type: mapping.field?.type })));
}

const digitsOf = (value) => String(value ?? '').replace(/\D/g, '');
export function phoneVariants(value) {
  const digits = digitsOf(value); const national = digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
  if (national.length !== 10) return [String(value)];
  const [a, b, c] = [national.slice(0, 3), national.slice(3, 6), national.slice(6)];
  return [...new Set([String(value), `${a}-${b}-${c}`, `(${a}) ${b}-${c}`, national, `+1${national}`, `1${national}`])];
}
export function phoneMatches(actual, desired) {
  const got = digitsOf(actual); const want = digitsOf(desired); if (!got) return false;
  return got.length >= 10 && want.length >= 10 && got.slice(-10) === want.slice(-10);
}


// ---- Phone country-code dropdowns (intl-tel-input, react-phone-number-input, react-tel-input, custom "flag + search" lists) ----
const DIAL_COUNTRIES = { 1: 'United States', 7: 'Russia', 20: 'Egypt', 27: 'South Africa', 31: 'Netherlands', 32: 'Belgium', 33: 'France', 34: 'Spain', 39: 'Italy', 41: 'Switzerland', 43: 'Austria', 44: 'United Kingdom', 45: 'Denmark', 46: 'Sweden', 47: 'Norway', 48: 'Poland', 49: 'Germany', 52: 'Mexico', 54: 'Argentina', 55: 'Brazil', 56: 'Chile', 57: 'Colombia', 60: 'Malaysia', 61: 'Australia', 62: 'Indonesia', 63: 'Philippines', 64: 'New Zealand', 65: 'Singapore', 66: 'Thailand', 81: 'Japan', 82: 'South Korea', 84: 'Vietnam', 86: 'China', 90: 'Turkey', 91: 'India', 92: 'Pakistan', 94: 'Sri Lanka', 234: 'Nigeria', 254: 'Kenya', 351: 'Portugal', 353: 'Ireland', 880: 'Bangladesh', 965: 'Kuwait', 966: 'Saudi Arabia', 968: 'Oman', 971: 'United Arab Emirates', 973: 'Bahrain', 974: 'Qatar' };
export function parsePhone(value) {
  const text = String(value ?? '').trim(); const digits = digitsOf(text);
  if (text.startsWith('+') || text.startsWith('00')) {
    const all = text.startsWith('00') ? digits.slice(2) : digits;
    for (const length of [3, 2, 1]) { const dial = all.slice(0, length); if (DIAL_COUNTRIES[dial] && all.length - length >= 6) return { dial, country: DIAL_COUNTRIES[dial], national: all.slice(length) }; }
  }
  if (digits.length === 11 && digits.startsWith('1')) return { dial: '1', country: DIAL_COUNTRIES[1], national: digits.slice(1) };
  return { dial: null, country: null, national: digits };
}
export function nationalVariants(national) {
  if (national.length !== 10) return [national];
  const [a, b, c] = [national.slice(0, 3), national.slice(3, 6), national.slice(6)];
  return [national, `${a}-${b}-${c}`, `(${a}) ${b}-${c}`];
}
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Finds the country control that belongs to a phone input and picks the country whose dial code matches the number.
// Returns true only when a country control was found and the matching country was selected.
export async function selectPhoneCountry(page, inputSelector, { dial, country }) {
  if (!dial || typeof page?.evaluate !== 'function') return false;
  const found = await page.evaluate(({ selector, dialCode, countryName }) => {
    const input = document.querySelector(selector); if (!input) return { kind: 'none' };
    const visible = (node) => { const box = node.getBoundingClientRect(); const style = getComputedStyle(node); return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; };
    const dialPattern = new RegExp(`\\+${dialCode}(?!\\d)`);
    let container = input.parentElement;
    for (let level = 0; level < 4 && container; level += 1, container = container.parentElement) {
      // Stop climbing once the container also holds other form fields: the control must belong to THIS phone input only.
      const peers = [...container.querySelectorAll('input:not([type="hidden"]):not([type="checkbox"]):not([type="radio"]),textarea')].filter((node) => node !== input && visible(node));
      if (peers.length > 1) break;
      // 1) a real <select> of countries (react-phone-number-input)
      for (const select of container.querySelectorAll('select')) {
        if (select === input || select.options.length < 5) continue;
        const options = [...select.options]; const hasDial = options.some((option) => /\+\d/.test(option.text));
        const likelyCountry = /country|flag|dial|phone|code/i.test(`${select.className} ${select.name} ${select.id} ${select.getAttribute('aria-label') ?? ''}`);
        if (!hasDial && !likelyCountry) continue;
        const best = options.find((option) => dialPattern.test(option.text) && new RegExp(countryName.split(' ')[0], 'i').test(option.text))
          ?? options.find((option) => dialPattern.test(option.text)) ?? options.find((option) => new RegExp(`^${countryName}`, 'i').test(option.text.trim()));
        if (!best) continue;
        select.value = best.value; select.dispatchEvent(new Event('input', { bubbles: true })); select.dispatchEvent(new Event('change', { bubbles: true }));
        return { kind: 'native' };
      }
      // 2) a custom button / combobox that opens a list
      const triggers = [...container.querySelectorAll('button,[role="button"],[role="combobox"],[aria-haspopup],[class*="country" i],[class*="flag" i],[class*="dial" i],[class*="selected" i]')]
        .filter((node) => node !== input && !node.contains(input) && visible(node) && !/^(submit|reset)$/i.test(node.type ?? '') && !node.closest('form button[type="submit"]'))
        .filter((node) => {
          // It must LOOK like a country selector (flag/globe icon with little text, a "+code", or a country hint in its name).
          const text = (node.textContent ?? '').trim(); const letters = text.replace(/[^a-z]/gi, '').length;
          const hint = `${node.className?.baseVal ?? node.className} ${node.id} ${node.getAttribute('aria-label') ?? ''} ${node.title ?? ''}`;
          return /country|flag|dial|\biti|calling|region|phone-?code/i.test(hint) || /^\+?\d{1,4}$/.test(text)
            || (letters <= 4 && Boolean(node.querySelector('img,svg,[class*="flag" i]')));
        });
      const trigger = triggers.find((node) => node.matches('button,[role="button"],[role="combobox"],[aria-haspopup]')) ?? triggers[0];
      if (trigger) { trigger.setAttribute('data-ca-phone-trigger', '1'); return { kind: 'custom' }; }
    }
    return { kind: 'none' };
  }, { selector: inputSelector, dialCode: dial, countryName: country ?? '' }).catch(() => ({ kind: 'none' }));
  if (found.kind === 'native') return true;
  if (found.kind !== 'custom') return false;
  try {
    await page.click('[data-ca-phone-trigger="1"]'); await pause(450);
    // Narrow the long list with the dropdown's own search box when it has one.
    const searchable = await page.evaluate((selector) => {
      const phone = document.querySelector(selector);
      const box = [...document.querySelectorAll('input[type="search"],input[placeholder*="search" i],input[aria-label*="search" i]')].find((node) => node !== phone && node.getBoundingClientRect().width > 0);
      if (!box) return false; box.setAttribute('data-ca-phone-search', '1'); return true;
    }, inputSelector);
    if (searchable) { await page.type('[data-ca-phone-search="1"]', country ?? `+${dial}`, { delay: 15 }); await pause(400); }
    const picked = await page.evaluate(({ dialCode, countryName }) => {
      const visible = (node) => { const box = node.getBoundingClientRect(); return box.width > 0 && box.height > 0 && getComputedStyle(node).visibility !== 'hidden'; };
      const dialPattern = new RegExp(`\\+${dialCode}(?!\\d)`);
      const leaves = [...document.querySelectorAll('li,[role="option"],[data-country-code],[data-dial-code],div,span,a,button')]
        .filter((node) => visible(node) && dialPattern.test(node.textContent ?? '') && (node.textContent ?? '').length < 80 && ![...node.children].some((child) => dialPattern.test(child.textContent ?? '') && child.matches('li,[role="option"],div,a,button')));
      const wanted = new RegExp(countryName.split(' ')[0], 'i');
      const item = leaves.find((node) => wanted.test(node.textContent ?? '')) ?? leaves[0];
      if (!item) return false; item.setAttribute('data-ca-phone-item', '1'); return true;
    }, { dialCode: dial, countryName: country ?? '' });
    if (!picked) return false;
    await page.click('[data-ca-phone-item="1"]'); await pause(300);
    return true;
  } catch { return false; }
  finally { await page.evaluate(() => document.querySelectorAll('[data-ca-phone-trigger],[data-ca-phone-search],[data-ca-phone-item]').forEach((node) => ['data-ca-phone-trigger', 'data-ca-phone-search', 'data-ca-phone-item'].forEach((name) => node.removeAttribute(name)))).catch(() => {}); }
}

export function chooseSelectOption(options = [], desiredValue) {
  const desired = normalize(desiredValue); if (!desired) return null;
  const available = options.filter((option) => !option.disabled);
  return available.find((option) => normalize(option.value) === desired)
    ?? available.find((option) => normalize(option.text) === desired)
    ?? available.find((option) => normalize(option.text).startsWith(`${desired} -`) || normalize(option.text).endsWith(` (${desired})`))
    ?? null;
}

function selectAliases(mapping) {
  return [mapping.value, ...String(mapping.aliases ?? '').split(/[,|\n]/)]
    .map(normalize)
    .filter(Boolean);
}

function roleVariant(value) {
  return normalize(value)
    .replace(/^(?:i(?:'|’)m|i am)\s+(?:a\s+|an\s+)?/, '')
    .replace(/^a\s+|^an\s+/, '');
}

const GENERAL_OPTION = /general|inquiry|enquiry|question|sales|business|partnership|other/i;
const PLACEHOLDER_OPTION = /^(select|choose|please select|--|-|pick)/i;
// For subject/purpose dropdowns, fall back to a neutral "General inquiry"-style option when the profile value is not listed.
export function resolveSelectOption(mapping) {
  const options = mapping.field?.options ?? [];
  const aliases = selectAliases(mapping);
  for (const desired of aliases) {
    const exact = chooseSelectOption(options, desired); if (exact) return exact;
  }
  const variants = [...new Set(aliases.map(roleVariant).filter(Boolean))];
  for (const variant of variants) {
    const match = options.find((option) => !option.disabled
      && roleVariant(option.text) === variant);
    if (match) return match;
  }
  if (mapping.profileKey === 'leadSource') {
    const sources = options.filter((option) => !option.disabled && String(option.value ?? '').trim() && !PLACEHOLDER_OPTION.test(String(option.text ?? '').trim()));
    return sources.find((option) => /online search|web search|search engine|google|internet|online|website|web\b/i.test(option.text)) ?? sources.find((option) => /other|not sure|unknown|prefer not/i.test(option.text)) ?? null;
  }
  if (!['subject','contactPurpose'].includes(mapping.profileKey)) return null;
  const usable = options.filter((option) => !option.disabled && String(option.value ?? '').trim() && !PLACEHOLDER_OPTION.test(String(option.text ?? '').trim()));
  return usable.find((option) => /general/i.test(option.text)) ?? usable.find((option) => GENERAL_OPTION.test(option.text)) ?? null;
}

export function isSafeCheckboxMapping(mapping) {
  const field = mapping.field ?? {}; const text = [field.label, field.accessibleName, field.name, field.id].filter(Boolean).join(' ').toLowerCase();
  return mapping.approved === true && mapping.value === true && !UNSAFE_CHECKBOX.test(text);
}

/**
 * Automatically identifies and clicks required or terms/consent checkboxes 
 * typically found at the bottom of forms.
 */
async function autoClickBottomCheckboxes(page) {
  try {
    const checkboxes = await page.$$('input[type="checkbox"]');
    for (const checkbox of checkboxes) {
      const isChecked = await page.evaluate(el => el.checked, checkbox);
      if (!isChecked) {
        const shouldCheck = await page.evaluate((el, UNSAFE_REGEX_STR) => {
          const unsafeRegex = new RegExp(UNSAFE_REGEX_STR, 'i');
          const isReq = el.hasAttribute('required') || el.getAttribute('aria-required') === 'true';
          
          let text = '';
          if (el.id) {
            const label = document.querySelector(`label[for="${el.id}"]`);
            if (label) text += label.textContent;
          }
          const parentLabel = el.closest('label');
          if (parentLabel) text += parentLabel.textContent;
          if (el.ariaLabel) text += el.ariaLabel;
          
          const lowerText = text.toLowerCase();
          const isUnsafe = unsafeRegex.test(lowerText);
          
          const hasConsentKeywords = lowerText.includes('terms') || 
                                     lowerText.includes('condition') || 
                                     lowerText.includes('privacy') || 
                                     lowerText.includes('agree') || 
                                     lowerText.includes('consent') ||
                                     lowerText.includes('policy');

          return (isReq || hasConsentKeywords) && !isUnsafe;
        }, checkbox, UNSAFE_CHECKBOX.source);

        if (shouldCheck) {
          await page.evaluate(el => {
            el.click();
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
          }, checkbox);
          if (typeof page.waitForTimeout === 'function') {
            await page.waitForTimeout(150);
          } else {
            await new Promise((resolve) => setTimeout(resolve, 150));
          }
        }
      }
    }
  } catch (error) {
    // Non-blocking catch to ensure it never breaks form flow if an element detaches
  }
}

async function fillNativeControl(page, mapping) {
  const field = mapping.field ?? {}; const type = String(field.type ?? '').toLowerCase();
  if (type === 'checkbox' && !isSafeCheckboxMapping(mapping)) return { status: 'skipped', reason: 'unsafe-checkbox' };
  const selectedOption = field.tag === 'select' ? resolveSelectOption(mapping) : null;
  if (field.tag === 'select' && !selectedOption) return { status: 'failed', reason: 'select-option-not-found' };
  const keyboardField = field.tag === 'textarea' || KEYBOARD_TYPES.has(type);
  if (keyboardField && typeof page.type === 'function') {
    const desired = String(mapping.value);
    const readValue = () => page.evaluate((selector) => document.querySelector(selector)?.value ?? null, mapping.selector);
    const clear = async () => {
      await page.click(mapping.selector, { clickCount: 3 });
      if (page.keyboard?.press) await page.keyboard.press('Backspace');
      else await page.evaluate((selector) => { const element=document.querySelector(selector);if(element){element.value='';element.dispatchEvent(new Event('input',{bubbles:true}));} }, mapping.selector);
    };
    const isPhone = mapping.profileKey === 'phone' || type === 'tel';
    // Input masks move the cursor shortly after focus, which scrambles digits typed straight away
    // ("0143" became "0431"). Let the mask finish, then put the cursor at the start of the empty box.
    const settleMask = async () => {
      await pause(200);
      await page.evaluate((selector) => { const element = document.querySelector(selector); if (element && !element.value.replace(/\D/g, '')) element.setSelectionRange?.(0, 0); }, mapping.selector);
    };
    try {
      // Phone inputs are often masked ("(###) ###-####") or reject a "+1" prefix, so try the common formats in turn.
      // A country dropdown next to the input expects only the local number once the right country is chosen.
      const parsedPhone = isPhone ? parsePhone(desired) : null;
      const countryChosen = isPhone && parsedPhone.dial ? await selectPhoneCountry(page, mapping.selector, parsedPhone) : false;
      const candidates = !isPhone ? [desired] : countryChosen ? [...nationalVariants(parsedPhone.national), ...phoneVariants(desired)] : phoneVariants(desired);
      let accepted = false;
      for (const candidate of candidates) {
        for (let attempt = 1; attempt <= 2; attempt += 1) {
          await clear();
          if (isPhone) await settleMask();
          if (attempt > 1) await new Promise((resolve) => setTimeout(resolve, 300));
          await page.type(mapping.selector, candidate, { delay: attempt > 1 ? 25 : 5 });
          const current = await readValue(); if (typeof current !== 'string' || current === candidate) break;
        }
        const typed = await readValue();
        if (isPhone ? phoneMatches(typed, desired) : true) { accepted = true; break; }
      }
      if (isPhone && accepted) { const shown = await readValue(); if (phoneMatches(shown, desired)) { await page.evaluate((selector) => document.querySelector(selector)?.blur(), mapping.selector); return { status: 'filled' }; } }
      return page.evaluate(({ selector, desiredValue }) => {
        const element = document.querySelector(selector); if (!element) return { status: 'failed', reason: 'field-not-found' };
        if (element.value !== desiredValue) {
          const prototype = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set; setter ? setter.call(element, desiredValue) : element.value = desiredValue;
          element.dispatchEvent(new Event('input', { bubbles: true })); element.dispatchEvent(new Event('change', { bubbles: true }));
        }
        element.blur();
        return element.value === desiredValue ? { status: 'filled' } : { status: 'failed', reason: 'value-rejected' };
      }, { selector: mapping.selector, desiredValue: desired });
    } catch {
      // Typing failed (overlay, animation, detached node). Set the value directly and fire the events a framework listens for.
      try {
        const fallback = await page.evaluate(({ selector, desiredValue }) => {
          const element = document.querySelector(selector); if (!element) return { status: 'failed', reason: 'field-not-found' };
          element.scrollIntoView?.({ block: 'center' }); element.focus();
          const prototype = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set; setter ? setter.call(element, desiredValue) : element.value = desiredValue;
          for (const name of ['input', 'change', 'blur']) element.dispatchEvent(new Event(name, { bubbles: true }));
          const digits = (value) => String(value ?? '').replace(/\D/g, '');
          const ok = element.value === desiredValue || (element.type === 'tel' && digits(element.value).endsWith(digits(desiredValue).slice(-10)));
          return ok ? { status: 'filled' } : { status: 'failed', reason: 'value-rejected' };
        }, { selector: mapping.selector, desiredValue: desired });
        return fallback;
      } catch { return { status: 'failed', reason: 'keyboard-entry-failed' }; }
    }
  }
  return page.evaluate(({ selector, desiredValue, optionValue, approvedCheckbox }) => {
    const element = document.querySelector(selector); if (!element) return { status: 'failed', reason: 'field-not-found' };
    const emit = (target) => { target.dispatchEvent(new Event('input', { bubbles: true })); target.dispatchEvent(new Event('change', { bubbles: true })); target.dispatchEvent(new Event('blur', { bubbles: true })); };
    if (element.tagName === 'SELECT') { const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set; setter ? setter.call(element, optionValue) : element.value = optionValue; emit(element); return element.value === optionValue ? { status: 'filled' } : { status: 'failed', reason: 'select-value-rejected' }; }
    if (element.type === 'checkbox') { if (!approvedCheckbox) return { status: 'skipped', reason: 'unsafe-checkbox' }; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set; setter ? setter.call(element, true) : element.checked = true; emit(element); return { status: 'filled' }; }
    if (element.type === 'radio') { const radios = element.name ? [...document.querySelectorAll('input[type="radio"]')].filter((radio) => radio.name === element.name) : [element]; const target = radios.find((radio) => normalizeValue(radio.value) === normalizeValue(desiredValue)); if (!target) return { status: 'failed', reason: 'radio-option-not-found' }; const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'checked')?.set; setter ? setter.call(target, true) : target.checked = true; emit(target); return { status: 'filled' }; }
    const prototype = element.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set; setter ? setter.call(element, String(desiredValue)) : element.value = String(desiredValue); emit(element); return element.value === String(desiredValue) ? { status: 'filled' } : { status: 'failed', reason: 'value-rejected' };
    function normalizeValue(value) { return String(value ?? '').trim().toLowerCase(); }
  }, { selector: mapping.selector, desiredValue: mapping.value, optionValue: selectedOption?.value, approvedCheckbox: type === 'checkbox' && isSafeCheckboxMapping(mapping) });
}

async function fillCustomDropdown(page, mapping, timeout) {
  await page.click(mapping.selector);
  const OPTIONS = '[role="option"],[data-option],.option';
  await page.waitForFunction((selector) => document.querySelector(selector), { timeout }, OPTIONS);
  // Clicks the visible option with this exact text; otherwise returns the texts on offer.
  const pick = (text) => page.evaluate(({ selector, wanted, trigger }) => {
    const items = [...document.querySelectorAll(selector)].filter((item) => item.getBoundingClientRect().height > 0);
    const option = items.find((item) => (item.textContent || '').trim().toLowerCase() === String(wanted).trim().toLowerCase());
    if (!option) return { status: 'failed', reason: 'custom-option-not-found', texts: items.map((item) => (item.textContent || '').trim()) };
    option.click(); document.querySelector(trigger)?.setAttribute('data-ca-chosen', (option.textContent || '').trim()); return { status: 'filled' };
  }, { selector: OPTIONS, wanted: text, trigger: mapping.selector });
  const exact = await pick(mapping.value);
  if (!exact?.texts) return exact;
  // Same rules as a normal dropdown, so e.g. "Online search" can pick "Google Search" for "How did you find us?".
  const chosen = resolveSelectOption({ ...mapping, field: { ...mapping.field, options: exact.texts.map((text) => ({ value: text, text })) } })?.text;
  if (chosen) return pick(chosen);
  await page.keyboard?.press('Escape'); return { status: 'failed', reason: 'custom-option-not-found' };
}

// Lists what a button dropdown offers, then closes it again.
export async function readDropdownOptions(page, selector) {
  try {
    await page.click(selector);
    await page.waitForFunction(() => document.querySelector('[role="option"]'), { timeout: 2000 });
    const texts = await page.evaluate(() => [...document.querySelectorAll('[role="option"]')].filter((item) => item.getBoundingClientRect().height > 0).map((item) => (item.textContent || '').trim()).filter(Boolean));
    await page.click(selector);
    return texts.map((text) => ({ value: text, text }));
  } catch { return []; }
}

// A "may we email you?" Yes/No question is often mandatory. Answering "No" declines the marketing and lets the form send.
async function declineMarketingRadios(page) {
  try {
    await page.evaluate(() => {
      const radios = [...document.querySelectorAll('input[type="radio"]')];
      for (const name of new Set(radios.map((radio) => radio.name).filter(Boolean))) {
        const group = radios.filter((radio) => radio.name === name);
        if (group.some((radio) => radio.checked)) continue;
        const labelOf = (radio) => (radio.labels?.[0]?.textContent || radio.value || '').trim();
        const no = group.find((radio) => /^no\b/i.test(labelOf(radio)));
        if (!no) continue;
        // The question is in the smallest wrapper that holds the whole group and more text than the option labels.
        let box = no.parentElement; const optionText = group.map(labelOf).join('').length;
        while (box && box !== document.body && !(group.every((radio) => box.contains(radio)) && box.textContent.replace(/\s+/g, '').length > optionText + 8)) box = box.parentElement;
        if (!box || box.querySelectorAll('input:not([type="hidden"]):not([type="radio"]),textarea,select').length) continue;
        if (/(?:receive|send you|sign up for|subscribe to).{0,40}(?:e-?mails?|news|updates|offers|promotions)|newsletter|mailing list|marketing/i.test(box.textContent)) no.click();
      }
    });
  } catch { /* optional step: never break the fill */ }
}

async function fillOne(page, mapping, timeout) {
  if (!mapping.selector || mapping.value === undefined || mapping.value === null) return { status: 'failed', reason: 'invalid-mapping' };
  try { await page.waitForSelector(mapping.selector, { visible: true, timeout }); }
  catch {
    const replacementSelector = await reidentifyField(page, mapping);
    if (!replacementSelector) return { status: 'pending', reason: 'field-not-found' };
    mapping.selector = replacementSelector;
    try { await page.waitForSelector(mapping.selector, { visible: true, timeout }); }
    catch { return { status: 'pending', reason: 'field-not-found' }; }
  }
  if (mapping.field?.isCustomDropdown) { try { return await fillCustomDropdown(page, mapping, timeout); } catch { return { status: 'pending', reason: 'custom-dropdown-not-ready' }; } }
  return fillNativeControl(page, mapping);
}

export async function ensureFieldsStillFilled({ page, mappings = [], timeout = 3000, settleMs = 1000, rounds = 2 } = {}) {
  if (!page || !mappings.length) return { refilled: [] };
  const bySelector = new Map(mappings.map((mapping) => [mapping.selector, mapping])); const refilled = new Set(); let invalid = [];
  for (let round = 0; round <= rounds; round += 1) {
    invalid = (await validateFilledValues(page, mappings)).filter((check) => !check.valid);
    if (!invalid.length) {
      if (round === rounds || settleMs <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, settleMs)); continue;
    }
    if (round === rounds) break;
    for (const check of invalid) {
      const mapping = bySelector.get(check.selector);
      if (mapping) {
        const previousSelector = mapping.selector;
        await fillOne(page, mapping, timeout);
        if (mapping.selector !== previousSelector) {
          bySelector.set(mapping.selector, mapping);
        }
        refilled.add(mapping.selector);
      }
    }
  }
  const invalidRequired = invalid.filter((check) => bySelector.get(check.selector)?.field?.required);
  if (invalidRequired.length && invalidRequired.every((check) => isPhoneMapping(bySelector.get(check.selector)))) throw phoneReview(invalidRequired.map((check) => ({ mapping: bySelector.get(check.selector), reason: 'value-mismatch' })));
  if (invalidRequired.length) throw new FormFillError(`Required field(s) did not retain the expected value before submit: ${invalidRequired.map((check) => `${fieldName(bySelector.get(check.selector))}${check.actual !== undefined ? ` (got "${String(check.actual).slice(0, 40)}")` : ''}`).join(', ')}.`, invalidRequired);
  return { refilled: [...refilled] };
}

export async function fillForm({ page, mappings = [], form, pageHasCaptcha = false, previousSubmissionUncertain = false, imageCaptchaSolvable = false, widgetCaptchaSolvable = false, mathCaptchaSolvable = false, discoverDynamicMappings, timeout = 3000 } = {}) {
  if (!page) throw new TypeError('A Puppeteer page is required.');
  if (form) assertSafeForAutomation({ form, mappings, pageHasCaptcha, previousSubmissionUncertain, imageCaptchaSolvable, widgetCaptchaSolvable, mathCaptchaSolvable });
  const known = new Map(mappings.map((mapping) => [mapping.selector, mapping])); const results = new Map(); let dynamicPasses = 0;
  for (let pass = 0; pass <= 2; pass += 1) {
    for (const mapping of [...known.values()]) {
      if (['filled','skipped'].includes(results.get(mapping.selector)?.status)) continue;
      const previousSelector = mapping.selector;
      const outcome = await fillOne(page, mapping, timeout);
      if (mapping.selector !== previousSelector) {
        known.delete(previousSelector);
        known.set(mapping.selector, mapping);
        results.delete(previousSelector);
      }
      results.set(mapping.selector, { mapping, ...outcome });
    }
    const pending = [...results.values()].filter((result) => result.status === 'pending');
    if ((!pending.length && !discoverDynamicMappings) || pass === 2) break;
    dynamicPasses += 1; const discovered = await discoverDynamicMappings?.({ pass: pass + 1, filled: [...results.values()] }) ?? [];
    for (const mapping of discovered) if (!known.has(mapping.selector)) known.set(mapping.selector, mapping);
  }

  // Automatically check required/consent checkboxes at the bottom of the form
  await autoClickBottomCheckboxes(page);
  await declineMarketingRadios(page);

  const all = [...results.values()]; const failed = all.filter((result) => ['failed','pending'].includes(result.status)); const requiredFailures = failed.filter((result) => result.mapping.field?.required);
  // A mandatory PHONE field the site would not accept (country code / format) needs a person, not a hard failure: it goes to
  // Manual Review and is saved to Settings -> Detected field suggestions, where an approved value for this site overrides the profile phone.
  const STALE = ['field-not-found', 'field-not-found-after-fill'];
  if (requiredFailures.length && requiredFailures.every((result) => isPhoneMapping(result.mapping) && !STALE.includes(result.reason))) throw phoneReview(requiredFailures);
  if (requiredFailures.length) throw new FormFillError(`Required field(s) could not be filled: ${requiredFailures.map(({ mapping, reason }) => `${fieldName(mapping)} (${reason})`).join(', ')}.`, requiredFailures.map(({ mapping, reason }) => ({ selector: mapping.selector, reason })));
  const filled = all.filter((result) => result.status === 'filled');
  let validation = await validateFilledValues(page, filled.map((result) => result.mapping));
  let invalidRequired = validation.filter((check) => !check.valid && known.get(check.selector)?.field?.required);
  if (invalidRequired.length) {
    for (const check of invalidRequired) { const mapping = known.get(check.selector); if (mapping) await fillOne(page, mapping, timeout); }
    validation = await validateFilledValues(page, filled.map((result) => result.mapping));
    invalidRequired = validation.filter((check) => !check.valid && known.get(check.selector)?.field?.required);
  }
  if (invalidRequired.length) throw new FormFillError(`Required field(s) did not retain the expected value: ${invalidRequired.map((check) => `${fieldName(known.get(check.selector) ?? { selector: check.selector })}${check.actual !== undefined ? ` (got "${String(check.actual).slice(0, 40)}")` : ''}`).join(', ')}.`, invalidRequired);
  return { filled, skipped: all.filter((result) => result.status === 'skipped'), failed, validation, dynamicPasses };
}