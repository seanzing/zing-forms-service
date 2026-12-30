const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('module');

const origLoad = Module._load;
let lastAssessPayload = null;
let assessResponse = null;
let assessError = null;

Module._load = function (request, parent, ...rest) {
  if (request === 'axios' && parent && parent.filename && parent.filename.endsWith('/recaptcha.js')) {
    return {
      post: async (_url, payload) => {
        lastAssessPayload = payload;
        if (assessError) throw assessError;
        return { data: assessResponse };
      },
    };
  }
  return origLoad.apply(this, [request, parent, ...rest]);
};

const {
  recaptchaMode,
  readToken,
  hostnameAllowed,
  assessSubmission,
} = require('../recaptcha');

const saved = {};
const ENV_KEYS = [
  'RECAPTCHA_MODE',
  'RECAPTCHA_PROJECT_ID',
  'RECAPTCHA_SITE_KEY',
  'RECAPTCHA_API_KEY',
  'RECAPTCHA_MIN_SCORE',
  'RECAPTCHA_FAIL_OPEN',
];

beforeEach(() => {
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  lastAssessPayload = null;
  assessError = null;
  assessResponse = {
    tokenProperties: { valid: true, hostname: 'example.com', action: 'contact_submit' },
    riskAnalysis: { score: 0.9, reasons: [] },
  };
  process.env.RECAPTCHA_PROJECT_ID = 'recaptcha-test';
  process.env.RECAPTCHA_SITE_KEY = 'site-key';
  process.env.RECAPTCHA_API_KEY = 'api-key';
  delete process.env.RECAPTCHA_MIN_SCORE;
  delete process.env.RECAPTCHA_FAIL_OPEN;
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
});

describe('recaptchaMode', () => {
  test('defaults to off when keys are missing', () => {
    delete process.env.RECAPTCHA_MODE;
    delete process.env.RECAPTCHA_API_KEY;
    assert.equal(recaptchaMode(), 'off');
  });

  test('defaults to monitor when keys are present and mode is unset', () => {
    delete process.env.RECAPTCHA_MODE;
    assert.equal(recaptchaMode(), 'monitor');
  });
});

describe('readToken', () => {
  test('reads g_recaptcha_response and recaptcha_token', () => {
    assert.equal(readToken({ g_recaptcha_response: ' abc ' }), 'abc');
    assert.equal(readToken({ recaptcha_token: 'xyz' }), 'xyz');
    assert.equal(readToken({}), '');
  });
});

describe('hostnameAllowed', () => {
  const site = {
    liveUrl: 'https://www.k9rrc.com',
    previewUrl: 'https://abc123.zingsite.com',
    friendlyUrl: 'https://k9rrc.zingsite.com',
  };

  test('accepts the custom domain with or without www', () => {
    assert.equal(hostnameAllowed('k9rrc.com', site, 'abc123'), true);
    assert.equal(hostnameAllowed('www.k9rrc.com', site, 'abc123'), true);
  });

  test('accepts preview and friendly hosts', () => {
    assert.equal(hostnameAllowed('abc123.zingsite.com', site, 'abc123'), true);
    assert.equal(hostnameAllowed('k9rrc.zingsite.com', site, 'abc123'), true);
    assert.equal(hostnameAllowed('abc123.tradezip-site.com', site, 'abc123'), true);
  });

  test('rejects a token from another site', () => {
    assert.equal(hostnameAllowed('evil.example', site, 'abc123'), false);
  });

  test('rejects localhost hostnames', () => {
    assert.equal(hostnameAllowed('localhost', site, 'abc123'), false);
    assert.equal(hostnameAllowed('127.0.0.1', site, 'abc123'), false);
  });
});

describe('assessSubmission', () => {
  const site = { liveUrl: 'https://example.com' };

  test('monitor accepts a missing token', async () => {
    process.env.RECAPTCHA_MODE = 'monitor';
    const result = await assessSubmission({ token: '', site, siteId: 's1' });
    assert.equal(result.accepted, true);
    assert.equal(result.outcome, 'missing_token');
    assert.equal(lastAssessPayload, null);
  });

  test('enforce rejects a missing token', async () => {
    process.env.RECAPTCHA_MODE = 'enforce';
    const result = await assessSubmission({ token: '', site, siteId: 's1' });
    assert.equal(result.accepted, false);
    assert.equal(result.outcome, 'missing_token');
  });

  test('enforce accepts a valid token for the site host', async () => {
    process.env.RECAPTCHA_MODE = 'enforce';
    const result = await assessSubmission({ token: 'tok', site, siteId: 's1', userAgent: 'ua' });
    assert.equal(result.accepted, true);
    assert.equal(result.outcome, 'ok');
    assert.equal(result.score, 0.9);
    assert.equal(lastAssessPayload.event.token, 'tok');
    assert.equal(lastAssessPayload.event.expectedAction, 'contact_submit');
  });

  test('enforce accepts a valid token from any hostname', async () => {
    process.env.RECAPTCHA_MODE = 'enforce';
    assessResponse.tokenProperties.hostname = 'other.com';
    const result = await assessSubmission({ token: 'tok', site, siteId: 's1' });
    assert.equal(result.accepted, true);
    assert.equal(result.outcome, 'ok');
    assert.equal(result.hostname, 'other.com');
  });

  test('logs Google assessment failures without throwing', async () => {
    process.env.RECAPTCHA_MODE = 'enforce';
    assessError = Object.assign(new Error('Request failed with status code 403'), {
      response: { status: 403 },
    });
    const errors = [];
    const original = console.error;
    console.error = (...args) => { errors.push(args.join(' ')); };
    try {
      const result = await assessSubmission({ token: 'tok', site, siteId: 's1' });
      assert.equal(result.outcome, 'google_error');
      assert.equal(result.accepted, true);
      assert.match(errors.join('\n'), /Google assessment failed/);
      assert.match(errors.join('\n'), /HTTP 403/);
    } finally {
      console.error = original;
    }
  });

  test('does not reject on score unless RECAPTCHA_MIN_SCORE is set', async () => {
    process.env.RECAPTCHA_MODE = 'enforce';
    assessResponse.riskAnalysis.score = 0.1;
    const observed = await assessSubmission({ token: 'tok', site, siteId: 's1' });
    assert.equal(observed.accepted, true);
    process.env.RECAPTCHA_MIN_SCORE = '0.5';
    const blocked = await assessSubmission({ token: 'tok', site, siteId: 's1' });
    assert.equal(blocked.accepted, false);
    assert.equal(blocked.outcome, 'low_score');
  });
});
