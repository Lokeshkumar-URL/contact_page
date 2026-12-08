import { useCallback, useEffect, useMemo, useState } from 'react';
import { apiRequest, getOperatorErrorMessage } from '../api/httpClient.js';

const emptyRegistry = { pending: [], approved: [], dismissed: [] };
const STAGE_LABELS = { mapping: 'Could not be mapped', filling: 'Could not be filled', selector: 'Selector problem' };
const formatTime = (value) => { const date = new Date(value); return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(); };
// An approved mapping that failed again after it was approved needs a second look.
const approvedProblem = (mapping) => Boolean(mapping.failureReason && mapping.lastFailureAt && mapping.approvedAt && mapping.lastFailureAt > mapping.approvedAt);

export default function FieldMappingRegistry() {
  const [registry, setRegistry] = useState(emptyRegistry); const [drafts, setDrafts] = useState({}); const [loading, setLoading] = useState(true);
  const [error, setError] = useState(''); const [filter, setFilter] = useState('');

  const refresh = useCallback(async ({ quiet = false } = {}) => {
    if (!quiet) setLoading(true); setError('');
    try { setRegistry(await apiRequest('/field-mappings')); }
    catch (reason) { setError(getOperatorErrorMessage(reason)); }
    finally { if (!quiet) setLoading(false); }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);
  // Runs add suggestions in the background: pick them up when the operator comes back to this tab.
  useEffect(() => {
    const onFocus = () => { void refresh({ quiet: true }); };
    window.addEventListener('focus', onFocus); return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);

  const draftFor = (id) => ({ scope: 'website', aliases: '', ...drafts[id] });
  const updateDraft = (id, field, value) => setDrafts((current) => ({ ...current, [id]: { scope: 'website', aliases: '', ...current[id], [field]: value } }));

  async function approve(mapping) {
    const draft = draftFor(mapping.id);
    if (!draft.value?.trim()) { setError(`Enter an approved value for "${mapping.fieldName}".`); return; }
    setError('');
    try { await apiRequest(`/field-mappings/${mapping.id}/approve`, { method: 'POST', body: JSON.stringify({ value: draft.value, aliases: draft.aliases, scope: draft.scope }) }); await refresh({ quiet: true }); }
    catch (reason) { setError(getOperatorErrorMessage(reason)); }
  }
  async function dismiss(mapping) {
    setError('');
    try { await apiRequest(`/field-mappings/${mapping.id}/dismiss`, { method: 'POST' }); await refresh({ quiet: true }); }
    catch (reason) { setError(getOperatorErrorMessage(reason)); }
  }

  async function edit(mapping) {
    const value = window.prompt(`New value for "${mapping.fieldName}" (${mapping.domain})${mapping.options?.length ? `\nChoices: ${mapping.options.join(', ')}` : ''}`, mapping.value);
    if (!value?.trim()) return;
    setError('');
    try { await apiRequest(`/field-mappings/${mapping.id}/approve`, { method: 'POST', body: JSON.stringify({ value, aliases: mapping.aliases ?? '', scope: mapping.scope === 'global' ? 'global' : 'website' }) }); await refresh({ quiet: true }); }
    catch (reason) { setError(getOperatorErrorMessage(reason)); }
  }
  function remove(mapping) {
    if (window.confirm(`Remove the approved value "${mapping.value}" for "${mapping.fieldName}"?`)) void dismiss(mapping);
  }

  const matches = useCallback((mapping) => { const needle = filter.trim().toLowerCase(); return !needle || `${mapping.domain} ${mapping.fieldName}`.toLowerCase().includes(needle); }, [filter]);
  const pending = useMemo(() => registry.pending.filter(matches), [registry.pending, matches]);
  const approved = useMemo(() => registry.approved.filter(matches), [registry.approved, matches]);

  return <section className="configuration-form mapping-registry" aria-labelledby="mapping-registry-title">
    <div className="form-section-heading"><div><span className="section-number">06</span><h2 id="mapping-registry-title">Detected field suggestions</h2><p>Fields the automation found but could not map or fill appear here with the reason. Approve a value before automation may use it. Passwords, payment, CAPTCHA, login and consent fields are never suggested.</p></div><button className="secondary-button" type="button" onClick={() => refresh()} disabled={loading}>Refresh</button></div>
    {error && <p className="control-error" role="alert">{error}</p>}
    <label className="field"><span>Filter by website or field</span><input value={filter} onChange={(event) => setFilter(event.target.value)} placeholder="e.g. nexhealth.com or Industry" /></label>
    {loading ? <p className="empty-mappings" role="status">Loading detected fields…</p> : pending.length === 0 ? <p className="empty-mappings">{registry.pending.length ? 'No pending suggestions match the filter.' : 'No pending field suggestions.'}</p> : <div className="mapping-list">{pending.map((mapping) => {
      const draft = draftFor(mapping.id); const hasOptions = mapping.options?.length > 0 && ['select', 'select-one'].includes(String(mapping.fieldType).toLowerCase());
      return <article className="mapping-card" key={mapping.id}>
        <div className="mapping-card-heading"><div><strong>{mapping.fieldName}{mapping.required ? ' (required)' : ''}</strong><small>{mapping.domain} · {mapping.fieldType || 'field'} · seen {mapping.seenCount} time{mapping.seenCount === 1 ? '' : 's'}{mapping.lastSeenAt ? ` · last ${formatTime(mapping.lastSeenAt)}` : ''}</small></div><span className="status-badge status-manual_review">Pending approval</span></div>
        {mapping.failureReason && <p className="mapping-reason"><strong>{STAGE_LABELS[mapping.failureStage] ?? 'Why it was suggested'}:</strong> {mapping.failureReason}</p>}
        {mapping.contactPageUrl && <small>Contact page: <a href={mapping.contactPageUrl} target="_blank" rel="noreferrer">{mapping.contactPageUrl}</a></small>}
        {mapping.options?.length > 0 && <div className="mapping-options"><small>Available options{hasOptions ? ' (click to use)' : ''}</small><div>{mapping.options.map((option) => hasOptions ? <button type="button" className="secondary-button" key={option} onClick={() => updateDraft(mapping.id, 'value', option)}>{option}</button> : <span key={option}>{option}</span>)}</div></div>}
        <div className="mapping-editor">
          <label className="field"><span>Approved value</span>{hasOptions
            ? <select value={draft.value ?? ''} onChange={(event) => updateDraft(mapping.id, 'value', event.target.value)}><option value="">Choose an option…</option>{mapping.options.map((option) => <option key={option} value={option}>{option}</option>)}</select>
            : <input value={draft.value ?? ''} onChange={(event) => updateDraft(mapping.id, 'value', event.target.value)} placeholder="Enter exact value or option" />}</label>
          <label className="field"><span>Alternative names</span><input value={draft.aliases} onChange={(event) => updateDraft(mapping.id, 'aliases', event.target.value)} placeholder="Comma-separated aliases" /></label>
          <label className="field"><span>Scope</span><select value={draft.scope} onChange={(event) => updateDraft(mapping.id, 'scope', event.target.value)}><option value="website">All websites with the same field name (contact profile wins)</option><option value="global">All websites, and replace contact profile value</option></select></label>
        </div>
        <div className="mapping-actions"><button className="secondary-button" type="button" onClick={() => dismiss(mapping)}>Dismiss</button><button className="primary-button" type="button" onClick={() => approve(mapping)}>Approve mapping</button></div>
      </article>;
    })}</div>}
    <div className="approved-mappings"><h3>Approved mappings</h3>{approved.length === 0 ? <p className="empty-mappings">No backend mappings approved yet.</p> : <div className="approved-mapping-grid">{approved.map((mapping) => <div key={mapping.id}><strong>{mapping.fieldName}</strong><span>{mapping.value}</span><small>{mapping.scope === 'global' ? 'All websites' : `All websites · approved on ${mapping.domain}`}</small>{approvedProblem(mapping) && <small className="control-error">Did not work on the last run: {mapping.failureReason}</small>}<div className="mapping-actions"><button className="secondary-button" type="button" onClick={() => edit(mapping)}>Edit</button><button className="secondary-button" type="button" onClick={() => remove(mapping)}>Remove</button></div></div>)}</div>}</div>
  </section>;
}