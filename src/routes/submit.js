const express = require('express');
const router = express.Router();
const rateLimit = require('../middleware/rateLimit');
const { checkHoneypot, validateSubmission } = require('../middleware/spam');
const { maybeMultipart } = require('../middleware/upload');
const { getSite } = require('../services/sites');
const { sendEmail } = require('../services/email');
const { insertSubmission } = require('../services/submissions-store');
const { readToken, assessSubmission, recaptchaRowFields } = require('../services/recaptcha');
const fs = require('fs');
const path = require('path');

// Standard-shaped submission fields the tracker/form contract exposes.
// Anything else in req.body gets shoved into `extra` for post-hoc review.
const STANDARD_FIELDS = new Set([
  'site_id', 'name', 'email', 'phone', 'message', 'form_type',
  // honeypot / anti-spam bookkeeping
  '_gotcha', '_honeypot', 'website',
  // Fix B (2026-08-26): renderer-provided { fieldName -> human question }
  // JSON blob. Handled separately from `extras` — it's metadata, not a
  // customer answer, and must never render as an "Additional Details"
  // row in the operator email.
  '_field_labels',
  // reCAPTCHA token is assessment metadata, never a lead field.
  'g_recaptcha_response',
  'recaptcha_token',
]);

/**
 * Parse the renderer's `_field_labels` hidden input into a
 * { fieldName -> human question } map. Defensive:
 *   - null / undefined / '' → {}
 *   - non-string types → {} (defensive; multer parses everything as strings)
 *   - malformed JSON → {} + console.warn (don't crash the submit path)
 *   - non-plain-object JSON (array, primitive) → {}
 *   - values that aren't strings → filtered out
 * Length caps: at most 200 chars per label, matches the renderer-side cap.
 */
function parseFieldLabels(raw) {
  if (!raw || typeof raw !== 'string') return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    console.warn('[SUBMIT] _field_labels: malformed JSON, ignoring:', err.message);
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    out[k] = trimmed.slice(0, 200);
  }
  return out;
}

/**
 * Turn multer's `req.files` array into two things the downstream code needs:
 *   - `attachments`: what we hand to nodemailer / SMTP2GO (buffer + name + type)
 *   - `attachmentsMeta`: what we log to the submissions store
 *     (no bytes — just enough for the operator dashboard to say
 *      "resume.pdf (247 KB) was attached")
 *
 * Extras rendering: for each attached file we ALSO shove a human-readable
 * summary row into the `extra` bag under the same field name the browser
 * used (e.g. `resume: "my-resume.pdf (247 KB)"`), so email.js's existing
 * `renderExtras` picks it up without needing an attachment-specific code
 * path in the email template. Belt+suspenders: even if the attachment
 * fails to deliver at the SMTP layer, the operator sees WHICH file the
 * customer tried to send.
 */
function humanFileSize(bytes) {
  if (!bytes) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.min(units.length - 1, Math.floor(Math.log10(bytes) / 3));
  const v = bytes / Math.pow(1024, i);
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

function buildAttachments(reqFiles) {
  const files = Array.isArray(reqFiles) ? reqFiles : [];
  const attachments = files.map((f) => ({
    filename: f.originalname,
    content: f.buffer,
    contentType: f.mimetype,
  }));
  const attachmentsMeta = files.map((f) => ({
    field: f.fieldname,
    filename: f.originalname,
    mimetype: f.mimetype,
    size: f.size,
  }));
  const extrasSummary = {};
  for (const f of files) {
    // Multiple files can share the same field name (e.g. damage-photos with
    // multiple=true). Accumulate into an array so all filenames appear in
    // the email body summary — not just the last one.
    if (extrasSummary[f.fieldname]) {
      extrasSummary[f.fieldname] += `, ${f.originalname} (${humanFileSize(f.size)})`;
    } else {
      extrasSummary[f.fieldname] = `${f.originalname} (${humanFileSize(f.size)})`;
    }
  }
  return { attachments, attachmentsMeta, extrasSummary };
}

function extractExtras(body) {
  const extras = {};
  for (const [k, v] of Object.entries(body || {})) {
    if (STANDARD_FIELDS.has(k)) continue;
    // cap value size defensively
    extras[k] = typeof v === 'string' ? v.slice(0, 2000) : v;
  }
  return Object.keys(extras).length ? extras : null;
}

const logsDir = path.join(__dirname, '../../logs');
const logFile = path.join(logsDir, 'submissions.jsonl');

// Detect whether this is a traditional HTML form POST (not JSON/fetch).
//
// History:
//   Pre-2026-08-26 this returned true for BOTH urlencoded and multipart.
//   That was correct back when the only way multipart hit us was from a
//   noscript <form enctype="multipart/form-data" action="/submit">.
//
//   As of Fix A (2026-08-26), Pixel's inline handler uses fetch() to POST
//   multipart bodies when a file input is present — it wants a JSON response,
//   NOT a redirect. So we now use the Accept header (fetch clients send
//   `Accept: */*` or an explicit JSON accept) and the X-Requested-With
//   fetch marker as the tiebreaker for multipart.
function isTraditionalPost(req) {
  const ct = req.headers['content-type'] || '';
  if (ct.includes('application/x-www-form-urlencoded')) return true;
  if (ct.includes('multipart/form-data')) {
    // Pixel's client sets neither X-Requested-With nor an application/json
    // Accept; but it ALSO doesn't send an HTML Accept for the response,
    // whereas a browser <form> submit always sends `Accept: text/html,...`.
    const accept = String(req.headers['accept'] || '').toLowerCase();
    // Only classify as traditional when the caller clearly wants an HTML
    // page back (i.e. a real <form action="/submit"> browser submit).
    return accept.includes('text/html');
  }
  return false;
}

function submitRateLimit(req, res, next) {
  // Publish smoke tests POST ?_test=1 from one server IP; keep that path open.
  if (req.query && req.query._test === '1') return next();
  return rateLimit(req, res, next);
}

router.post('/', submitRateLimit, maybeMultipart, (req, res, next) => {
  const { site_id, name, ip } = {
    site_id: req.body.site_id,
    name: req.body.name,
    ip: req.ip
  };
  const fileCount = Array.isArray(req.files) ? req.files.length : 0;
  const isTest = req.query._test === '1';
  console.log(`[SUBMIT] site_id=${site_id} ip=${ip} files=${fileCount} test=${isTest} time=${new Date().toISOString()}`);
  next();
}, checkHoneypot, validateSubmission, async (req, res) => {
  const traditional = isTraditionalPost(req);

  // ── Test mode ────────────────────────────────────────────────────────────
  // POST /submit?_test=1 validates the submission shape (honeypot + field
  // validation run above) but skips email send and Supabase insert. Used by
  // the publish pipeline's form smoke-test so it can verify a form is wired
  // correctly without delivering a real email to the site owner or creating a
  // fake submission row. Returns { success:true, test:true } on a valid shape.
  if (req.query._test === '1') {
    return res.json({ success: true, test: true, message: 'Form shape is valid (test mode — no email sent).' });
  }
  try {
    const { site_id, name, email, phone, message, form_type = 'contact' } = req.body;
    // Extract once so the notification email + durable store see the
    // exact same `extra` payload. Historically only insertSubmission got
    // this; email.js rendered a fixed 4-row template, hiding every
    // form-specific field. Fixed 2026-08-20 after rentamover complaint.
    const extras = extractExtras(req.body);
    // Fix B (2026-08-26): renderer-provided question labels. Falls back
    // to {} on any parse issue — email.js’s renderExtras then falls back
    // to humanizeKey() the way it did pre-Fix-B, so no crash + no regression.
    const fieldLabels = parseFieldLabels(req.body._field_labels);

    // Bundle uploaded files (if any) into email attachments + audit metadata.
    // See buildAttachments() docstring for shape rationale.
    const { attachments, attachmentsMeta, extrasSummary } = buildAttachments(req.files);
    // Merge attachment summary rows into `extras` so the operator email
    // shows "Resume: my-resume.pdf (247 KB)" alongside the other question
    // fields — no template changes needed in email.js.
    let extrasForEmail = extras;
    if (attachments.length > 0) {
      extrasForEmail = { ...(extras || {}), ...extrasSummary };
    }

    const site = await getSite(site_id);
    if (!site) {
      console.log(`[SUBMIT] result=not_found site_id=${site_id}`);
      return res.status(404).json({ error: 'Unknown site.' });
    }

    const recaptcha = await assessSubmission({
      token: readToken(req.body),
      site,
      siteId: site_id,
      userAgent: req.headers['user-agent'] || null,
    });
    const recaptchaFields = recaptchaRowFields(recaptcha);
    if (!recaptcha.accepted) {
      console.log(`[SUBMIT] result=recaptcha_rejected site_id=${site_id} outcome=${recaptcha.outcome}`);
      insertSubmission({
        site_id,
        form_type,
        name,
        email,
        phone,
        message,
        extra: extras,
        email_sent: false,
        email_error: `recaptcha:${recaptcha.outcome}`,
        ip: req.ip,
        user_agent: req.headers['user-agent'] || null,
        ...recaptchaFields,
      }).catch((err) => console.error('[SUBMIT] insertSubmission (recaptcha) failed:', err.message));
      if (traditional) {
        const ref = req.headers.referer || '/';
        return res.redirect(`${ref}${ref.includes('?') ? '&' : '?'}form=error`);
      }
      return res.status(400).json({ error: 'Submission could not be verified. Please try again.' });
    }

    // If no owner email configured, log and accept silently — don't send to a wrong address
    if (!site.ownerEmail) {
      console.log(`[SUBMIT] result=no_owner_email site_id=${site_id} — submission logged only`);
      insertSubmission({
        site_id,
        form_type,
        name,
        email,
        phone,
        message,
        extra: extras,
        email_sent: false,
        email_error: 'no_owner_email: site has no recipient configured in Pixel',
        ip: req.ip,
        user_agent: req.headers['user-agent'] || null,
        ...recaptchaFields,
      }).catch((err) => console.error('[SUBMIT] insertSubmission (no_owner_email) failed:', err.message));
      try {
        fs.appendFileSync(logFile, JSON.stringify({
          timestamp: new Date().toISOString(),
          site_id, name, phone: phone || null, email: email || null,
          form_type, ip: req.ip, emailSent: false, reason: 'no_owner_email'
        }) + '\n');
      } catch (_) {}
      return res.json({ success: true, message: "Thanks! We'll be in touch soon." });
    }

    // sendEmail now returns { sent, error, attempts } after 2026-08-19
    // reliability rewrite (30s timeout + retry-on-transient). See
    // services/email.js header.
    let emailSent = false;
    let emailError = null;
    let emailAttempts = 0;
    try {
      const result = await sendEmail({
        site,
        site_id,
        name,
        email,
        phone,
        message,
        form_type,
        extra: extrasForEmail,
        fieldLabels,
        attachments,
      });
      emailSent = result.sent;
      emailError = result.error;
      emailAttempts = result.attempts;
      if (emailAttempts > 1) {
        console.log(`[SUBMIT] email required ${emailAttempts} attempt(s) site_id=${site_id} sent=${emailSent}`);
      }
    } catch (err) {
      emailError = (err && err.message) || String(err);
      console.error('[SUBMIT] sendEmail threw:', emailError);
    }

    const logEntry = {
      timestamp: new Date().toISOString(),
      site_id,
      name,
      phone: phone || null,
      email: email || null,
      form_type,
      ip: req.ip,
      emailSent
    };

    try {
      fs.appendFileSync(logFile, JSON.stringify(logEntry) + '\n');
    } catch (err) {
      console.error('[LOG] Failed to write submission log:', err.message);
    }

    // Durable persistence to Pixel Supabase. Non-fatal — the visitor still
    // sees success even if the store is unavailable (email + local log are
    // the primary delivery paths). See services/submissions-store.js.
    insertSubmission({
      site_id,
      form_type,
      name,
      email,
      phone,
      message,
      extra: extras,
      field_labels: Object.keys(fieldLabels).length ? fieldLabels : null,
      attachments: attachmentsMeta.length ? attachmentsMeta : null,
      email_sent: emailSent,
      email_error: emailError,
      ip: req.ip,
      user_agent: req.headers['user-agent'] || null,
      ...recaptchaFields,
    }).catch((err) => console.error('[SUBMIT] insertSubmission failed:', err.message));

    if (!emailSent) {
      console.log(`[SUBMIT] result=email_failed site_id=${site_id}`);
      if (traditional) {
        const ref = req.headers.referer || '/';
        return res.redirect(`${ref}${ref.includes('?') ? '&' : '?'}form=error`);
      }
      return res.status(500).json({ error: "Failed to send message. Please try calling us directly." });
    }

    console.log(`[SUBMIT] result=success site_id=${site_id}`);
    if (traditional) {
      const ref = req.headers.referer || '/';
      return res.redirect(`${ref}${ref.includes('?') ? '&' : '?'}form=sent`);
    }
    res.json({ success: true, message: "Thanks! We'll be in touch soon." });
  } catch (err) {
    console.error('[SUBMIT] Unexpected error:', err);
    if (isTraditionalPost(req)) {
      const ref = req.headers.referer || '/';
      return res.redirect(`${ref}${ref.includes('?') ? '&' : '?'}form=error`);
    }
    res.status(500).json({ error: "Failed to send message. Please try calling us directly." });
  }
});

module.exports = router;
// Exported for unit tests — not part of the HTTP surface.
module.exports._internals = { parseFieldLabels, extractExtras };
