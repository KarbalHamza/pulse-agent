'use strict';

const { Queue } = require('bullmq');
const Redis = require('ioredis');

const redisConnection = new Redis({
  host: process.env.REDIS_HOST || 'localhost',
  port: parseInt(process.env.REDIS_PORT || '6379', 10),
  password: process.env.REDIS_PASSWORD || undefined,
  maxRetriesPerRequest: null,
  enableReadyCheck: false,
});

redisConnection.on('error', (err) => {
  console.error('[Redis] Connection error:', err.message);
});

redisConnection.on('connect', () => {
  console.log('[Redis] Connected successfully');
});

const defaultJobOptions = {
  attempts: 3,
  backoff: {
    type: 'exponential',
    delay: 5000,
  },
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 500 },
};

const queues = {
  syntheticTestQueue: new Queue('syntheticTest', {
    connection: redisConnection,
    defaultJobOptions,
  }),

  shopifyScanQueue: new Queue('shopifyScan', {
    connection: redisConnection,
    defaultJobOptions,
  }),

  aiAnalysisQueue: new Queue('aiAnalysis', {
    connection: redisConnection,
    defaultJobOptions,
  }),

  alertDispatchQueue: new Queue('alertDispatch', {
    connection: redisConnection,
    defaultJobOptions,
  }),
};

const concurrencyMap = {
  syntheticTest: 2,
  shopifyScan: 5,
  aiAnalysis: 3,
  alertDispatch: 10,
};

/**
 * Add a job to a named queue.
 * @param {string} queueName - One of: syntheticTest, shopifyScan, aiAnalysis, alertDispatch
 * @param {string} jobName - Descriptive name for the job
 * @param {object} data - Job payload
 * @param {object} [opts={}] - Optional BullMQ job options (merge with defaults)
 * @returns {Promise<Job>}
 */
async function addJob(queueName, jobName, data, opts = {}) {
  const queueKey = `${queueName}Queue`;
  const queue = queues[queueKey];
  if (!queue) {
    throw new Error(
      `Unknown queue: "${queueName}". Valid queues: syntheticTest, shopifyScan, aiAnalysis, alertDispatch`
    );
  }
  const job = await queue.add(jobName, data, opts);
  console.log(`[Queue] Added job "${jobName}" (id=${job.id}) to queue "${queueName}"`);
  return job;
}

/**
 * Return a queue instance by name — used by jobs to enqueue follow-up work.
 * @param {string} queueName - e.g. 'aiAnalysis', 'alertDispatch'
 * @returns {Queue}
 */
function getQueue(queueName) {
  const queueKey = `${queueName}Queue`;
  const queue = queues[queueKey];
  if (!queue) {
    throw new Error(
      `Unknown queue: "${queueName}". Valid: syntheticTest, shopifyScan, aiAnalysis, alertDispatch`
    );
  }
  return queue;
}

async function closeAll() {
  await Promise.all(Object.values(queues).map((q) => q.close()));
  await redisConnection.quit();
}

module.exports = {
  queues,
  concurrencyMap,
  redisConnection,
  getQueue,
  addJob,
  closeAll,
};
