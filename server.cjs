'use strict';

const express = require('express');
const { timingSafeEqual } = require('node:crypto');
const { readFileSync } = require('node:fs');
const mysql = require('mysql2/promise');

const logTables = new Set(['tbl_applog', 'tbl_oldapplog', 'tbl_loginlog', 'tbl_actionlog']);

function authorized(request, token) {
  if (!token) return false;
  const provided = Buffer.from(request.get('authorization') || '');
  const expected = Buffer.from('Bearer ' + token);
  return provided.length === expected.length && timingSafeEqual(provided, expected);
}

function createApp(store, config = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use((request, response, next) => {
    response.set('Access-Control-Allow-Origin', config.corsOrigin || '*');
    response.set('Access-Control-Allow-Headers', 'Content-Type, Authorization');
    response.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    if (request.method === 'OPTIONS') return response.sendStatus(204);
    next();
  });
  app.use(express.json({ limit: '120mb' }));

  app.get('/health', async (_request, response) => {
    try {
      await store.health();
      response.json({ success: true });
    } catch {
      response.status(503).json({ success: false });
    }
  });

  app.post('/log/add', async (request, response) => {
    const tableName = String(request.body?.tableName ?? 'TBL_APPLOG').toLowerCase();
    const records = request.body?.tableData;
    if (!logTables.has(tableName)) {
      return response.json({ success: false, content: '不支持该日志表' });
    }
    if (!Array.isArray(records) || records.length === 0 || records.some(
      (record) => !record || typeof record !== 'object' || Array.isArray(record),
    )) {
      return response.json({ success: false, content: '请传入数据!' });
    }
    try {
      await store.add(tableName, records);
      response.json({ success: true });
    } catch (error) {
      console.error('Log write failed', tableName, error.code || 'ERROR');
      response.json({ success: false, content: '日志写入失败' });
    }
  });

  app.post('/log/list', async (request, response) => {
    if (!authorized(request, config.adminToken)) {
      return response.status(401).json({ success: false });
    }
    if (request.body?.sql !== undefined) {
      return response.status(400).json({ success: false, content: '请使用表名和条数查询' });
    }
    const tableName = String(request.body?.tableName ?? 'TBL_APPLOG').toLowerCase();
    const limit = Number(request.body?.limit ?? 100);
    if (!logTables.has(tableName) || !Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
      return response.status(400).json({ success: false, content: '查询参数无效' });
    }
    const data = await store.list(tableName, limit);
    response.json({ success: true, data });
  });

  app.use((error, _request, response, _next) => {
    const badJson = error.type === 'entity.parse.failed';
    const oversized = error.type === 'entity.too.large';
    console.error('Request failed', error.code || error.type || 'ERROR');
    response.status(badJson ? 400 : oversized ? 413 : 500).json({ success: false });
  });
  return app;
}

function mysqlDate(value, kind, timezone) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2}:\d{2}(?:\.\d+)?)?$/.test(value)) {
    return kind === 'date' ? value.slice(0, 10) : value;
  }
  const time = new Date(value);
  if (!Number.isFinite(time.getTime())) return value;
  const sign = timezone[0] === '-' ? -1 : 1;
  const amount = sign * (60 * Number(timezone.slice(1, 3)) + Number(timezone.slice(4)));
  const adjusted = new Date(time.getTime() + amount * 60000).toISOString();
  return kind === 'date' ? adjusted.slice(0, 10) : adjusted.slice(0, 23).replace('T', ' ');
}

function makeStore(pool, timezone) {
  const schemas = new Map();

  async function fields(tableName) {
    if (!schemas.has(tableName)) {
      const [columns] = await pool.query(
        'SELECT COLUMN_NAME,DATA_TYPE,EXTRA FROM information_schema.COLUMNS ' +
          'WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? ORDER BY ORDINAL_POSITION',
        [tableName],
      );
      if (!columns.length) throw new Error('Log table unavailable');
      schemas.set(tableName, new Map(columns.filter((item) => !item.EXTRA.includes('auto_increment'))
        .map((column) => [column.COLUMN_NAME.toLowerCase(), column])));
    }
    return schemas.get(tableName);
  }

  function valueFor(column, value) {
    if (value == null) return value;
    if (['date', 'datetime', 'timestamp'].includes(column.DATA_TYPE)) {
      return mysqlDate(value, column.DATA_TYPE, timezone);
    }
    return typeof value === 'object' ? JSON.stringify(value) : value;
  }

  return {
    health: () => pool.query('SELECT 1'),
    list: async (tableName, limit) => {
      const [rows] = await pool.query(
        'SELECT * FROM ' + mysql.escapeId(tableName) + ' ORDER BY ID DESC LIMIT ?', [limit],
      );
      return rows;
    },
    async add(tableName, records) {
      const metadata = await fields(tableName);
      const groups = new Map();
      for (const record of records) {
        const provided = new Map(Object.entries(record).map(([key, value]) => [key.toLowerCase(), value]));
        const available = [...metadata].filter(([key]) => provided.has(key));
        if (!available.length) {
          throw Object.assign(new Error('No supported log fields supplied'), { code: 'EMPTY_LOG_RECORD' });
        }
        const columns = available.map(([, column]) => column.COLUMN_NAME);
        const shape = columns.join(',');
        if (!groups.has(shape)) groups.set(shape, { columns, data: [] });
        groups.get(shape).data.push(available.map(([key, column]) => valueFor(column, provided.get(key))));
      }
      const connection = await pool.getConnection();
      try {
        await connection.beginTransaction();
        for (const { columns, data } of groups.values()) {
          const values = columns.map((column) => mysql.escapeId(column)).join(',');
          const statement = 'INSERT INTO ' + mysql.escapeId(tableName) + ' (' + values + ') VALUES ?';
          for (let offset = 0; offset < data.length; offset += 100) {
            await connection.query(statement, [data.slice(offset, offset + 100)]);
          }
        }
        await connection.commit();
      } catch (error) {
        await connection.rollback().catch(() => {});
        throw error;
      } finally {
        connection.release();
      }
    },
  };
}

if (require.main === module) {
  const timezone = process.env.MYSQL_TIMEZONE || '+08:00';
  if (!/^[+-]\d{2}:[0-5]\d$/.test(timezone)) throw new Error('Invalid MYSQL_TIMEZONE');
  const privateConfig = process.env.MYSQL_CONFIG_FILE
    ? JSON.parse(readFileSync(process.env.MYSQL_CONFIG_FILE, 'utf8').replace(/^\uFEFF/, ''))
    : {};
  const user = process.env.MYSQL_USER || privateConfig.user;
  if (!user) throw new Error('MYSQL_USER or MYSQL_CONFIG_FILE is required');
  const pool = mysql.createPool({
    host: process.env.MYSQL_HOST || privateConfig.host || '127.0.0.1',
    port: Number(process.env.MYSQL_PORT || privateConfig.port || 3306),
    user,
    password: process.env.MYSQL_PASSWORD || privateConfig.password,
    database: process.env.MYSQL_DATABASE || privateConfig.database || 'logs',
    timezone,
    dateStrings: true,
    supportBigNumbers: true,
    bigNumberStrings: true,
    charset: 'UTF8MB4_GENERAL_CI',
    connectionLimit: 8,
  });
  const app = createApp(makeStore(pool, timezone), {
    corsOrigin: process.env.CORS_ORIGIN,
    adminToken: process.env.ADMIN_LOG_TOKEN,
  });
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 3000);
  const server = app.listen(port, host, () => console.log('App log API listening on ' + host + ':' + port));
  const shutdown = () => server.close(() => pool.end().catch(console.error));
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { createApp, makeStore };
