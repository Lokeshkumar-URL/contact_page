// These are short JSON tasks with small max_tokens, so thinking is turned off. Each model spells that differently.
export function modelOptions(model = '') {
  if (model.startsWith('claude-haiku-5-5')) return { thinking: { type: 'disabled' } };
  if (model.startsWith('claude-sonnet-5-5')) return { thinking: { type: 'between_tools' } };
  return {};
}
