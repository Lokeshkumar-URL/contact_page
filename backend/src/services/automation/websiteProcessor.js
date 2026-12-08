import { logger } from '../../utils/logger.js';
import { createBrowser } from '../browser/browserManager.js';
import { navigateSafely } from '../browser/navigationService.js';
import { closeCommonPopups } from '../browser/popupHandler.js';
import { findAlternateFormPage, findContactPage } from '../browser/contactPageFinder.js';
import { extractForms, selectContactForm } from '../browser/formExtractor.js';
import { mapFieldsWithClaudeFallback } from '../claude/fieldMappingResolver.js';
import { createSafeContactLinkFallback } from '../claude/contactLinkResolver.js';
import { createSafeSubmitControlFallback } from '../claude/submitControlResolver.js';
import { ensureFieldsStillFilled, fillForm, readDropdownOptions } from '../browser/formFiller.js';
import { answerUnmappedFields } from '../claude/answerResolver.js';
import { captureScreenshot } from '../browser/screenshotService.js';
import { submitForm } from '../browser/formSubmitter.js';
import { verifySubmission } from '../browser/submissionVerifier.js';
import { solveFormImageCaptcha, solveMathCaptcha } from '../captcha/imageCaptchaSolver.js';
import { detectCaptcha, CaptchaBlockedError } from '../captcha/detection/index.js';
import { guardAgainstBrowserChallenge, waitForWidgetCaptcha } from '../captcha/detection/workflowSteps.js';
import { CAPTCHA_TYPES, classifyCaptchas, describeCaptcha, solveMathQuestion } from '../captcha/captchaClassifier.js';
import { ManualReviewError } from '../browser/manualReview.js';
import { isVerificationComplete } from '../captcha/detection/verificationMonitor.js';
import { solveWidgetCapSolver, isCapSolverResponseReady } from '../captcha/capSolverWidget.js';
import { solveWidgetOhMyCaptcha } from '../captcha/ohMyCaptchaWidget.js';
import { env } from '../../config/env.js';
import { assessFieldForSuggestion, getApprovedCustomFields, recordFieldSuggestions } from '../mappings/fieldMappingRegistry.js';

const defaultManagers = new Map(); // one shared browser per mode, so switching Visible/Headless takes effect without a restart
const defaults = { solveWidgetCapSolver, isCapSolverResponseReady, isVerificationComplete, solveWidgetOhMyCaptcha, navigateSafely, closeCommonPopups, findContactPage, findAlternateFormPage, extractForms, selectContactForm, mapFieldsWithClaudeFallback, createSafeContactLinkFallback, createSafeSubmitControlFallback, fillForm, captureScreenshot, submitForm, verifySubmission, solveFormImageCaptcha, solveMathCaptcha, waitForWidgetCaptcha, detectCaptcha, guardAgainstBrowserChallenge, getApprovedCustomFields, recordFieldSuggestions, ensureFieldsStillFilled, answerUnmappedFields, readDropdownOptions };
const PAGE_CONTEXT_RACE = /execution context was destroyed|cannot find context|frame (?:was )?detached|detached frame|target closed/i;

async function getDefaultManager(config = {}) {
  // A container/server normally has no graphical display. When the deployment
  // explicitly requires headless Chrome, do not let a previously saved UI
  // preference for "visible" mode make Puppeteer fail during launch.
  const headless = env.headless === true || config.browserMode !== 'visible';
  const cached = defaultManagers.get(headless);
  if (cached) {
    const manager = await cached.catch(() => null);
    if (manager && !['closed', 'closing', 'disconnected', 'failed'].includes(manager.state)) return manager;
  }
  const created = createBrowser({ headless, navigationTimeout: (config.timeoutSeconds ?? 45) * 1000 });
  defaultManagers.set(headless, created); created.catch(() => defaultManagers.delete(headless));
  return created;
}

// Pages are opened at DOMContentLoaded, but many sites run scripts at the full "load" event that reset
// their forms (e.g. mild2wild.com wiped typed names). Wait for load, then a short settle, before typing.
async function waitForPageSettled(context, timeout) {
  if (typeof context?.waitForFunction !== 'function') return;
  await context.waitForFunction(() => document.readyState === 'complete', { timeout, polling: 200 }).catch(() => {});
  await new Promise((resolve) => setTimeout(resolve, 500));
}

function abortIfRequested(signal) {
  if (signal?.aborted) { const error = new Error('Website processing was stopped.'); error.code = 'RUN_STOPPED'; error.stage = 'automation'; error.retryable = false; throw error; }
}

export async function processWebsite(row, options = {}) {
  const { runId = 'standalone', config = {}, profile = config.contactProfile ?? {}, signal, claudeClient, claudeModel, claudeTracker, browserManager, previousSubmissionUncertain = false, liveConfirmed = config.liveConfirmed === true, services = {}, captchaSettings = { provider: env.captchaProvider, capSolver: { apiKey: env.capSolverApiKey, timeoutMs: env.capSolverTimeoutMs }, ohMyCaptcha: { baseUrl: env.ohMyCaptchaUrl, clientKey: env.ohMyCaptchaClientKey, timeoutMs: env.ohMyCaptchaTimeoutMs }, apiKey: env.fastCaptchaApiKey, timeoutMs: env.fastCaptchaTimeoutMs, manualEntryTimeoutMs: env.captchaManualEntryTimeoutMs, mathEnabled: env.mathCaptchaEnabled, solvingEnabled: env.captchaSolvingEnabled }, confirmationTimeoutMs = env.submitConfirmationTimeoutMs ?? 90000 } = options;
  const api = { ...defaults, ...services }; const manager = browserManager ?? await getDefaultManager(config); let page; let onAbort; let screenshot = ''; let contactPageUrl = ''; let stage = 'setup'; let claudeUsed = false; let captchaTypes = []; const captchaOutcomes = {};
  // Third-party / automatic CAPTCHA solving is OFF unless CAPTCHA_SOLVING_ENABLED=true. Human verification is unaffected.
  const solvingEnabled = captchaSettings.solvingEnabled === true; const solverApiKey = solvingEnabled ? captchaSettings.apiKey : undefined;
  const capSolver = solvingEnabled && captchaSettings.provider === 'capsolver' ? { ...captchaSettings.capSolver, solvingEnabled } : undefined;
  const ohMyCaptcha = !capSolver && solvingEnabled && captchaSettings.ohMyCaptcha?.baseUrl ? { ...captchaSettings.ohMyCaptcha, solvingEnabled } : undefined;
  const humanVerifyMs = config.browserMode === 'visible' ? (captchaSettings.manualEntryTimeoutMs ?? 0) : 0;
  let widgetReceipt;
  const solveConfiguredWidget = async (context, formSelector) => {
    if (capSolver) { const result = await api.solveWidgetCapSolver({ page: context, formSelector, settings: capSolver, signal }); widgetReceipt = result.receipt; return result; }
    return api.solveWidgetOhMyCaptcha({ page: context, formSelector, settings: ohMyCaptcha, signal });
  };
  const responseReady = async (context, formSelector, detection) =>
    Boolean(widgetReceipt && await api.isCapSolverResponseReady({ page: context, formSelector, receipt: widgetReceipt, detection })) || await api.isVerificationComplete(page, detection);
  const guardChallenge = async () => { try { return await api.guardAgainstBrowserChallenge({ page, timeoutMs: humanVerifyMs, signal }); } catch (error) { if (error instanceof CaptchaBlockedError) { captchaTypes = ['cloudflare_challenge']; captchaOutcomes.cloudflare_challenge = 'blocked'; } throw error; } };
  try {
    abortIfRequested(signal); page = await manager.createPage();
    // If the site hangs and the time limit (or Stop) aborts this job, closing the page makes every pending browser call fail at once.
    onAbort = () => { void manager.safeClosePage(page); }; if (signal?.aborted) onAbort(); else signal?.addEventListener?.('abort', onAbort, { once: true });
    stage = 'navigation'; await api.navigateSafely({ page, url: row.url, timeout: (config.timeoutSeconds ?? 45) * 1000 }); await api.closeCommonPopups({ page });
    stage = 'captcha_detection'; await guardChallenge();
    abortIfRequested(signal);
    const resolveWithClaude = api.createSafeContactLinkFallback({ client: claudeClient, model: claudeModel, tracker: claudeTracker, websiteKey: row.url });
    const initialUrl = page.url();
    let extracted;
    if (new URL(initialUrl).pathname !== '/') {
      stage = 'form_detection';
      await waitForPageSettled(page, Math.min((config.timeoutSeconds ?? 45) * 1000, 10000));
      try {
        extracted = await api.extractForms({ page, timeout: Math.min((config.timeoutSeconds ?? 45) * 1000, 8000) });
        contactPageUrl = initialUrl;
      } catch (error) { if (error?.code !== 'FORM_NOT_FOUND') throw error; }
    }
    if (!extracted) {
      stage = 'contact_discovery';
      let contact;
      try { contact = await api.findContactPage({ page, baseUrl: initialUrl, resolveWithClaude, timeout: Math.min((config.timeoutSeconds ?? 45) * 1000, 15000) }); }
      catch (error) { if (error?.code !== 'CONTACT_PAGE_NOT_FOUND') throw error; contact = { url: initialUrl, method: 'homepage' }; } // Some sites put the contact form on the homepage itself.
      contactPageUrl = contact.url; claudeUsed ||= contact.method === 'claude';
      if (page.url() !== contact.url) await api.navigateSafely({ page, url: contact.url, timeout: (config.timeoutSeconds ?? 45) * 1000 });
      await api.closeCommonPopups({ page }); stage = 'captcha_detection'; await guardChallenge(); abortIfRequested(signal);
      stage = 'form_detection';
      await waitForPageSettled(page, Math.min((config.timeoutSeconds ?? 45) * 1000, 10000));
      try { extracted = await api.extractForms({ page, timeout: Math.min((config.timeoutSeconds ?? 45) * 1000, 8000) }); }
      catch (error) {
        if (error?.code !== 'FORM_NOT_FOUND') throw error;
        const alternate = await api.findAlternateFormPage({ page, baseUrl: contactPageUrl, resolveWithClaude }); contactPageUrl = alternate.url; claudeUsed ||= alternate.method === 'alternate-claude';
        await api.navigateSafely({ page, url: alternate.url, timeout: (config.timeoutSeconds ?? 45) * 1000 }); await api.closeCommonPopups({ page });
        await waitForPageSettled(page, Math.min((config.timeoutSeconds ?? 45) * 1000, 10000));
        extracted = await api.extractForms({ page, timeout: Math.min((config.timeoutSeconds ?? 45) * 1000, 8000) });
      }
    }
    const registryFields = await api.getApprovedCustomFields(row.url);
    // Approved mappings are loaded once and reused for the re-extract retry, so a retry never loses them.
    const effectiveProfile = { ...profile, customFields: [...(profile.customFields ?? []), ...registryFields] };
    const runKey = `${runId}:${row.rowNumber ?? row.url}`;
    const suggestionLog = new Map(); // selector -> outcome of saving that field to Settings -> Detected field suggestions
    const sameField = (left = {}, right = {}) => ['id', 'name', 'label', 'accessibleName', 'placeholder'].some((key) => left[key] && left[key] === right[key]);
    // Saves fields to the pending-suggestions registry. Never throws: a registry problem must not fail the website.
    const suggest = async (entries) => {
      if (!entries.length) return [];
      try {
        const outcomes = await api.recordFieldSuggestions({ websiteUrl: row.url, contactPageUrl, runKey, fields: entries });
        for (const outcome of Array.isArray(outcomes) ? outcomes : []) if (outcome?.selector) suggestionLog.set(outcome.selector, outcome);
        return Array.isArray(outcomes) ? outcomes : [];
      } catch (error) { logger.warn('Could not save field suggestions', { url: row.url, reason: error.message }); return []; }
    };
    // One sentence telling the operator what happened to a field that blocked the run (never silent).
    const explainField = (field = {}) => {
      const outcome = suggestionLog.get(field.selector);
      if (outcome && outcome.status !== 'protected') return outcome.status === 'approved' ? 'an approved mapping exists but it did not work here; review it in Settings -> Detected field suggestions' : outcome.status === 'dismissed' ? 'it was dismissed earlier in Settings -> Detected field suggestions; restore it there to approve a value' : 'saved to Settings -> Detected field suggestions for approval';
      const assessment = outcome ?? assessFieldForSuggestion(field);
      return assessment.eligible === false || assessment.status === 'protected' ? `not auto-filled: ${assessment.message}` : 'could not be saved as a suggestion';
    };
    const fieldTitle = (field = {}) => field.label || field.groupLabel || field.accessibleName || field.placeholder || field.name || field.id || field.selector || 'field';
    // Turns failed fills into suggestion entries and appends what happened to the error message (req: no silent failures).
    const recordFillFailure = async (source, { retried = false, freshForm } = {}) => {
      const details = Array.isArray(source) ? source : (source?.details ?? []);
      const entries = []; const explained = [];
      for (const detail of details) {
        const field = detail.field ?? detail.mapping?.field ?? (freshForm ?? form)?.fields?.find((candidate) => candidate.selector === detail.selector);
        if (!field) continue;
        if (detail.code && detail.code !== 'AMBIGUOUS_REQUIRED_FIELD') continue; // CAPTCHA / legal / login / payment reasons are not suggestions
        const code = detail.reason ?? 'no-profile-match';
        const stale = ['field-not-found', 'field-not-found-after-fill'].includes(code);
        const reasonCode = stale && retried ? ((freshForm ?? form)?.fields?.some((candidate) => sameField(candidate, field)) ? 'selector-stale' : 'missing-after-reextract') : code;
        entries.push({ field: { ...field, selector: detail.selector ?? field.selector }, required: field.required === true, stage: stale ? 'selector' : (detail.code ? 'mapping' : 'filling'), reasonCode });
      }
      await suggest(entries);
      for (const entry of entries) explained.push({ selector: entry.field.selector, text: `"${fieldTitle(entry.field)}" ${explainField(entry.field)}` });
      return explained;
    };
    const annotateError = (error, explained) => {
      if (!explained.length || !error) return;
      if (error.code === 'MANUAL_REVIEW' && Array.isArray(error.reasons)) {
        for (const reason of error.reasons) { const note = explained.find((item) => item.selector === reason.selector); if (note && !/Settings ->/.test(reason.message) && !/not auto-filled/.test(reason.message)) reason.message = `${reason.message} (${note.text.replace(/^".*?" /, '')})`; }
        error.message = `Manual review required: ${error.reasons.map((reason) => `${reason.code}: ${reason.message}`).join('; ')}`;
      } else if (!/Settings ->/.test(error.message)) error.message = `${error.message} ${explained.map((item) => item.text).join('; ')}.`;
    };
    const mathEnabled = solvingEnabled && captchaSettings.mathEnabled !== false;
    const manualEntryTimeoutMs = humanVerifyMs;
    // Optional: Claude answers the questions nothing else could map. A Claude problem never fails the website.
    let claudeNotes = [];
    const addClaudeAnswers = async (mapped, context) => {
      claudeNotes = [];
      if (effectiveProfile.claudeAnswers !== true || !mapped.unresolved.some((entry) => entry.field.required)) return mapped;
      if (!claudeClient) { claudeNotes = ['Claude answers are on, but no Anthropic API key is configured.']; return mapped; }
      try {
        // Button dropdowns only list their options once opened.
        for (const { field } of mapped.unresolved) if (field.isCustomDropdown && !field.options?.length) field.options = await api.readDropdownOptions(context, field.selector);
        const answers = await api.answerUnmappedFields({ client: claudeClient, model: claudeModel, unresolved: mapped.unresolved, profile: effectiveProfile });
        if (!answers.length) { claudeNotes = ['Claude gave no answer. Check the contact message and "Details Claude may use".']; return mapped; }
        claudeUsed = true;
        claudeNotes = [`Claude answered: ${answers.map((answer) => `${answer.field.label || answer.field.name || answer.selector} = "${answer.value.slice(0, 80)}"`).join('; ')}.`];
        const answered = new Set(answers.map((answer) => answer.selector));
        return { ...mapped, mappings: [...mapped.mappings, ...answers], unresolved: mapped.unresolved.filter((entry) => !answered.has(entry.field.selector)) };
      } catch (error) {
        logger.warn('Claude could not answer the form questions', { url: row.url, reason: error.message });
        // The API's own sentence (e.g. low credit) reads better than the raw JSON in error.message.
        claudeNotes = [`Claude could not answer the extra questions: ${String(error.error?.error?.message ?? error.message).slice(0, 200)}`];
        return mapped;
      }
    };
    // A site that stops at filling must still say what Claude did, otherwise an API problem stays invisible.
    const addClaudeNotesTo = (error) => { if (error && claudeNotes.length) error.message = `${error.message} ${claudeNotes.join(' ')}`; };
    const prepareForm = async (formExtraction) => {
      const forms = Array.isArray(formExtraction) ? formExtraction : formExtraction.forms;
      const form = Array.isArray(formExtraction) ? api.selectContactForm(forms).selected : formExtraction.selectedForm ?? api.selectContactForm(forms).selected;
      const formContext = Array.isArray(formExtraction) ? page : formExtraction.context ?? page;
      stage = 'field_mapping';
      let mapped = await api.mapFieldsWithClaudeFallback({ fields: form.fields, profile: effectiveProfile, client: claudeClient, model: claudeModel });
      claudeUsed ||= mapped.claudeUsed === true;
      mapped = await addClaudeAnswers(mapped, formContext);
      // Fields that could not be mapped. Also fields skipped only because their NAME looked sensitive; the registry itself
      // refuses anything truly protected (password, payment, CAPTCHA, consent) and reports why.
      await suggest([
        ...mapped.unresolved.map((entry) => ({ field: entry.field, required: entry.field.required === true, stage: 'mapping', reasonCode: 'no-profile-match' })),
        ...(mapped.ignored ?? []).filter((entry) => entry.reason === 'sensitive-or-consent' && entry.field.required === true).map((entry) => ({ field: entry.field, required: true, stage: 'mapping', reasonCode: 'flagged-sensitive-name' })),
      ]);
      stage = 'captcha_detection';
      const captchaDetection = await api.detectCaptcha(page);
      const detectedWidgets = captchaDetection?.captchas ?? [];
      const extractorHasCaptcha = Array.isArray(formExtraction) ? forms.some((candidate) => candidate.hasCaptcha) : formExtraction.pageHasCaptcha === true || formExtraction.hasCaptcha === true;
      const pageHasCaptcha = extractorHasCaptcha || detectedWidgets.some((item) => item.requiresVerification && item.type !== 'cloudflare_challenge');
      const imageCaptchaSolvable = Boolean(form.imageCaptcha && (solverApiKey || capSolver || ohMyCaptcha || manualEntryTimeoutMs > 0));
      const widgetCaptchaSolvable = pageHasCaptcha && Boolean(capSolver || ohMyCaptcha || manualEntryTimeoutMs > 0);
      const mathCaptchaSolvable = Boolean(form.mathCaptcha && ((mathEnabled && solveMathQuestion(form.mathCaptcha.question) !== null) || manualEntryTimeoutMs > 0));
      const captchaTypes = classifyCaptchas({
        form,
        pageHasCaptcha,
        captchaKind: (Array.isArray(formExtraction) ? null : formExtraction.captchaKind)
          ?? ({ recaptcha: 'recaptcha', hcaptcha: 'hcaptcha', turnstile: 'turnstile' }[detectedWidgets.find((item) => item.requiresVerification)?.provider] ?? null),
        passiveCaptchaKinds: detectedWidgets.filter((item) => item.type === 'recaptcha_v3').map(() => 'recaptcha_v3'),
      });
      return { form, formContext, mapped, captchaDetection, pageHasCaptcha, imageCaptchaSolvable, widgetCaptchaSolvable, mathCaptchaSolvable, captchaTypes };
    };
    let prepared = await prepareForm(extracted);
    let { form, formContext, mapped, captchaDetection, pageHasCaptcha, imageCaptchaSolvable, widgetCaptchaSolvable, mathCaptchaSolvable } = prepared;
    captchaTypes = prepared.captchaTypes;
    for (const type of captchaTypes) if (CAPTCHA_TYPES[type]?.passive) captchaOutcomes[type] = 'detected_passive';
    stage = 'form_filling';
    const fillCurrentForm = () => api.fillForm({ page: formContext, mappings: mapped.mappings, form, pageHasCaptcha, previousSubmissionUncertain, imageCaptchaSolvable, widgetCaptchaSolvable, mathCaptchaSolvable, timeout: Math.min((config.timeoutSeconds ?? 45) * 1000, 10000) });
    const staleSelectorFailure = (error) => error?.code === 'FORM_FILL_FAILED'
      && (error.details ?? []).some((detail) => ['field-not-found', 'field-not-found-after-fill'].includes(detail.reason));
    let fill;
    try { fill = await fillCurrentForm(); }
    catch (error) {
      if (!staleSelectorFailure(error)) { annotateError(error, await recordFillFailure(error.code === 'MANUAL_REVIEW' ? (error.reasons ?? []).filter((reason) => reason.code === 'AMBIGUOUS_REQUIRED_FIELD').map((reason) => ({ ...reason, field: form.fields.find((candidate) => candidate.selector === reason.selector) })) : error)); addClaudeNotesTo(error); throw error; }
    }
    const staleField = fill?.failed?.some((result) => ['field-not-found', 'field-not-found-after-fill'].includes(result.reason));
    if (!fill || staleField) {
      abortIfRequested(signal);
      stage = 'form_detection';
      await waitForPageSettled(page, Math.min((config.timeoutSeconds ?? 45) * 1000, 10000));
      const refreshed = await api.extractForms({ page, timeout: Math.min((config.timeoutSeconds ?? 45) * 1000, 8000) });
      prepared = await prepareForm(refreshed);
      ({ form, formContext, mapped, captchaDetection, pageHasCaptcha, imageCaptchaSolvable, widgetCaptchaSolvable, mathCaptchaSolvable } = prepared);
      captchaTypes = prepared.captchaTypes;
      for (const type of captchaTypes) if (CAPTCHA_TYPES[type]?.passive) captchaOutcomes[type] = 'detected_passive';
      stage = 'form_filling';
      // Second and last attempt, with the freshly extracted selectors and the SAME approved mappings.
      try { fill = await fillCurrentForm(); }
      catch (error) {
        const details = error.code === 'MANUAL_REVIEW' ? (error.reasons ?? []).filter((reason) => reason.code === 'AMBIGUOUS_REQUIRED_FIELD').map((reason) => ({ ...reason, field: form.fields.find((candidate) => candidate.selector === reason.selector) })) : error;
        annotateError(error, await recordFillFailure(details, { retried: true, freshForm: form })); addClaudeNotesTo(error); throw error;
      }
    }
    // Non-required fields that failed are not fatal, but they must not disappear silently either.
    const notes = [...claudeNotes];
    const optionalFailures = (fill.failed ?? []).filter((result) => result.mapping?.field && result.mapping.field.required !== true);
    if (optionalFailures.length) {
      await recordFillFailure(optionalFailures.map((result) => ({ field: result.mapping.field, selector: result.mapping.selector, reason: result.reason })), { retried: true, freshForm: form });
      notes.push(`Optional field(s) not filled and saved to Settings -> Detected field suggestions: ${optionalFailures.map((result) => fieldTitle(result.mapping.field)).join(', ')}.`);
    }
    const hiddenRequired = (form.fields ?? []).filter((field) => field.required && field.fillable === false && !field.isCaptcha && !['hidden', 'file'].includes(field.type));
    if (hiddenRequired.length) notes.push(`Required field(s) not visible, so not filled: ${hiddenRequired.map(fieldTitle).join(', ')}.`);
    let captcha = null; if (form.imageCaptcha) { abortIfRequested(signal); stage = 'captcha'; captcha = await api.solveFormImageCaptcha({ page: formContext, captcha: form.imageCaptcha, apiKey: solverApiKey, timeoutMs: captchaSettings.timeoutMs, manualEntryTimeoutMs, mathEnabled, solvingEnabled, ohMyCaptcha, capSolver, signal }); captchaOutcomes[form.imageCaptcha.math ? 'math' : 'text'] = captcha.method; }
    if (form.mathCaptcha) { abortIfRequested(signal); stage = 'captcha'; captcha = await api.solveMathCaptcha({ page: formContext, captcha: form.mathCaptcha, autoAnswer: mathEnabled, manualEntryTimeoutMs, solvingEnabled }); captchaOutcomes.math = captcha.method; }
    if (widgetCaptchaSolvable) { abortIfRequested(signal); stage = 'captcha'; try {
      if (capSolver || ohMyCaptcha) {
        try { captcha = await solveConfiguredWidget(formContext, form.selector); }
        catch (error) { if (signal?.aborted) throw error; logger.warn('Automatic CAPTCHA solving failed; falling back to manual verification', { code: error.code ?? 'WIDGET_SOLVE_FAILED', reason: error.message }); if (!manualEntryTimeoutMs) { throw new ManualReviewError([{ code: 'CAPTCHA', message: `Automatic widget solving failed: ${error.message}`, selector: form.selector ?? '' }]); } }
      }
      if (!['ohmycaptcha','capsolver'].includes(captcha?.method)) captcha = await api.waitForWidgetCaptcha({ page, timeoutMs: manualEntryTimeoutMs, signal, detection: captchaDetection?.requiresVerification ? captchaDetection : undefined }); } catch (error) { for (const type of captchaTypes) if (CAPTCHA_TYPES[type]?.needsPerson) captchaOutcomes[type] = error.captchaStatus === 'timeout' ? 'timeout' : 'needs_person'; throw error; } for (const type of captchaTypes) if (CAPTCHA_TYPES[type]?.needsPerson) captchaOutcomes[type] = captcha.method; }
    abortIfRequested(signal); stage = 'pre_submit_check';
    try { await api.ensureFieldsStillFilled({ page: formContext, mappings: (fill.filled ?? []).map((result) => result.mapping).filter((mapping) => mapping?.selector), timeout: Math.min((config.timeoutSeconds ?? 45) * 1000, 10000) }); }
    catch (error) { if (error?.code === 'FORM_FILL_FAILED') annotateError(error, await recordFillFailure(error, { retried: true, freshForm: form })); throw error; }
    abortIfRequested(signal); stage = 'screenshot'; screenshot = await api.captureScreenshot({ page, runId, rowNumber: row.rowNumber, stage: config.dryRun === false ? 'pre-submit' : 'dry-run' });
    // A widget may be added or become visible after the initial form scan.
    // Always inspect immediately before submitting, including when the early scan found nothing.
    stage = 'captcha'; abortIfRequested(signal);
    const currentDetection = await api.detectCaptcha(page);
    if (currentDetection?.error && typeof page.evaluate === 'function') throw new ManualReviewError([{ code: 'CAPTCHA', message: 'CAPTCHA detection failed before submission; submission was blocked.', selector: form.selector ?? '' }]);
    const requiredDetection = currentDetection?.requiresVerification ? currentDetection : captchaDetection;
    if (requiredDetection?.requiresVerification) {
      const newlyDetected = requiredDetection.captchas.filter((item) => item.requiresVerification).map((item) => item.type);
      captchaTypes = [...new Set([...captchaTypes, ...newlyDetected])];
      if (!await responseReady(formContext, form.selector, requiredDetection)) {
        // Initial verification failures already stop the workflow. This path also catches widgets
        // that loaded late and verification that expired during form preparation.
        if (!pageHasCaptcha && (capSolver || ohMyCaptcha)) {
          try { captcha = await solveConfiguredWidget(formContext, form.selector); }
          catch (error) { if (signal?.aborted) throw error; logger.warn('Late CAPTCHA solving failed; falling back to manual verification', { code: error.code ?? 'WIDGET_SOLVE_FAILED', reason: error.message }); }
        }
        if (!await responseReady(formContext, form.selector, requiredDetection)) {
          if (!manualEntryTimeoutMs) throw new ManualReviewError([{ code: 'CAPTCHA', message: 'CAPTCHA verification is incomplete or expired. Submission was blocked; complete the challenge in the current browser.', selector: form.selector ?? '' }]);
          captcha = await api.waitForWidgetCaptcha({ page, timeoutMs: manualEntryTimeoutMs, signal, detection: requiredDetection, logger });
        }
        if (!await responseReady(formContext, form.selector, requiredDetection)) throw new ManualReviewError([{ code: 'CAPTCHA', message: 'CAPTCHA is still unverified after waiting. Submission was blocked.', selector: form.selector ?? '' }]);
      }
      for (const type of newlyDetected) captchaOutcomes[type] = captcha?.method ?? 'widget-auto';
    }
    stage = 'submission'; const resolveSubmitButton = api.createSafeSubmitControlFallback({ client: claudeClient, model: claudeModel, tracker: claudeTracker, websiteKey: row.url }); const submission = await api.submitForm({ page: formContext, form, dryRun: config.dryRun !== false, liveConfirmed, screenshotPath: screenshot, submissionKey: `${runId}:${row.rowNumber}`, timeout: Math.max(confirmationTimeoutMs, (config.timeoutSeconds ?? 45) * 1000), capture: async () => screenshot, waitForResult: api.verifySubmission, resolveSubmitButton }); claudeUsed ||= submission.claudeUsed === true;
    const dryRun = config.dryRun !== false;
    if (!dryRun) for (const type of Object.keys(captchaOutcomes)) if (captchaOutcomes[type] === 'capsolver') captchaOutcomes[type] = 'capsolver_accepted';
    if (!dryRun) { stage = 'success_screenshot'; screenshot = await api.captureScreenshot({ page, runId, rowNumber: row.rowNumber, stage: 'success' }); }
    return { status: 'Success', reason: [dryRun ? (widgetReceipt ? 'Dry run completed; form was not submitted. CAPTCHA response acceptance was not tested.' : 'Dry run completed; form was not submitted.') : '', ...notes].filter(Boolean).join(' '), screenshot, contactPageUrl, claudeUsed, verificationEvidence: submission.verificationEvidence, dryRun, metrics: { mappedFields: mapped.mappings.length, filledFields: fill.filled.length, unresolvedFields: mapped.unresolved.length, captchaMethod: captcha?.method ?? null }, captcha: describeCaptcha(captchaTypes, captchaOutcomes), captchaType: captchaTypes.join(',') };
  } catch (error) {
    // Reopening the page is safe before submission, but could duplicate a request afterward.
    if (!signal?.aborted && PAGE_CONTEXT_RACE.test(error?.message ?? '') && !error.submissionStarted && !['submission', 'success_screenshot'].includes(stage)) {
      error.code = 'PAGE_CONTEXT_CHANGED';
      error.stage = 'page_load';
      error.retryable = true;
    }
    if (captchaTypes.length) {
      const outcomes = { ...captchaOutcomes };
      for (const type of captchaTypes) outcomes[type] ??= CAPTCHA_TYPES[type]?.needsPerson ? 'needs_person' : stage === 'captcha' ? 'failed' : 'not_reached';
      error.captcha ||= describeCaptcha(captchaTypes, outcomes); error.captchaType ||= captchaTypes.join(',');
    }
    error.stage ||= stage; error.contactPageUrl ||= contactPageUrl; error.claudeUsed ||= claudeUsed || claudeTracker?.get(row.url)?.claudeUsed === true;
    if (!error.screenshot && page) { try { error.screenshot = await api.captureScreenshot({ page, runId, rowNumber: row.rowNumber, stage: error.code === 'MANUAL_REVIEW' ? 'manual-review' : 'failed' }); } catch { /* Preserve the original processing error. */ } }
    throw error;
  } finally { if (onAbort) signal?.removeEventListener?.('abort', onAbort); if (page) await manager.safeClosePage(page); }
}//