'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../server.cjs');

test('legacy uppercase table names and default table map to their Linux names', async (t) => {
  const writes = [];
  const store = {
    add: async (...args) => writes.push(args),
    health: async () => {},
    list: async (...args) => args,
  };
  const server = await new Promise((resolve) => {
    const listener = createApp(store, { adminToken: 'test-only' }).listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const endpoint = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body, authorization = '') => fetch(endpoint + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', authorization },
    body: JSON.stringify(body),
  });
  const tableData = [{ apiName: 'demo' }];
  assert.deepEqual(await (await post('/log/add', { tableName: 'TBL_OLDAPPLOG', tableData })).json(), { success: true });
  assert.deepEqual(await (await post('/log/add', { tableData })).json(), { success: true });
  assert.deepEqual(writes, [['tbl_oldapplog', tableData], ['tbl_applog', tableData]]);
  assert.equal((await (await post('/log/add', { tableName: 'tbl_chorme_js_list', tableData })).json()).success, false);
  assert.equal((await post('/log/list', {})).status, 401);
  assert.equal((await post('/log/list', { sql: 'SELECT 1' }, 'Bearer test-only')).status, 400);
  assert.deepEqual(await (await post('/log/list', { limit: 3 }, 'Bearer test-only')).json(),
    { success: true, data: ['tbl_applog', 3] });
  assert.equal((await fetch(endpoint + '/health')).status, 200);
});
