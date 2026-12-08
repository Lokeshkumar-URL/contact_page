import { Resolver, lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { normalizeWebsiteUrl } from '../../utils/normalizeWebsiteUrl.js';

const PRIVATE_V4 = /^(?:10\.|127\.|169\.254\.|192\.168\.|0\.|(?:172\.(?:1[6-9]|2\d|3[01])\.))/;

export class NavigationError extends Error {
  constructor(message, { code = 'NAVIGATION_FAILED', retryable = false, url = '', status, cause } = {}) {
    super(message, { cause }); this.name = 'NavigationError'; this.code = code; this.stage = 'navigation'; this.retryable = retryable; this.url = url; this.status = status;
  }
}

export function isPrivateAddress(address = '') {
  if (isIP(address) === 4) return PRIVATE_V4.test(address) || /^22[4-9]\.|^23\d\./.test(address) || /^24\d\.|^25[0-5]\./.test(address);
  if (isIP(address) === 6) { const value = address.toLowerCase(); return value === '::1' || value === '::' || value.startsWith('fc') || value.startsWith('fd') || /^fe[89ab]/.test(value); }
  return false;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export async function lookupWithRetry(hostname, { attempts = 3, delayMs = 1000, resolve = (host) => lookup(host, { all: true }) } = {}) {
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try { return await resolve(hostname); } catch (error) { lastError = error; if (attempt < attempts) await sleep(delayMs * attempt); }
  }
  throw lastError;
}


// The operating-system resolver (and corporate/ISP DNS) sometimes fails for perfectly good public sites, which used to be
// reported as "hostname could not be resolved". Try the system resolver first, then public DNS servers directly.
const PUBLIC_DNS_SERVERS = ['1.1.1.1', '8.8.8.8', '9.9.9.9'];
export async function resolveHostWithFallback(hostname, { attempts = 2, delayMs = 500, system = (host) => lookupWithRetry(host, { attempts, delayMs }), publicResolve = resolveViaPublicDns } = {}) {
  try { return await system(hostname); }
  catch (systemError) {
    try { const addresses = await publicResolve(hostname); if (addresses.length) return addresses; } catch { /* report the original failure */ }
    throw systemError;
  }
}
async function resolveViaPublicDns(hostname) {
  const resolver = new Resolver({ timeout: 3000, tries: 2 }); resolver.setServers(PUBLIC_DNS_SERVERS);
  const [v4, v6] = await Promise.allSettled([resolver.resolve4(hostname), resolver.resolve6(hostname)]);
  return [...(v4.status === 'fulfilled' ? v4.value.map((address) => ({ address, family: 4 })) : []), ...(v6.status === 'fulfilled' ? v6.value.map((address) => ({ address, family: 6 })) : [])];
}

// A site listed as http://example.com may only answer on https://www.example.com (or the reverse). Try the other forms.
export function alternateUrls(value) {
  let url; try { url = new URL(normalizeWebsiteUrl(value)); } catch { return []; }
  const make = (protocol, host) => { const next = new URL(url.href); next.protocol = protocol; next.hostname = host; return next.href; };
  const bare = url.hostname.replace(/^www\./i, ''); const www = `www.${bare}`;
  const otherProtocol = url.protocol === 'https:' ? 'http:' : 'https:';
  const toggled = url.hostname.toLowerCase().startsWith('www.') ? bare : www;
  return [...new Set([make(otherProtocol, url.hostname), make(url.protocol, toggled), make('https:', toggled), make('http:', toggled)])].filter((candidate) => candidate !== url.href).slice(0, 3);
}

// Chrome reports failures as "net::ERR_...". Turn them into specific, honest reasons instead of one generic message.
export function describeBrowserFailure(cause) {
  const raw = String(cause?.message ?? ''); const net = /net::(ERR_[A-Z_]+)/.exec(raw)?.[1] ?? '';
  // DNS failures are often a short network or resolver drop on this machine, so they are retried after a pause (see retryPolicy).
  if (/ERR_NAME_NOT_RESOLVED|ERR_NAME_RESOLUTION_FAILED/.test(net)) return { code: 'DNS_FAILED', message: 'The website hostname could not be resolved.', retryable: true, net };
  // The other "This site can't be reached" errors below usually mean the site is down, so retrying only wastes minutes.
  if (/ERR_CERT|ERR_SSL|ERR_BAD_SSL/.test(net)) return { code: 'NAVIGATION_FAILED', message: `The website could not be opened (SSL certificate problem: ${net}).`, retryable: false, net };
  if (/ERR_CONNECTION_TIMED_OUT|ERR_TIMED_OUT/.test(net)) return { code: 'NAVIGATION_TIMEOUT', message: `The website took too long to respond (${net}).`, retryable: true, net };
  if (/ERR_CONNECTION_REFUSED|ERR_CONNECTION_RESET|ERR_CONNECTION_CLOSED|ERR_EMPTY_RESPONSE|ERR_ADDRESS_UNREACHABLE|ERR_SOCKET_NOT_CONNECTED/.test(net)) return { code: 'NAVIGATION_FAILED', message: `The website could not be reached (${net}).`, retryable: false, net };
  if (/ERR_TOO_MANY_REDIRECTS/.test(net)) return { code: 'TOO_MANY_REDIRECTS', message: 'The website exceeded the redirect limit.', retryable: false, net };
  return { code: 'NAVIGATION_FAILED', message: net ? `The website could not be opened (${net}).` : 'The website could not be opened.', retryable: true, net };
}

const CHALLENGE_TEXT = /just a moment|checking (?:if the site connection is secure|your browser)|attention required|verify you are (?:a )?human|enable javascript and cookies to continue|ddos protection by|performing security verification/i;
async function looksLikeChallenge(page) {
  if (typeof page?.evaluate !== 'function') return false;
  try { return await page.evaluate((source) => new RegExp(source, 'i').test(`${document.title} ${(document.body?.innerText ?? '').slice(0, 600)}`), CHALLENGE_TEXT.source); }
  catch { return false; }
}
// Many WAFs answer the first automated request with 403/503 and a JavaScript challenge that solves itself in a few seconds.
async function waitForChallengeToClear(page, timeoutMs) {
  if (typeof page?.waitForFunction !== 'function') return false;
  try { await page.waitForFunction((source) => !new RegExp(source, 'i').test(`${document.title} ${(document.body?.innerText ?? '').slice(0, 600)}`), { timeout: timeoutMs, polling: 500 }, CHALLENGE_TEXT.source); return true; }
  catch { return false; }
}

export async function assertSafePublicUrl(value, resolveHost = (hostname) => resolveHostWithFallback(hostname)) {
  let url;
  try { url = new URL(normalizeWebsiteUrl(value)); } catch { throw new NavigationError('The website URL is invalid.', { code: 'INVALID_URL', url: String(value) }); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new NavigationError('Only HTTP and HTTPS websites are supported.', { code: 'UNSAFE_PROTOCOL', url: url.href });
  if (url.username || url.password) throw new NavigationError('URLs containing credentials are not allowed.', { code: 'URL_CREDENTIALS_BLOCKED', url: url.href });
  const hostname = url.hostname.toLowerCase();
  if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local')) throw new NavigationError('Local network websites are not allowed.', { code: 'PRIVATE_NETWORK_BLOCKED', url: url.href });
  const addresses = isIP(hostname) ? [{ address: hostname }] : await resolveHost(hostname).catch((cause) => { throw new NavigationError('The website hostname could not be resolved.', { code: 'DNS_FAILED', retryable: true, url: url.href, cause }); });
  if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) throw new NavigationError('Private or local network targets are not allowed.', { code: 'PRIVATE_NETWORK_BLOCKED', url: url.href });
  url.hash = ''; return url;
}

async function navigateOnce({ page, url, timeout, maxRedirects, waitUntil, resolveHost, blockedWaitMs, blockedRetryDelayMs }) {
  const target = await assertSafePublicUrl(url, resolveHost);
  const go = async () => {
    try { return await page.goto(target.href, { timeout, waitUntil }); }
    catch (cause) {
      const timedOut = cause?.name === 'TimeoutError' || /timeout/i.test(cause?.message ?? '');
      if (timedOut) throw new NavigationError('Website navigation timed out.', { code: 'NAVIGATION_TIMEOUT', retryable: true, url: target.href, cause });
      const failure = describeBrowserFailure(cause);
      throw new NavigationError(failure.message, { code: failure.code, retryable: failure.retryable, url: target.href, cause });
    }
  };
  let response = await go();
  if (/^chrome-error:/i.test(String(page.url?.() ?? ''))) throw new NavigationError("This site can't be reached.", { code: 'NAVIGATION_FAILED', retryable: false, url: target.href });
  let status = response?.status?.() ?? 200;
  // Bot protection: wait for a self-solving challenge, then retry once before giving up.
  if ([403, 429, 503].includes(status) && (status !== 503 || await looksLikeChallenge(page))) {
    if (await waitForChallengeToClear(page, blockedWaitMs)) status = 200;
    else {
      await new Promise((resolve) => setTimeout(resolve, blockedRetryDelayMs));
      response = await go(); status = response?.status?.() ?? 200;
      if ([403, 429, 503].includes(status) && await looksLikeChallenge(page) && await waitForChallengeToClear(page, blockedWaitMs)) status = 200;
    }
  }
  const finalUrl = page.url(); await assertSafePublicUrl(finalUrl, resolveHost);
  const redirectCount = response?.request?.().redirectChain?.().length ?? 0;
  if (redirectCount > maxRedirects) throw new NavigationError('The website exceeded the redirect limit.', { code: 'TOO_MANY_REDIRECTS', url: finalUrl });
  if (status >= 400) throw new NavigationError(`Website returned HTTP ${status}.`, { code: 'HTTP_ERROR', retryable: status >= 500, url: finalUrl, status });
  return { requestedUrl: target.href, finalUrl, status, redirectCount, redirected: finalUrl !== target.href };
}

export async function navigateSafely({ page, url, timeout = 45000, maxRedirects = 5, waitUntil = 'domcontentloaded', resolveHost, blockedWaitMs = 12000, blockedRetryDelayMs = 2500, tryAlternates = true } = {}) {
  if (!page) throw new TypeError('A Puppeteer page is required.');
  const options = { page, timeout, maxRedirects, waitUntil, resolveHost, blockedWaitMs, blockedRetryDelayMs };
  let firstError;
  try { return await navigateOnce({ ...options, url }); }
  catch (error) {
    firstError = error;
    const blocked = error?.code === 'HTTP_ERROR' && [403, 429].includes(error.status);
    // A time-out means the server is not answering at all: do not spend more minutes on other address forms.
    if (!tryAlternates || !(blocked || ['DNS_FAILED', 'NAVIGATION_FAILED'].includes(error?.code))) throw error;
  }
  // The listed address failed fast: try http<->https and www<->bare (each with a short time limit) before reporting the failure.
  for (const alternate of alternateUrls(url)) {
    try { return await navigateOnce({ ...options, url: alternate, timeout: Math.min(timeout, 15000), blockedWaitMs: Math.min(blockedWaitMs, 4000) }); }
    catch (error) { if (error?.code === 'PRIVATE_NETWORK_BLOCKED' || error?.code === 'UNSAFE_PROTOCOL') throw error; }
  }
  throw firstError;
}