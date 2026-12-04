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
  // 2026-12-02 — name spellings seen on live sites whose leads were all
  // rejected (production data Oct 1 - Dec 2):
  'contact name': 'name',   // contact_name — Retro-man xj6w0429, Smart Clean qxcw1uec
  'fname': 'first_name',    // fname/lname — Kitchen & Bath r0v4dxfu, Total Home Fencing
  'lname': 'last_name',
  'guardian': 'name',       // McIntyre SNS dwj1hymv (parent/guardian fills the form)
  'guardian name': 'name',
  'parent name': 'name',    // Educational Investments 5okxw6d6
};

// Short designer prefixes in front of a standard field: f-name, cf-email,
// hl-msg, wa_phone (Kingdom Fencing 35av3k2s, S&S Security g3ytdhu8,
// Hookline gdlk49lk, Warrior Nutrition j5jh9fjg). Only 1-3 letter prefixes
// and only these targets, to keep the rule narrow.
const PREFIXED_FIELD = /^[a-z]{1,3} (name|full name|email|phone|msg|message)$/;
const PREFIXED_TARGET = { 'name': 'name', 'full name': 'name', 'email': 'email', 'phone': 'phone', 'msg': 'message', 'message': 'message' };

// A single "contact" / "reply" box that takes either an email or a phone
// (Kitchen & Bath "contact", Hookline "hl-contact", Energy Savers ufw4pqfe
// "Reply" (tel input), Crime Decon uyncqgqq "reply" = "Phone Or Email").
const CONTACT_FIELD = /^([a-z]{1,3} )?(contact|reply)$/;

// Duplicate inputs with the same name arrive as arrays (multer/qs), e.g.
// Retro-man's first+last name are both name="contact_name" → ["John","Smith"].
function flatValue(v) {
  return Array.isArray(v) ? v.map((x) => String(x).trim()).filter(Boolean).join(' ') : v;
}

function isBlank(v) {
  return v === undefined || v === null || String(v).trim() === '';
}

function routeContactValue(body, value) {
  const s = String(value).trim();
  if (s.includes('@')) {
    if (isBlank(body.email)) body.email = s;
  } else if ((s.match(/\d/g) || []).length >= 7) {
    if (isBlank(body.phone)) body.phone = s;
  }
}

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
    if (CONTACT_FIELD.test(norm)) {
      const v = flatValue(body[key]);
      if (!isBlank(v)) routeContactValue(body, v);
      continue;
    }
    const prefixed = norm.match(PREFIXED_FIELD);
    const canonical = HUMAN_LABEL_ALIASES[norm] || (prefixed && PREFIXED_TARGET[prefixed[1]]);
    if (!canonical) continue;
    // Don't overwrite an already-set canonical value. Predictable precedence:
    // whichever key literally matches the canonical wins.
    if (key === canonical) continue;
    if (!isBlank(flatValue(body[canonical]))) continue;
    const value = flatValue(body[key]);
    if (isBlank(value)) continue;
    body[canonical] = value;
  }
}

// Pixel ships a hidden `_field_labels` JSON { fieldName: "Question text" }
// on every injected form. Use it to identify fields whose *name* we don't
// recognise but whose *label* we do, e.g. dmform-0 → "Name" (Care Notary
// mq89fkjb, Savon 38brt9za: Duda fields with no label-dmform-N companion).
// Only keys that no key-based rule already recognised are considered, and
// only empty canonical fields are filled.
function keyIsRecognised(key) {
  const norm = key.toLowerCase().trim().replace(/[\s_-]+/g, ' ');
  return Boolean(HUMAN_LABEL_ALIASES[norm] || PREFIXED_FIELD.test(norm) || CONTACT_FIELD.test(norm));
}

function normalizeFromFieldLabels(body) {
  let labels = body._field_labels;
  if (typeof labels === 'string') {
    try { labels = JSON.parse(labels); } catch { return; }
  }
  if (!labels || typeof labels !== 'object' || Array.isArray(labels)) return;
  for (const [key, label] of Object.entries(labels)) {
    if (typeof label !== 'string' || !(key in body) || keyIsRecognised(key)) continue;
    const value = flatValue(body[key]);
    if (isBlank(value)) continue;
    const nl = label.toLowerCase()
      .replace(/\(required\)/g, '')
      .replace(/[*:?]+/g, ' ')
      .replace(/[\s_-]+/g, ' ')
      .trim();
    if (/\b(phone|email)\b.*\b(phone|email)\b/.test(nl) || nl === 'contact') {
      routeContactValue(body, value); // "Phone / Email"
      continue;
    }
    const canonical = HUMAN_LABEL_ALIASES[nl];
    if (!canonical || !isBlank(flatValue(body[canonical]))) continue;
    body[canonical] = value;
  }
}

// Last resort for Duda forms that ship no labels at all (FIXitRus kmijcmi0:
// dmform-0..4, no label-dmform-N, no _field_labels). dmform-N names carry no
// meaning, so if email/phone are still missing, take a dmform value that is
// *entirely* an email address or *entirely* a phone number. Strict full-match
// only; free-text fields that merely contain a number are not touched.
const STRICT_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const STRICT_PHONE = /^\+?[\d\s().-]{7,20}$/;
function sniffDudaContact(body) {
  for (const key of Object.keys(body)) {
    if (!/^dmform-\d+$/.test(key)) continue;
    const v = String(flatValue(body[key]) ?? '').trim();
    if (isBlank(body.email) && STRICT_EMAIL.test(v)) body.email = v;
    // >= 10 digits: a full phone number, so a ZIP+4 ("12345-6789") is never taken.
    else if (isBlank(body.phone) && STRICT_PHONE.test(v) && (v.match(/\d/g) || []).length >= 10) body.phone = v;
  }
}

function validateSubmission(req, res, next) {
  // Normalize Duda-style fields first
  normalizeDudaFields(req.body);

  // Then mirror case-insensitive human labels (Full name, Email, Phone, etc.)
  // onto canonical keys.
  normalizeHumanLabels(req.body);

  // Then use Pixel's _field_labels for fields neither pass recognised.
  normalizeFromFieldLabels(req.body);

  // Finally, Duda dmform-N values that are unmistakably an email/phone.
  sniffDudaContact(req.body);

  // email/phone/message are stored in text columns; two inputs sharing one
  // of these names arrive as an array, so flatten to a single string.
  for (const k of ['email', 'phone', 'message']) {
    if (Array.isArray(req.body[k])) req.body[k] = flatValue(req.body[k]);
  }

  const { site_id, email, phone } = req.body;

  // Accept multiple common name field variants
  // flatValue: two inputs sharing one name arrive as an array → "John Smith".
  const name =
    flatValue(req.body.name) ||
    flatValue(req.body.full_name) ||
    req.body.fullName ||
    req.body.your_name ||
    (req.body.first_name
      ? [flatValue(req.body.first_name), flatValue(req.body.last_name)].filter(Boolean).join(' ')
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
