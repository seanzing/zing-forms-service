/**
 * Google reCAPTCHA Enterprise assessment for Pixel form submissions.
 *
 * Mode:
 *   off      — skip the check (default when keys are missing)
 *   monitor  — assess tokens when present, never reject
 *   enforce  — reject missing / invalid / wrong-action tokens
 *
 * Score is recorded. A cutoff is applied only when RECAPTCHA_MIN_SCORE is set
 * and mode is enforce, so the first rollout can observe scores without
 * dropping leads.
 */

const axios = require('axios');

const TOKEN_FIELDS = ['g_recaptcha_response', 'recaptcha_token'];
const DEFAULT_ACTION = 'contact_submit';
const PREVIEW_DOMAINS = ['zingsite.com', 'tradezip-site.com'];

function recaptchaMode() {
  const raw = String(process.env.RECAPTCHA_MODE || '').trim().toLowerCase();
  if (raw === 'off' || raw === 'monitor' || raw === 'enforce') return raw;
  if (
    process.env.RECAPTCHA_PROJECT_ID &&
    process.env.RECAPTCHA_SITE_KEY &&
    process.env.RECAPTCHA_API_KEY
  ) {
    return 'monitor';
  }
  return 'off';
}

function expectedAction() {
  return String(process.env.RECAPTCHA_EXPECTED_ACTION || DEFAULT_ACTION).trim() || DEFAULT_ACTION;
}

function failOpen() {
  const raw = String(process.env.RECAPTCHA_FAIL_OPEN || 'true').trim().toLowerCase();
  return raw !== '0' && raw !== 'false' && raw !== 'no';
}

function readToken(body) {
  if (!body || typeof body !== 'object') return '';
  for (const field of TOKEN_FIELDS) {
    const value = body[field];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function hostFromUrl(value) {
  if (!value || typeof value !== 'string') return null;
  let raw = value.trim();
  if (!raw) return null;
  if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw.replace(/^\/\//, '');
  try {
    return new URL(raw).hostname.toLowerCase();
  } catch {
    return raw.replace(/\/.*$/, '').replace(/:\d+$/, '').toLowerCase() || null;
  }
}

function stripWww(host) {
  return host && host.startsWith('www.') ? host.slice(4) : host;
}

function allowedHostsForSite(site, siteId) {
  const hosts = new Set();
  const add = (host) => {
    if (!host) return;
    hosts.add(host);
    hosts.add(stripWww(host));
    if (!host.startsWith('www.')) hosts.add('www.' + host);
  };

  add(hostFromUrl(site && site.liveUrl));
  add(hostFromUrl(site && site.previewUrl));
  add(hostFromUrl(site && site.friendlyUrl));

  if (siteId) {
    for (const domain of PREVIEW_DOMAINS) add(`${siteId}.${domain}`);
  }
  if (site && site.subdomainSlug) {
    for (const domain of PREVIEW_DOMAINS) add(`${site.subdomainSlug}.${domain}`);
  }
  return hosts;
}

function hostnameAllowed(hostname, site, siteId) {
  if (!hostname) return false;
  const host = String(hostname).trim().toLowerCase();
  if (!host) return false;
  const allowed = allowedHostsForSite(site, siteId);
  return allowed.has(host) || allowed.has(stripWww(host));
}

function emptyResult(outcome, extra) {
  return {
    checked: false,
    accepted: true,
    outcome,
    score: null,
    action: null,
    hostname: null,
    valid: null,
    reasons: null,
    error: null,
    ...extra,
  };
}

async function createAssessment(token, userAgent) {
  const projectId = process.env.RECAPTCHA_PROJECT_ID;
  const apiKey = process.env.RECAPTCHA_API_KEY;
  const siteKey = process.env.RECAPTCHA_SITE_KEY;
  const url =
    `https://recaptchaenterprise.googleapis.com/v1/projects/${encodeURIComponent(projectId)}/assessments?key=${encodeURIComponent(apiKey)}`;

  const response = await axios.post(
    url,
    {
      event: {
        token,
        siteKey,
        expectedAction: expectedAction(),
        userAgent: userAgent || undefined,
      },
    },
    { timeout: Number(process.env.RECAPTCHA_TIMEOUT_MS) || 8000 },
  );
  return response.data || {};
}

/**
 * Assess a submission. Never throws: Google/network errors become a
 * fail-open or fail-closed decision from RECAPTCHA_FAIL_OPEN.
 */
async function assessSubmission({ token, site, siteId, userAgent }) {
  const mode = recaptchaMode();
  if (mode === 'off') return emptyResult('off');

  if (!token) {
    if (mode === 'monitor') {
      return emptyResult('missing_token', { checked: true, accepted: true });
    }
    return emptyResult('missing_token', { checked: true, accepted: false });
  }

  let assessment;
  try {
    assessment = await createAssessment(token, userAgent);
  } catch (err) {
    const status = err && err.response && err.response.status;
    console.error(
      '[recaptcha] Google assessment failed:',
      status ? `HTTP ${status}` : '',
      (err && err.message) || String(err),
    );
    const accepted = failOpen() || mode === 'monitor';
    return emptyResult('google_error', {
      checked: true,
      accepted,
      error: (err && err.message) || String(err),
    });
  }

  const props = assessment.tokenProperties || {};
  const risk = assessment.riskAnalysis || {};
  const score = typeof risk.score === 'number' ? risk.score : null;
  const reasons = Array.isArray(risk.reasons) ? risk.reasons : null;
  const hostname = props.hostname || null;
  const action = props.action || null;
  const valid = props.valid === true;

  const base = {
    checked: true,
    score,
    action,
    hostname,
    valid,
    reasons,
    error: props.invalidReason || null,
  };

  if (!valid) {
    return { ...base, accepted: mode !== 'enforce', outcome: 'invalid_token' };
  }
  if (action && action !== expectedAction()) {
    return { ...base, accepted: mode !== 'enforce', outcome: 'wrong_action' };
  }
  // Hostname is recorded on the row. The Google key is configured to accept
  // every domain, so this service does not reject on hostname.

  const minScoreRaw = process.env.RECAPTCHA_MIN_SCORE;
  const minScore = minScoreRaw === undefined || minScoreRaw === '' ? null : Number(minScoreRaw);
  if (mode === 'enforce' && minScore !== null && !Number.isNaN(minScore) && score !== null && score < minScore) {
    return { ...base, accepted: false, outcome: 'low_score' };
  }

  return { ...base, accepted: true, outcome: mode === 'monitor' ? 'monitor_ok' : 'ok' };
}

function recaptchaRowFields(result) {
  if (!result || !result.checked) return {};
  return {
    recaptcha_score: result.score,
    recaptcha_action: result.action,
    recaptcha_hostname: result.hostname,
    recaptcha_valid: result.valid,
    recaptcha_reasons: result.reasons,
    recaptcha_outcome: result.outcome,
  };
}

module.exports = {
  TOKEN_FIELDS,
  recaptchaMode,
  expectedAction,
  readToken,
  hostFromUrl,
  hostnameAllowed,
  allowedHostsForSite,
  assessSubmission,
  recaptchaRowFields,
};
