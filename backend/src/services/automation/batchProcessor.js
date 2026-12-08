// Runs `items` through `processor` with limited concurrency.
// - Every item gets its own AbortSignal (linked to `parentSignal`) and an optional hard time limit (`itemTimeoutMs`).
//   When the limit is hit the item is rejected with code SITE_TIMEOUT and its signal is aborted, so one hung website
//   can never block the rest of the batch.
// - `onResult` is called as soon as EACH item finishes, so the Google Sheet is updated per website instead of
//   waiting for the whole batch.
export async function processBatch({ items, concurrency = 3, processor, beforeEach = async () => true, itemTimeoutMs = 0, parentSignal, onResult = async () => {} }) {
  if (!Array.isArray(items) || !items.length) return { completed: [], unprocessed: [] };
  const queue = [...items]; const completed = []; let halted = false;

  async function runItem(item) {
    const controller = new AbortController();
    const relay = () => controller.abort();
    if (parentSignal?.aborted) controller.abort(); else parentSignal?.addEventListener?.('abort', relay, { once: true });
    let timer;
    const work = Promise.resolve().then(() => processor(item, controller.signal));
    work.catch(() => {}); // a late failure of a timed-out item must not become an unhandled rejection
    const limit = itemTimeoutMs > 0
      ? new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = new Error(`Website processing exceeded ${Math.round(itemTimeoutMs / 1000)} seconds and was stopped.`);
          error.code = 'SITE_TIMEOUT'; error.stage = 'automation'; error.retryable = false;
          controller.abort(); reject(error);
        }, itemTimeoutMs);
      })
      : null;
    try { return await (limit ? Promise.race([work, limit]) : work); }
    finally { clearTimeout(timer); parentSignal?.removeEventListener?.('abort', relay); }
  }

  async function worker() {
    while (!halted) {
      const allowed = await beforeEach(); if (!allowed) { halted = true; break; }
      const item = queue.shift(); if (!item) break;
      let entry;
      try { entry = { item, value: await runItem(item) }; } catch (error) { entry = { item, error }; }
      completed.push(entry);
      try { await onResult(entry); } catch { /* the caller logs its own write failures; never stop the batch */ }
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length) }, () => worker()));
  return { completed, unprocessed: queue };
}
