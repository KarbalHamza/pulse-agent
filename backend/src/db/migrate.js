/**
 * Pulse DB migration runner
 * Reads SQL migration files in order and executes them against the configured database.
 * Uses a migrations_log table to track which migrations have already been applied.
 */

require('dotenv').config();

const fs = require('fs');
const path = require('path');
const mysql = require('mysql2/promise');
const config = require('../config');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

async function getConnection() {
  // Connect without database first so we can CREATE DATABASE
  return mysql.createConnection({
    host: config.db.host,
    port: config.db.port,
    user: config.db.user,
    password: config.db.password,
    multipleStatements: true,
    timezone: 'Z',
    charset: 'utf8mb4',
  });
}

async function ensureMigrationsTable(conn) {
  await conn.execute(`
    CREATE TABLE IF NOT EXISTS pulse_db.migrations_log (
      id          INT          NOT NULL AUTO_INCREMENT PRIMARY KEY,
      filename    VARCHAR(255) NOT NULL UNIQUE,
      applied_at  DATETIME     NOT NULL DEFAULT CURRENT_TIMESTAMP
    ) ENGINE=InnoDB;
  `);
}

async function getAppliedMigrations(conn) {
  const [rows] = await conn.execute(
    'SELECT filename FROM pulse_db.migrations_log ORDER BY id ASC'
  );
  return new Set(rows.map((r) => r.filename));
}

async function recordMigration(conn, filename) {
  await conn.execute(
    'INSERT INTO pulse_db.migrations_log (filename) VALUES (?)',
    [filename]
  );
}

async function runMigrations() {
  console.log('[migrate] Starting Pulse DB migration runner...');

  const conn = await getConnection();

  try {
    // Collect migration files sorted by name
    const files = fs
      .readdirSync(MIGRATIONS_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    if (files.length === 0) {
      console.log('[migrate] No migration files found.');
      return;
    }

    // Ensure the migrations_log table exists (this also implicitly creates the DB
    // because our first migration does that with CREATE DATABASE IF NOT EXISTS)
    // We run the first migration unconditionally to bootstrap.
    const firstFile = files[0];
    const firstSql = fs.readFileSync(path.join(MIGRATIONS_DIR, firstFile), 'utf8');

    console.log(`[migrate] Bootstrapping: ${firstFile}`);
    await conn.query(firstSql);

    // Now ensure tracking table
    await ensureMigrationsTable(conn);

    const applied = await getAppliedMigrations(conn);

    // Mark first migration as applied if not already
    if (!applied.has(firstFile)) {
      await recordMigration(conn, firstFile);
      applied.add(firstFile);
      console.log(`[migrate] Applied: ${firstFile}`);
    } else {
      console.log(`[migrate] Already applied: ${firstFile}`);
    }

    // Apply remaining migrations
    for (const file of files.slice(1)) {
      if (applied.has(file)) {
        console.log(`[migrate] Already applied: ${file}`);
        continue;
      }

      const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
      console.log(`[migrate] Applying: ${file}`);

      await conn.query(sql);
      await recordMigration(conn, file);
      console.log(`[migrate] Applied: ${file}`);
    }

    console.log('[migrate] All migrations applied successfully.');
  } catch (err) {
    console.error('[migrate] Migration failed:', err.message);
    process.exit(1);
  } finally {
    await conn.end();
  }
}

runMigrations();
