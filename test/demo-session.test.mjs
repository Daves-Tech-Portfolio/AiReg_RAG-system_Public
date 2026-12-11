import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { demoCaller, demoEnabled, issueDemo } from '../lib/demo-session.js';

const pass = 'fixture-only-pass-unique-to-this-test';
const hash = createHash('sha256').update(pass).digest('hex');
const env = { INDEX_DEMO_ANSWERS_ENABLED: '1', INDEX_ANSWERS_ENABLED: '1',
  INDEX_DEMO_SESSION_KEY: 'a'.repeat(64), INDEX_DEMO_PASS_HASHES: hash };
const now = 1_796_900_000;
const request = { headers: { origin: 'https://index.example.test', host: 'index.example.test' } };

test('demo passes issue a server-verifiable, expiring, host-only cookie', () => {
  const issued = issueDemo(request, pass, env, now);
  assert.match(issued, /HttpOnly; Secure; SameSite=Strict; Path=\//);
  const authenticated = { headers: { cookie: issued.split(';')[0] } };
  assert.equal(demoCaller(authenticated, env, now), hash);
  assert.equal(demoCaller(authenticated, env, now + 3600), null);
  assert.equal(demoCaller(authenticated, { ...env, INDEX_DEMO_PASS_HASHES: 'b'.repeat(64) }, now), null);
  const tampered = { headers: { cookie: authenticated.headers.cookie.replace(`.${now + 3600}.`, `.${now + 60}.`) } };
  assert.equal(demoCaller(tampered, env, now), null);
});

test('demo access fails closed for foreign origins, bad passes and disabled or incomplete settings', () => {
  assert.equal(issueDemo({ headers: { ...request.headers, origin: 'https://elsewhere.test' } }, pass, env, now), null);
  assert.equal(issueDemo(request, 'unknown-password-unique-to-this-test', env, now), null);
  assert.equal(demoEnabled({ ...env, INDEX_DEMO_ANSWERS_ENABLED: '0' }), false);
  assert.equal(demoEnabled({ ...env, INDEX_ANSWERS_ENABLED: '0' }), false);
  assert.equal(demoEnabled({ ...env, INDEX_DEMO_SESSION_KEY: 'invalid' }), false);
});
