'use strict';

/**
 * Lightweight BullMQ queue CLIENT for the backend.
 * The backend only ENQUEUES jobs — actual processing happens in the workers process.
 */

const { Queue } = require('bullmq');
const config = require('../config');
const logger = require('../utils/logger');

const connection = {
  host: config.redis.host,
  port: config.redis.port,
  password: config.redis.password,
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
};

const defaultJobOptions = {
  attempts: config.checks.maxRetries,
  backoff: { type: 'exponential', delay: config.checks.retryDelayMs },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 500 },
};

const QUEUE_NAMES = ['syntheticTest', 'shopifyScan', 'aiAnalysis', 'alertDispatch'];

const _queues = {};

function getQueue(name) {
  if (!QUEUE_NAMES.includes(name)) {
    throw new Error(`Unknown queue: ${name}. Valid queues: ${QUEUE_NAMES.join(', ')}`);
  }
  if (!_queues[name]) {
    _queues[name] = new Queue(name, { connection, defaultJobOptions });
    logger.debug(`[Queues] Initialised queue: ${name}`);
  }
  return _queues[name];
}

async function addJob(queueName, jobName, data, opts = {}) {
  const queue = getQueue(queueName);
  const job = await queue.add(jobName, data, opts);
  logger.debug(`[Queues] Job added`, { queue: queueName, job: jobName, jobId: job.id });
  return job;
}

async function closeAll() {
  await Promise.all(Object.values(_queues).map((q) => q.close()));
  logger.info('[Queues] All queues closed');
}

module.exports = { getQueue, addJob, closeAll, QUEUE_NAMES };
