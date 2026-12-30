const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

const origLoad = Module._load;
const queue = [];
const selects = [];

Module._load = function (request, parent, ...rest) {
  if (request === '@supabase/supabase-js') {
    return {
      createClient: () => ({
        from: () => ({
          select: (cols) => {
            selects.push(cols);
            return {
              eq: () => ({
                maybeSingle: async () => queue.shift() || { data: null, error: { message: 'empty queue' } },
              }),
            };
          },
        }),
      }),
    };
  }
  return origLoad.apply(this, [request, parent, ...rest]);
};

process.env.PIXEL_SUPABASE_URL = 'https://example.supabase.co';
process.env.PIXEL_SUPABASE_SERVICE_KEY = 'test-service-key';

const { getSite } = require('../sites');

describe('getSite supabase lookup', () => {
  const warnings = [];
  const originalWarn = console.warn;

  beforeEach(() => {
    queue.length = 0;
    selects.length = 0;
    warnings.length = 0;
    console.warn = (...args) => { warnings.push(args.join(' ')); };
  });

  afterEach(() => {
    console.warn = originalWarn;
  });

  test('falls back to the old column list when friendly_url is missing', async () => {
    queue.push({ data: null, error: { message: 'column sites.friendly_url does not exist' } });
    queue.push({
      data: {
        id: 'site-fallback',
        business_name: 'Fallback Biz',
        owner_email: 'owner@example.invalid',
        form_recipients: {},
        live_url: 'https://fallback.example',
        preview_url: 'https://site-fallback.zingsite.com',
      },
      error: null,
    });

    const site = await getSite('site-fallback');
    assert.equal(site.ownerEmail, 'owner@example.invalid');
    assert.equal(site.friendlyUrl, null);
    assert.equal(selects.length, 2);
    assert.match(selects[0], /friendly_url/);
    assert.doesNotMatch(selects[1], /friendly_url/);
    assert.match(warnings.join('\n'), /missing hostname columns/);
  });

  test('logs lookup errors and still allows a legacy miss to return null', async () => {
    queue.push({ data: null, error: { message: 'JWT expired' } });
    const site = await getSite('site-missing-error');
    assert.equal(site, null);
    assert.match(warnings.join('\n'), /Supabase lookup failed for site-missing-error/);
    assert.match(warnings.join('\n'), /JWT expired/);
  });

  test('an empty friendly_url value is stored as null and still returns the site', async () => {
    queue.push({
      data: {
        id: 'site-empty-friendly',
        business_name: 'Empty Friendly',
        owner_email: 'owner@example.invalid',
        form_recipients: {},
        live_url: 'https://empty.example',
        preview_url: 'https://site-empty-friendly.zingsite.com',
        friendly_url: '',
        subdomain_slug: null,
      },
      error: null,
    });
    const site = await getSite('site-empty-friendly');
    assert.equal(site.ownerEmail, 'owner@example.invalid');
    assert.equal(site.friendlyUrl, null);
  });
});
