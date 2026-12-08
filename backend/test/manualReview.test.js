import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ManualReviewError, assertSafeForAutomation, findManualReviewReasons } from '../src/services/browser/manualReview.js';

const field = (selector, type, label, extra = {}) => ({ selector, type, label, fillable: !['file','password'].includes(type), required: false, ...extra });

test('all unsafe form categories produce explicit manual-review reasons', () => {
  const form = { hasCaptcha: true, unsupportedMultiStep: true, fields: [
    field('#marketing', 'text', 'Subscribe to marketing', { required: true }), field('#terms', 'text', 'I agree to legal terms', { required: true }),
    field('#upload', 'file', 'Upload brief', { required: true }), field('#password', 'password', 'Account password'),
    field('#card', 'text', 'Credit card number', { required: true }), field('#unknown', 'text', 'Reference', { required: true, fillable: true }),
  ] };
  const codes = findManualReviewReasons({ form, previousSubmissionUncertain: true }).map((reason) => reason.code);
  assert.deepEqual(new Set(codes), new Set(['CAPTCHA','UNSUPPORTED_MULTI_STEP','UNCERTAIN_PREVIOUS_SUBMISSION','MARKETING_CONSENT','LEGAL_DECLARATION','FILE_UPLOAD','LOGIN_REQUIRED','PAYMENT_FIELD','AMBIGUOUS_REQUIRED_FIELD']));
});

test('complete ordinary forms pass the safety gate', () => {
  const form = { fields: [field('#email', 'email', 'Email address', { required: true, fillable: true })] };
  assert.deepEqual(assertSafeForAutomation({ form, mappings: [{ selector: '#email', value: 'person@example.com', confidence: 1 }] }), { safe: true, reasons: [] });
});

test('CAPTCHA and legal consent stop with the existing MANUAL_REVIEW code', () => {
  assert.throws(() => assertSafeForAutomation({ form: { hasCaptcha: true, fields: [field('#terms', 'checkbox', 'Accept terms')] } }), (error) => error instanceof ManualReviewError && error.code === 'MANUAL_REVIEW' && error.retryable === false);
});

test('manual review reports the exact unresolved required field', () => {
  assert.throws(() => assertSafeForAutomation({ form: { fields: [field('#purpose', 'select', 'What can we help you with?', { required: true, fillable: true })] }, mappings: [] }), (error) => error instanceof ManualReviewError && /What can we help you with/.test(error.message) && error.reasons[0].code === 'AMBIGUOUS_REQUIRED_FIELD');
});

test('required safe checkboxes can reach the automatic click step, but marketing opt-ins still need review', () => {
  const confirmEmail = field('#confirm-email', 'checkbox', 'Confirm Email', { required: true, fillable: true });
  assert.deepEqual(findManualReviewReasons({ form: { fields: [confirmEmail] }, mappings: [] }), []);

  const newsletter = field('#newsletter', 'checkbox', 'Subscribe to newsletter', { required: true, fillable: true });
  assert.ok(findManualReviewReasons({ form: { fields: [newsletter] }, mappings: [] }).some((reason) => reason.code === 'AMBIGUOUS_REQUIRED_FIELD'));
});

test('OPTIONAL upload, payment, consent and unmapped fields never trigger manual review', () => {
  const form = { fields: [
    field('#email', 'email', 'Email address', { required: true, fillable: true }),
    field('#card', 'text', 'Credit card number'), field('#cvv', 'text', 'CVV'), field('#billing', 'text', 'Billing address'),
    field('#upload', 'file', 'Upload brief'), field('#legal', 'text', 'Legal declaration'), field('#news', 'text', 'Newsletter'),
    field('#other', 'text', 'Anything else?', { fillable: true }),
  ] };
  assert.deepEqual(findManualReviewReasons({ form, mappings: [{ selector: '#email', value: 'a@b.co', confidence: 1 }] }), []);
});

test('MANDATORY payment/upload fields and any login field still trigger manual review', () => {
  const codes = (fields) => findManualReviewReasons({ form: { fields } }).map((reason) => reason.code);
  assert.ok(codes([field('#card', 'text', 'Card number', { required: true })]).includes('PAYMENT_FIELD'));
  assert.ok(codes([field('#up', 'file', 'Resume', { required: true })]).includes('FILE_UPLOAD'));
  assert.ok(codes([field('#pw', 'password', 'Password')]).includes('LOGIN_REQUIRED'));
});
