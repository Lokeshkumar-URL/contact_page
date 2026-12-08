const MARKETING = /newsletter|subscribe|opt[ -]?in/;
const LEGAL = /terms|conditions|privacy|legal|declaration|certif|authorize|consent|agree|acknowledge/;
const LOGIN = /login|log in|sign in|account password|member portal/;
const PAYMENT = /payment|credit card|debit card|card number|cvv|cvc|billing|expiry|expiration/;
const UNSAFE_CHECKBOX = /newsletter|subscribe|opt[ -]?in|updates/;

export class ManualReviewError extends Error {
  constructor(reasons, message = `Manual review required: ${reasons.map((reason) => `${reason.code}: ${reason.message}`).join('; ')}`) {
    super(message); this.name = 'ManualReviewError'; this.code = 'MANUAL_REVIEW'; this.stage = 'safety_review'; this.retryable = false; this.reasons = reasons; this.details = reasons;
  }
}

const fieldText = (field = {}) => [field.label, field.groupLabel, field.accessibleName, field.name, field.id, field.placeholder].filter(Boolean).join(' ').toLowerCase();
const isAutoCheckableRequiredCheckbox = (field = {}) => String(field.type ?? '').toLowerCase() === 'checkbox'
  && field.required === true
  && !UNSAFE_CHECKBOX.test(fieldText(field));

export function findManualReviewReasons({ form = {}, mappings = [], pageHasCaptcha = false, previousSubmissionUncertain = false, imageCaptchaSolvable = false, widgetCaptchaSolvable = false, mathCaptchaSolvable = false, captchaKind = null } = {}) {
  const reasons = [];
  const fields = form.fields ?? [];
  const add = (code, message, selector = '') => { if (!reasons.some((reason) => reason.code === code && reason.selector === selector)) reasons.push({ code, message, selector }); };
  const widgetLabel = { recaptcha: 'reCAPTCHA v2 (checkbox)', hcaptcha: 'hCaptcha', turnstile: 'Cloudflare Turnstile' }[form.captchaKind ?? captchaKind] ?? 'reCAPTCHA v2 (checkbox)';
  if ((pageHasCaptcha || form.hasCaptcha) && !widgetCaptchaSolvable) add('CAPTCHA', `${widgetLabel} detected – needs a person. Run in Visible browser mode to complete it by hand.`);
  if (form.mathCaptcha && !mathCaptchaSolvable) add('CAPTCHA', `Math CAPTCHA detected ("${String(form.mathCaptcha.question).slice(0, 60)}") – automatic answers are disabled or the question could not be read.`, form.mathCaptcha.inputSelector);
  const imageCaptchaSelector = form.imageCaptcha?.inputSelector;
  if (imageCaptchaSelector && !imageCaptchaSolvable) add('CAPTCHA', `${form.imageCaptcha.math ? 'Math' : 'Text'} CAPTCHA detected – needs a person (set FASTCAPTCHA_API_KEY to solve it automatically).`, imageCaptchaSelector);
  if (form.unsupportedMultiStep) add('UNSUPPORTED_MULTI_STEP', 'The form uses an unsupported multi-step flow.');
  if (previousSubmissionUncertain) add('UNCERTAIN_PREVIOUS_SUBMISSION', 'A previous submission may have occurred.');
  for (const field of fields) {
    const text = fieldText(field); const selector = field.selector ?? '';
    // A login form is not a contact form, so credentials always stop the run, mandatory or not.
    if (field.type === 'password' || LOGIN.test(text)) add('LOGIN_REQUIRED', 'Login or account credentials are required.', selector);
    // Only MANDATORY fields can force a manual review. An optional upload, payment, consent or declaration field is simply
    // left empty (it is never auto-filled, see fieldMapper), so the form can still be submitted and reach Success.
    if (field.required !== true) continue;
    if (field.type === 'file') add('FILE_UPLOAD', 'File uploads require manual review.', selector);
    if (PAYMENT.test(text) || ['cc-number','cc-csc','cc-exp','cc-exp-month','cc-exp-year'].includes(field.autocomplete)) add('PAYMENT_FIELD', 'Payment information must never be filled automatically.', selector);

    // NOTE: Checkboxes are excluded from triggering marketing or legal manual review stops
    // so that formFiller.js can automatically click them instead.
    if (field.type !== 'checkbox' && field.type !== 'radio') {
      if (MARKETING.test(text)) add('MARKETING_CONSENT', 'Marketing consent will not be accepted automatically.', selector);
      if (LEGAL.test(text)) add('LEGAL_DECLARATION', 'Legal consent or declarations require a person.', selector);
    }
  }
  const mappedSelectors = new Set(mappings.filter((mapping) => mapping.value !== undefined && mapping.value !== null && mapping.value !== '').map((mapping) => mapping.selector));
  for (const field of fields.filter((candidate) => candidate.required && candidate.fillable !== false && !isAutoCheckableRequiredCheckbox(candidate) && !(candidate.isCaptcha || (imageCaptchaSelector && candidate.selector === imageCaptchaSelector)))) {
    const mapping = mappings.find((candidate) => candidate.selector === field.selector);
    if (!mappedSelectors.has(field.selector) || mapping?.ambiguous === true || (Number.isFinite(mapping?.confidence) && mapping.confidence < 0.8)) { const name=field.label||field.groupLabel||field.accessibleName||field.name||field.id||field.selector; add('AMBIGUOUS_REQUIRED_FIELD', `Required field "${name}" could not be mapped with confidence.`, field.selector); }
  }
  return reasons;
}

export function assertSafeForAutomation(context) {
  const reasons = findManualReviewReasons(context);
  if (reasons.length) throw new ManualReviewError(reasons);
  return { safe: true, reasons: [] };
}

// Shared protection rules. The field-suggestion registry and the field mapper use this so that a field the
// safety review would stop on is never offered for approval, and the operator is told why.
export function getProtectedFieldReason(field = {}) {
  const text = fieldText(field); const type = String(field.type ?? '').toLowerCase();
  if (field.isCaptcha || /captcha|recaptcha|hcaptcha|turnstile/.test(text)) return { code: 'PROTECTED_CAPTCHA', message: 'CAPTCHA fields are never filled automatically.' };
  if (type === 'password' || /passcode|password/.test(text) || LOGIN.test(text)) return { code: 'PROTECTED_LOGIN', message: 'Login or password fields are never filled automatically.' };
  if (PAYMENT.test(text) || ['cc-number','cc-csc','cc-exp','cc-exp-month','cc-exp-year'].includes(field.autocomplete)) return { code: 'PROTECTED_PAYMENT', message: 'Payment details are never filled automatically.' };
  if (type === 'file') return { code: 'PROTECTED_FILE', message: 'File uploads need a person.' };
  if (type === 'checkbox') return { code: 'PROTECTED_CHOICE', message: 'Checkbox and consent choices are not stored as suggestions.' };
  if (MARKETING.test(text)) return { code: 'PROTECTED_MARKETING', message: 'Marketing consent is never accepted automatically.' };
  if (LEGAL.test(text)) return { code: 'PROTECTED_LEGAL', message: 'Legal consent or declarations need a person.' };
  return null;
}