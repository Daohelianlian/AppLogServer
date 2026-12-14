'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');
const { createHash } = require('node:crypto');
const mysql = require('mysql2/promise');

const families = ['tbl_applog', 'tbl_oldapplog', 'tbl_loginlog', 'tbl_actionlog'];
const scriptTable = 'tbl_chorme_js_list';
const archiveSchema = 'logs_cloud_124_archive';
const batchSize = 500;
const writeBudget = 4 * 1024 * 1024;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha = (value) => createHash('sha256').update(value).digest('hex');
const hashRows = (rows) => sha(JSON.stringify(rows));
const error = (code) => Object.assign(new Error(code), { code });
const code = (cause) => cause.code || cause.name || 'ERROR';
const now = () => new Date().toISOString();

function id(name) {
  if (typeof name !== 'string' || !/^[a-z_][a-z0-9_]*$/i.test(name)) {
    throw error('INVALID_SQL_IDENTIFIER');
  }
  return mysql.escapeId(name);
}

async function query(connection, sql, values = []) {
  const [rows] = await connection.query(sql, values);
  return rows;
}

async function atomic(file, content) {
  const temporary = file + '.part';
  await fs.writeFile(temporary, content);
  await fs.rename(temporary, file);
}

async function snapshot(connection, callback) {
  await connection.query('START TRANSACTION WITH CONSISTENT SNAPSHOT, READ ONLY');
  try {
    const result = await callback();
    await connection.commit();
    return result;
  } catch (cause) {
    await connection.rollback().catch(() => {});
    throw cause;
  }
}

async function ddl(connection, name) {
  const [metadata] = await query(connection, 'SHOW CREATE TABLE ' + id(name));
  const definition = metadata?.['Create Table'];
  const start = definition?.indexOf(' (');
  if (start === undefined || start < 0) throw error('DDL_UNAVAILABLE');
  return definition.slice(start);
}

async function firstRow(connection, name, key) {
  const [row] = await query(connection, 'SELECT * FROM ' + id(name) + ' ORDER BY ' + id(key) + ' LIMIT 1');
  return row ?? null;
}

async function describe(source, name) {
  return snapshot(source, async () => {
    const indexes = await query(source, 'SHOW INDEX FROM ' + id(name));
    const primary = indexes.filter((index) => index.Key_name === 'PRIMARY');
    if (primary.length !== 1 || primary[0].Column_name.toLowerCase() !== 'id') {
      throw error('UNSUPPORTED_PRIMARY_KEY');
    }
    const key = primary[0].Column_name;
    const first = await firstRow(source, name, key);
    if (first === null) return null;
    const [last] = await query(source, 'SELECT MAX(' + id(key) + ') AS last FROM ' + id(name));
    return { key, fingerprint: hashRows(first), cutoff: String(last.last), definition: await ddl(source, name) };
  });
}

async function whileSameGeneration(source, name, description, callback) {
  return snapshot(source, async () => {
    if (hashRows(await firstRow(source, name, description.key)) !== description.fingerprint) {
      throw error('SOURCE_ROTATED');
    }
    return callback();
  });
}

async function initialize(target) {
  await target.query('CREATE DATABASE IF NOT EXISTS ' + id(archiveSchema) + ' CHARACTER SET utf8mb4');
  await target.query('USE ' + id(archiveSchema));
  await target.query(
    'CREATE TABLE IF NOT EXISTS _archive_state (' +
      'archive_table varchar(64) PRIMARY KEY, source_table varchar(64) NOT NULL,' +
      'family varchar(32) NOT NULL, fingerprint char(64) NOT NULL,' +
      'last_id bigint unsigned NOT NULL DEFAULT 0, copied bigint unsigned NOT NULL DEFAULT 0,' +
      'verified_id bigint unsigned NULL, verified_count bigint unsigned NULL,' +
      'verified_at datetime(3) NULL) ENGINE=InnoDB',
  );
}

async function storeBatch(target, name, sourceName, key, rows) {
  const columns = Object.keys(rows[0]);
  const values = rows.map((row) => columns.map((column) => row[column]));
  const keys = rows.map((row) => row[key]);
  await target.beginTransaction();
  try {
    await target.query(
      'INSERT INTO ' + id(name) + ' (' + columns.map(id).join(', ') + ') VALUES ?', [values],
    );
    const actual = await query(
      target, 'SELECT * FROM ' + id(name) + ' WHERE ' + id(key) + ' IN (?) ORDER BY ' + id(key), [keys],
    );
    if (actual.length !== rows.length || hashRows(actual) !== hashRows(rows)) {
      throw error('ROW_HASH_MISMATCH');
    }
    await target.query(
      'UPDATE _archive_state SET source_table=?,last_id=?,copied=copied+? WHERE archive_table=?',
      [sourceName, keys.at(-1), rows.length, name],
    );
    await target.commit();
  } catch (cause) {
    await target.rollback().catch(() => {});
    throw cause;
  }
  return String(keys.at(-1));
}

function* writeChunks(rows) {
  let chunk = [];
  let bytes = 0;
  for (const row of rows) {
    const size = Buffer.byteLength(JSON.stringify(row));
    if (chunk.length && bytes + size > writeBudget) {
      yield chunk;
      chunk = [];
      bytes = 0;
    }
    chunk.push(row);
    bytes += size;
  }
  if (chunk.length) yield chunk;
}

async function archiveTable(source, target, sourceName, report, save) {
  const family = sourceName.replace(/_\d{6}$/, '').toLowerCase();
  const description = await describe(source, sourceName);
  if (!description) {
    report.tables[sourceName] = { cutoff: '0', sourceRows: '0', localRows: '0', verifiedAt: now() };
    return;
  }
  const { key, fingerprint, cutoff, definition } = description;
  const name = family + '_124_archive_' + fingerprint.slice(0, 20);
  await target.query('CREATE TABLE IF NOT EXISTS ' + id(name) + definition);
  await target.query(
    'INSERT IGNORE INTO _archive_state (archive_table,source_table,family,fingerprint) VALUES (?,?,?,?)',
    [name, sourceName, family, fingerprint],
  );
  const [state] = await query(target, 'SELECT * FROM _archive_state WHERE archive_table=?', [name]);
  if (state.fingerprint !== fingerprint) throw error('SOURCE_FINGERPRINT_CONFLICT');
  let cursor = String(state.last_id);
  let copied = Number(state.copied);
  let lastUpdate = 0;
  const progress = async () => {
    const state = { sourceTable: sourceName, archiveTable: name, cursor, copied, cutoff };
    report.inFlight[sourceName] = state;
    report.progress = state;
    await save();
    lastUpdate = Date.now();
  };
  await progress();
  while (BigInt(cursor) < BigInt(cutoff)) {
    const rows = await whileSameGeneration(source, sourceName, description, () => query(
      source,
      'SELECT * FROM ' + id(sourceName) + ' WHERE ' + id(key) + ' > ? AND ' +
        id(key) + ' <= ? ORDER BY ' + id(key) + ' LIMIT ' + batchSize,
      [cursor, cutoff],
    ));
    if (!rows.length) break;
    for (const chunk of writeChunks(rows)) {
      cursor = await storeBatch(target, name, sourceName, key, chunk);
      copied += chunk.length;
    }
    if (Date.now() - lastUpdate >= 4000) await progress();
  }
  const [origin] = await whileSameGeneration(source, sourceName, description, () => query(
    source, 'SELECT COUNT(*) AS n FROM ' + id(sourceName) + ' WHERE ' + id(key) + ' <= ?', [cutoff],
  ));
  const [destination] = await query(
    target, 'SELECT COUNT(*) AS n FROM ' + id(name) + ' WHERE ' + id(key) + ' <= ?', [cutoff],
  );
  if (String(origin.n) !== String(destination.n)) throw error('ROW_COUNT_MISMATCH');
  await target.query(
    'UPDATE _archive_state SET source_table=?,verified_id=?,verified_count=?,verified_at=NOW(3) WHERE archive_table=?',
    [sourceName, cutoff, origin.n, name],
  );
  report.tables[sourceName] = {
    archiveTable: name, cutoff, sourceRows: String(origin.n), localRows: String(destination.n), verifiedAt: now(),
  };
}

async function backupScripts(source, target, directory) {
  const [definition, rows] = await snapshot(source, async () => [
    await ddl(source, scriptTable),
    await query(source, 'SELECT * FROM ' + id(scriptTable) + ' ORDER BY id'),
  ]);
  if (!rows.length) throw error('SCRIPT_TABLE_EMPTY');
  const columns = Object.keys(rows[0]).map(id).join(', ');
  const values = rows.map((row) => Object.values(row));
  const insert = 'INSERT INTO ' + id(scriptTable) + ' (' + columns + ') VALUES ' + mysql.escape(values);
  const content = "SET NAMES utf8mb4;\nSET time_zone = '+08:00';\n" +
    'CREATE TABLE ' + id(scriptTable) + definition + ';\n' + insert + ';\n';
  const file = path.join(directory, scriptTable + '.sql');
  await atomic(file, content);
  const proofName = '_scripts_verify_' + hashRows(rows).slice(0, 20);
  await target.query('CREATE TABLE IF NOT EXISTS ' + id(proofName) + definition);
  const [proof] = await query(target, 'SELECT COUNT(*) AS n FROM ' + id(proofName));
  if (Number(proof.n) === 0) {
    await target.query('INSERT INTO ' + id(proofName) + ' (' + columns + ') VALUES ' + mysql.escape(values));
  }
  const verified = await query(target, 'SELECT * FROM ' + id(proofName) + ' ORDER BY id');
  if (hashRows(rows) !== hashRows(verified)) throw error('SCRIPT_RESTORE_MISMATCH');
  return { file, rows: rows.length, sha256: sha(content), verifiedRows: verified.length };
}

async function backupAccounts(source, target, directory) {
  const result = {};
  for (const [label, connection] of [['cloud', source], ['local', target]]) {
    try {
      const [definition] = await query(connection, 'SHOW CREATE USER CURRENT_USER()');
      const grants = await query(connection, 'SHOW GRANTS FOR CURRENT_USER()');
      const statements = [...Object.values(definition), ...grants.flatMap(Object.values)];
      const file = path.join(directory, label + '-mysql-account.sql');
      await atomic(file, '-- Review host and privileges before restoring.\n' + statements.join(';\n') + ';\n');
      result[label] = 'saved';
    } catch (cause) {
      result[label] = code(cause);
    }
  }
  return result;
}

function options(config) {
  return {
    supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, jsonStrings: true,
    charset: 'UTF8MB4_GENERAL_CI', connectTimeout: 12000, timezone: '+08:00', ...config,
  };
}

async function connect(config) {
  const connection = await mysql.createConnection(options(config));
  try {
    await connection.query("SET SESSION time_zone = '+08:00'");
    return connection;
  } catch (cause) {
    await connection.end().catch(() => {});
    throw cause;
  }
}

async function copyFamily(config, names, report, save) {
  let source;
  let target;
  try {
    source = await connect({ ...config.source, database: 'logs', compress: true });
    target = await connect({ ...config.target, database: archiveSchema });
    for (const name of names) {
      try {
        await archiveTable(source, target, name, report, save);
      } catch (cause) {
        report.errors[name] = code(cause);
      } finally {
        delete report.inFlight[name];
        report.progress = Object.values(report.inFlight).at(-1) || null;
      }
      await save();
    }
  } catch (cause) {
    for (const name of names) {
      report.errors[name] ||= code(cause);
    }
    await save();
  } finally {
    await source?.end().catch(() => {});
    await target?.end().catch(() => {});
  }
}

async function run() {
  const directory = path.resolve(process.env.ARCHIVE_DIRECTORY || './private');
  await fs.mkdir(directory, { recursive: true });
  const status = path.join(directory, 'archive-status.json');
  const config = JSON.parse((await fs.readFile(path.join(directory, 'archive.private.json'), 'utf8')).replace(/^\uFEFF/, ''));
  const report = { schema: archiveSchema, phase: 'starting', tables: {}, errors: {}, progress: null, inFlight: {} };
  let pendingStatus = Promise.resolve();
  const save = () => {
    const content = JSON.stringify({ ...report, updatedAt: now() }, null, 2);
    pendingStatus = pendingStatus.catch(() => {}).then(() => atomic(status, content));
    return pendingStatus;
  };
  let stop = false;
  process.on('SIGINT', () => { stop = true; });
  process.on('SIGTERM', () => { stop = true; });
  await save();
  do {
    let source;
    let target;
    try {
      source = await connect({ ...config.source, database: 'logs', compress: true });
      target = await connect(config.target);
      await initialize(target);
      const [lock] = await query(target, "SELECT GET_LOCK('AppLogServer.124.archive',0) AS acquired");
      if (Number(lock.acquired) !== 1) throw error('ARCHIVE_ALREADY_RUNNING');
      if (!report.scripts) report.scripts = await backupScripts(source, target, directory);
      if (!report.accounts) report.accounts = await backupAccounts(source, target, directory);
      const sources = (await query(source, 'SHOW TABLES')).map((row) => Object.values(row)[0]);
      const groups = families.map((family) => [family, ...sources.filter((name) =>
        new RegExp('^' + family + '_\\d{6}$').test(name))]);
      report.errors = {};
      report.phase = 'copying';
      await Promise.all(groups.map((names) => copyFamily(config, names, report, save)));
      report.phase = Object.keys(report.errors).length ? 'retrying' : 'verified';
      if (report.phase === 'verified') report.completedAt = now();
    } catch (cause) {
      report.phase = 'retrying';
      report.errors.run = code(cause);
    } finally {
      await source?.end().catch(() => {});
      await target?.end().catch(() => {});
      await save();
    }
    if (process.argv.includes('--once')) {
      process.exitCode = report.phase === 'verified' ? 0 : 1;
      break;
    }
    if (!stop) await pause(report.phase === 'verified' ? 90000 : 20000);
  } while (!stop);
}

if (require.main === module) {
  run().catch((cause) => {
    process.stderr.write('Archive worker stopped: ' + code(cause) + '\n');
    process.exitCode = 1;
  });
}

module.exports = { run };
