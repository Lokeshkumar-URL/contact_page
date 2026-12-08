import { ManualReviewError } from './manualReview.js';

const MIN_FORM_SCORE = 25;
let contactActionId = 0;

export function selectContactFormAction(candidates = []) {
  const actionPattern = /\b(?:get|request|see|book|schedule)\s+(?:a\s+)?demo\b|\b(?:contact|talk to)\s+sales\b|\bcontact us\b|\bgeneral inquiries?\b|\bget in touch\b|\breach out\b|\b(?:get|request|free)\s+(?:a\s+)?(?:free\s+)?(?:quote|estimate|consultation)\b|\bsend (?:us )?a message\b|\bemail us\b|\benquire now\b|\binquire now\b|\blet'?s talk\b|^\s*contact\s*$/i;
  const eligible = candidates.filter((candidate) => {
    if (!candidate.visible || candidate.disabled || candidate.insideForm) return false;
    if (candidate.tag === 'BUTTON' && candidate.type === 'submit') return false;
    if (candidate.tag === 'A' && candidate.href && !candidate.href.startsWith('#') && !/^javascript:\s*(?:void\s*\(0\)|;)\s*;?$/i.test(candidate.href)) return false;
    return actionPattern.test(`${candidate.text ?? ''} ${candidate.ariaLabel ?? ''}`);
  });
  return eligible[0]?.index ?? null;
}

export class FormNotFoundError extends Error {
  constructor(message = 'No reliable contact or quote form was found.') { super(message); this.name = 'FormNotFoundError'; this.code = 'FORM_NOT_FOUND'; this.stage = 'form_detection'; this.retryable = false; }
}

export function scoreForm(form) {
  const haystack = [form.id, form.name, form.action, form.ariaLabel, form.className, form.heading, form.text].filter(Boolean).join(' ').toLowerCase();
  let score = 0; const reasons = [];
  const add = (points, reason) => { score += points; reasons.push(reason); };
  if (/contact|quote|enquir|inquir|reach us|talk to us/.test(haystack)) add(35, 'contact-language');
  if (/search|newsletter|subscribe|login|sign in|comment/.test(haystack)) add(-45, 'non-contact-form');
  const fields = form.fields ?? [];
  const fieldText = fields.map((field) => [field.type, field.name, field.id, field.label, field.accessibleName, field.placeholder].join(' ')).join(' ').toLowerCase();
  if (/email/.test(fieldText)) add(18, 'email-field');
  if (/name/.test(fieldText)) add(12, 'name-field');
  if (/message|comment|enquir|inquir|details/.test(fieldText) || fields.some((field) => field.tag === 'textarea')) add(20, 'message-field');
  if (/company|organization|phone|mobile|subject/.test(fieldText)) add(8, 'contact-detail-field');
  if ((form.submitButtons ?? []).some((button) => /send|submit|contact|quote|enquir|request/.test(`${button.text} ${button.value}`.toLowerCase()))) add(12, 'contact-submit');
  const fillableCount = fields.filter((field) => field.fillable).length;
  if (fillableCount < 2) add(-25, 'too-few-fields');
  if (fillableCount >= 4) add(8, 'substantial-form');
  return { ...form, score, scoreReasons: reasons };
}

export function rankForms(forms = []) { return forms.map(scoreForm).sort((left, right) => right.score - left.score || left.index - right.index); }

export function selectContactForm(forms = []) {
  const ranked = rankForms(forms.filter((form) => form.visible !== false)); const selected = ranked[0];
  if (!selected || selected.score < MIN_FORM_SCORE) throw new FormNotFoundError();
  return { selected, ranked };
}

function analyzeForm(form) {
  const signals = form.multiStepSignals ?? {};
  return { ...form, hasCaptcha: Boolean(form.hasCaptcha), unsupportedMultiStep: Boolean(signals.hasNextControl && (signals.stepContainerCount > 1 || signals.hasProgress || signals.hiddenRequiredCount > 0)) };
}

async function revealContactForm(page, timeout) {
  const snapshot = await page.evaluate(() => {
    const isVisible = (element) => {
      const box = element.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return false;
      for (let current = element; current && current !== document.body; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      }
      return true;
    };
    const hasVisibleForm = [...document.forms].some((form) => {
      const fields = [...form.querySelectorAll('input:not([type="hidden"]),textarea,select')].filter(isVisible);
      const formText = `${form.innerText || ''} ${form.id} ${form.className} ${form.action}`.toLowerCase();
      return fields.length >= 2 && (fields.some((field) => field.tagName === 'TEXTAREA' || field.type === 'email') || /contact|demo|sales|quote|enquir|inquir/.test(formText));
    });
    const candidates = [...document.querySelectorAll('a[href],button,[role="button"]')].map((element, index) => ({
      index,
      tag: element.tagName,
      text: (element.innerText || element.textContent || '').replace(/\s+/g, ' ').trim(),
      ariaLabel: element.getAttribute('aria-label') || '',
      href: element.getAttribute('href') || '',
      type: (element.getAttribute('type') || (element.tagName === 'BUTTON' ? 'submit' : '')).toLowerCase(),
      visible: isVisible(element),
      disabled: Boolean(element.disabled || element.getAttribute('aria-disabled') === 'true'),
      insideForm: Boolean(element.closest('form')),
    }));
    return { hasVisibleForm, candidates };
  }, { operation: 'find-contact-form-cta' });
  if (!snapshot || snapshot.hasVisibleForm || !Array.isArray(snapshot.candidates)) return;
  const index = selectContactFormAction(snapshot.candidates);
  if (index === null) return;

  const token = String(++contactActionId);
  const marked = await page.evaluate(({ index: candidateIndex, token: candidateToken }) => {
    const element = [...document.querySelectorAll('a[href],button,[role="button"]')][candidateIndex];
    if (!element) return false;
    element.setAttribute('data-contact-automation-reveal', candidateToken);
    return true;
  }, { operation: 'mark-contact-form-cta', index, token });
  if (!marked) return;
  const selector = `[data-contact-automation-reveal="${token}"]`;
  // Opening the form is a best effort: a button that moved or is covered must not fail the whole website.
  try {
    await page.waitForSelector(selector, { visible: true, timeout: Math.min(timeout, 3000) });
    await page.click(selector);
  } catch { return; }
  if (typeof page.waitForFunction === 'function') {
    await page.waitForFunction(() => [...document.querySelectorAll('input:not([type="hidden"]),textarea,select')].some((element) => {
      const box = element.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return false;
      for (let current = element; current && current !== document.body; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') return false;
      }
      return true;
    }), { timeout: Math.min(timeout, 3000), polling: 200 }).catch(() => {});
  }
}

async function extractFormsFromContext(page, timeout) {
  if (!page) throw new TypeError('A Puppeteer page is required.');
  await revealContactForm(page, timeout);
  if (typeof page.waitForFunction === 'function') {
    try {
      await page.waitForFunction(() => [...document.forms].some((form) => {
        const fields = form.querySelectorAll('input:not([type="hidden"]),textarea,select').length;
        const text = `${form.innerText || ''} ${form.id} ${form.className} ${form.action}`.toLowerCase();
        return fields >= 2 && (form.querySelector('textarea') || /contact|message|quote|enquir|inquir|sales/.test(text));
      }) || [...document.querySelectorAll('textarea,input[type="email"]')].some((field) => !field.closest('form')), { timeout, polling: 250 });
    } catch { /* Extract the available forms and report a typed failure below. */ }
  }
  const extracted = await page.evaluate(() => {
    const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
    const textFromIds = (ids) => clean(String(ids ?? '').split(/\s+/).map((id) => document.getElementById(id)?.textContent).filter(Boolean).join(' '));
    const labelText = (label) => { const copy = label.cloneNode(true); copy.querySelectorAll('select,option,textarea,script,style').forEach((node) => node.remove()); return copy.textContent; };
    const getLabel = (control) => clean(control.labels?.length ? [...control.labels].map(labelText).join(' ') : control.closest('label') ? labelText(control.closest('label')) : '');
    const accessibleName = (control) => clean(control.getAttribute('aria-label') || textFromIds(control.getAttribute('aria-labelledby')) || getLabel(control) || control.getAttribute('placeholder') || control.getAttribute('name'));
    const isFieldVisible = (control) => {
      const box = control.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) return false;
      for (let element = control; element && element !== document.body; element = element.parentElement) {
        const style = getComputedStyle(element);
        // Elfsight floating-label widgets keep real fields transparent until focused. Only that widget is excused:
        // elsewhere a transparent field is often a spam trap that must stay empty.
        const floatingLabel = style.opacity === '0' && element.classList.contains('es-text-control-base-input-wrapper');
        if (style.visibility === 'hidden' || style.display === 'none' || (style.opacity === '0' && !floatingLabel)) return false;
      }
      return true;
    };
    // Only CAPTCHAs a person must interact with block automation. Invisible reCAPTCHA v3 / invisible
    // hCaptcha are scored by the site itself on submit, exactly as for any visitor.
    const captchaSelector = 'iframe[src*="recaptcha"],iframe[src*="hcaptcha"],iframe[src*="turnstile"],iframe[src*="challenges.cloudflare.com"],.g-recaptcha,.h-captcha,.cf-turnstile,[data-sitekey]';
    const isVisible = (element) => { const box = element.getBoundingClientRect(); const style = getComputedStyle(element); return box.width > 20 && box.height > 20 && style.visibility !== 'hidden' && style.display !== 'none' && style.opacity !== '0'; };
    const isInvisibleCaptcha = (element) => /size=invisible|\/bframe/.test(element.getAttribute('src') || '') || element.getAttribute('data-size') === 'invisible' || Boolean(element.closest('.grecaptcha-badge,[data-size="invisible"]'));
    const interactiveCaptchas = (root) => [...root.querySelectorAll(captchaSelector)].filter((element) => !isInvisibleCaptcha(element) && isVisible(element));
    const pageHasCaptcha = interactiveCaptchas(document).length > 0;
    const captchaKind = (root) => { const found = interactiveCaptchas(root).map((element) => `${element.className} ${element.getAttribute('src') || ''}`).join(' '); return /turnstile|cloudflare/.test(found) ? 'turnstile' : /hcaptcha|h-captcha/.test(found) ? 'hcaptcha' : found ? 'recaptcha' : null; };
    // Many modern sites build contact forms from <div>s without a <form> element; treat the smallest
    // container holding the message/email field, two or more inputs, and a button as a form.
    const containers = [...document.forms];
    for (const anchor of document.querySelectorAll('textarea,input[type="email"]')) {
      if (anchor.closest('form')) continue;
      let node = anchor.parentElement;
      for (let depth = 0; node && node !== document.body && depth < 8; depth += 1, node = node.parentElement) {
        if (node.querySelectorAll('input:not([type="hidden"]),textarea,select').length >= 2 && node.querySelector('button,input[type="submit"],input[type="button"],[role="button"]')) break;
      }
      if (node && node !== document.body && !containers.some((existing) => existing === node || existing.contains(node) || node.contains(existing))) containers.push(node);
    }
    const pageText = clean(document.body?.innerText).toLowerCase();
    const unsupportedScheduling = /what time works best|select (?:your )?(?:preferred )?date.{0,80}time|meeting duration|choose a time|schedule (?:your |a )?(?:free )?demo/.test(pageText);
    const regionRestricted = /(?:your|this) location (?:appears to be |is )?outside (?:of )?(?:weave'?s|our|the) service area/.test(pageText);
    const forms = containers.map((form, formIndex) => {
      form.setAttribute('data-contact-automation-form', String(formIndex));
      const formSelector = form.id ? `#${CSS.escape(form.id)}` : `[data-contact-automation-form="${formIndex}"]`;
      // Prefer selectors that survive a re-render: a unique #id, then a unique [name], and only then the injected
      // data-attribute (which a framework re-render removes, leaving a stale selector).
      const uniqueSelector = (selector) => { try { return document.querySelectorAll(selector).length === 1; } catch { return false; } };
      const selectorFor = (control, type, fieldIndex) => {
        // Wix renumbers a dropdown button's id after every choice; its label reference stays the same.
        const labelledBy = type === 'combobox' && control.tagName === 'BUTTON' && control.getAttribute('aria-labelledby');
        if (labelledBy) { const byLabel = `button[aria-labelledby="${CSS.escape(labelledBy)}"]`; if (uniqueSelector(byLabel)) return byLabel; }
        if (control.id) { const byId = `#${CSS.escape(control.id)}`; if (uniqueSelector(byId)) return byId; }
        const name = control.getAttribute('name');
        if (name) {
          const byName = `[name="${CSS.escape(name)}"]${['radio','checkbox'].includes(type) && control.value ? `[value="${CSS.escape(control.value)}"]` : ''}`;
          if (uniqueSelector(byName)) return byName;
          if (uniqueSelector(`${formSelector} ${byName}`)) return `${formSelector} ${byName}`;
        }
        return `[data-contact-automation-field="${formIndex}-${fieldIndex}"]`;
      };
      const controls = [...form.querySelectorAll('input,textarea,select,button,[role="button"]')].filter((control) => control.tagName !== 'BUTTON' || !control.closest('[role="listbox"],[role="menu"]'));
      // Wix builds its dropdowns from a <button>, with no <select> or <input> behind it.
      const isButtonDropdown = (control) => control.matches('button[data-hook="dropdown-base"][role="combobox"]') && !/country code|dial/i.test(control.getAttribute('aria-label') || '');
      const fieldElements = controls.filter((control) => isButtonDropdown(control) || (['INPUT','TEXTAREA','SELECT'].includes(control.tagName) && !['submit','button','reset','image'].includes((control.getAttribute('type') || '').toLowerCase())));
      const fields = fieldElements.map((control, fieldIndex) => {
        const tag = control.tagName.toLowerCase(); const type = tag === 'input' ? control.type || 'text' : tag === 'button' ? 'combobox' : tag; // the browser reads unknown types ("shortText") as text
        const groupLabel = clean(control.closest('fieldset')?.querySelector('legend')?.textContent || control.closest('[role="group"],[role="radiogroup"]')?.getAttribute('aria-label'));
        const visible = isFieldVisible(control);
        control.setAttribute('data-contact-automation-field', `${formIndex}-${fieldIndex}`);
        return {
          index: fieldIndex, selector: selectorFor(control, type, fieldIndex),
          tag, type, name: control.getAttribute('name') || '', id: control.id || '', label: getLabel(control) || (tag === 'button' ? textFromIds(control.getAttribute('aria-labelledby')) : ''), groupLabel, accessibleName: accessibleName(control),
          placeholder: control.getAttribute('placeholder') || '', autocomplete: control.getAttribute('autocomplete') || '', ariaDescribedBy: control.getAttribute('aria-describedby') || '',
          required: control.required || control.getAttribute('aria-required') === 'true' || /(?:\*|\(required\)|\[required\])\s*$/i.test(getLabel(control) || (tag === 'button' ? textFromIds(control.getAttribute('aria-labelledby')) : '') || control.getAttribute('aria-label') || control.getAttribute('placeholder') || ''), disabled: control.disabled, readOnly: control.readOnly, visible, checked: ['checkbox','radio'].includes(type) ? control.checked : undefined,
          fillable: visible && !control.disabled && !control.readOnly && !['hidden','submit','button','reset','image','file'].includes(type), isCustomDropdown: control.getAttribute('role') === 'combobox' || control.getAttribute('aria-haspopup') === 'listbox',
          options: tag === 'select' ? [...control.options].map((option) => ({ value: option.value, text: clean(option.textContent), disabled: option.disabled })) : [],
        };
      });
      const isRealSubmit = (control) => control.tagName === 'BUTTON' ? (control.getAttribute('type') || 'submit').toLowerCase() === 'submit' : control.tagName === 'INPUT' && ['submit','image'].includes((control.getAttribute('type') || '').toLowerCase());
      // JavaScript-driven forms often use type="button" or role="button"; accept those only when no real submit exists and the label clearly submits.
      const scriptSubmitText = /\b(send|submit)\b|get in touch|contact us|request (?:a )?(?:quote|demo|info|information|callback)|book (?:a )?demo|get (?:a )?quote/i;
      const realSubmits = controls.filter(isRealSubmit);
      // ASP.NET / DotNetNuke and older sites submit through a link styled as a button,
      // e.g. <a href="javascript:__doPostBack(...)">Submit</a>; accept those when the label clearly submits.
      const linkSubmitText = /^(submit|send|send message|send enquiry|send inquiry|submit form|submit message|submit request|send request)$/i;
      const scriptLinks = [...form.querySelectorAll('a[href^="javascript:" i],a[onclick]')].filter((link) => !controls.includes(link) && linkSubmitText.test(clean(link.textContent || link.getAttribute('aria-label'))));
      const scriptControls = [...controls, ...scriptLinks].filter((control) => (control.tagName === 'BUTTON' || control.tagName === 'A' || control.getAttribute('role') === 'button' || (control.tagName === 'INPUT' && control.type === 'button')) && scriptSubmitText.test(clean(control.textContent || control.value || control.getAttribute('aria-label'))));
      const submitButtons = (realSubmits.length ? realSubmits : scriptControls).map((button, index) => {
        button.setAttribute('data-contact-automation-submit', `${formIndex}-${index}`);
        const selector = button.id ? `#${CSS.escape(button.id)}` : `[data-contact-automation-submit="${formIndex}-${index}"]`;
        return { index, selector, text: clean(button.textContent), value: button.value || '', id: button.id || '', name: button.getAttribute('name') || '', disabled: button.disabled, accessibleName: accessibleName(button) };
      });
      // Text/image CAPTCHA: a text input labelled as a CAPTCHA/security code plus a small image near it.
      const captchaText = /captcha|security code|verification code|security check|anti[- ]?spam code|enter (?:the )?(?:code|characters|text|letters)|type (?:the )?(?:code|characters|text|letters)|code (?:shown|above|below)/i;
      const isCodeInput = (control) => { const type = (control.getAttribute('type') || 'text').toLowerCase(); return control.tagName === 'INPUT' && ['text','tel','number',''].includes(type) && !control.disabled && !control.readOnly; };
      // Text that belongs to this input only: the element right before it, or its own wrapper when it wraps no other field.
      const nearbyText = (control) => {
        const previous = control.previousElementSibling; const parent = control.parentElement;
        const previousText = previous && !previous.matches('input,textarea,select') && !previous.querySelector('input,textarea,select') ? clean(previous.innerText || previous.textContent) : '';
        const parentText = parent && parent.querySelectorAll('input:not([type="hidden"]),textarea,select').length === 1 ? clean(parent.innerText || parent.textContent) : '';
        return `${previousText} ${parentText}`.slice(0, 200);
      };
      const captchaNameToken = /(^|[^a-z])(cpt|capt|captcha|securitycode|security_code|verifycode|verify_code|vcode)([^a-z]|$)/i;
      let captchaFieldIndex = fieldElements.findIndex((control) => isCodeInput(control) && (captchaText.test([control.getAttribute('name'), control.id, control.className, control.getAttribute('placeholder'), control.getAttribute('aria-label'), getLabel(control)].filter(Boolean).join(' ')) || captchaNameToken.test(`${control.getAttribute('name') || ''} ${control.id}`)));
      if (captchaFieldIndex < 0) captchaFieldIndex = fieldElements.findIndex((control) => isCodeInput(control) && captchaText.test(nearbyText(control)));
      // Last resort: a short code box (maxlength <= 10) sharing a wrapper with an image explicitly marked as a CAPTCHA.
      if (captchaFieldIndex < 0) captchaFieldIndex = fieldElements.findIndex((control) => {
        const maxLength = Number(control.getAttribute('maxlength') || 0);
        return isCodeInput(control) && maxLength > 0 && maxLength <= 10 && Boolean(control.parentElement?.querySelector('img[alt*="captcha" i],img[src*="captcha" i],img[id*="captcha" i]'));
      });
      let imageCaptcha = null;
      if (captchaFieldIndex >= 0) {
        const input = fieldElements[captchaFieldIndex];
        const plausible = (element) => {
          const box = element.getBoundingClientRect();
          // An image still downloading reports 0x0; accept it when it is explicitly a CAPTCHA image.
          if (element.tagName === 'IMG' && !element.complete && /captcha/i.test(`${element.getAttribute('src')} ${element.alt} ${element.id} ${element.className}`)) return true;
          return box.width >= 40 && box.width <= 400 && box.height >= 15 && box.height <= 150;
        };
        const near = []; let container = input.parentElement;
        for (let depth = 0; container && depth < 4 && container !== form.parentElement; depth += 1, container = container.parentElement) near.push(...container.querySelectorAll('img,canvas'));
        const candidates = [...form.querySelectorAll('img[id*="captcha" i],img[src*="captcha" i],img[alt*="captcha" i],img[class*="captcha" i],canvas[id*="captcha" i],canvas[class*="captcha" i]'), ...near];
        const image = candidates.find(plausible);
        if (image) {
          image.setAttribute('data-contact-automation-captcha', String(formIndex));
          fields[captchaFieldIndex].isCaptcha = true;
          imageCaptcha = { inputSelector: fields[captchaFieldIndex].selector, imageSelector: `[data-contact-automation-captcha="${formIndex}"]` };
        }
      }
      // Math CAPTCHA: a short input next to a small arithmetic question ("What is 3 + 4?", "seven plus two =").
      // The question text is returned to Node, which parses it safely; nothing in the page is evaluated.
      const mathHint = /what is|what's|solve|sum|math|calculate|captcha|answer|result|security question|are you human|prove you|=\s*\??|\?\s*$/i;
      const mathPattern = /\b(\d{1,3}|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\s*(\+|plus|added to|-|−|–|minus|less|x|×|\*|times|multiplied by|\/|÷|divided by)\s*(\d{1,3}|zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty)\b/i;
      const questionFor = (control) => {
        const ownText = [getLabel(control), control.getAttribute('placeholder'), control.getAttribute('aria-label')].filter(Boolean).join(' ');
        // Only text that belongs to this field: its own wrapper (if it wraps no other field) or the element just before it.
        const parent = control.parentElement;
        const containerText = parent && parent.querySelectorAll('input:not([type="hidden"]),textarea,select').length === 1 ? clean(parent.innerText || parent.textContent).slice(0, 160) : '';
        const previous = control.previousElementSibling; const previousText = previous && !previous.matches('input,textarea,select') && !previous.querySelector('input,textarea,select') ? clean(previous.innerText || previous.textContent).slice(0, 160) : '';
        return [ownText, previousText, containerText].map(clean).find((text) => text && text.length <= 160 && mathPattern.test(text) && mathHint.test(text)) || '';
      };
      let mathCaptcha = null;
      fieldElements.forEach((control, index) => {
        if (mathCaptcha || control.tagName !== 'INPUT' || !['text','number',''].includes((control.getAttribute('type') || 'text').toLowerCase())) return;
        if (imageCaptcha && fields[index].selector === imageCaptcha.inputSelector) return;
        const question = questionFor(control);
        if (question) { fields[index].isCaptcha = true; mathCaptcha = { inputSelector: fields[index].selector, question }; }
      });
      // An image CAPTCHA whose instructions ask for a calculation shows a sum as a picture ("3 + 4 =").
      if (imageCaptcha) {
        const input = fieldElements[captchaFieldIndex];
        const instructions = clean([getLabel(input), input.getAttribute('placeholder'), input.parentElement?.innerText].filter(Boolean).join(' ')).slice(0, 200);
        if (/solve|sum|math|calculat|result of|answer to|add the|arithmetic/i.test(instructions)) imageCaptcha.math = true;
      }
      const nextControls = controls.filter((control) => /^(next|continue|proceed)$/i.test(clean(control.textContent || control.value || control.getAttribute('aria-label'))));
      const stepContainers = form.querySelectorAll('[data-step],.form-step,.step-pane,[aria-label*="step" i]');
      const hiddenRequiredCount = fields.filter((field) => field.required && !field.visible).length;
      const heading = clean(form.querySelector('h1,h2,h3,legend,[role="heading"]')?.textContent);
      const validationMessages = [...form.querySelectorAll('[role="alert"],[aria-live],.error,.invalid-feedback,.field-error')].map((element) => clean(element.textContent)).filter(Boolean).slice(0, 20);
      return {
        index: formIndex, selector: formSelector, id: form.id || '', name: form.getAttribute('name') || '',
        action: form.action || '', method: (form.method || 'get').toLowerCase(), ariaLabel: form.getAttribute('aria-label') || '', className: form.className || '', heading, text: clean(form.innerText).slice(0, 500),
        fields, submitButtons, validationMessages, hasCaptcha: interactiveCaptchas(form).length > 0, captchaKind: captchaKind(form), imageCaptcha, mathCaptcha, formless: form.tagName !== 'FORM', visible: fields.some((field) => field.visible),
        multiStepSignals: { hasNextControl: nextControls.length > 0, stepContainerCount: stepContainers.length, hasProgress: Boolean(form.querySelector('progress,[role="progressbar"],[aria-label*="step" i]')), hiddenRequiredCount },
      };
    });
    return { forms, pageHasCaptcha, pageCaptchaKind: captchaKind(document), unsupportedScheduling, regionRestricted };
  });
  if (extracted.regionRestricted) throw new ManualReviewError([{ code: 'REGION_RESTRICTION', message: 'The site reports that this location is outside its service area; its demo form is unavailable.' }]);
  const analyzed = extracted.forms.map(analyzeForm);
  if (!analyzed.length && extracted.unsupportedScheduling) throw new ManualReviewError([{ code: 'UNSUPPORTED_MULTI_STEP', message: 'The page uses a date/time scheduling flow that requires an explicitly approved appointment slot.', selector: '' }]);
  const { selected, ranked } = selectContactForm(analyzed);
  return { forms: ranked, selectedForm: selected, pageHasCaptcha: extracted.pageHasCaptcha, hasCaptcha: extracted.pageHasCaptcha || selected.hasCaptcha, captchaKind: selected.captchaKind ?? extracted.pageCaptchaKind ?? null, unsupportedMultiStep: selected.unsupportedMultiStep, context: page, frameUrl: typeof page.url === 'function' ? page.url() : '' };
}

const NAVIGATION_RACE = /execution context was destroyed|cannot find context|frame (?:was )?detached|detached frame|target closed|navigat/i;
async function extractWithNavigationRetry(context, timeout, attempts = 3) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try { return await extractFormsFromContext(context, timeout); }
    catch (error) {
      if (error instanceof FormNotFoundError || error instanceof ManualReviewError || !NAVIGATION_RACE.test(error?.message ?? '')) throw error;
      lastError = error;
      // The page is redirecting or reloading: wait for it to settle, then extract again from the new document.
      if (typeof context.waitForFunction === 'function') await context.waitForFunction(() => document.readyState === 'complete', { timeout: 8000, polling: 200 }).catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 600 * attempt));
    }
  }
  throw lastError;
}

const FORM_FRAME_URL = /emailmeform|hubspot|hsforms|jotform|typeform|formstack|marketo|pardot|salesforce|wufoo|cognitoforms|zohopublic|forms\.zoho|123formbuilder|paperform|tally\.so|formsite|pipedrive|webforms|forms\.|honeybook|filesusr\.com\/html/i;
const FORM_FRAME_HINT = /\bform\b|hsforms|hubspot/i;
const NON_FORM_FRAME_URL = /recaptcha|hcaptcha|challenges\.cloudflare|youtube|vimeo|google\.com\/maps|maps\.google|doubleclick|googletagmanager|googlesyndication|facebook|twitter|linkedin\.com\/(?!.*form)|stripe|intercom|drift|zendesk|hotjar|calendly/i;

// Many sites (HubSpot, Marketo, Pardot embeds) only build the form once it is scrolled into view.
async function scrollThroughPage(page) {
  if (typeof page.evaluate !== 'function') return false;
  try {
    return await page.evaluate(async () => {
      const pause = () => new Promise((resolve) => setTimeout(resolve, 250));
      const step = Math.max(400, window.innerHeight * 0.8);
      for (let y = 0, count = 0; y < document.documentElement.scrollHeight && count < 25; y += step, count += 1) { window.scrollTo(0, y); await pause(); }
      window.scrollTo(0, document.documentElement.scrollHeight); await pause(); await pause();
      return true;
    }) === true;
  } catch { return false; }
}

async function collectForms(page, timeout) {
  const contexts = [{ context: page, timeout }];
  if (typeof page.frames === 'function') {
    const main = page.mainFrame?.();
    for (const frame of page.frames()) {
      const url = frame.url?.() ?? '';
      if (frame === main || NON_FORM_FRAME_URL.test(url)) continue;
      let frameHint = typeof frame.name === 'function' ? frame.name() : '';
      if (/^about:(?:blank|srcdoc)(?:#.*)?$/i.test(url)) {
        if (typeof frame.frameElement !== 'function') continue;
        let element = null;
        try { element = await frame.frameElement(); } catch { element = null; }
        if (!element) continue; // the frame was detached while the page was loading
        try {
          frameHint += ` ${await element.evaluate((iframe) => [
            iframe.id,
            iframe.getAttribute('name'),
            iframe.title,
            iframe.className,
            iframe.getAttribute('src'),
          ].filter(Boolean).join(' '))}`;
        } catch { continue; } finally {
          await element.dispose?.().catch(() => {});
        }
        if (!FORM_FRAME_HINT.test(frameHint)) continue;
      } else if (!/^https?:/i.test(url)) continue;
      // Known form providers get the full wait; any other embedded frame gets a quick look.
      if (contexts.length < 10) contexts.push({
        context: frame,
        timeout: FORM_FRAME_URL.test(`${url} ${frameHint}`) || FORM_FRAME_HINT.test(frameHint) ? timeout : Math.min(timeout, 1500),
      });
    }
  }
  const candidates = [];
  for (const { context, timeout: contextTimeout } of contexts) {
    try { candidates.push(await extractWithNavigationRetry(context, contextTimeout)); }
    catch (error) { if (!(error instanceof FormNotFoundError) && context === page) throw error; }
  }
  return candidates;
}

export async function extractForms({ page, timeout = 5000 } = {}) {
  if (!page) throw new TypeError('A Puppeteer page is required.');
  let candidates = await collectForms(page, timeout);
  // Nothing yet: scroll to trigger lazy-loaded forms and look once more (frames are listed again).
  if (!candidates.length && await scrollThroughPage(page)) candidates = await collectForms(page, timeout);
  if (!candidates.length) throw new FormNotFoundError();
  return candidates.sort((left,right)=>right.selectedForm.score-left.selectedForm.score)[0];
}