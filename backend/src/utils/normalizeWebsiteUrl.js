export function normalizeWebsiteUrl(value) {
  const input = String(value ?? '').trim();
  if (!input || /^[a-z][a-z\d+.-]*:\/\//i.test(input)) return input;
  const isBareDomain = /^(?:www\.)?[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+(?:\:\d+)?(?:[/?#].*)?$/i.test(input);
  return isBareDomain ? `https://${input}` : input;
}
