/**
 * Tests for src/middleware/spam.js — specifically the case-insensitive
 * human-labeled field normalization added after Naples Tennis (axce8w7k)
 * started shipping `"Full name"`, `"Email"`, `"Phone"` and getting rejected
 * with HTTP 400 `{"error":"name is required."}`.
 *
 * Also covers regression on Duda dmform-N and first_name+last_name paths.
 *
 * Run: node --test src/middleware/__tests__/spam.test.js
 */

const { test, describe } = require('node:test');
const assert = require('node:assert/strict');

const { validateSubmission } = require('../spam');

function runMiddleware(body) {
  const req = { body, ip: '127.0.0.1' };
  let statusCode = 200;
  let jsonPayload = null;
  const res = {
    status(code) { statusCode = code; return this; },
    json(payload) { jsonPayload = payload; return this; },
  };
  let nextCalled = false;
  const next = () => { nextCalled = true; };
  validateSubmission(req, res, next);
  return { req, statusCode, jsonPayload, nextCalled };
}

describe('validateSubmission — case-insensitive human labels', () => {
  test('"Full name" mirrors onto req.body.name', () => {
    const { req, nextCalled, statusCode } = runMiddleware({
      site_id: 'axce8w7k',
      'Full name': 'Alice',
      'Email': 'a@b.com',
      'Phone': '555',
    });
    assert.equal(nextCalled, true, 'next() should be called');
    assert.equal(statusCode, 200);
    assert.equal(req.body.name, 'Alice');
  });

  test('"Email" mirrors onto req.body.email', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: 'x',
      'Full name': 'Alice',
      'Email': 'a@b.com',
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.email, 'a@b.com');
  });

  test('"Phone" mirrors onto req.body.phone', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: 'x',
      'Full name': 'Alice',
      'Phone': '555-1212',
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.phone, '555-1212');
  });

  test('"Message" mirrors onto req.body.message', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: 'x',
      'Full name': 'Alice',
      'Email': 'a@b.com',
      'Message': 'hello there',
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.message, 'hello there');
  });

  test('original human-labeled keys are preserved (mirror, not replace)', () => {
    const { req } = runMiddleware({
      site_id: 'x',
      'Full name': 'Alice',
      'Email': 'a@b.com',
      'Phone': '555',
    });
    assert.equal(req.body['Full name'], 'Alice');
    assert.equal(req.body['Email'], 'a@b.com');
    assert.equal(req.body['Phone'], '555');
  });

  test('existing lowercase canonical is NOT overwritten by capitalized sibling', () => {
    const { req } = runMiddleware({
      site_id: 'x',
      name: 'CanonicalWins',
      'Full name': 'Loser',
      email: 'canonical@x.com',
      'Email': 'loser@x.com',
      phone: '111',
      'Phone': '222',
    });
    assert.equal(req.body.name, 'CanonicalWins');
    assert.equal(req.body.email, 'canonical@x.com');
    assert.equal(req.body.phone, '111');
  });

  test('Naples repro end-to-end — no 400', () => {
    // Exact shape from the axce8w7k repro in the task description.
    const { statusCode, jsonPayload, nextCalled } = runMiddleware({
      site_id: 'axce8w7k',
      'Full name': 'Test',
      'Email': 't@t.com',
      'Phone': '555',
    });
    assert.equal(nextCalled, true, `expected next(), got ${statusCode} ${JSON.stringify(jsonPayload)}`);
    assert.equal(statusCode, 200);
    assert.equal(jsonPayload, null);
  });

  test('case-insensitive variants: FULL NAME, YourName, EMAIL ADDRESS', () => {
    const r1 = runMiddleware({ site_id: 'x', 'FULL NAME': 'Bob', 'EMAIL': 'b@b.com' });
    assert.equal(r1.req.body.name, 'Bob');
    assert.equal(r1.req.body.email, 'b@b.com');

    const r2 = runMiddleware({ site_id: 'x', 'YourName': 'Carol', 'phone': '999' });
    assert.equal(r2.req.body.name, 'Carol');

    const r3 = runMiddleware({ site_id: 'x', 'Name': 'Dave', 'Email Address': 'd@d.com' });
    assert.equal(r3.req.body.name, 'Dave');
    assert.equal(r3.req.body.email, 'd@d.com');
  });

  test('bare first / last (real repro: Ten4, ptceevj3 — sales/support/billing/savings forms)', () => {
    const { req, nextCalled, statusCode } = runMiddleware({
      site_id: 'ptceevj3',
      first: 'Test',
      last: 'Diagnostic',
      email: 't@t.com',
      phone: '5551234567',
    });
    assert.equal(nextCalled, true, 'next() should be called');
    assert.equal(statusCode, 200);
    assert.equal(req.body.name, 'Test Diagnostic');
  });

  test('kebab-case with hyphens: first-name / last-name (real repro: California Gleaming Express Wash, 63tyj8lx)', () => {
    // Every quote-form submission on this live site 400'd with "name is
    // required" — the Claude Design export used literal HTML name
    // attributes "first-name" / "last-name" (hyphenated), which the alias
    // map didn't recognize (it only had "first name" / "firstname").
    const { req, nextCalled, statusCode, jsonPayload } = runMiddleware({
      site_id: '63tyj8lx',
      'first-name': 'Test',
      'last-name': 'Diagnostic',
      email: 't@t.com',
      phone: '555',
    });
    assert.equal(nextCalled, true, `expected next(), got ${statusCode} ${JSON.stringify(jsonPayload)}`);
    assert.equal(req.body.name, 'Test Diagnostic');
  });

  test('kebab-case single-word variants (e-mail, cell-phone) resolve', () => {
    const r1 = runMiddleware({ site_id: 'x', name: 'Eve', 'e-mail': 'e@e.com' });
    assert.equal(r1.req.body.email, 'e@e.com');

    const r2 = runMiddleware({ site_id: 'x', name: 'Frank', 'cell-phone': '555-9999' });
    assert.equal(r2.req.body.phone, '555-9999');
  });
});

describe('validateSubmission — existing behavior (regression checks)', () => {
  test('first_name + last_name combined still works', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: 'x',
      first_name: 'Jane',
      last_name: 'Doe',
      email: 'j@d.com',
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.name, 'Jane Doe');
  });

  test('Duda dmform-N + label-dmform-N still works', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: 'x',
      'dmform-0': 'Jane Duda',
      'label-dmform-0': 'FULL NAME',
      'dmform-1': 'jd@example.com',
      'label-dmform-1': 'EMAIL',
      'dmform-2': '555-0000',
      'label-dmform-2': 'PHONE',
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.name, 'Jane Duda');
    assert.equal(req.body.email, 'jd@example.com');
    assert.equal(req.body.phone, '555-0000');
  });

  test('Duda labels with trailing colon / asterisk / (Required) resolve (real repro: Antonio\'s vhyntdld)', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: 'vhyntdld',
      'dmform-0': 'Tony Customer', 'label-dmform-0': 'Name:',
      'dmform-1': 'tc@example.invalid', 'label-dmform-1': 'Email:',
      'dmform-2': '555-0102', 'label-dmform-2': 'Phone *',
      'dmform-3': 'Car will not start', 'label-dmform-3': 'Message (Required)',
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.name, 'Tony Customer');
    assert.equal(req.body.email, 'tc@example.invalid');
    assert.equal(req.body.phone, '555-0102');
    assert.equal(req.body.message, 'Car will not start');
  });

  // ── 2026-12-02: spellings from live sites whose leads were all rejected ──
  test('Retro-man: two inputs both named contact_name (array) → name "John Smith"', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: 'xj6w0429', contact_name: ['John', 'Smith'], phone: '385-555-0000', email: 'js@example.invalid',
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.name, 'John Smith');
  });

  test('Kitchen & Bath: fname/lname + combined "contact" holding an email', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: 'r0v4dxfu', fname: 'Kay', lname: 'Bee', contact: 'kb@example.invalid', message: 'New kitchen',
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.name, 'Kay Bee');
    assert.equal(req.body.email, 'kb@example.invalid');
  });

  test('Hookline: hl-name + hl-contact holding a phone + hl-msg', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: 'gdlk49lk', 'hl-name': 'Hank', 'hl-contact': '(555) 010-2030', 'hl-msg': 'Tow needed',
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.name, 'Hank');
    assert.equal(req.body.phone, '(555) 010-2030');
    assert.equal(req.body.message, 'Tow needed');
  });

  test('prefixed fields: f-name / cf-email / wa_phone / f-msg', () => {
    const r1 = runMiddleware({ site_id: '35av3k2s', 'f-name': 'Kim', 'f-email': 'k@example.invalid', 'f-msg': 'Fence' });
    assert.equal(r1.req.body.name, 'Kim');
    assert.equal(r1.req.body.email, 'k@example.invalid');
    assert.equal(r1.req.body.message, 'Fence');
    const r2 = runMiddleware({ site_id: 'g3ytdhu8', 'cf-name': 'Sam', 'cf-phone': '5550103' });
    assert.equal(r2.req.body.name, 'Sam');
    assert.equal(r2.req.body.phone, '5550103');
    const r3 = runMiddleware({ site_id: 'j5jh9fjg', wa_name: 'Wes', wa_email: 'w@example.invalid' });
    assert.equal(r3.req.body.name, 'Wes');
  });

  test('Guardian / Parent Name → name; Student Name stays as an extra field', () => {
    const r1 = runMiddleware({ site_id: 'dwj1hymv', Guardian: 'Pat Parent', Email: 'p@example.invalid' });
    assert.equal(r1.req.body.name, 'Pat Parent');
    const r2 = runMiddleware({ site_id: '5okxw6d6', 'Student Name': 'Kid', 'Parent Name': 'Mom', Phone: '5550104' });
    assert.equal(r2.req.body.name, 'Mom');
    assert.equal(r2.req.body['Student Name'], 'Kid');
  });

  test('a literal name field still wins over aliases (no clobbering)', () => {
    const { req } = runMiddleware({ site_id: 'x', name: 'Real Name', contact_name: 'Other', 'f-name': 'Third', email: 'a@b.invalid' });
    assert.equal(req.body.name, 'Real Name');
  });

  test('Energy Savers / Crime Decon: a "Reply" field routes by value', () => {
    const r1 = runMiddleware({ site_id: 'ufw4pqfe', Name: 'Ed', Preference: 'Call', Reply: '555-010-2050', Details: 'Roof leak' });
    assert.equal(r1.nextCalled, true);
    assert.equal(r1.req.body.phone, '555-010-2050');
    const r2 = runMiddleware({ site_id: 'uyncqgqq', name: 'Cee', reply: 'cee@example.invalid' });
    assert.equal(r2.req.body.email, 'cee@example.invalid');
  });

  test('array-valued email / phone / message are flattened to strings (text columns)', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: 'x', name: 'A', email: ['a@b.invalid', ''], phone: ['555-0107'], message: ['Line one', 'Line two'],
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.email, 'a@b.invalid');
    assert.equal(req.body.phone, '555-0107');
    assert.equal(req.body.message, 'Line one Line two');
  });

  test('other array fields (checkbox groups) are left as arrays for the email to list', () => {
    const { req } = runMiddleware({ site_id: 'x', name: 'A', email: 'a@b.invalid', services: ['Epoxy', 'Painting'] });
    assert.deepEqual(req.body.services, ['Epoxy', 'Painting']);
  });

  test('"contact" with neither an email nor 7+ digits is ignored (not guessed)', () => {
    const { req, nextCalled } = runMiddleware({ site_id: 'x', name: 'A', contact: 'call me' });
    assert.equal(req.body.email, undefined);
    assert.equal(req.body.phone, undefined);
    assert.equal(nextCalled, false);
  });

  test('narrow prefix rule: company_name / business_name are NOT taken as the visitor name', () => {
    const { req } = runMiddleware({ site_id: 'x', company_name: 'Acme', business_name: 'Acme LLC', email: 'a@b.invalid' });
    assert.equal(req.body.name, undefined);
  });

  // ── _field_labels as a label source (2026-12-02) ──
  test('Savon: dmform fields with no label-dmform companions resolve via _field_labels', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: '38brt9za',
      _field_labels: JSON.stringify({ 'dmform-0': 'First name', 'dmform-4': 'Last name', 'dmform-1': 'Email address', 'dmform-2': 'Phone number', service: 'How can we help?', 'dmform-3': 'Message or comment' }),
      'dmform-0': 'Sally', 'dmform-4': 'Vee', 'dmform-1': 'sv@example.invalid', 'dmform-2': '5550105', service: 'Windshield', 'dmform-3': '2019 Civic',
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.name, 'Sally Vee');
    assert.equal(req.body.email, 'sv@example.invalid');
    assert.equal(req.body.phone, '5550105');
  });

  test('Care Notary: label "Name (Required)" style with punctuation resolves', () => {
    const { req } = runMiddleware({
      site_id: 'mq89fkjb',
      _field_labels: { 'dmform-0': 'Name (Required)', 'dmform-1': 'Email:', 'dmform-2': 'Phone' },
      'dmform-0': 'Nora', 'dmform-1': 'n@example.invalid', 'dmform-2': '',
    });
    assert.equal(req.body.name, 'Nora');
    assert.equal(req.body.email, 'n@example.invalid');
  });

  test('a "Phone / Email" label routes by value', () => {
    const { req } = runMiddleware({
      site_id: 'x', _field_labels: '{"reach":"Phone / Email"}', reach: 'r@example.invalid', name: 'R',
    });
    assert.equal(req.body.email, 'r@example.invalid');
  });

  test('labels never override a key-based match (Retro-man ships a wrong label "Lname" for contact_name)', () => {
    const { req } = runMiddleware({
      site_id: 'xj6w0429', _field_labels: '{"contact_name":"Lname","phone":"Fphone"}', contact_name: ['John', 'Smith'], phone: '5550106',
    });
    assert.equal(req.body.name, 'John Smith');
    assert.equal(req.body.last_name, undefined);
  });

  test('malformed _field_labels is ignored, not fatal', () => {
    const { nextCalled } = runMiddleware({ site_id: 'x', _field_labels: '{not json', email: 'a@b.invalid' });
    assert.equal(nextCalled, true);
  });

  // ── Duda forms with no labels at all (2026-12-02) ──
  test('FIXitRus: unlabelled dmform values that are exactly an email / phone are used', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: 'kmijcmi0', form_type: 'support',
      'dmform-0': 'Fred', 'dmform-4': 'Fix', 'dmform-1': 'ff@example.invalid', 'dmform-2': '(555) 010-2040',
      service: 'Kitchen remodel', city: 'Austin', 'dmform-3': 'Call me at 555 010 9999 after 5',
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.email, 'ff@example.invalid');
    assert.equal(req.body.phone, '(555) 010-2040');
  });

  test('a free-text dmform value that only contains a number is not taken as the phone', () => {
    const { req } = runMiddleware({ site_id: 'x', 'dmform-3': 'Call me at 555 010 9999 after 5' });
    assert.equal(req.body.phone, undefined);
  });

  test('a ZIP+4 in a dmform field is not taken as the phone', () => {
    const { req } = runMiddleware({ site_id: 'x', 'dmform-5': '12345-6789', 'dmform-1': 'z@example.invalid' });
    assert.equal(req.body.phone, undefined);
    assert.equal(req.body.email, 'z@example.invalid');
  });

  test('value sniffing only applies to dmform-N, never to named fields', () => {
    const { req } = runMiddleware({ site_id: 'x', referral: 'friend@example.invalid', name: 'A' });
    assert.equal(req.body.email, undefined);
  });

  test('lowercase full_name still works', () => {
    const { req, nextCalled } = runMiddleware({
      site_id: 'x',
      full_name: 'Sam',
      email: 's@s.com',
    });
    assert.equal(nextCalled, true);
    assert.equal(req.body.name, 'Sam');
  });

  test('missing site_id still 400s', () => {
    const { statusCode, jsonPayload, nextCalled } = runMiddleware({
      'Full name': 'Alice', 'Email': 'a@b.com',
    });
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 400);
    assert.match(jsonPayload.error, /site_id/);
  });

  // 2026-12-02: a missing/unrecognised name no longer rejects a lead that
  // carries an email or phone (real repro: Retro-man xj6w0429 sends
  // `contact_name`, 21 leads rejected, 0 delivered).
  test('missing name but email present → accepted (name left unset)', () => {
    const { req, statusCode, nextCalled } = runMiddleware({
      site_id: 'x', email: 'a@b.com',
    });
    assert.equal(nextCalled, true);
    assert.equal(statusCode, 200);
    assert.equal(req.body.name, undefined);
  });

  test('missing name but phone present → accepted', () => {
    const { nextCalled, statusCode } = runMiddleware({
      site_id: 'x', contact_name: 'Ignored For Now', phone: '555-0101', message: 'Need AC repair',
    });
    assert.equal(nextCalled, true);
    assert.equal(statusCode, 200);
  });

  test('fully blank submission (no name, no email, no phone) still 400s with the name reason', () => {
    const { statusCode, jsonPayload, nextCalled } = runMiddleware({
      site_id: 'x', name: '', email: '', phone: '', message: '',
    });
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 400);
    assert.match(jsonPayload.error, /name/);
  });

  test('only site_id sent (unnamed inputs) still 400s', () => {
    const { statusCode, nextCalled } = runMiddleware({ site_id: 'brp4zaze' });
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 400);
  });

  test('whitespace-only email/phone does not count as contact', () => {
    const { statusCode, nextCalled } = runMiddleware({ site_id: 'x', email: '   ', phone: ' ' });
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 400);
  });

  test('missing both email and phone still 400s', () => {
    const { statusCode, jsonPayload, nextCalled } = runMiddleware({
      site_id: 'x', 'Full name': 'Alice',
    });
    assert.equal(nextCalled, false);
    assert.equal(statusCode, 400);
    assert.match(jsonPayload.error, /email or phone/);
  });
});
