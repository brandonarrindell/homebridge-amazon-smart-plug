import crypto from 'node:crypto';
const AGENT = 'AmazonWebView/Amazon Alexa/2.2.651540.0/iOS/18.3.1/iPhone';
const APP_VERSION = '2.2.651540.0';
const TYPE = 'A2IVLV5VM2W81';
const NAME = 'Homebridge Amazon Smart Plugs';
export class SetupError extends Error {
  constructor(message, reason = 'network') {
    super(message);
    this.reason = reason;
  }
}
const fail = (message, reason) => { throw new SetupError(message, reason); };
const call = async (label, url, options) => {
  let reply, text;
  try {
    reply = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(20000), ...options });
    text = await reply.text();
  } catch { fail(`${label}: no answer`); }
  let body;
  try { body = JSON.parse(text); } catch { /* reported by status */ }
  return { status: reply.status, body, cookies: reply.headers.getSetCookie() };
};

export function startSignIn() {
  const serial = crypto.randomBytes(16).toString('hex').toUpperCase();
  const verifier = crypto.randomBytes(32).toString('base64url');
  const client = Buffer.from(`${serial}#${TYPE}`).toString('hex');
  const q = new URLSearchParams({
    'openid.return_to': 'https://www.amazon.com/ap/maplanding',
    'openid.assoc_handle': 'amzn_dp_project_dee_ios',
    'openid.identity': 'http://specs.openid.net/auth/2.0/identifier_select',
    pageId: 'amzn_dp_project_dee_ios',
    accountStatusPolicy: 'P1',
    'openid.claimed_id': 'http://specs.openid.net/auth/2.0/identifier_select',
    'openid.mode': 'checkid_setup',
    'openid.ns.oa2': 'http://www.amazon.com/ap/ext/oauth/2',
    'openid.oa2.client_id': `device:${client}`,
    'openid.ns.pape': 'http://specs.openid.net/extensions/pape/1.0',
    'openid.oa2.response_type': 'code',
    'openid.ns': 'http://specs.openid.net/auth/2.0',
    'openid.pape.max_auth_age': '0',
    'openid.oa2.scope': 'device_auth_access',
    'openid.oa2.code_challenge_method': 'S256',
    'openid.oa2.code_challenge': crypto.createHash('sha256').update(verifier).digest('base64url'),
    language: 'en_US',
  });
  return { state: { serial, verifier, client }, url: `https://www.amazon.com/ap/signin?${q}` };
}

export function landingCode(landing) {
  try {
    const u = new URL(landing.trim());
    const codes = u.searchParams.getAll('openid.oa2.authorization_code');
    if (u.origin === 'https://www.amazon.com' && u.pathname === '/ap/maplanding'
        && !u.username && !u.password && codes.length === 1 && codes[0]) return codes[0];
  } catch { /* Use the same message for invalid addresses and missing codes. */ }
  fail('The pasted text is not the Amazon landing address with a sign-in code.', 'address');
}

export async function register({ serial, verifier, client }, code) {
  if (typeof code !== 'string' || !code || code.length > 8192 || /[\s\x00-\x1f]/.test(code)) {
    fail('Invalid authorization code.', 'address');
  }
  const r = await call('Register', 'https://api.amazon.com/auth/register', {
    method: 'POST',
    headers: { 'User-Agent': AGENT, 'Content-Type': 'application/json', Accept: 'application/json', 'Accept-Language': 'en-US',
      'x-amzn-identity-auth-domain': 'api.amazon.com' },
    body: JSON.stringify({
      requested_extensions: ['device_info', 'customer_info'],
      cookies: { website_cookies: [], domain: '.amazon.com' },
      registration_data: { domain: 'Device', app_version: APP_VERSION, device_type: TYPE,
        device_name: `%FIRST_NAME%'s%DUPE_STRATEGY_1ST%${NAME}`, os_version: '18.3.1', device_serial: serial,
        device_model: 'iPhone', app_name: NAME, software_version: '1' },
      auth_data: { client_id: client, authorization_code: code, code_verifier: verifier, code_algorithm: 'SHA-256', client_domain: 'DeviceLegacy' },
      user_context_map: { frc: crypto.randomBytes(313).toString('base64') },
      requested_token_type: ['bearer', 'mac_dms', 'website_cookies'],
    }),
  });
  const token = r.body?.response?.success?.tokens?.bearer?.refresh_token;
  if (r.status !== 200 || typeof token !== 'string' || !token) fail(`Register: HTTP ${r.status}, no token`, 'registration');
  return { version: 1, domain: 'amazon.com', refreshToken: token, registeredAt: new Date().toISOString() };
}

const form = data => ({ method: 'POST',
  headers: { 'User-Agent': AGENT, 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json', 'Accept-Language': 'en-US',
    'x-amzn-identity-auth-domain': 'api.amazon.com' },
  body: new URLSearchParams(data) });

async function session(token) {
  const r = await call('Exchange', 'https://www.amazon.com/ap/exchangetoken/cookies', form({
    'di.os.name': 'iOS', app_version: APP_VERSION, domain: '.amazon.com', source_token: token.refreshToken,
    requested_token_type: 'auth_cookies', source_token_type: 'refresh_token', 'di.hw.version': 'iPhone',
    'di.sdk.version': '6.12.4', app_name: NAME, 'di.os.version': '16.6' }));
  const list = r.body?.response?.tokens?.cookies?.['.amazon.com'];
  if (r.status !== 200 || !Array.isArray(list) || !list.length) {
    fail(`Exchange: HTTP ${r.status}, no cookies`, [400, 401, 403].includes(r.status) ? 'expired' : 'network');
  }
  const jar = new Map(list.map(c => [c.Name, c.Value]));
  const cookie = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
  for (const path of ['/api/language', '/spa/index.html', '/api/devices-v2/device?cached=false']) {
    const c = await call('CSRF', `https://alexa.amazon.com${path}`, { headers: { 'User-Agent': AGENT, Cookie: cookie(), Accept: '*/*',
      Referer: 'https://alexa.amazon.com/spa/index.html', Origin: 'https://alexa.amazon.com' } });
    for (const line of c.cookies) {
      const m = /^([^=]+)=([^;]*)/.exec(line);
      if (m) jar.set(m[1], m[2]);
    }
    if (jar.has('csrf')) break;
  }
  return (label, method, path, data) => call(label, `https://alexa.amazon.com${path}`, { method,
    headers: { 'User-Agent': AGENT, Cookie: cookie(), csrf: jar.get('csrf') ?? '', Accept: 'application/json; charset=utf-8',
      'Accept-Language': 'en-US', 'Content-Type': 'application/json; charset=utf-8',
      Referer: 'https://alexa.amazon.com/spa/index.html', Origin: 'https://alexa.amazon.com' },
    body: data && JSON.stringify(data) });
}

export async function discover(token) {
  const api = await session(token);
  // A household can also contain cameras, locks and other people's devices.
  // Request only enough information to select the plug. Never dump a raw response.
  const q = `query { endpoints { items { id friendlyName displayCategories { primary { value } }
    legacyAppliance { applianceTypes } } } }`;
  const r = await api('Endpoints', 'POST', '/nexus/v1/graphql', { query: q });
  const items = r.body?.data?.endpoints?.items;
  if (r.status !== 200 || !Array.isArray(items) || r.body?.errors?.length) {
    fail(`Endpoints: HTTP ${r.status}, could not list plugs`, [401, 403].includes(r.status) ? 'expired' : 'network');
  }
  const plugs = items.filter(i => {
    const types = Array.isArray(i?.legacyAppliance?.applianceTypes) ? i.legacyAppliance.applianceTypes : [];
    return [...types, i?.displayCategories?.primary?.value].some(t => /^(SMART[_ ]?)?PLUG$/i.test(t));
  });
  const unique = new Map();
  for (const { friendlyName, id } of plugs) {
    if (typeof id === 'string' && !unique.has(id)) unique.set(id, { name: friendlyName, endpointId: id });
  }
  return [...unique.values()];
}

export async function revoke(token) {
  const r = await call('Token', 'https://api.amazon.com/auth/token', form({ app_name: NAME, app_version: APP_VERSION,
    'di.sdk.version': '6.12.4', source_token: token.refreshToken, package_name: 'com.amazon.echo', 'di.hw.version': 'iPhone',
    platform: 'iOS', requested_token_type: 'access_token', source_token_type: 'refresh_token', 'di.os.name': 'iOS',
    'di.os.version': '16.6', current_version: '6.12.4' }));
  if (!r.body?.access_token) fail(`Token: HTTP ${r.status}, no token`);
  const d = await call('Deregister', 'https://api.amazon.com/auth/deregister', { method: 'POST',
    headers: { Authorization: `Bearer ${r.body.access_token}`, 'Content-Type': 'application/json', 'User-Agent': AGENT },
    body: '{"deregister_all_existing_accounts":false}' });
  return d.status;
}

export const cleanName = name => typeof name === 'string' ? name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim() : '';
export const validEndpoint = id => typeof id === 'string' && /^amzn1\.alexa\.endpoint\.[a-zA-Z0-9.-]{9,107}$/.test(id);
