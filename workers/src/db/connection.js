const mysql = require('mysql2/promise');
const config = require('../config');
const logger = require('../utils/logger');

let pool;

function getPool() {
  if (!pool) {
    pool = mysql.createPool({
      host: config.db.host,
      port: config.db.port,
      database: config.db.database,
      user: config.db.user,
      password: config.db.password,
      connectionLimit: config.db.connectionLimit,
      waitForConnections: config.db.waitForConnections,
      queueLimit: config.db.queueLimit,
      timezone: 'Z',
      charset: 'utf8mb4',
    });

    pool.on('connection', () => {
      logger.debug('MySQL: new connection established');
    });
  }
  return pool;
}

async function query(sql, params = []) {
  const db = getPool();
  const [rows] = await db.execute(sql, params);
  return rows;
}

async function transaction(fn) {
  const db = getPool();
  const conn = await db.getConnection();
  await conn.beginTransaction();
  try {
    const result = await fn(conn);
    await conn.commit();
    return result;
  } catch (err) {
    await conn.rollback();
    throw err;
  } finally {
    conn.release();
  }
}

async function testConnection() {
  const db = getPool();
  const [rows] = await db.execute('SELECT 1 AS ok');
  return rows[0].ok === 1;
}

module.exports = { getPool, query, transaction, testConnection };
