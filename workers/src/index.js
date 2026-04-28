'use strict';

const { Worker } = require('bullmq');
const { redisConnection, concurrencyMap, closeAll } = require('./queues');
const processSyntheticTest = require('./jobs/syntheticTest');
const processShopifyScan = require('./jobs/shopifyScan');
const { processAIAnalysis } = require('./jobs/aiAnalysis');
const { processAlertDispatch } = require('./jobs/alertDispatch');

const QUEUE_PROCESSORS = {
  syntheticTest: processSyntheticTest,
  shopifyScan: processShopifyScan,
  aiAnalysis: processAIAnalysis,
  alertDispatch: processAlertDispatch,
};

const workers = {};

function createWorker(queueName, processor) {
  const concurrency = concurrencyMap[queueName] || 1;

  const worker = new Worker(queueName, processor, {
    connection: redisConnection,
    concurrency,
  });

  worker.on('active', (job) => {
    console.log(`[Worker:${queueName}] Job ${job.id} ("${job.name}") started`);
  });

  worker.on('completed', (job, result) => {
    console.log(`[Worker:${queueName}] Job ${job.id} ("${job.name}") completed in ${Date.now() - job.timestamp}ms`);
  });

  worker.on('failed', (job, err) => {
    const attempt = job ? job.attemptsMade : '?';
    const maxAttempts = job?.opts?.attempts || 3;
    console.error(
      `[Worker:${queueName}] Job ${job?.id} ("${job?.name}") failed (attempt ${attempt}/${maxAttempts}): ${err.message}`
    );
    if (process.env.NODE_ENV !== 'production') {
      console.error(err.stack);
    }
  });

  worker.on('error', (err) => {
    console.error(`[Worker:${queueName}] Worker-level error: ${err.message}`);
  });

  worker.on('stalled', (jobId) => {
    console.warn(`[Worker:${queueName}] Job ${jobId} has stalled — will be re-queued`);
  });

  worker.on('progress', (job, progress) => {
    console.log(`[Worker:${queueName}] Job ${job.id} progress: ${JSON.stringify(progress)}`);
  });

  console.log(`[Workers] Started worker for queue "${queueName}" (concurrency=${concurrency})`);
  return worker;
}

function startAllWorkers() {
  for (const [queueName, processor] of Object.entries(QUEUE_PROCESSORS)) {
    workers[queueName] = createWorker(queueName, processor);
  }
  console.log(`[Workers] All ${Object.keys(workers).length} workers started`);
  return workers;
}

async function gracefulShutdown(signal) {
  console.log(`[Workers] Received ${signal} — initiating graceful shutdown...`);

  // Close all workers (drain current jobs, don't accept new ones)
  const shutdownPromises = Object.entries(workers).map(async ([name, worker]) => {
    try {
      await worker.close();
      console.log(`[Workers] Worker "${name}" closed gracefully`);
    } catch (err) {
      console.error(`[Workers] Error closing worker "${name}": ${err.message}`);
    }
  });

  await Promise.allSettled(shutdownPromises);

  // Close queues + Redis connection
  try {
    await closeAll();
    console.log('[Workers] Redis connection closed');
  } catch (err) {
    console.error(`[Workers] Error closing queues: ${err.message}`);
  }

  console.log('[Workers] Graceful shutdown complete');
  process.exit(0);
}

process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));

process.on('uncaughtException', (err) => {
  console.error('[Workers] Uncaught exception:', err.message, err.stack);
  // Don't exit — let BullMQ retry mechanism handle job failures
});

process.on('unhandledRejection', (reason) => {
  console.error('[Workers] Unhandled rejection:', reason);
});

// Start workers when this file is run directly
if (require.main === module) {
  startAllWorkers();
  console.log('[Workers] Pulse worker process running. Waiting for jobs...');
}

module.exports = { workers, startAllWorkers, gracefulShutdown };
