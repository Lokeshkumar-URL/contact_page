import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mapFields } from '../src/services/browser/fieldMapper.js';

const field = (label, extra = {}) => ({ index: 0, selector: '#f', tag: 'input', type: 'text', fillable: true, label, ...extra });
const shared = (fieldName, value) => ({ fieldName, value, aliases: '', scope: 'shared', source: 'registry' });
const valueFor = (target, profile) => mapFields([target], profile).mappings[0]?.value;

test('a value approved on another website fills the same question', () => {
  assert.equal(valueFor(field('Industry (required)'), { customFields: [shared('Industry *', 'Software')] }), 'Software');
});

test('another website\'s value never replaces the contact profile', () => {
  const profile = { message: 'Real message', customFields: [shared('Message', 'Patrick')] };
  assert.equal(valueFor(field('Message', { tag: 'textarea', type: 'textarea' }), profile), 'Real message');
});

test('an empty profile message is never replaced by another website\'s value', () => {
  const target = field('Message', { tag: 'textarea', type: 'textarea' });
  assert.equal(valueFor(target, { message: '', customFields: [shared('Message', 'Patrick')] }), undefined);
});

test('another website\'s value needs the whole question, not part of it or an internal name', () => {
  const profile = { customFields: [shared('Select', 'Heating Oil'), shared('type', 'Construction')] };
  assert.equal(valueFor(field('Select your boat'), profile), undefined);
  assert.equal(valueFor(field('Vessel', { name: 'type' }), profile), undefined);
});

test('a dropdown takes the first approved value it actually offers', () => {
  const target = field('Timeline', { tag: 'select', type: 'select-one', options: [{ value: 'w', text: 'Within 1 Week' }] });
  assert.equal(valueFor(target, { customFields: [shared('Timeline', 'Within 30 days'), shared('Timeline', 'Within 1 Week')] }), 'Within 1 Week');
  assert.equal(valueFor(target, { customFields: [shared('Timeline', 'Within 30 days')] }), undefined);
});

test('numbers and dates approved on another website are not reused', () => {
  for (const question of ['Number of Golfers?', 'Number of Non-Golfers?', 'Travel Date', 'How many nights?', 'Guests']) {
    assert.equal(valueFor(field(question), { customFields: [shared(question, '7')] }), undefined, question);
  }
});
