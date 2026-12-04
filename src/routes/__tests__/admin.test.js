/**
 * Tests for src/routes/admin.js PATCH /sites/:siteId.
 *
 * Regression (2026-12-02): the handler referenced an un-imported
 * `getSiteSync`, so every PATCH threw ReferenceError and returned 500
 * (seen 4x in Railway logs Nov 18 - Dec 1). Pixel calls this when a site's
 * owner_email changes (lib/forms.ts updateSiteEmailWithForms).
 *
 * The sites service is stubbed so nothing is written to data/sites.json.
 *
 * Run: node --test src/routes/__tests__/admin.test.js
 */
const { test, describe, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const Module = require('module');

let store = {};
const origLoad = Module._load;
Module._load = function (request, parent, ...rest) {
  if (request === '../services/sites') {
    return {
      getSites: () => store,
      setSite: (id, cfg) => { store[id] = cfg; },
      deleteSite: (id) => { if (!store[id]) return false; delete store[id]; return true; },
    };
  }
  if (request === '../services/submissions-store') {
    return { listSubmissions: async () => ({ rows: [], total: 0 }) };
  }
  return origLoad.apply(this, [request, parent, ...rest]);
};

process.env.ADMIN_KEY = 'test-admin-key';
const express = require('express');
const adminRouter = require('../admin');

let server;
let baseUrl;
before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/admin', adminRouter);
  await new Promise((r) => { server = app.listen(0, '127.0.0.1', r); });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => { await new Promise((r) => server.close(r)); });
beforeEach(() => { store = {}; });

function call(method, path, payload, key = 'test-admin-key') {
  return new Promise((resolve, reject) => {
    const body = payload ? Buffer.from(JSON.stringify(payload)) : null;
    const url = new URL(baseUrl + path);
    const req = http.request({
      hostname: url.hostname, port: url.port, path: url.pathname, method,
      headers: { 'Content-Type': 'application/json', 'X-Admin-Key': key, ...(body ? { 'Content-Length': body.length } : {}) },
    }, (res) => {
      const bufs = [];
      res.on('data', (c) => bufs.push(c));
      res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(bufs).toString() || 'null') }));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

describe('PATCH /admin/sites/:siteId', () => {
  test('updates ownerEmail on an existing site (was 500 ReferenceError)', async () => {
    store.abc12345 = { businessName: 'Biz', ownerEmail: 'old@biz.invalid', formTypes: ['contact'], formRecipients: {} };
    const res = await call('PATCH', '/admin/sites/abc12345', { ownerEmail: 'new@biz.invalid' });
    assert.equal(res.status, 200);
    assert.equal(res.json.success, true);
    assert.equal(store.abc12345.ownerEmail, 'new@biz.invalid');
    assert.equal(store.abc12345.businessName, 'Biz', 'other fields preserved');
  });

  test('unknown site → 404 (unchanged behaviour)', async () => {
    const res = await call('PATCH', '/admin/sites/nope0000', { ownerEmail: 'x@y.invalid' });
    assert.equal(res.status, 404);
  });

  test('wrong admin key → 401', async () => {
    const res = await call('PATCH', '/admin/sites/abc12345', { ownerEmail: 'x@y.invalid' }, 'wrong');
    assert.equal(res.status, 401);
  });
});
