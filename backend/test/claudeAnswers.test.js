import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answerUnmappedFields } from '../src/services/claude/answerResolver.js';

const field = (index, label, extra = {}) => ({ index, selector: `#f${index}`, tag: 'input', type: 'text', fillable: true, required: true, label, ...extra });
const fakeClient = (answers) => { const calls = []; return { calls, messages: { create: async (request) => { calls.push(request); return { content: [{ type: 'text', text: JSON.stringify({ answers }) }] }; } } }; };
const profile = { claudeAnswers: true, message: 'We sell contact lists.', answerFacts: 'Group size: 4' };
const run = (client, fields, overrides = {}) => answerUnmappedFields({ client, model: 'm', unresolved: fields.map((item) => ({ field: item })), profile: { ...profile, ...overrides } });

test('does nothing when the setting is off or there is no contact message', async () => {
  const client = fakeClient([]);
  assert.deepEqual(await run(client, [field(0, 'Group size')], { claudeAnswers: false }), []);
  assert.deepEqual(await run(client, [field(0, 'Group size')], { message: ' ' }), []);
  assert.equal(client.calls.length, 0);
});

test('protected, consent, spam-trap and human-check fields are never sent to Claude', async () => {
  const client = fakeClient([]);
  await run(client, [field(0, 'Password', { type: 'password' }), field(1, 'Credit card number'), field(2, 'I agree to the terms'), field(3, 'Please leave this field empty'), field(4, 'Which is bigger, 2 or 8?'), field(5, 'Upload', { type: 'file' }), field(6, 'Group size')]);
  assert.deepEqual(JSON.parse(client.calls[0].messages[0].content).fields.map((item) => item.fieldIndex), [6]);
});

test('answers are kept only when they fit the field', async () => {
  const dropdown = field(1, 'Timeline', { tag: 'select', type: 'select', options: [{ value: 'o', text: 'Other' }] });
  const fields = [field(0, 'Group size', { type: 'number' }), dropdown, field(2, 'Arrival date', { type: 'date' })];
  const mappings = await run(fakeClient([{ fieldIndex: 0, value: 4 }, { fieldIndex: 1, value: 'Next week' }, { fieldIndex: 2, value: 'soon' }, { fieldIndex: 9, value: 'x' }]), fields);
  assert.deepEqual(mappings.map((mapping) => [mapping.selector, mapping.value]), [['#f0', '4']]);
});
