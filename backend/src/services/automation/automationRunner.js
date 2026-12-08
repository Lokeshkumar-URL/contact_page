import { logger } from '../../utils/logger.js';
import { readPendingRows, readSheetRows } from '../sheets/sheetsReader.js';
import { recoverStaleRows, releaseReservedRows, reserveRows, updateRowResult, withSheetsRetry } from '../sheets/sheetsWriter.js';
import { processBatch } from './batchProcessor.js';
import { appendRunResult, getRun, getRunSignal, setRunStatus, updateProgress, waitUntilRunnable } from './jobState.js';
import { executeWithRetry, retryPolicy } from './retryPolicy.js';
import { processWebsite as defaultProcessor } from './websiteProcessor.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function failureResult(error) { const reviewCodes=error?.reasons?.map((reason)=>reason.code).filter(Boolean)??[]; return { status: error?.code === 'MANUAL_REVIEW' ? 'Manual Review' : error?.code === 'CAPTCHA_BLOCKED' ? 'Skipped' : 'Failed', reason: error?.message ?? 'Unknown processing error', screenshot: error?.screenshot ?? '', contactPageUrl: error?.contactPageUrl ?? '', claudeUsed: error?.claudeUsed === true, verificationEvidence: reviewCodes.length?reviewCodes.join(', '):error?.code ?? 'PROCESSING_ERROR', captcha: error?.captcha ?? '', captchaType: error?.captchaType ?? '' }; }
function progressPatch(progress, result) { const status = String(result.status).toLowerCase(); const key = status === 'success' ? 'success' : status === 'manual review' ? 'manualReview' : status === 'skipped' ? 'skipped' : 'failed'; return { processed: progress.processed + 1, remaining: Math.max(0, progress.remaining - 1), [key]: progress[key] + 1 }; }

export async function runAutomation({ runId, sheets, processWebsite = defaultProcessor, processorOptions = {}, policy = retryPolicy, staleAfterMs = 0, siteTimeoutMs } = {}) {
  const run = getRun(runId); if (!run) throw new Error(`Run ${runId} does not exist.`);
  const config = run.configuration; const sheetOptions = { sheets, spreadsheetId: config.spreadsheetId, sheetName: config.sheetName };
  // Hard limit for ONE website (all retries included). A site that hangs is marked Failed instead of freezing the batch.
  const itemTimeoutMs = siteTimeoutMs ?? Number(config.siteTimeoutSeconds ?? process.env.SITE_TIMEOUT_SECONDS ?? 240) * 1000;
  const held = new Map(); // rows reserved by this run that have no final result yet
  let columns;
  try {
    setRunStatus(runId, 'running');
    let snapshot = await withSheetsRetry(() => readSheetRows(sheetOptions));
    // Only one run per sheet can be active (see createRun), so any row still on "Processing" now belongs to a dead run.
    await recoverStaleRows({ ...sheetOptions, ...snapshot, staleAfterMs }); snapshot = await withSheetsRetry(() => readSheetRows(sheetOptions));
    const eligible = snapshot.rows.filter((row) => row.url && (!row.status || String(row.status).toLowerCase() === 'pending'));
    updateProgress(runId, { total: eligible.length, remaining: eligible.length });
    let batchNumber = 0; let emptyReservations = 0;
    while (await waitUntilRunnable(runId)) {
      if (getRunSignal(runId)?.aborted) break;
      const pending = await withSheetsRetry(() => readPendingRows({ ...sheetOptions, limit: Math.min(config.batchSize ?? 10, 10) }));
      columns = pending.columns;
      if (!pending.rows.length) break;
      const reserved = await reserveRows({ ...sheetOptions, columns: pending.columns, rows: pending.rows, runId });
      if (!reserved.length) { if (++emptyReservations >= 3) break; await sleep(1000 * emptyReservations); continue; } // no busy loop against the Sheets quota
      emptyReservations = 0;
      for (const row of reserved) held.set(row.rowNumber, row);
      batchNumber += 1; updateProgress(runId, { currentBatch: batchNumber });

      // Called the moment each website finishes, so the sheet and dashboard update per website.
      const onResult = async (entry) => {
        const { item } = entry;
        if (entry.error?.code === 'RUN_STOPPED') { // stopped by the user: not a website failure, put it back in the queue
          await releaseReservedRows({ ...sheetOptions, columns: pending.columns, rows: [item], runId, reason: 'Run stopped before processing' }).catch((error) => logger.error('Could not release stopped row', { runId, rowNumber: item.rowNumber, error }));
          held.delete(item.rowNumber); return;
        }
        const result = entry.error ? failureResult(entry.error) : entry.value;
        try { await updateRowResult({ ...sheetOptions, columns: pending.columns, rowNumber: item.rowNumber, runId, result }); }
        catch (error) { logger.error('Could not write result to Google Sheet', { runId, rowNumber: item.rowNumber, error: error?.message }); }
        // The result stays on the dashboard even if the sheet write failed. The row is NOT released: it may already be submitted.
        held.delete(item.rowNumber);
        appendRunResult(runId, { id: String(item.rowNumber), rowNumber: item.rowNumber, url: item.url, contactPageUrl: result.contactPageUrl ?? '', status: String(result.status).toLowerCase().replace(/\s+/g, '_'), reason: result.reason ?? '', attemptCount: item.attemptCount, timestamp: new Date().toISOString(), runId, screenshot: result.screenshot ?? '', claudeUsed: result.claudeUsed === true, verificationEvidence: result.verificationEvidence ?? '', captcha: result.captcha ?? '', captchaType: result.captchaType ?? '' });
        updateProgress(runId, progressPatch(getRun(runId).progress, result));
      };

      const batch = await processBatch({
        items: reserved, concurrency: Math.min(config.concurrency ?? 3, 10), itemTimeoutMs, parentSignal: getRunSignal(runId), onResult,
        beforeEach: () => waitUntilRunnable(runId),
        processor: (row, itemSignal) => executeWithRetry((attempt) => processWebsite(row, { ...processorOptions, runId, config, profile: config.contactProfile ?? processorOptions.profile ?? {}, attempt, signal: itemSignal }), policy),
      });
      if (batch.unprocessed.length) { await releaseReservedRows({ ...sheetOptions, columns: pending.columns, rows: batch.unprocessed, runId, reason: 'Run stopped before processing' }); for (const row of batch.unprocessed) held.delete(row.rowNumber); }
      if (getRunSignal(runId)?.aborted) break;
    }
    const latest = getRun(runId); if (latest.status !== 'stopped') setRunStatus(runId, 'completed', { completedAt: new Date().toISOString() }); return getRun(runId);
  } catch (error) { setRunStatus(runId, 'failed', { error: { message: error.message, code: error.code ?? 'RUN_FAILED' }, completedAt: new Date().toISOString() }); throw error; }
  finally {
    // Whatever happens, never leave this run's unfinished rows on "Processing".
    if (held.size && columns) { try { await releaseReservedRows({ ...sheetOptions, columns, rows: [...held.values()], runId, reason: 'Run ended before this website was processed' }); } catch (error) { logger.error('Could not release reserved rows', { runId, error: error?.message }); } }
  }
}
