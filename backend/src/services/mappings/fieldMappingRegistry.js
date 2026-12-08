import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getProtectedFieldReason } from '../browser/manualReview.js';

const defaultPath = fileURLToPath(new URL('../../../storage/field-mappings.json', import.meta.url));
const MAX_OPTIONS = 300;
let loadedPath = ''; let mappings = []; let mutationQueue = Promise.resolve();

// Plain-language reasons shown in Settings and in the run result. Codes come from formFiller / the mapper.
export const FAILURE_MESSAGES = Object.freeze({
  'no-profile-match': 'No contact-profile value or approved mapping matched this field.',
  'flagged-sensitive-name': 'The field name looked sensitive, so it was skipped. Review it and approve a value if it is safe.',
  'field-not-found': 'The field was detected, but its selector no longer resolves on the page (stale selector).',
  'field-not-found-after-fill': 'The field disappeared from the page right after it was filled (page re-rendered).',
  'selector-stale': 'The field exists in the re-extracted form, but its selector could not be used (hidden, re-rendered or covered).',
  'missing-after-reextract': 'The field was not found again after re-extracting the form (the page changed).',
  'select-option-not-found': 'None of the dropdown options matched the value that was being used.',
  'select-value-rejected': 'The dropdown refused the chosen option.',
  'radio-option-not-found': 'None of the radio options matched the value that was being used.',
  'custom-dropdown-not-ready': 'The custom dropdown did not open or load its options in time.',
  'custom-option-not-found': 'The custom dropdown did not contain the value that was being used.',
  'value-rejected': 'The site rejected or reset the value that was typed (format or validation rule).',
  'keyboard-entry-failed': 'Typing into the field failed (the field may be covered, masked or re-rendering).',
  'value-mismatch': 'The field did not keep the value before submit (the site cleared or changed it).',
  'radio-value-mismatch': 'The radio group did not keep the selected option before submit.',
  'invalid-mapping': 'The field had no usable selector or value.',
  'fill-failed': 'The field could not be filled.',
});

const clean = (value, max = 500) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
const normalize = (value) => clean(value).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
const domainFrom = (url) => { try { return new URL(url).hostname.toLowerCase().replace(/^www\./, ''); } catch { return ''; } };
export const describeFailureReason = (code, detail = '') => FAILURE_MESSAGES[code] ?? clean(detail || code || FAILURE_MESSAGES['fill-failed'], 300);
// Label first, then the other names a field may have. A trailing "*" required marker does not make a different field.
const fieldLabel = (field) => clean(field.label || field.groupLabel || field.accessibleName || field.placeholder || field.name || field.id, 200);
const labelKey = (value) => normalize(String(value ?? '').replace(/\*/g, ' '));
// Same website + same label + same kind of control = same suggestion. The field `name` is deliberately NOT part of
// the key: many sites generate it on every page load (uuid suffixes, wpforms[fields][4]...), which created duplicates.
const typeKey = (value) => normalize(value) || 'text';
const mappingId = (domain, label, type) => createHash('sha256').update(`${domain}|${labelKey(label)}|${typeKey(type)}`).digest('hex').slice(0, 20);

async function load(filePath = defaultPath) {
  const target = path.resolve(filePath); if (loadedPath === target) return;
  try { const parsed = JSON.parse(await readFile(target, 'utf8')); mappings = Array.isArray(parsed.mappings) ? parsed.mappings : []; }
  catch (error) { if (error.code !== 'ENOENT') throw error; mappings = []; }
  loadedPath = target;
}

async function save(filePath = defaultPath) {
  const target = path.resolve(filePath); await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify({ version: 1, mappings }, null, 2), 'utf8');
}

function mutate(operation, filePath = defaultPath) {
  const task = mutationQueue.then(async () => { await load(filePath); const result = await operation(); await save(filePath); return result; });
  mutationQueue = task.catch(() => {}); return task;
}

/**
 * Decides whether a detected field may be offered as a suggestion.
 * Returns { eligible: true } or { eligible: false, code, message } so callers can show a clear reason.
 */
export function assessFieldForSuggestion(field = {}) {
  if (!fieldLabel(field)) return { eligible: false, code: 'NO_NAME', message: 'The field has no label, name or id, so it cannot be identified.' };
  if (String(field.type ?? '').toLowerCase() === 'hidden') return { eligible: false, code: 'HIDDEN', message: 'Hidden fields are never filled.' };
  const protectedReason = getProtectedFieldReason(field);
  if (protectedReason) return { eligible: false, code: protectedReason.code, message: protectedReason.message };
  if (field.disabled || field.readOnly || field.fillable === false) return { eligible: false, code: 'NOT_FILLABLE', message: 'The field is hidden, disabled or read-only.' };
  return { eligible: true };
}

const cleanOptions = (field) => (field.options ?? []).filter((option) => !option.disabled).map((option) => clean(option.text || option.value, 120)).filter(Boolean).slice(0, MAX_OPTIONS);

function findRecord(domain, id, label, type) {
  return mappings.find((item) => item.id === id)
    ?? mappings.find((item) => item.domain === domain && labelKey(item.fieldName) === labelKey(label) && typeKey(item.fieldType) === typeKey(type));
}

/**
 * Saves safe, unmapped or unfillable fields as pending suggestions.
 * `fields` entries may be a plain field or { field, reasonCode, reason, detail, stage, required }.
 * Never changes an approved/dismissed record's status, value, aliases or scope; it only refreshes what was seen.
 * Returns one outcome per entry: { label, selector, status, code, message, mappingId }.
 *   status: recorded | updated | approved | dismissed | protected
 */
export async function recordFieldSuggestions({ websiteUrl, contactPageUrl = '', fields = [], runKey = '', filePath = defaultPath } = {}) {
  const domain = domainFrom(websiteUrl || contactPageUrl);
  if (!domain || !fields.length) return [];
  return mutate(() => {
    const now = new Date().toISOString(); const outcomes = [];
    for (const entry of fields) {
      const field = entry.field ?? entry; const label = fieldLabel(field); const selector = field.selector ?? '';
      const assessment = assessFieldForSuggestion(field);
      if (!assessment.eligible) { outcomes.push({ label: label || selector, selector, status: 'protected', code: assessment.code, message: assessment.message }); continue; }
      const type = clean(field.type, 40) || 'text'; const id = mappingId(domain, label, type);
      const reasonCode = entry.reasonCode ?? 'no-profile-match';
      const failureReason = clean(entry.reason ?? describeFailureReason(reasonCode, entry.detail), 300);
      const required = entry.required ?? field.required === true; const options = cleanOptions(field);
      let record = findRecord(domain, id, label, type); let status;
      if (record) {
        // Count a field once per run/row even if it is recorded again during the re-extract retry.
        if (!runKey || record.lastRunKey !== runKey) record.seenCount = (record.seenCount ?? 1) + 1;
        record.lastSeenAt = now; record.lastRunKey = runKey || record.lastRunKey;
        record.options = [...new Set([...(record.options ?? []), ...options])].slice(0, MAX_OPTIONS);
        record.contactPageUrl = clean(contactPageUrl, 500) || record.contactPageUrl;
        record.required = Boolean(record.required || required);
        status = record.status === 'approved' ? 'approved' : record.status === 'dismissed' ? 'dismissed' : 'updated';
      } else {
        record = { id, status: 'pending', scope: 'website', domain, fieldName: label, aliases: '', value: '', fieldType: type, options, required: Boolean(required), contactPageUrl: clean(contactPageUrl, 500), firstSeenAt: now, lastSeenAt: now, seenCount: 1, lastRunKey: runKey };
        mappings.push(record); status = 'recorded';
      }
      record.failureCode = reasonCode; record.failureReason = failureReason; record.failureStage = entry.stage ?? record.failureStage ?? 'mapping'; record.lastFailureAt = now;
      outcomes.push({ label, selector, status, mappingId: record.id, code: reasonCode, message: failureReason });
    }
    return outcomes;
  }, filePath);
}

export async function listFieldMappings({ filePath = defaultPath } = {}) {
  await mutationQueue; await load(filePath);
  return mappings.map((mapping) => ({ ...mapping })).sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)));
}

export async function approveFieldMapping(id, { value, aliases = '', scope = 'website' } = {}, { filePath = defaultPath } = {}) {
  const approvedValue = clean(value, 1000); if (!approvedValue) throw Object.assign(new Error('An approved value is required.'), { code: 'MAPPING_VALUE_REQUIRED' });
  if (!['website', 'global'].includes(scope)) throw Object.assign(new Error('Mapping scope must be website or global.'), { code: 'INVALID_MAPPING_SCOPE' });
  return mutate(() => {
    const record = mappings.find((item) => item.id === id); if (!record) throw Object.assign(new Error('Field mapping was not found.'), { code: 'FIELD_MAPPING_NOT_FOUND' });
    record.value = approvedValue; record.aliases = clean(aliases, 1000); record.scope = scope; record.status = 'approved'; record.approvedAt = new Date().toISOString();
    return { ...record };
  }, filePath);
}

export async function dismissFieldMapping(id, { filePath = defaultPath } = {}) {
  return mutate(() => {
    const record = mappings.find((item) => item.id === id); if (!record) throw Object.assign(new Error('Field mapping was not found.'), { code: 'FIELD_MAPPING_NOT_FOUND' });
    record.status = 'dismissed'; record.dismissedAt = new Date().toISOString(); return { ...record };
  }, filePath);
}

// Only approved mappings are ever used by automation, and every one of them is available on every website.
// Order = priority: this website's own approvals, then "global" ones, then those approved on other websites
// (returned as scope "shared", which the mapper treats more carefully). Newest approval first within each group.
export async function getApprovedCustomFields(websiteUrl, { filePath = defaultPath } = {}) {
  const domain = domainFrom(websiteUrl); const all = await listFieldMappings({ filePath });
  const own = (item) => Boolean(domain && item.domain === domain);
  const rank = (item) => own(item) ? 0 : item.scope === 'global' ? 1 : 2;
  const dismissedHere = new Set(all.filter((item) => item.status === 'dismissed' && own(item)).map((item) => labelKey(item.fieldName)));
  return all.filter((item) => item.status === 'approved' && String(item.value ?? '').trim() && (rank(item) < 2 || !dismissedHere.has(labelKey(item.fieldName))))
    .sort((a, b) => rank(a) - rank(b) || String(b.approvedAt ?? '').localeCompare(String(a.approvedAt ?? '')))
    .map((item) => ({ fieldName: item.fieldName, aliases: item.aliases, value: item.value, scope: item.scope === 'global' ? 'global' : own(item) ? 'website' : 'shared', source: 'registry' }));
}

export function resetFieldMappingRegistryForTests() { loadedPath = ''; mappings = []; mutationQueue = Promise.resolve(); }