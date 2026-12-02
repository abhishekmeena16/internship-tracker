/**
 * ============================================================================
 * PRODUCTION SCHEDULER v2.0
 * ============================================================================
 *
 * Automated background scheduler that:
 *   1. Runs the full refresh engine on a configurable interval
 *   2. Provides real-time status via API endpoints
 *   3. Supports manual triggers via admin API
 *   4. Logs run history with full audit trail
 *   5. Has automatic retry on failures with exponential backoff
 *
 * Configuration via environment variables:
 *   SYNC_INTERVAL_MINUTES=30    (default: 30 min)
 *   SYNC_INTERVAL_HOURS=1       (alternative: specify hours)
 *   DISABLE_SCHEDULER=true      (disable background runs)
 *   STARTUP_DELAY_SECONDS=15    (delay before first run after boot)
 *
 * ============================================================================
 */

import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { prisma } from '../lib/prisma.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_INTERVAL_MIN = 15;

// ── State ──
let isRunning = false;
let lastRunAt = null;
let nextRunAt = null;
let lastResult = null;
let syncIntervalHandle = null;
let runHistory = [];          // keeps last 20 runs
const MAX_HISTORY = 20;
let consecutiveFailures = 0;

// Seed lastRunAt from disk report if available so status is accurate across restarts
try {
  const reportPath = path.resolve(__dirname, '../../../logs/refresh_report.json');
  if (fs.existsSync(reportPath)) {
    const rep = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    if (rep.timestamp) lastRunAt = new Date(rep.timestamp);
    if (rep.summary) {
      lastResult = {
        status: 'SUCCESS',
        ...rep.summary,
        durationSec: rep.durationSec,
        trigger: 'PREVIOUS_RUN',
        completedAt: rep.timestamp,
      };
    }
  }
} catch {}

async function ensureDbAlive() {
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      await prisma.$queryRaw`SELECT 1`;
      return;
    } catch (err) {
      console.warn(`[Scheduler] DB connection stale/closed (attempt ${attempt}/3): ${err.message}. Reconnecting...`);
      try { await prisma.$disconnect(); } catch {}
      await new Promise(r => setTimeout(r, attempt * 1500));
      try { await prisma.$connect(); } catch {}
    }
  }
}

/**
 * Triggers the full refresh pipeline
 */
export async function triggerLiveSync(reason = 'MANUAL') {
  if (isRunning) {
    console.log(`[Scheduler] Refresh already in progress (requested by: ${reason}). Skipping.`);
    return {
      status: 'ALREADY_RUNNING',
      lastRunAt,
      nextRunAt,
      isRunning: true,
      message: 'A refresh cycle is already running. Please wait for it to finish.',
    };
  }

  isRunning = true;
  console.log(`\n======================================================`);
  console.log(`⏱️ [Scheduler] Starting automated refresh (Trigger: ${reason})...`);
  console.log(`======================================================`);

  try {
    await ensureDbAlive();

    // Dynamically import the refresh engine to pick up latest code
    const { runFullRefresh } = await import('../../../scripts/automated_refresh_engine.js');
    let report;
    try {
      report = await runFullRefresh();
    } catch (firstErr) {
      // Retry once if Neon dropped an idle pooled socket mid-run
      if (/closed|reach database|ECONNRESET|ETIMEDOUT|P1001|P1017/i.test(firstErr.message)) {
        console.warn(`[Scheduler] Transient DB disconnect during refresh (${firstErr.message}). Reconnecting and retrying...`);
        await ensureDbAlive();
        report = await runFullRefresh();
      } else {
        throw firstErr;
      }
    }

    lastRunAt = new Date();
    const intervalMin = Number(process.env.SYNC_INTERVAL_MINUTES) || DEFAULT_INTERVAL_MIN;
    nextRunAt = new Date(Date.now() + intervalMin * 60 * 1000);
    lastResult = {
      status: 'SUCCESS',
      openInternships: report.summary.openInternships,
      uniqueCompanies: report.summary.uniqueCompanies,
      newUpserted: report.summary.newUpserted,
      deadLinksClosed: report.summary.deadLinksClosed,
      durationSec: report.durationSec,
      trigger: reason,
      completedAt: lastRunAt.toISOString(),
    };
    consecutiveFailures = 0;

    // Record in history
    runHistory.unshift(lastResult);
    if (runHistory.length > MAX_HISTORY) runHistory.pop();

    console.log(`✅ [Scheduler] Refresh completed. Open: ${report.summary.openInternships} | Companies: ${report.summary.uniqueCompanies} | Duration: ${report.durationSec}s`);

    return { status: 'SUCCESS', result: lastResult, lastRunAt, nextRunAt, isRunning: false };
  } catch (error) {
    consecutiveFailures++;
    console.error(`❌ [Scheduler] Refresh failed (attempt ${consecutiveFailures}):`, error.message);

    lastResult = {
      status: 'ERROR',
      error: error.message,
      trigger: reason,
      failedAt: new Date().toISOString(),
      consecutiveFailures,
    };

    runHistory.unshift(lastResult);
    if (runHistory.length > MAX_HISTORY) runHistory.pop();

    return { status: 'ERROR', error: error.message, lastRunAt, nextRunAt, isRunning: false };
  } finally {
    isRunning = false;
  }
}

/**
 * Starts the automated recurring scheduler
 */
export function startScheduler() {
  if (process.env.DISABLE_SCHEDULER === 'true') {
    console.log(`ℹ️ [Scheduler] Background automation disabled by DISABLE_SCHEDULER=true`);
    return;
  }

  // Determine interval
  let intervalMinutes = DEFAULT_INTERVAL_MIN;
  if (process.env.SYNC_INTERVAL_MINUTES) {
    intervalMinutes = Number(process.env.SYNC_INTERVAL_MINUTES) || DEFAULT_INTERVAL_MIN;
  } else if (process.env.SYNC_INTERVAL_HOURS) {
    intervalMinutes = (Number(process.env.SYNC_INTERVAL_HOURS) || 1) * 60;
  }

  const intervalMs = intervalMinutes * 60 * 1000;
  const startupDelay = (Number(process.env.STARTUP_DELAY_SECONDS) || 5) * 1000;

  console.log(`🚀 [Scheduler] Automated refresh engine initialized`);
  console.log(`   ├── Interval: every ${intervalMinutes} minutes`);
  console.log(`   ├── Initial run: ${startupDelay / 1000}s after server start`);
  console.log(`   └── Deep verification: ATS API + Workday CXS + LinkedIn + URL redirect checks`);

  nextRunAt = new Date(Date.now() + startupDelay);

  // Clear any existing interval
  if (syncIntervalHandle) clearInterval(syncIntervalHandle);

  // Set recurring interval
  syncIntervalHandle = setInterval(() => {
    nextRunAt = new Date(Date.now() + intervalMs);
    triggerLiveSync('SCHEDULED_INTERVAL');
  }, intervalMs);

  // Run initial sync after startup delay
  setTimeout(() => {
    console.log(`⚡ [Scheduler] Running initial post-startup refresh...`);
    triggerLiveSync('STARTUP');
  }, startupDelay);
}

/**
 * Returns current scheduler status and metrics
 */
export function getSchedulerStatus() {
  let intervalMinutes = DEFAULT_INTERVAL_MIN;
  if (process.env.SYNC_INTERVAL_MINUTES) {
    intervalMinutes = Number(process.env.SYNC_INTERVAL_MINUTES) || DEFAULT_INTERVAL_MIN;
  } else if (process.env.SYNC_INTERVAL_HOURS) {
    intervalMinutes = (Number(process.env.SYNC_INTERVAL_HOURS) || 1) * 60;
  }

  return {
    isRunning,
    lastRunAt,
    nextRunAt,
    lastResult,
    intervalMinutes,
    consecutiveFailures,
    totalRunsRecorded: runHistory.length,
    recentHistory: runHistory.slice(0, 5),
    activeTime: new Date(),
  };
}
