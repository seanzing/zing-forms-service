// Log failed/blocked submissions so they're visible in the Pixel Forms tab
// and can be caught by fleet monitoring. Non-fatal — never blocks the response.
// Imported lazily (require inside function) to avoid circular-module issues
// when tests stub insertSubmission before requiring this module.
function logFailedSubmission(req, reason) {
  // Publish-time smoke tests (POST /submit?_test=1) promise "no Supabase
  // insert". A failing smoke test was still writing a failed row here, which
  // showed up as a fake lost lead (20 such rows Oct 1 - Dec 2). The caller
  // still gets the 400 + reason in the response.
  if (req.query && req.query._test === '1') return;
  try {
    const { insertSubmission } = require('../services/submissions-store');
    const { site_id, name, email, phone, message } = req.body || {};
    // Capture the raw field names sent by the browser — the primary debug
    // signal for "wrong field names" failures (e.g. cn/ce/cp instead of
    // name/email/phone). Don't log values for honeypot hits (could contain
    // spam/injection payloads we don't want persisted).
    const isHoneypot = reason.startsWith('spam:');
    const rawFields = isHoneypot ? null : { raw_field_names: Object.keys(req.body || {}).join(', ') };
    insertSubmission({
      site_id: site_id || '(unknown)',
      form_type: (req.body || {}).form_type || 'contact',
      name: isHoneypot ? null : (name || null),
      email: isHoneypot ? null : (email || null),
      phone: isHoneypot ? null : (phone || null),
      message: isHoneypot ? null : (message || null),
      extra: rawFields,
      email_sent: false,
      email_error: reason,
      ip: req.ip,
      user_agent: req.headers && req.headers['user-agent'] || null,
    }).catch(() => {}); // fire-and-forget — never crash the middleware
  } catch (_) {}
}

function checkHoneypot(req, res, next) {
  if (req.body.website && String(req.body.website).trim() !== '') {
    console.log(`[SPAM] Honeypot triggered ip=${req.ip}`);
    logFailedSubmission(req, 'spam:honeypot');
    return res.json({ success: true, message: "Thanks! We'll be in touch soon." });
  }
  next();
}

function normalizeDudaFields(body) {
  // Duda forms use dmform-N fields with label-dmform-N companions that describe them.
  // E.g. name="dmform-0" + name="label-dmform-0" value="FIRST NAME"
  // Map label → standard field names.
  const LABEL_MAP = {
    'first name': 'first_name', 'firstname': 'first_name',
    'last name': 'last_name', 'lastname': 'last_name',
    'full name': 'full_name', 'name': 'full_name', 'your name': 'full_name',
    'email': 'email', 'email address': 'email', 'e-mail': 'email',
    'phone': 'phone', 'phone number': 'phone', 'telephone': 'phone', 'mobile': 'phone', 'cell': 'phone',
    'message': 'message', 'comments': 'message', 'comment': 'message',
    'notes': 'message', 'how can we help': 'message', 'subject': 'subject',
  };

  // Find all dmform-N keys
  const dmKeys = Object.keys(body).filter(k => /^dmform-\d+$/.test(k));
  if (dmKeys.length === 0) return; // not a Duda form

  dmKeys.forEach(key => {
    const raw = (body[`label-${key}`] || '').toLowerCase().trim();
    // Duda labels often carry punctuation: "Name:", "Email:", "Phone *",
    // "Name (Required)". Without stripping it, "name:" missed the map and
    // every lead was rejected (real repro: Antonio's vhyntdld, 9 leads).
    const label = raw.replace(/\(required\)/g, '').replace(/[*:]+/g, ' ').replace(/\s+/g, ' ').trim();
    const value = body[key];
    const mapped = LABEL_MAP[label] || LABEL_MAP[raw];
    if (mapped && value) body[mapped] = value;
  });
}

// Case-insensitive alias map: any incoming field key whose lowercased+trimmed
// (whitespace-collapsed) form matches an entry below is mirrored onto the
// canonical key IF that canonical isn't already set on req.body.
//
// This handles human-labeled forms like:
//   { "Full name": "Alice", "Email": "a@b.com", "Phone": "555" }
// which used to slip past the resolver and 400 with "name is required."
// (Real repro: axce8w7k / Naples Tennis.)
const HUMAN_LABEL_ALIASES = {
  // name variants → name
  'name': 'name',
  'full name': 'name',
  'fullname': 'name',
  'your name': 'name',
  'yourname': 'name',
  // abbreviated / designer shorthand → name
  // (cn = "customer name" — real repro: Alvarado's Drywall c4owsllv 2026-10-09)
  'cn': 'name',
  'fn': 'name',       // "full name" abbreviation
  'nm': 'name',
  // first / last
  'first name': 'first_name',
  'firstname': 'first_name',
  'first': 'first_name',
  'last name': 'last_name',
  'lastname': 'last_name',
  'last': 'last_name',
  // email — including common designer abbreviations
  'email': 'email',
  'email address': 'email',
  'emailaddress': 'email',
  'e-mail': 'email',
  'e mail': 'email',
  'ce': 'email',      // "customer email" — real repro: Alvarado's Drywall
  'em': 'email',
  'mail': 'email',
  // phone — including common designer abbreviations
  'phone': 'phone',
  'phone number': 'phone',
  'phonenumber': 'phone',
  'telephone': 'phone',
  'mobile': 'phone',
  'mobile number': 'phone',
  'cell': 'phone',
  'cell phone': 'phone',
  'cp': 'phone',      // "customer phone" — real repro: Alvarado's Drywall
  'ph': 'phone',
  'tel': 'phone',
  // message — including common designer abbreviations
  'message': 'message',
  'comments': 'message',
  'comment': 'message',
  'notes': 'message',
  'how can we help': 'message',
  'how can we help you': 'message',
  'cm': 'message',    // "customer message" — real repro: Alvarado's Drywall
  'msg': 'message',
  'details': 'message',
  'description': 'message',
  'project details': 'message',
  'project description': 'message',
  'tell us more': 'message',
  // subject
  'subject': 'subject',
};

function normalizeHumanLabels(body) {
  // Build a lookup of lowercased key → original key so we can mirror without
  // clobbering. Iterate the body keys once.
  for (const key of Object.keys(body)) {
    if (typeof key !== 'string') continue;
    // Collapse internal whitespace and lowercase, but keep spaces so
    // "Full  Name" and "Full name" both resolve. Also fold hyphens and
    // underscores to a single space so kebab-case field names like
    // "first-name" (a real Claude Design export shape — California
    // Gleaming Express Wash, 63tyj8lx, reported every quote-form
    // submission 400ing with "name is required" because the alias map
    // only had "first name"/"firstname", never "first-name") resolve the
    // same as their space- and underscore-separated siblings.
    const norm = key.toLowerCase().trim().replace(/[\s_-]+/g, ' ');
    const canonical = HUMAN_LABEL_ALIASES[norm];
    if (!canonical) continue;
    // Don't overwrite an already-set canonical value. Predictable precedence:
    // whichever key literally matches the canonical wins.
    if (key === canonical) continue;
    if (body[canonical] !== undefined && body[canonical] !== null && String(body[canonical]).trim() !== '') continue;
    const value = body[key];
    if (value === undefined || value === null || String(value).trim() === '') continue;
    body[canonical] = value;
  }
}

function validateSubmission(req, res, next) {
  // Normalize Duda-style fields first
  normalizeDudaFields(req.body);

  // Then mirror case-insensitive human labels (Full name, Email, Phone, etc.)
  // onto canonical keys.
  normalizeHumanLabels(req.body);

  const { site_id, email, phone } = req.body;

  // Accept multiple common name field variants
  const name =
    req.body.name ||
    req.body.full_name ||
    req.body.fullName ||
    req.body.your_name ||
    (req.body.first_name
      ? [req.body.first_name, req.body.last_name].filter(Boolean).join(' ')
      : null);

  // Normalise onto req.body.name so downstream handlers always see it
  if (name) req.body.name = String(name).trim();

  if (!site_id) {
    logFailedSubmission(req, 'validation:site_id is required');
    return res.status(400).json({ error: 'site_id is required.' });
  }

  const hasContact =
    (email && String(email).trim() !== '') || (phone && String(phone).trim() !== '');

  // A missing name no longer rejects a lead that has a way to reach the
  // visitor (2026-12-02). Designs use dozens of name-field spellings
  // (contact_name, f-name, Guardian, unnamed inputs, ...); rejecting on an
  // unrecognised name threw away real leads that carried an email/phone
  // (e.g. Retro-man xj6w0429: 21 leads, 0 delivered). Fully blank
  // submissions are still rejected with the original reason string so
  // existing reports keyed on it keep working.
  if ((!req.body.name || req.body.name === '') && !hasContact) {
    logFailedSubmission(req, 'validation:name is required — raw fields: ' + Object.keys(req.body).join(', '));
    return res.status(400).json({ error: 'name is required.' });
  }

  if (!hasContact) {
    logFailedSubmission(req, 'validation:email or phone is required');
    return res.status(400).json({ error: 'At least one of email or phone is required.' });
  }

  next();
}

module.exports = { checkHoneypot, validateSubmission };
