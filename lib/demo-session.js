import { createHash, createHmac, timingSafeEqual } from 'node:crypto';

const cookie = '__Host-index_demo';
const lifetime = 3600;
const digest = value => createHash('sha256').update(value).digest('hex');
const equal = (left, right) => left.length === right.length && timingSafeEqual(Buffer.from(left), Buffer.from(right));

function configuration(env) {
  if (env.INDEX_DEMO_ANSWERS_ENABLED !== '1' || env.INDEX_ANSWERS_ENABLED !== '1' ||
      !/^[a-f0-9]{64,}$/i.test(env.INDEX_DEMO_SESSION_KEY ?? '')) return null;
  const passes = (env.INDEX_DEMO_PASS_HASHES ?? '').split(',');
  if (passes.length > 100 || passes.some(pass => !/^[a-f0-9]{64}$/.test(pass))) return null;
  return { key: env.INDEX_DEMO_SESSION_KEY, passes };
}

function signature(key, payload) {
  return createHmac('sha256', key).update(`index-demo.v1.${payload}`).digest('hex');
}

export function demoEnabled(env = process.env) { return configuration(env) !== null; }

export function demoCaller(request, env = process.env, now = Math.floor(Date.now() / 1000)) {
  const config = configuration(env);
  const token = String(request.headers?.cookie ?? '').split(/;\s*/).find(value => value.startsWith(`${cookie}=`));
  const match = /^__Host-index_demo=([a-f0-9]{64})\.(\d{10})\.([a-f0-9]{64})$/.exec(token ?? '');
  if (!config || !match) return null;
  const [, caller, expires, mac] = match;
  if (+expires <= now || +expires > now + lifetime || !config.passes.includes(caller) ||
      !equal(mac, signature(config.key, `${caller}.${expires}`))) return null;
  return caller;
}

export function issueDemo(request, pass, env = process.env, now = Math.floor(Date.now() / 1000)) {
  const config = configuration(env);
  const expected = `https://${request.headers?.host}`;
  if (!config || request.headers?.origin !== expected || !/^[\x21-\x7e]{32,128}$/.test(pass ?? '')) return null;
  const caller = digest(pass);
  if (!config.passes.some(candidate => equal(candidate, caller))) return null;
  const value = `${caller}.${now + lifetime}`;
  return `${cookie}=${value}.${signature(config.key, value)}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${lifetime}`;
}
