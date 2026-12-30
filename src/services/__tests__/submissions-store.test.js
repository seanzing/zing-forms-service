const { test, describe, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

const origLoad = Module._load;
const inserts = [];
let insertImpl = async () => ({ data: { id: 'row-1' }, error: null });

Module._load = function (request, parent, ...rest) {
  if (request === '@supabase/supabase-js') {
    return {
      createClient: () => ({
        from: () => ({
          insert: (body) => {
            inserts.push(body);
            return {
              select: () => ({
                single: () => insertImpl(body),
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

const { insertSubmission } = require('../submissions-store');

describe('insertSubmission recaptcha column fallback', () => {
  beforeEach(() => {
    inserts.length = 0;
    insertImpl = async () => ({ data: { id: 'row-1' }, error: null });
  });

  test('retries without recaptcha fields when those columns are missing', async () => {
    insertImpl = async (body) => {
      if (body.recaptcha_outcome) {
        return { data: null, error: { message: "Could not find the 'recaptcha_outcome' column of 'form_submissions' in the schema cache" } };
      }
      return { data: { id: 'row-2' }, error: null };
    };

    const result = await insertSubmission({
      site_id: 's1',
      form_type: 'contact',
      name: 'Jo',
      email: 'jo@example.invalid',
      email_sent: true,
      recaptcha_outcome: 'monitor_ok',
      recaptcha_score: 0.9,
    });

    assert.equal(result.id, 'row-2');
    assert.equal(inserts.length, 2);
    assert.equal(inserts[0].recaptcha_outcome, 'monitor_ok');
    assert.equal(inserts[1].recaptcha_outcome, undefined);
    assert.equal(inserts[1].email, 'jo@example.invalid');
  });
});
