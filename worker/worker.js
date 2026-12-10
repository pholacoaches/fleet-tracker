/**
 * FleetDesk AI proxy — Cloudflare Worker (fleet-proxy)
 *
 * Audit fix #1 (2026-08-25). Replaces the previous catch-all proxy that
 * forwarded any body on any path to Anthropic with CORS "*" and no auth,
 * and that still exposed the legacy /login and /auth/* OTP routes.
 *
 * These call paths exist:
 *
 *   POST /ai/dashboard   Fuel-statement PDF extraction from index.html.
 *                        Caller must be a signed-in FleetDesk user:
 *                        Authorization: Bearer <Supabase access token>.
 *                        The token is verified against Supabase Auth
 *                        (GET /auth/v1/user) on every call, then the
 *                        caller's own profile row must say 'owner' or
 *                        'manager' — Viewers get 403 (job 2, 2026-10-06).
 *
 *   POST /ai/compliance  Licence-document photo reading from index.html
 *                        (Disc Renewal → Scan Licences, 2026-09-04).
 *                        Same auth, role rule + rate-limit bindings as /ai/dashboard;
 *                        body is one image only, prompt pinned here.
 *
 *   P1 server-verified submissions (2026-09-09) — driver.html no longer
 *   talks to Supabase at all; these three replace its direct calls:
 *
 *   POST /driver/init    Page boot. Validates the code (X-Driver-Code),
 *                        rate-limited, returns a TRIMMED driver_page_init:
 *                        first name, tenant id, two branding fields,
 *                        vehicle list, submitted_today.
 *   POST /driver/photo   The photo travels here ONCE: uploaded to storage
 *                        by the Worker (secret key, server-chosen path in
 *                        the driver's tenant folder), then the pinned AI
 *                        read. Returns {outcome, odometer?, photo_token} —
 *                        the HMAC token binds {code, tenant, path, AI read}.
 *   POST /driver/submit  Exchanges the token + typed values for the reading
 *                        row. photo_verified and ai_odometer are set HERE,
 *                        never by the client. A missing token is a legal
 *                        "no photo" submission (option 3, 2026-09-15):
 *                        photo_path/ai_odometer null, photo_verified false.
 *
 *   Gap A step 4a (2026-09-21) — company user admin, OWNER ONLY. Need the
 *   secret key, so they live here, not in the app:
 *
 *   POST /users/invite   { email, full_name, role: 'manager'|'viewer' }.
 *                        Creates the login (admin generate_link, type
 *                        invite) + the profile row in the CALLER's tenant.
 *                        Returns { invite_url, expires_at } — a link to OUR
 *                        accept.html carrying the one-time hashed_token plus
 *                        display-only inviter name, company name and role;
 *                        nothing is spent until the invitee presses Save there.
 *   POST /users/remove   { user_id }. Deletes the login of someone in the
 *                        caller's own tenant (profile row cascades).
 *                        Owners are refused (403) before anything is deleted.
 *                        Role changes are NOT here — the app does them
 *                        directly under RLS (gap A 4b).
 *
 *   GET /health          Uptime probe for UptimeRobot (gap F, 2026-09-18):
 *                        200 + {ok, release}. No auth, no secrets, no
 *                        database or upstream call.
 *
 *   scheduled (cron)     Monthly photo-retention run (gap F, 2026-09-18):
 *                        deletes odometer photos older than 12 months and
 *                        orphan files older than 7 days from the
 *                        odometer-photos bucket. Invoice files are never
 *                        touched. See "Photo retention cron" below.
 *                        Production runs check in with a Sentry Cron
 *                        Monitor (job 2, 2026-10-06).
 *
 * Everything else — including "/", "/login", "/auth/*" and the legacy
 * "/ai/driver" (removed in the P1 cleanup, 2026-09-10) — is 404.
 *
 * Model and max_tokens are pinned here and the client's values ignored.
 * As of P1, EVERY route pins its prompt: the client may only send the
 * photo or PDF (plus page numbers for the dashboard), so a leaked driver
 * code is worth nothing more than "read an odometer" and a signed-in user
 * cannot use the proxy as a general chat endpoint.
 *
 * Secrets / vars (see wrangler.jsonc + README.md):
 *   ANTHROPIC_API_KEY   secret — Anthropic key (existing)
 *   SUPABASE_URL        var    — https://wlwwzbyuchsonwugqhww.supabase.co
 *   SUPABASE_ANON_KEY   var    — the publishable key (not a secret; it is
 *                                in the page source anyway)
 *   ALLOWED_ORIGINS     var    — comma-separated CORS allowlist, differs per
 *                                wrangler environment (prod vs "dev")
 *   DASHBOARD_IP_LIMIT, DASHBOARD_USER_LIMIT, DRIVER_IP_LIMIT, DRIVER_CODE_LIMIT
 *                       Workers Rate Limiting bindings (2026-09-03, see
 *                       "Rate limiting" below and README). All fail open.
 *   SENTRY_DSN          var    — error monitoring (2026-09-07). A DSN is a
 *                                write-only address, public by design. If
 *                                missing, monitoring is simply off.
 *   SENTRY_ENVIRONMENT  var    — "production" / "development", per env block
 *   CF_VERSION_METADATA binding — Cloudflare's own version id → Sentry release
 *   SENTRY_TEST_KEY     secret — enables GET /monitor/test (see "Monitoring")
 *   SUPABASE_SECRET_KEY secret — Supabase sb_secret_… key (P1). Used for the
 *                                photo upload, the reading INSERT, (when
 *                                set) the driver_page_init RPC, and every
 *                                /users/* call (required there — no anon
 *                                fallback). Dashboard only, never
 *                                `wrangler secret put`.
 *   PHOTO_TOKEN_KEY     secret — random HMAC key for the P1 photo token.
 *                                Dashboard only, never `wrangler secret put`.
 *   PHOTO_RETENTION_DRY_RUN
 *                       var    — the retention cron only deletes when this is
 *                                exactly "false"; any other value (or missing)
 *                                = dry run, log only. Fails safe.
 */

import * as Sentry from '@sentry/cloudflare';

// ── Pinned AI settings ───────────────────────────────────────────────────────
// The Worker is the only place these are set: the app's callers (index.html
// extractChunkWithAI + readLicenceWithAI, driver.html readOdometerWithAI via
// /driver/photo) send no model or max_tokens, and any they did send is ignored.
const DASHBOARD_MODEL = 'claude-sonnet-4-6';
const DASHBOARD_MAX_TOKENS = 4000;

// CPK fuel fix B2 (2026-10-08): /ai/dashboard answers are forced into this
// shape with structured output (output_config.format) — a PDF chunk once came
// back as chat text ("Looking at ...") and failed the upload. Same field
// meanings as dashboardPrompt(). Rules: every object additionalProperties
// false, every key required; 3 nullable unions (limit 16). Dates stay plain
// strings (DD.MM.YYYY — the "date" format would force YYYY-MM-DD).
const nullableNumber = { anyOf: [{ type: 'number' }, { type: 'null' }] };
const DASHBOARD_SCHEMA = {
  type: 'object',
  properties: {
    customer: { type: 'string' },
    scheduleDate: { type: 'string' },
    reportDate: { type: 'string' },
    accountNo: { type: 'string' },
    fleetNo: { type: 'string' },
    scheduleTotal: nullableNumber,
    lastPlate: { anyOf: [{ type: 'string' }, { type: 'null' }] },
    vehicles: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          plate: { type: 'string' },
          transactions: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                date: { type: 'string' },
                txnNo: { type: 'string' },
                merchant: { type: 'string' },
                odometer: { type: 'integer' },
                litres: { type: 'number' },
                amount: { type: 'number' },
                isCompetitor: { type: 'boolean' },
              },
              required: ['date', 'txnNo', 'merchant', 'odometer', 'litres', 'amount', 'isCompetitor'],
              additionalProperties: false,
            },
          },
          fees: {
            type: 'array',
            items: {
              type: 'object',
              properties: { date: { type: 'string' }, amount: { type: 'number' } },
              required: ['date', 'amount'],
              additionalProperties: false,
            },
          },
          subtotal: {
            anyOf: [
              {
                type: 'object',
                properties: { litres: { type: 'number' }, amount: { type: 'number' } },
                required: ['litres', 'amount'],
                additionalProperties: false,
              },
              { type: 'null' },
            ],
          },
        },
        required: ['plate', 'transactions', 'fees', 'subtotal'],
        additionalProperties: false,
      },
    },
  },
  required: ['customer', 'scheduleDate', 'reportDate', 'accountNo', 'fleetNo', 'scheduleTotal', 'lastPlate', 'vehicles'],
  additionalProperties: false,
};
const DRIVER_MODEL = 'claude-sonnet-4-6';
const DRIVER_MAX_TOKENS = 100;

// Pilot fix 1a: the old "return only digits" prompt made the model give up on
// dashboards showing several numbers (total + trip meter) — it returned
// nothing on a clear photo. Target the TOTAL odometer explicitly and demand
// strict JSON so the client can tell "unreadable" from "garbage".
const DRIVER_PROMPT =
  'This is a photo of a vehicle dashboard. Read the TOTAL odometer only — the cumulative kilometre ' +
  'figure, normally the larger integer with no decimal point. IGNORE trip meters (usually smaller, ' +
  'with a decimal point, often labelled TRIP, A or B) and every other number on the dashboard ' +
  '(clock, speed, fuel range, temperature). Never join two numbers together. The total odometer is ' +
  'at most 7 digits. If the total odometer is genuinely unreadable, use null. ' +
  'Respond with ONLY strict JSON, no markdown, no code fences, exactly this shape: ' +
  '{"odometer": <integer or null>, "confidence": "high"|"medium"|"low"}';

// Compliance scan (2026-09-04). fix-scan-accuracy (same day): THIS route
// alone moved to Claude Opus 5 with structured output, on evidence from real
// photos — Sonnet returned the receipt date as the COF expiry (2 of 3) and
// the "Vehicle register number" as the plate (2 of 3). The other two routes
// stay on Sonnet. The office still approves every value in a table before
// it is saved, so a misread is caught there, not here.
//
// Opus 5 thinks by default (adaptive) and max_tokens caps thinking PLUS the
// answer, so 1500 leaves room for low-effort thinking on top of the ~150-
// token JSON object. Effort "low" is the cost/latency lever for a fixed
// extraction like this. Sampling params are not sent (rejected on Opus 5).
const COMPLIANCE_MODEL = 'claude-opus-5';
const COMPLIANCE_MAX_TOKENS = 1500;
const COMPLIANCE_EFFORT = 'low';

// Structured output: the API guarantees the answer matches this schema, so
// the client's brace-to-brace parse always finds a well-formed object with
// every key present. Dates are forced to YYYY-MM-DD (format "date") or null.
// Every object needs additionalProperties:false; every key is required and
// nullable via anyOf.
const nullableString = { anyOf: [{ type: 'string' }, { type: 'null' }] };
const nullableDate = { anyOf: [{ type: 'string', format: 'date' }, { type: 'null' }] };
const COMPLIANCE_SCHEMA = {
  type: 'object',
  properties: {
    plate: nullableString,
    disc_expiry: nullableDate,
    cof_expiry: nullableDate,
    op_licence_expiry: nullableDate,
    disc_no: nullableString,
    op_licence_no: nullableString,
    make_model: nullableString,
    confidence: { type: 'string', enum: ['high', 'medium', 'low'] },
  },
  required: ['plate', 'disc_expiry', 'cof_expiry', 'op_licence_expiry', 'disc_no', 'op_licence_no', 'make_model', 'confidence'],
  additionalProperties: false,
};

// The document repeats dates and numbers: a receipt "Date" sits right next
// to each "Date of expiry", and a "Vehicle register number" (internal
// registry id) sits near the "Licence number" (the actual number plate).
// The prompt names the exact field labels, says which look-alikes are NEVER
// the answer, and forbids guessing — a null is far cheaper than a wrong value.
// Rotated photos are still read; the answer is always the JSON object.
const COMPLIANCE_PROMPT =
  'This is a photo of a South African combined "Motor Vehicle Licence, Licence Disc and Operator Card" document ' +
  '(one page, English/Afrikaans). The photo may be rotated sideways or upside down — read it anyway.\n' +
  'The bottom of the page has two circles: the bottom-LEFT circle is the Licence Disc & Roadworthy Certificate; ' +
  'the bottom-RIGHT circle is the Operator Card. ' +
  'Some documents (trailers, light vehicles) have only ONE circle — a licence disc with no roadworthy ' +
  'certificate and no operator card. Then disc_expiry is that circle\'s "Date of expiry / Vervaldatum", ' +
  'and cof_expiry and op_licence_expiry are both null.\n' +
  'Read these fields:\n' +
  '1. plate: the value of the "Licence number / Lisensienommer" field ONLY. This is the registration mark on the ' +
  'number plate, in the format letters-digits-letters such as LY14YHGP or DJ17PTGP (Gauteng plates end in GP). ' +
  'The "Vehicle register number / Voertuigregisternommer" field (values like NVP102W or RPF655W) is an internal ' +
  'registry number and is NEVER the plate — ignore it completely. Uppercase letters and digits only, no spaces.\n' +
  '2. disc_expiry: the "RW expiry date / PW vervaldatum" printed INSIDE the bottom-LEFT circle (for example 2026-09-26).\n' +
  '3. cof_expiry: the "Date of expiry / Vervaldatum" printed UNDER the bottom-LEFT circle ONLY. The receipt "Date" ' +
  'line nearby (for example "Date 2026-03-27") is a transaction date and is NEVER an expiry — ignore it. ' +
  'The COF expiry and the operator card expiry are often the same date; that is normal.\n' +
  '4. op_licence_expiry: the "Date of expiry / Vervaldatum" printed UNDER the bottom-RIGHT circle (Operator Card).\n' +
  '5. disc_no: the licence disc number, if printed and clearly legible.\n' +
  '6. op_licence_no: the operator card / operating licence number, if printed and clearly legible.\n' +
  '7. make_model: the vehicle make and model, if printed.\n' +
  'A "Roadworthy test date", "Date of test" or "Datum van toets" is NEVER an expiry — ignore it. ' +
  'Write every date as YYYY-MM-DD. If any value is missing, obscured or not clearly legible, use null for that ' +
  'field — never guess, infer or copy a value from elsewhere on the page. ' +
  'ALWAYS answer with the JSON object and nothing else — even if the photo is rotated, blurry, or nothing at all ' +
  'is legible (then every field is null). Never reply with prose, an explanation or an apology.';

// ── CORS ─────────────────────────────────────────────────────────────────────
// The allowlist comes from the ALLOWED_ORIGINS var in wrangler.jsonc, a
// comma-separated list, so it differs per environment (2026-09-02):
//   default env  (fleet-proxy)      production origins only
//   env "dev"    (fleet-proxy-dev)  github.io + localhost 8787 / 8377
// If the var is missing or empty the Worker fails closed to the production
// origins alone — a mis-deploy can never re-open localhost on production.
// Release-A (RA-6, 10 Dec 2026): both live addresses during the move.
const PRODUCTION_ORIGINS = ['https://pholacoaches.github.io', 'https://app.fleetrix.co.za'];

function allowedOrigins(env) {
  const raw = typeof env.ALLOWED_ORIGINS === 'string' ? env.ALLOWED_ORIGINS : '';
  const list = raw.split(',').map((s) => s.trim()).filter(Boolean);
  return new Set(list.length ? list : PRODUCTION_ORIGINS);
}

const ANTHROPIC_URL = 'https://api.anthropic.com/v1/messages';
const ANTHROPIC_VERSION = '2023-06-01';

// Request body caps (bytes, on the raw JSON). A 3-page PDF chunk base64'd is
// usually well under 5 MB; driver photos are compressed to ~200 KB client-side.
const MAX_BODY_DASHBOARD = 20 * 1024 * 1024;
const MAX_BODY_DRIVER = 2 * 1024 * 1024;
// Licence photos are compressed to ~400 KB client-side (small print needs
// more pixels than an odometer); base64 adds a third.
const MAX_BODY_COMPLIANCE = 3 * 1024 * 1024;
// /driver/submit carries only a token + the typed values — tiny.
const MAX_BODY_SUBMIT = 64 * 1024;

// P1 cleanup (2026-09-10): new-format codes ONLY — AAA-XXXXXXXX, 8 chars from
// A–Z minus I/O, plus 2–9; 32⁸ ≈ 1.1 trillion. Legacy AAA-0000 acceptance
// removed after all codes were regenerated (the redaction masks in
// redactString and monitor.js deliberately still match the old format).
const DRIVER_CODE_RE = /^[A-Z]{3}-[A-HJ-NP-Z2-9]{8}$/;

// ── P1 server-verified submissions (2026-09-09) ──────────────────────────────
// photo_verified and ai_odometer are set by THIS Worker, never by the client:
// verified = the AI read an integer AND it matches the typed reading within
// AI_MATCH_TOLERANCE_KM — the same 25 km threshold the dashboard's mismatch
// badge already uses (index.html). The photo token is an HMAC-SHA256
// (PHOTO_TOKEN_KEY secret) over {code, tenant, photo path, AI reading,
// issued-at}: a submit can only pair a reading with the AI verdict for the
// exact photo it was issued against.
const ODO_PHOTO_BUCKET = 'odometer-photos';
const PHOTO_TOKEN_TTL_S = 30 * 60; // photo → submit window
const AI_MATCH_TOLERANCE_KM = 25;  // |typed − AI| beyond this = unverified
const ODO_MIN = 1000;              // same bounds driver.html enforces client-side
const ODO_MAX = 2000000;
const AI_ODO_MAX = 9999999;        // pilot fix 2: 7-digit cap on AI reads
const NOTES_MAX = 500;
// odo-sanity-checks (2026-09-14): a reading is suspicious when it is below the
// vehicle's last APPROVED reading, or implies more than this many km per day
// since it. Warn-only — the row still saves, with history_flag set for the
// admin popup. Same constant lives in index.html — keep in sync (per-tenant
// later).
const MAX_KM_PER_DAY = 1000;

// ── Helpers ──────────────────────────────────────────────────────────────────
// Computed once per request in fetch(): {} when the Origin is not allowed,
// otherwise the full CORS header set for that origin. Passed down as `cors`.
function corsHeaders(env, origin) {
  if (!origin || !allowedOrigins(env).has(origin)) return {};
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Driver-Code',
    'Access-Control-Max-Age': '86400',
    Vary: 'Origin',
  };
}

// Same error shape the pages read: data.error.message (index.html
// extractChunkWithAI, readLicenceWithAI, usWorkerMsg; driver.html submitReading).
// Optional `code` (data.error.code) is a machine-readable reason, e.g.
// 'role_denied' on the /ai/* role refusal (job 2).
function jsonError(cors, status, type, message, code) {
  const error = code ? { type, message, code } : { type, message };
  return new Response(JSON.stringify({ type: 'error', error }), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors },
  });
}

// ── Monitoring (Sentry, 2026-09-07) ──────────────────────────────────────────
// Errors only. No tracing, no logs, no breadcrumbs, no request data. The
// Worker handles photos, PDFs, prompts and credentials, so the rule is: Sentry
// gets the route name, the HTTP status, the error class + message, the
// User-Agent and (driver route only) the tenant UUID. Nothing else.
//
// What is reported:
//   • anything thrown inside a handler (the router's catch) — error
//   • an Anthropic non-2xx: "anthropic <status> <error type>" — error, or
//     warning for a 429 (their throttle, not a fault of ours)
//   • Supabase Auth unreachable / 5xx during token or driver-code checks —
//     warning (today these look like "log in again" to the user)
//   • our own 429s: "rate limited: <binding>" — info, so they never page
//
// Every Sentry call below is a safe no-op when SENTRY_DSN is unset.
const ROUTE_TAGS = {
  '/ai/dashboard': 'pdf',
  '/ai/compliance': 'compliance',
  '/driver/init': 'driver-init',
  '/driver/photo': 'driver-photo',
  '/driver/submit': 'driver-submit',
  '/users/invite': 'users-invite',
  '/users/remove': 'users-remove',
};
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TEST_ERROR_MESSAGE = 'FleetDesk Worker monitoring test — this error is deliberate';
const MAX_EVENT_STRING = 300;

function sentryOptions(env) {
  const meta = env.CF_VERSION_METADATA;
  const versionId = meta && typeof meta.id === 'string' ? meta.id : 'unknown';
  return {
    dsn: typeof env.SENTRY_DSN === 'string' ? env.SENTRY_DSN : undefined,
    environment: typeof env.SENTRY_ENVIRONMENT === 'string' ? env.SENTRY_ENVIRONMENT : 'unknown',
    // Cloudflare's version id (Workers → fleet-proxy → Versions). Each deploy
    // is unique, nothing to bump by hand. The app's fleetdesk-vNN release
    // lives in the OTHER Sentry project (fleetdesk) — see README.
    release: `fleet-proxy@${versionId}`,
    sendDefaultPii: false,
    enableLogs: false,
    sampleRate: 1,
    maxBreadcrumbs: 0,
    beforeBreadcrumb: () => null,
    // Hand-picked instead of the SDK's defaults. Left out on purpose:
    //   HttpServer   clones + attaches the request body (would be the photo/PDF JSON)
    //   RequestData  attaches URL, query string and headers
    //   Fetch        breadcrumbs for every outgoing call + trace headers on Anthropic/Supabase
    //   Console      console.* breadcrumbs
    //   Hono         framework hook, unused
    defaultIntegrations: false,
    integrations: [Sentry.dedupeIntegration(), Sentry.eventFiltersIntegration(), Sentry.linkedErrorsIntegration()],
    beforeSend: scrubEvent,
  };
}

// Belt and braces on top of the integration choices above: anything that
// could carry a body, a key, a token or a code is cut or redacted here.
function redactString(s) {
  if (typeof s !== 'string') return s;
  return s
    .replace(/[A-Za-z0-9+/=_-]{40,}/g, '[redacted]') // base64 runs, JWTs, API keys
    .replace(/sk-ant-[A-Za-z0-9_-]+/g, '[redacted]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/(?<![A-Za-z0-9])[A-Z]{3}-(?:[0-9]{4}|[A-HJ-NP-Z2-9]{8})(?![A-Za-z0-9])/g, '[driver-code]') // SB-4w-d: edges as redactPathCode, so a code next to _ is caught too
    .slice(0, MAX_EVENT_STRING);
}

// SB-4w-c (20 Nov 2026): for storage paths in the photo clean-up log. Older photo names hold the driver's code
// between `/` or `_` and `_` (e.g. <tenant>/<plate>_<code>_<time>.jpg). redactString's \b code rule misses a code
// next to `_` (a word character) and its 40-character rule would wipe the whole path, so this replaces ONLY the
// code shape — one not touching another letter or digit on either side — with [driver-code]. Everything else
// (tenant, plate, time, extension, random names, invoice names) stays exactly as it is. Never throws.
function redactPathCode(s) {
  if (typeof s !== 'string') return s;
  return s.replace(/(?<![A-Za-z0-9])[A-Z]{3}-(?:[0-9]{4}|[A-HJ-NP-Z2-9]{8})(?![A-Za-z0-9])/g, '[driver-code]');
}

function scrubEvent(event) {
  try {
    // The ONLY request detail kept: the User-Agent, captured explicitly in
    // the router (contexts.client). Re-shaped so Sentry shows browser/OS.
    const ua = event.contexts && event.contexts.client && event.contexts.client.user_agent;
    delete event.request;
    if (typeof ua === 'string' && ua) event.request = { headers: { 'User-Agent': ua.slice(0, 200) } };
    delete event.user;
    delete event.breadcrumbs;
    delete event.extra;
    delete event.server_name;
    delete event.transaction;
    delete event.spans;
    if (event.contexts) {
      const keep = {};
      ['trace', 'runtime', 'cloud_resource'].forEach((k) => { if (event.contexts[k]) keep[k] = event.contexts[k]; });
      event.contexts = keep;
    }
    if (event.tags) {
      const keep = {};
      ['route', 'tenant', 'http_status', 'upstream', 'limiter', 'test'].forEach((k) => {
        if (event.tags[k] !== undefined) keep[k] = String(event.tags[k]).slice(0, 64);
      });
      event.tags = keep;
    }
    if (typeof event.message === 'string') event.message = redactString(event.message);
    if (event.logentry) {
      event.logentry = { message: redactString(event.logentry.message) };
    }
    if (event.exception && Array.isArray(event.exception.values)) {
      event.exception.values.forEach((v) => {
        if (!v) return;
        v.type = redactString(v.type);
        v.value = redactString(v.value);
        if (v.stacktrace && Array.isArray(v.stacktrace.frames)) {
          v.stacktrace.frames.forEach((f) => { if (f) { delete f.vars; delete f.pre_context; delete f.post_context; delete f.context_line; } });
        }
      });
    }
  } catch {
    // A scrub failure must never leak the unscrubbed event — drop it.
    return null;
  }
  return event;
}

// A short, low-severity message with tags; used for upstream and throttle
// signals that are not code errors.
function reportMessage(message, level, tags) {
  try {
    Sentry.withScope((scope) => {
      Object.keys(tags || {}).forEach((k) => { if (tags[k] !== undefined && tags[k] !== null) scope.setTag(k, String(tags[k])); });
      Sentry.captureMessage(message, level);
    });
  } catch {
    // Monitoring must never break a request.
  }
}

// Anthropic error type from its JSON body — one short lowercase token
// (e.g. "overloaded_error"), never the message text.
function anthropicErrorType(text) {
  try {
    const t = JSON.parse(text);
    const type = t && t.error && t.error.type;
    return typeof type === 'string' && /^[a-z_]{1,40}$/.test(type) ? type : 'unknown';
  } catch {
    return 'unparseable';
  }
}

// GET /monitor/test?key=<SENTRY_TEST_KEY> — throws a known error and reports
// it, so delivery can be confirmed from each deployment. Costs nothing (no
// Supabase or Anthropic call), sits behind the dashboard per-IP throttle, and
// is a plain 404 unless the SENTRY_TEST_KEY secret is set AND matches. The
// key travels in the query string, which Sentry never receives (see
// scrubEvent: event.request is dropped and the RequestData integration is
// not installed).
function keysMatch(given, expected) {
  if (typeof given !== 'string' || typeof expected !== 'string') return false;
  if (given.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= given.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

async function handleMonitorTest(request, env, url) {
  const notFound = () => new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
  if (request.method !== 'GET') return notFound();
  if (await rateLimited(env, 'DASHBOARD_IP_LIMIT', clientIp(request))) return rateLimitResponse({}, 'DASHBOARD_IP_LIMIT');
  const expected = env.SENTRY_TEST_KEY;
  if (typeof expected !== 'string' || expected.length < 16) return notFound();
  if (!keysMatch(url.searchParams.get('key') || '', expected)) return notFound();

  let eventId = null;
  try {
    Sentry.setTag('test', 'true');
    throw new Error(TEST_ERROR_MESSAGE);
  } catch (err) {
    eventId = Sentry.captureException(err);
  }
  const lines = [
    'FleetDesk Worker monitoring test',
    '',
    `worker:      ${typeof env.SENTRY_ENVIRONMENT === 'string' ? env.SENTRY_ENVIRONMENT : 'unknown'}`,
    `release:     ${sentryOptions(env).release}`,
    `monitoring:  ${typeof env.SENTRY_DSN === 'string' && env.SENTRY_DSN ? 'on' : 'OFF (SENTRY_DSN not set)'}`,
    `event id:    ${eventId || 'none'}`,
    '',
    'A deliberate error was just sent. In Sentry open the fleetdesk-worker project',
    `and look for: "${TEST_ERROR_MESSAGE}".`,
  ];
  return new Response(lines.join('\n'), {
    status: 200,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' },
  });
}

// ── Route: GET /health (gap F, 2026-09-18) ───────────────────────────────────
// Tiny uptime probe for UptimeRobot: 200 + {ok, release}. The release is
// Cloudflare's own deploy id (the same one Sentry uses), so an uptime check
// also shows which version is live. No auth, no secrets, no database or
// upstream call — and deliberately no rate limit (the response costs nothing
// and probes ping every few minutes) and no CORS headers (probes are not
// browsers; the app never calls this).
function handleHealth(request, env) {
  if (request.method !== 'GET') {
    return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET', 'Cache-Control': 'no-store' } });
  }
  const meta = env.CF_VERSION_METADATA;
  const release = meta && typeof meta.id === 'string' ? meta.id : 'unknown';
  return new Response(JSON.stringify({ ok: true, release }), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  });
}

// ── Rate limiting ────────────────────────────────────────────────────────────
// Workers Rate Limiting bindings, declared in wrangler.jsonc ("ratelimits",
// both environments). Two layers per route:
//   per IP        checked in the router before the config check and before any
//                 Supabase call — the cheapest gate, keyed on CF-Connecting-IP
//   per identity  checked inside the handler once the caller is known:
//                 driver code (after the regex, before the RPC) / Supabase user id
// Every check FAILS OPEN: a missing binding or a throwing limit() call logs a
// warning and lets the request through. Throttling must never take real users
// down; the Anthropic spend cap remains the hard backstop.
// The binding only answers success/failure (no remaining-time figure), so
// Retry-After is the window length.
const RETRY_AFTER_SECONDS = 60;
const RATE_LIMIT_MESSAGE = 'Too many requests in a short time. Please wait a minute and try again.';

async function rateLimited(env, bindingName, key) {
  const limiter = env[bindingName];
  if (!limiter || typeof limiter.limit !== 'function') {
    console.warn(`fleet-proxy: rate-limit binding ${bindingName} missing — failing open`);
    return false;
  }
  try {
    const { success } = await limiter.limit({ key: String(key) });
    return success === false;
  } catch (err) {
    console.warn(`fleet-proxy: rate-limit binding ${bindingName} threw — failing open:`, redactString(err && err.message)); // SB-4w-b: the key may be a driver code
    return false;
  }
}

// Sentry quota is shared with the app's project, so a flood must not turn
// into one event per rejected request: at most one report per limiter per
// minute from each Worker instance (in-memory, resets when the isolate does).
const RATE_LIMIT_REPORT_INTERVAL_MS = 60 * 1000;
const lastRateLimitReport = {};

function rateLimitResponse(cors, bindingName) {
  // Info-level, tagged by limiter — a signal, not a fault. The key (IP,
  // code, user id) is deliberately NOT sent.
  const now = Date.now();
  if (!(now - (lastRateLimitReport[bindingName] || 0) < RATE_LIMIT_REPORT_INTERVAL_MS)) {
    lastRateLimitReport[bindingName] = now;
    reportMessage(`rate limited: ${bindingName}`, 'info', { limiter: bindingName, http_status: 429 });
  }
  const res = jsonError(cors, 429, 'rate_limit_error', RATE_LIMIT_MESSAGE);
  res.headers.set('Retry-After', String(RETRY_AFTER_SECONDS));
  return res;
}

function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || 'unknown';
}

async function readJsonBody(request, maxBytes) {
  const len = Number(request.headers.get('Content-Length') || 0);
  if (len > maxBytes) return { error: 'Request body too large' };
  const text = await request.text();
  if (text.length > maxBytes) return { error: 'Request body too large' };
  try {
    return { body: JSON.parse(text) };
  } catch {
    return { error: 'Body must be valid JSON' };
  }
}

// ── Auth: dashboard (Supabase JWT) ───────────────────────────────────────────
// Returns the Supabase user on success, or null. A network failure counts as
// "not verified" — we never fall open.
async function verifySupabaseUser(env, token) {
  try {
    const res = await fetch(`${env.SUPABASE_URL}/auth/v1/user`, {
      headers: { apikey: env.SUPABASE_ANON_KEY, Authorization: `Bearer ${token}` },
    });
    if (!res.ok) {
      // 401/403 is a stale token — normal. 5xx is Supabase Auth itself.
      if (res.status >= 500) reportMessage(`supabase auth ${res.status}`, 'warning', { upstream: 'supabase', http_status: res.status });
      return null;
    }
    const user = await res.json();
    if (!user || !user.id || user.aud !== 'authenticated') return null;
    return user;
  } catch (err) {
    reportMessage('supabase auth unreachable', 'warning', { upstream: 'supabase' });
    return null;
  }
}

// ── Auth: driver (personal code via driver_page_init) ────────────────────────
// driver_page_init is SECURITY DEFINER and returns null for unknown or
// inactive codes, so a non-null JSON body means "active driver".
// P1: the RPC rides the secret key when it is set — required once anon
// EXECUTE on the RPC is revoked (DB tightening). The anon fallback only
// covers the interim before the dashboard secrets exist.
function supabaseKey(env) {
  return typeof env.SUPABASE_SECRET_KEY === 'string' && env.SUPABASE_SECRET_KEY
    ? env.SUPABASE_SECRET_KEY
    : env.SUPABASE_ANON_KEY;
}

const DRIVER_LOOKUP_BUSY = 'busy'; // F4 (B-18): verifyDriverCode's answer when Supabase could not be asked
async function verifyDriverCode(env, code) {
  try {
    const key = supabaseKey(env);
    const res = await fetch(`${env.SUPABASE_URL}/rest/v1/rpc/driver_page_init`, {
      method: 'POST',
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ p_code: code }),
    });
    if (!res.ok) {
      // U2-3 (fix block): any refusal = the code could not be checked, never "not
      // found" — driver_page_init answers an unknown code with 200 + null. 5xx / 429 /
      // 408 = Supabase busy (warning, B-65); any other 4xx = our set-up is broken
      // (rotated key, revoked grant, renamed function) → error, so it alerts.
      const busy = res.status >= 500 || res.status === 429 || res.status === 408;
      reportMessage(`supabase rpc ${res.status}`, busy ? 'warning' : 'error', { upstream: 'supabase', http_status: res.status });
      return DRIVER_LOOKUP_BUSY; // F4 (B-18): could not ask — not "not found"
    }
    const data = await res.json();
    if (!data || typeof data !== 'object' || !data.name) return null;
    return data;
  } catch (err) {
    reportMessage('supabase rpc unreachable', 'warning', { upstream: 'supabase' });
    return DRIVER_LOOKUP_BUSY; // F4 (B-18)
  }
}

// ── Anthropic call ───────────────────────────────────────────────────────────
// fetchAnthropic is the shared core (P1: /driver/photo needs the parsed
// answer, not a passthrough); callAnthropic keeps the passthrough behaviour
// the /ai/* routes have always had, with our CORS headers instead of "*".
async function fetchAnthropic(env, payload) {
  // If the fetch itself throws (network), the router's catch reports it;
  // this tag tells Sentry which upstream was being called at the time.
  Sentry.setTag('upstream', 'anthropic');
  const res = await fetch(ANTHROPIC_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-api-key': env.ANTHROPIC_API_KEY,
      'anthropic-version': ANTHROPIC_VERSION,
    },
    body: JSON.stringify(payload),
  });
  const text = await res.text();
  if (!res.ok) {
    // Status + Anthropic's error TYPE only (e.g. "anthropic 529 overloaded_error").
    // Their 429 is a throttle, not a fault → warning; everything else → error.
    reportMessage(`anthropic ${res.status} ${anthropicErrorType(text)}`, res.status === 429 ? 'warning' : 'error', {
      upstream: 'anthropic',
      http_status: res.status,
    });
  }
  return { status: res.status, ok: res.ok, text };
}

async function callAnthropic(env, cors, payload) {
  const { status, text } = await fetchAnthropic(env, payload);
  return new Response(text, {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors },
  });
}

// ── P1 helpers: photo token, storage, AI answer parsing ──────────────────────
const textEncoder = new TextEncoder();

function b64urlFromBytes(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlToString(s) {
  try {
    return atob(s.replace(/-/g, '+').replace(/_/g, '/'));
  } catch {
    return null;
  }
}

async function hmacHex(env, data) {
  const key = await crypto.subtle.importKey(
    'raw', textEncoder.encode(env.PHOTO_TOKEN_KEY), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, textEncoder.encode(data));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// Token: base64url(payload JSON) + '.' + hex(HMAC-SHA256(payload)).
// Payload: { c: code, t: tenant uuid, p: object path (within the bucket),
//            a: AI odometer int|null, iat: epoch seconds }
async function makePhotoToken(env, payload) {
  const body = b64urlFromBytes(textEncoder.encode(JSON.stringify(payload)));
  return body + '.' + (await hmacHex(env, body));
}

async function readPhotoToken(env, token) {
  if (typeof token !== 'string' || token.length === 0 || token.length > 2048) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  if (!keysMatch(sig, await hmacHex(env, body))) return null;
  const json = b64urlToString(body);
  if (json === null) return null;
  let payload;
  try {
    payload = JSON.parse(json);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  const age = Math.floor(Date.now() / 1000) - (payload.iat | 0);
  if (age < 0 || age > PHOTO_TOKEN_TTL_S) return null;
  return payload;
}

function bytesFromBase64(b64) {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function storageObjectUrl(env, path) {
  return `${env.SUPABASE_URL}/storage/v1/object/${ODO_PHOTO_BUCKET}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

async function storageUpload(env, path, bytes) {
  const res = await fetch(storageObjectUrl(env, path), {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
      'Content-Type': 'image/jpeg',
      'x-upsert': 'false',
    },
    body: bytes,
  });
  if (!res.ok) reportMessage(`photo upload ${res.status}`, 'error', { upstream: 'supabase', http_status: res.status });
  return res.ok;
}

// Best-effort: a retake replaces the previous upload. A failed delete only
// leaves an orphan object — it must never block the driver.
async function storageDelete(env, path) {
  try {
    await fetch(storageObjectUrl(env, path), {
      method: 'DELETE',
      headers: { apikey: env.SUPABASE_SECRET_KEY, Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}` },
    });
  } catch {
    /* best-effort */
  }
}

// Mirrors the parse driver.html used to do client-side (pilot fixes 1a + 2):
// strict-JSON answer, integer 1..AI_ODO_MAX = ok, explicit null (or an
// out-of-range integer) = unreadable photo, anything else = error.
function parseOdometerAnswer(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return { outcome: 'error' };
  }
  const raw = (data.content || []).map((i) => i.text || '').join('').replace(/```json|```/g, '').trim();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { outcome: 'error' };
  }
  if (parsed && Number.isInteger(parsed.odometer) && parsed.odometer > 0 && parsed.odometer <= AI_ODO_MAX) {
    return { outcome: 'ok', odometer: parsed.odometer };
  }
  if (parsed && typeof parsed === 'object' && (parsed.odometer === null || Number.isInteger(parsed.odometer))) {
    return { outcome: 'unreadable' };
  }
  return { outcome: 'error' };
}

// Shared start of every driver-code route: code regex → per-code throttle →
// RPC validation → Sentry tenant tag. Returns {code, driver} or {fail}.
async function driverPrelude(request, env, cors) {
  const code = (request.headers.get('X-Driver-Code') || '').trim().toUpperCase();
  if (!DRIVER_CODE_RE.test(code)) return { fail: jsonError(cors, 401, 'authentication_error', 'Driver code missing or malformed.') };
  if (await rateLimited(env, 'DRIVER_CODE_LIMIT', code)) return { fail: rateLimitResponse(cors, 'DRIVER_CODE_LIMIT') };
  const driver = await verifyDriverCode(env, code);
  if (driver === DRIVER_LOOKUP_BUSY) return { fail: jsonError(cors, 503, 'api_error', 'Busy right now — try again in a minute.') }; // F4 (B-18)
  if (!driver) return { fail: jsonError(cors, 401, 'authentication_error', 'Driver code not recognised.') };
  // Tenant UUID only — never the driver's name or code, never the company name.
  if (typeof driver.tenant_id === 'string' && UUID_RE.test(driver.tenant_id)) Sentry.setTag('tenant', driver.tenant_id);
  return { code, driver };
}

function jsonOk(cors, obj) {
  return new Response(JSON.stringify(obj), {
    status: 200,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...cors },
  });
}

// ── Route: POST /ai/dashboard ────────────────────────────────────────────────
// P1 add-on (2026-09-09): the prompt is pinned HERE — this was the one
// route that still accepted client text, which made it a general Claude
// endpoint for any signed-in user. The client sends the PDF chunk plus its
// page numbers ({ pages: { start, end, total } }).
// CPK fuel fix B2 (2026-10-08): text blocks are now REFUSED (400), no longer
// accepted-then-dropped. The prompt also asks for each fill's Transaction
// Number (txnNo) and no longer asks for per-vehicle totals (the app works
// them out, and they cost answer tokens). Page-break fix: rows that run over
// from a heading on an earlier chunk come back under plate "CONTINUED", and
// lastPlate names the last heading on these pages — the app joins the two.
// EDC ADMIN fee rows and each vehicle's printed SUBTOTAL come back INSIDE that
// vehicle's entry (fees: [{date, amount}], subtotal: {litres, amount}) — never
// as fills — so the app can check every plate: fills + fees = its subtotal.
// CPK fuel fix B4 (2026-10-14): reportDate = the header's "Report Date:" —
// the statement's own month for the app's "Check before saving" preview.
function dashboardPrompt(pages) {
  const where = pages
    ? `This is pages ${pages.start}–${pages.end} of a ${pages.total}-page document.`
    : 'This may be one chunk of a longer document.';
  return `Extract data from this Engen Schedule of Purchases fleet fuel invoice PDF.
${where}

Return ONE entry in "vehicles" for EVERY registration number heading printed on these pages, in the order printed — including vehicles that only have EDC ADMIN rows here.
Rows printed at the TOP of the first page here, BEFORE any registration number heading on these pages, belong to a vehicle whose heading is on an earlier page: put them in one extra entry with plate "CONTINUED", listed first.

Return ONLY valid JSON with no markdown, no explanation, no backticks:

{
  "customer": "customer name from document",
  "scheduleDate": "DD.MM.YYYY",
  "reportDate": "DD.MM.YYYY",
  "accountNo": "account number",
  "fleetNo": "fleet number",
  "scheduleTotal": 0.00,
  "lastPlate": "REGISTRATION NUMBER",
  "vehicles": [
    {
      "plate": "REGISTRATION NUMBER",
      "transactions": [
        {
          "date": "DD.MM.YYYY",
          "txnNo": "E0123456",
          "merchant": "MERCHANT NAME",
          "odometer": 123456,
          "litres": 123.45,
          "amount": 1234.56,
          "isCompetitor": false
        }
      ],
      "fees": [{ "date": "DD.MM.YYYY", "amount": 29.30 }],
      "subtotal": { "litres": 124.45, "amount": 1263.86 }
    }
  ]
}

Important rules:
- transactions = fuel rows only (litres > 0). NEVER put EDC ADMIN rows in transactions.
- fees = one entry for each row of this vehicle whose merchant is "EDC ADMIN" (Transaction Number "ADMIN", 0.00 litres): its Transaction Date and its Amount. Each printed row exactly once. [] if none.
- subtotal = the litres and amount printed on this vehicle's line labelled exactly "SUBTOTAL:", ONLY if that line is printed on these pages; otherwise null. Never work it out yourself. Lines labelled "SELECTED:", "NON-SELECTED:" or "COMPETITOR:" are NEVER a subtotal — not even when a page starts with one and no SUBTOTAL line is printed for that vehicle on these pages (then subtotal is null).
- Sort transactions by date ascending within each vehicle
- txnNo = the "Transaction Number" column exactly as printed (e.g. E0165411) — never the Document Number (DN ...)
- odometer = integer
- amount = final charged amount (after rebate if applicable)
- isCompetitor = true ONLY if the transaction is marked with "?" in the document (competitor fuel station). A "*" mark means "Non Selected" and is NOT a competitor: isCompetitor = false. No mark: false.
- "CONTINUED" is ONLY for rows (fuel, EDC ADMIN or SUBTOTAL) printed above the first heading on these pages. A row printed BELOW a registration heading always belongs to that heading — even when the page starts with a SUBTOTAL or admin row of an earlier vehicle. Never guess the plate of CONTINUED rows and never attach them to the next heading.
- reportDate = the date printed next to "Report Date:" in the page header, exactly as printed (DD.MM.YYYY); "" if it is not printed on these pages. Never use the Schedule Date or any other date for it.
- lastPlate = the LAST registration number heading printed on these pages; null if no heading is printed on these pages
- scheduleTotal = the amount printed next to "Schedule Total" ONLY if that value is printed on these pages (normally the last page only); otherwise null. Never add it up yourself.
- If no headings or rows appear on these pages, return an empty vehicles array: []`;
}

// Optional { start, end, total } page numbers for the pinned prompt — purely
// contextual for the model, so anything malformed is simply ignored (null).
function validPages(p) {
  if (!p || typeof p !== 'object') return null;
  const { start, end, total } = p;
  if (![start, end, total].every((n) => Number.isInteger(n) && n >= 1 && n <= 2000)) return null;
  if (start > end || end > total) return null;
  return { start, end, total };
}

// Job 2 (2026-10-06): both /ai/* routes are for Owners and Managers only.
// Viewers are refused here (403), not just hidden in the app. The role comes
// from the caller's own profile row (callerPrelude), never from the browser.
// The refusal carries error.code 'role_denied' so the app can tell it apart
// from other 403s (e.g. "Origin not allowed") and re-check the role.
// AI_PATHS is the router's single list of AI routes (route match, dashboard
// throttles, secret-key check) — a new /ai/* route is added here once.
const AI_PATHS = ['/ai/dashboard', '/ai/compliance'];
const AI_ROLES = ['owner', 'manager'];
const AI_DENIED = "Your role can't use AI features. Ask your company owner.";
const AI_DENIED_CODE = 'role_denied';

async function handleDashboard(request, env, cors) {
  // Token, per-user throttle (20/min) and role. PDF chunks are sent one at a
  // time and each takes 15–60 s, so genuine use stays under 4/min.
  const pre = await callerPrelude(request, env, cors, AI_ROLES, AI_DENIED, 'Sign in to use AI extraction.', AI_DENIED_CODE);
  if (pre.fail) return pre.fail;

  const { body, error } = await readJsonBody(request, MAX_BODY_DASHBOARD);
  if (error) return jsonError(cors, 400, 'invalid_request_error', error);

  // U1-4 (fix block): a page from before v97 sends its own prompt as a text block — tell it to reload.
  const oldPage = Array.isArray(body?.messages?.[0]?.content) && body.messages[0].content.some((b) => b && b.type === 'text');
  if (oldPage) return jsonError(cors, 400, 'invalid_request_error', 'This page is out of date. Reload it (or close and reopen the app), then upload again.', 'page_out_of_date');

  const messages = sanitiseMessages(body && body.messages, {
    allowDocument: true,
    allowImage: false,
    allowText: false, // CPK fuel fix B2: the prompt is pinned below, client text refused
  });
  if (!messages) return jsonError(cors, 400, 'invalid_request_error', 'Request must contain one user message with a PDF document.');

  // One document block, then the pinned prompt.
  const docs = messages[0].content;
  if (docs.length !== 1) return jsonError(cors, 400, 'invalid_request_error', 'Request must contain exactly one PDF document.');

  // CPK fuel fix B2: structured output — the API constrains the answer to
  // DASHBOARD_SCHEMA, so it can no longer reply with chat text ("Looking at
  // ..."). Assistant prefill was the other option, but Sonnet 4.6 refuses it (400).
  return callAnthropic(env, cors, {
    model: DASHBOARD_MODEL,
    max_tokens: DASHBOARD_MAX_TOKENS,
    output_config: { format: { type: 'json_schema', schema: DASHBOARD_SCHEMA } },
    messages: [{ role: 'user', content: [docs[0], { type: 'text', text: dashboardPrompt(validPages(body.pages)) }] }],
  });
}

// ── Route: POST /driver/init ─────────────────────────────────────────────────
// Replaces the page's direct driver_page_init call (P1): rate-limited here,
// and TRIMMED — the page gets the first name only (the full name now stays
// server-side until /driver/submit writes it), the two branding fields the
// page actually uses, the vehicle list (whole fleet for now, per the plan),
// and submitted_today.
async function handleDriverInit(request, env, cors) {
  const pre = await driverPrelude(request, env, cors);
  if (pre.fail) return pre.fail;
  const d = pre.driver;
  const branding = d.branding && typeof d.branding === 'object'
    ? { display_name: d.branding.display_name, accent_color: d.branding.accent_color }
    : null;
  return jsonOk(cors, {
    first_name: String(d.name || '').split(' ')[0],
    tenant_id: typeof d.tenant_id === 'string' && UUID_RE.test(d.tenant_id) ? d.tenant_id : null,
    branding,
    vehicles: Array.isArray(d.vehicles) ? d.vehicles : [],
    submitted_today: !!d.submitted_today,
  });
}

// ── Route: POST /driver/photo ────────────────────────────────────────────────
// The photo travels here ONCE: the Worker uploads it (secret key, path chosen
// HERE inside the driver's own tenant folder), runs the pinned AI read, and
// returns {outcome, odometer?, photo_token}. Outcomes mirror the old client
// logic exactly: ok / unreadable / error / limited. The token is issued for
// every outcome (the photo IS stored): 'unreadable' feeds the two-strike
// manual-entry path (photo_verified will be false), and 'error'/'limited'
// let a Retry replace this photo via prev_token.
// Body: { image: <base64 JPEG>, prev_token?: <token being replaced> }.
async function handleDriverPhoto(request, env, cors) {
  if (!env.SUPABASE_SECRET_KEY || !env.PHOTO_TOKEN_KEY) return jsonError(cors, 500, 'api_error', 'Proxy is not configured.');
  const pre = await driverPrelude(request, env, cors);
  if (pre.fail) return pre.fail;

  const { body, error } = await readJsonBody(request, MAX_BODY_DRIVER);
  if (error) return jsonError(cors, 400, 'invalid_request_error', error);
  const b64 = typeof (body && body.image) === 'string' ? body.image.replace(/[\r\n\s]/g, '') : '';
  if (!b64 || !BASE64_RE.test(b64)) return jsonError(cors, 400, 'invalid_request_error', 'Request must contain one JPEG image of the odometer.');
  const bytes = bytesFromBase64(b64);
  if (!bytes || bytes.length === 0) return jsonError(cors, 400, 'invalid_request_error', 'Request must contain one JPEG image of the odometer.');

  // Retake: replace, don't accumulate. Only a token for the SAME code counts.
  if (body.prev_token) {
    const prev = await readPhotoToken(env, body.prev_token);
    if (prev && prev.c === pre.code && typeof prev.p === 'string'
        && (await photoUse(env, pre.driver.tenant_id, `${ODO_PHOTO_BUCKET}/${prev.p}`)).state === 'free') await storageDelete(env, prev.p);
  }

  // B-82: a random file name — no driver code, no time. Storage policies key only
  // on the first folder (the company id). Older photos keep their old names.
  const path = `${pre.driver.tenant_id}/${crypto.randomUUID()}.jpg`;
  if (!(await storageUpload(env, path, bytes))) return jsonError(cors, 502, 'api_error', 'Photo upload failed. Please try again.');

  const { status, ok, text } = await fetchAnthropic(env, {
    model: DRIVER_MODEL,
    max_tokens: DRIVER_MAX_TOKENS,
    messages: [{ role: 'user', content: [
      { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: b64 } },
      { type: 'text', text: DRIVER_PROMPT },
    ] }],
  });
  let outcome;
  let aiOdo = null;
  if (status === 429) outcome = 'limited';
  else if (!ok) outcome = 'error';
  else {
    const r = parseOdometerAnswer(text);
    outcome = r.outcome;
    if (r.outcome === 'ok') aiOdo = r.odometer;
  }

  const photo_token = await makePhotoToken(env, {
    c: pre.code,
    t: pre.driver.tenant_id,
    p: path,
    a: aiOdo,
    iat: Math.floor(Date.now() / 1000),
  });
  const res = { outcome, photo_token };
  if (aiOdo !== null) res.odometer = aiOdo;
  return jsonOk(cors, res);
}

// ── History check (odo-sanity-checks 2026-09-14) ─────────────────────────────
// Looks up the vehicle's last APPROVED reading and returns 'below_last'
// (typed reading is lower), 'jump' (implies > MAX_KM_PER_DAY since it) or
// null. Warn-only by design: no previous approved reading, or any lookup
// failure, returns null and the submit proceeds — a broken check must never
// block a driver.
async function computeHistoryFlag(env, tenantId, plate, odometer) {
  try {
    // Gap B phase 1: the secret key bypasses RLS, so soft-deleted readings
    // must be excluded here explicitly or a deleted reading stays the baseline.
    const url = `${env.SUPABASE_URL}/rest/v1/odometer_readings?plate=eq.${encodeURIComponent(plate)}&tenant_id=eq.${encodeURIComponent(tenantId)}&status=eq.approved&deleted_at=is.null&select=odometer,created_at&order=created_at.desc&limit=1`;
    const res = await fetch(url, {
      headers: { apikey: env.SUPABASE_SECRET_KEY, Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}` },
    });
    if (!res.ok) {
      reportMessage(`history check failed ${res.status}`, 'warning', { upstream: 'supabase', http_status: res.status });
      return null;
    }
    const rows = await res.json();
    if (!Array.isArray(rows) || rows.length === 0 || !Number.isInteger(rows[0].odometer)) return null;
    const last = rows[0];
    if (odometer < last.odometer) return 'below_last';
    // Elapsed time floors at 1 day: a second same-day reading gets the full
    // daily allowance instead of dividing by a tiny fraction.
    const days = Math.max(1, (Date.now() - new Date(last.created_at).getTime()) / 86400000);
    if ((odometer - last.odometer) / days > MAX_KM_PER_DAY) return 'jump';
    return null;
  } catch {
    reportMessage('history check error', 'warning', { upstream: 'supabase' });
    return null;
  }
}

// U2-6 (fix block): ONE look-up for "is this photo on a reading?" (deleted or
// not) — the submit and the retake. -> {state:'used', odometer, plate, notes} |
// {state:'free'} | {state:'unknown'} (any failure; each caller decides).
// B-79 (submit): unknown goes ahead with the insert — a broken check must never
// block a driver. B-95 (retake): the old photo is deleted ONLY on 'free' (a clean
// 200 with an empty list); a photo no reading holds is then an orphan, which the
// retention run removes after RETENTION_ORPHAN_DAYS.
async function photoUse(env, tenantId, photoPath) {
  try {
    const url = `${env.SUPABASE_URL}/rest/v1/odometer_readings?photo_path=eq.${encodeURIComponent(photoPath)}&tenant_id=eq.${encodeURIComponent(tenantId)}&select=id,odometer,plate,notes&limit=1`;
    const res = await fetch(url, {
      headers: { apikey: env.SUPABASE_SECRET_KEY, Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}` },
    });
    if (res.status !== 200) {
      reportMessage(`photo check failed ${res.status}`, 'warning', { upstream: 'supabase', http_status: res.status });
      return { state: 'unknown' };
    }
    const rows = await res.json();
    if (!Array.isArray(rows)) return { state: 'unknown' };
    if (rows.length === 0) return { state: 'free' };
    return { state: 'used', odometer: rows[0].odometer, plate: rows[0].plate, notes: rows[0].notes ?? null };
  } catch {
    reportMessage('photo check error', 'warning', { upstream: 'supabase' });
    return { state: 'unknown' };
  }
}

// SB-4w (20 Nov 2026): the repeat check for a submit WITHOUT a photo (no token, so photoUse cannot match it). A
// live, photo-less reading of this company for the same vehicle and km, made in the last NO_PHOTO_REPEAT_MINUTES,
// whose driver code AND notes also match = the first submit landed and its answer was lost.
// -> {state:'repeat'} | {state:'none'} | {state:'unknown'} (any failure: the caller goes ahead with the insert,
// the B-79 rule — a broken check must never block a driver). The driver code is a login key and query strings are
// logged, so it is never put in the URL: it is compared here.
const NO_PHOTO_REPEAT_MINUTES = 10;
async function noPhotoRepeat(env, tenantId, code, plate, odometer, notes) {
  try {
    const since = new Date(Date.now() - NO_PHOTO_REPEAT_MINUTES * 60 * 1000).toISOString();
    const url = `${env.SUPABASE_URL}/rest/v1/odometer_readings?tenant_id=eq.${encodeURIComponent(tenantId)}&plate=eq.${encodeURIComponent(plate)}&odometer=eq.${odometer}&photo_path=is.null&deleted_at=is.null&created_at=gte.${encodeURIComponent(since)}&select=id,driver_code,notes&order=created_at.desc&limit=5`;
    const res = await fetch(url, {
      headers: { apikey: env.SUPABASE_SECRET_KEY, Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}` },
    });
    if (res.status !== 200) {
      reportMessage(`no-photo repeat check failed ${res.status}`, 'warning', { upstream: 'supabase', http_status: res.status });
      return { state: 'unknown' };
    }
    const rows = await res.json();
    if (!Array.isArray(rows)) {
      reportMessage('no-photo repeat check error', 'warning', { upstream: 'supabase' });
      return { state: 'unknown' };
    }
    return rows.some((r) => r && r.driver_code === code && (r.notes ?? null) === notes) ? { state: 'repeat' } : { state: 'none' };
  } catch {
    reportMessage('no-photo repeat check error', 'warning', { upstream: 'supabase' });
    return { state: 'unknown' };
  }
}

const ALREADY_RECEIVED = "This photo's reading was already received. To change it, contact the office."; // words: Greg (16 Nov 2026)
// U2-2: the answer for a photo that is already on a reading. An EXACT repeat (same
// vehicle, odometer and notes) answers like a success; anything else is told so.
function repeatAnswer(cors, use, plate, odometer, notes) {
  if (use.odometer === odometer && use.plate === plate && (use.notes ?? null) === notes) return jsonOk(cors, { ok: true });
  return jsonError(cors, 409, 'invalid_request_error', ALREADY_RECEIVED, 'already_received');
}

// ── Route: POST /driver/submit ───────────────────────────────────────────────
// Writes the reading. Everything the row claims is server-derived: driver_name
// and tenant from the RPC, photo path + ai_odometer from the verified token,
// photo_verified computed HERE (AI integer AND within ±AI_MATCH_TOLERANCE_KM
// of the typed value), plate checked against the tenant's own vehicle list.
// Prefer: return=representation + a row-count check — a "success" that wrote
// nothing is a failure (project rule: 204 lies).
// Body: { photo_token?, plate, odometer, notes? } — photo_token optional
// since option 3 (2026-09-15): absent means a "no photo" submission.
async function handleDriverSubmit(request, env, cors) {
  if (!env.SUPABASE_SECRET_KEY || !env.PHOTO_TOKEN_KEY) return jsonError(cors, 500, 'api_error', 'Proxy is not configured.');
  const pre = await driverPrelude(request, env, cors);
  if (pre.fail) return pre.fail;

  const { body, error } = await readJsonBody(request, MAX_BODY_SUBMIT);
  if (error) return jsonError(cors, 400, 'invalid_request_error', error);

  // Option 3 (2026-09-15): a missing photo_token is a legal "no photo"
  // submission (bad signal — the photo never reached /driver/photo). The
  // reading saves with photo_path null, ai_odometer null, photo_verified
  // false. When a token IS present it must still verify exactly as before.
  let token = null;
  if (body && body.photo_token) {
    token = await readPhotoToken(env, body.photo_token);
    if (!token || token.c !== pre.code || token.t !== pre.driver.tenant_id || typeof token.p !== 'string') {
      return jsonError(cors, 401, 'invalid_request_error', 'Photo check expired — please retake the photo and submit again.');
    }
  }
  const odometer = body.odometer;
  if (!Number.isInteger(odometer) || odometer < ODO_MIN || odometer > ODO_MAX) {
    return jsonError(cors, 400, 'invalid_request_error', 'Please enter a valid odometer reading.');
  }
  const plate = typeof body.plate === 'string' ? body.plate : '';
  if (!(Array.isArray(pre.driver.vehicles) && pre.driver.vehicles.some((v) => v && v.plate === plate))) {
    return jsonError(cors, 400, 'invalid_request_error', 'Vehicle not recognised — please pick it from the list again.');
  }
  const notes = typeof body.notes === 'string' && body.notes.trim() ? body.notes.trim().slice(0, NOTES_MAX) : null;

  // B-79 + U2-2 (fix block): one reading per photo. An EXACT repeat (same vehicle,
  // odometer and notes — the first reply was lost) answers like a success; anything
  // else is told the reading is already in. A failed look-up goes ahead (never
  // blocks a driver); once the unique index exists it catches a second row (U2-8).
  const photoPath = token ? `${ODO_PHOTO_BUCKET}/${token.p}` : null;
  if (token) {
    const use = await photoUse(env, pre.driver.tenant_id, photoPath);
    if (use.state === 'used') return repeatAnswer(cors, use, plate, odometer, notes);
  }
  // SB-4w: no photo token = nothing for photoUse to match. A live no-photo reading with the same driver, vehicle,
  // km and notes in the last NO_PHOTO_REPEAT_MINUTES = the first submit landed and its answer was lost: answer like
  // an exact photo repeat, before the history check and the insert. Anything else, or a failed look-up, goes on.
  if (!token) {
    const again = await noPhotoRepeat(env, pre.driver.tenant_id, pre.code, plate, odometer, notes);
    if (again.state === 'repeat') return jsonOk(cors, { ok: true });
  }

  const aiOdo = token && Number.isInteger(token.a) ? token.a : null;
  const photoVerified = aiOdo !== null && Math.abs(odometer - aiOdo) <= AI_MATCH_TOLERANCE_KM;
  const historyFlag = await computeHistoryFlag(env, pre.driver.tenant_id, plate, odometer);

  const res = await fetch(`${env.SUPABASE_URL}/rest/v1/odometer_readings`, {
    method: 'POST',
    headers: {
      apikey: env.SUPABASE_SECRET_KEY,
      Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`,
      'Content-Type': 'application/json',
      Prefer: 'return=representation',
    },
    body: JSON.stringify({
      plate,
      odometer,
      notes,
      ai_odometer: aiOdo,
      driver_code: pre.code,
      driver_name: pre.driver.name,
      // Same "bucket/path" shape the old client wrote — the dashboard's
      // getSignedPhotoUrl strips the bucket prefix.
      photo_path: photoPath,
      photo_verified: photoVerified,
      // odo-sanity-checks: verdict vs the last approved reading at submit
      // time (below_last | jump | null). Warn-only — admin sees it at approval.
      history_flag: historyFlag,
      // The set_reading_tenant trigger re-resolves this from the code on
      // every insert (confirmed) — kept as a second validation layer.
      tenant_id: pre.driver.tenant_id,
    }),
  });
  let rows = null;
  if (res.ok) {
    try {
      rows = await res.json();
    } catch {
      rows = null;
    }
  }
  // U2-8: the unique index on (tenant_id, photo_path) WHERE photo_path IS NOT NULL,
  // once it exists (the planning chat creates it after the prod Worker deploy) —
  // another submit with this photo landed first. Re-read it and answer as a repeat.
  if (res.status === 409 && token) {
    const conflict = await res.json().catch(() => null);
    if (conflict && conflict.code === '23505') {
      const use = await photoUse(env, pre.driver.tenant_id, photoPath);
      if (use.state === 'used') return repeatAnswer(cors, use, plate, odometer, notes);
    }
  }
  if (!res.ok || !Array.isArray(rows) || rows.length === 0) {
    reportMessage(`reading insert failed ${res.status}`, 'error', { upstream: 'supabase', http_status: res.status });
    return jsonError(cors, 502, 'api_error', 'Could not save the reading. Please try again.');
  }
  return jsonOk(cors, { ok: true });
}

// ── Route: POST /ai/compliance ───────────────────────────────────────────────
// Licence-document photo from the signed-in dashboard (Disc Renewal → Scan
// Licences). Auth and throttles are the dashboard's (Supabase JWT, the
// DASHBOARD_* bindings — the per-IP one is applied in the router); the body
// contract is the driver's (ONE image block, everything else dropped, prompt
// pinned above). Response passes straight through like the other routes.
async function handleCompliance(request, env, cors) {
  // Token, per-user throttle (20/min, shared with PDF extraction) and role.
  // The scanner sends photos one at a time and each read takes several
  // seconds, so a genuine batch stays well under this; the client backs off
  // on 429.
  const pre = await callerPrelude(request, env, cors, AI_ROLES, AI_DENIED, 'Sign in to scan licence documents.', AI_DENIED_CODE);
  if (pre.fail) return pre.fail;

  const { body, error } = await readJsonBody(request, MAX_BODY_COMPLIANCE);
  if (error) return jsonError(cors, 400, 'invalid_request_error', error);

  const image = extractSingleImage(body && body.messages);
  if (!image) return jsonError(cors, 400, 'invalid_request_error', 'Request must contain one JPEG image of the licence document.');

  // Opus 5: thinking is on by default (adaptive) — no `thinking` param sent.
  // output_config carries both the effort level and the JSON-schema format.
  // The answer still arrives as a text block (a thinking block with empty
  // text precedes it), so the client's parser is unchanged.
  return callAnthropic(env, cors, {
    model: COMPLIANCE_MODEL,
    max_tokens: COMPLIANCE_MAX_TOKENS,
    output_config: {
      effort: COMPLIANCE_EFFORT,
      format: { type: 'json_schema', schema: COMPLIANCE_SCHEMA },
    },
    messages: [{ role: 'user', content: [image, { type: 'text', text: COMPLIANCE_PROMPT }] }],
  });
}

// ── User admin: /users/invite + /users/remove (gap A step 4a, 2026-09-21) ────
// Owner-only. The caller is ALWAYS re-identified here: their token is verified
// with Supabase Auth, then their own profile row (role + tenant) is read with
// the secret key. Nothing the browser says about who it is, its role or its
// tenant is trusted — the body only names the person being invited/removed.
// Every change is recorded in audit_log by database triggers; no logging here.
// The secret key and every token Supabase returns stay inside this Worker.
const MAX_BODY_USERS = 8 * 1024;
const INVITE_ROLES = ['manager', 'viewer']; // 'owner' can never be invited
const INVITE_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const INVITE_EMAIL_MAX = 254;
const FULL_NAME_MAX = 100;
// Must equal Supabase → Authentication → Emails → "Email OTP Expiration"
// (the invite link's lifetime). Only used to tell the owner when the link
// stops working; Supabase itself enforces the real expiry.
const INVITE_LINK_TTL_S = 86400;
// The app page the invite link opens, per allowed Origin. The origin is only
// ever taken from the Worker's own ALLOWED_ORIGINS list (checked again in
// inviteAppUrl) — never from the body or any other header. Origins not listed
// here (the dev localhost ones) serve the app from the root.
const APP_PATH_BY_ORIGIN = { 'https://pholacoaches.github.io': '/fleet-tracker/' };
// ── EMAIL SWITCH ── Invites are delivered by LINK only: the owner copies the
// link and sends it however they like (WhatsApp, SMS, email). Supabase's
// built-in mailer sends ~2 emails an hour and is not for production. To send
// invite emails later: configure custom SMTP in Supabase, then add the send
// at the marked spot in handleUsersInvite and set this to true.
const INVITE_EMAIL_ENABLED = false;
const USERS_UNAVAILABLE = 'Could not reach the login service. Please try again.';

function adminHeaders(env, extra) {
  return { apikey: env.SUPABASE_SECRET_KEY, Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`, ...extra };
}

// Shared caller check (job 2, 2026-10-06) for every signed-in route: token →
// verified user → per-user throttle → the caller's own profile (secret key) →
// role must be one of `roles`. A missing profile row or tenant counts as
// "not allowed" (fail closed). deniedCode (optional) goes on that 403 as
// error.code. Returns { user, role, tenantId, fullName } or { fail }.
async function callerPrelude(request, env, cors, roles, deniedMessage, noTokenMessage, deniedCode) {
  const auth = request.headers.get('Authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
  if (!token) return { fail: jsonError(cors, 401, 'authentication_error', noTokenMessage) };

  const user = await verifySupabaseUser(env, token);
  if (!user) return { fail: jsonError(cors, 401, 'authentication_error', 'Your session is not valid. Please log in again.') };

  if (await rateLimited(env, 'DASHBOARD_USER_LIMIT', user.id)) return { fail: rateLimitResponse(cors, 'DASHBOARD_USER_LIMIT') };

  const res = await fetch(
    `${env.SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(user.id)}&select=role,tenant_id,full_name`,
    { headers: adminHeaders(env) }
  );
  if (!res.ok) {
    reportMessage(`caller profile read failed ${res.status}`, 'error', { upstream: 'supabase', http_status: res.status });
    return { fail: jsonError(cors, 502, 'api_error', USERS_UNAVAILABLE) };
  }
  const rows = await res.json();
  const me = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
  if (!me || !roles.includes(me.role) || typeof me.tenant_id !== 'string' || !UUID_RE.test(me.tenant_id)) {
    return { fail: jsonError(cors, 403, 'permission_error', deniedMessage, deniedCode) };
  }
  Sentry.setTag('tenant', me.tenant_id);
  const fullName = typeof me.full_name === 'string' ? me.full_name.trim() : '';
  return { user, role: me.role, tenantId: me.tenant_id, fullName };
}

// /users/invite + /users/remove: role must be exactly 'owner'.
function ownerPrelude(request, env, cors) {
  return callerPrelude(request, env, cors, ['owner'], 'Only the company owner can manage users.', 'Please log in again.');
}

// The caller's company name for the invite link (display only). Secret key,
// but filtered to the tenant ownerPrelude already proved is the caller's.
// Returns the name, '' when the row has none, or null when the read failed.
async function tenantDisplayName(env, tenantId) {
  const res = await fetch(
    `${env.SUPABASE_URL}/rest/v1/tenants?id=eq.${encodeURIComponent(tenantId)}&select=display_name,name`,
    { headers: adminHeaders(env) }
  );
  if (!res.ok) {
    reportMessage(`tenant name read failed ${res.status}`, 'error', { upstream: 'supabase', http_status: res.status });
    return null;
  }
  const rows = await res.json().catch(() => null);
  const t = Array.isArray(rows) && rows.length === 1 ? rows[0] : null;
  if (!t) return null;
  const pick = (v) => (typeof v === 'string' ? v.trim() : '');
  return pick(t.display_name) || pick(t.name);
}

// The invite link's base: the caller's Origin, re-checked against this
// environment's allowlist, plus the app path for that origin.
function inviteAppUrl(env, origin) {
  if (!origin || !allowedOrigins(env).has(origin)) return null;
  return origin + (APP_PATH_BY_ORIGIN[origin] || '/');
}

// Exact-match lookup of an existing login by email. The admin list's
// `filter` is a substring match, so the result is compared exactly here.
// Returns true / false, or null when the lookup itself failed.
async function authUserExists(env, email) {
  const res = await fetch(
    `${env.SUPABASE_URL}/auth/v1/admin/users?filter=${encodeURIComponent(email)}&page=1&per_page=1000`,
    { headers: adminHeaders(env) }
  );
  if (!res.ok) {
    reportMessage(`admin user lookup failed ${res.status}`, 'error', { upstream: 'supabase', http_status: res.status });
    return null;
  }
  const data = await res.json().catch(() => null);
  const users = data && Array.isArray(data.users) ? data.users : null;
  if (!users) return null;
  return users.some((u) => u && typeof u.email === 'string' && u.email.toLowerCase() === email);
}

async function deleteAuthUser(env, userId) {
  return fetch(`${env.SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`, {
    method: 'DELETE',
    headers: adminHeaders(env),
  });
}

// ── Route: POST /users/invite ────────────────────────────────────────────────
// index.html shows this route's 400 texts (and RATE_LIMIT_MESSAGE, and the
// readJsonBody errors) only if they exactly match its US_WORKER_MSGS list —
// change a wording here and update that list too.
async function handleUsersInvite(request, env, cors, origin) {
  const pre = await ownerPrelude(request, env, cors);
  if (pre.fail) return pre.fail;

  const { body, error } = await readJsonBody(request, MAX_BODY_USERS);
  if (error) return jsonError(cors, 400, 'invalid_request_error', error);

  const email = typeof (body && body.email) === 'string' ? body.email.trim().toLowerCase() : '';
  if (!email || email.length > INVITE_EMAIL_MAX || !INVITE_EMAIL_RE.test(email)) {
    return jsonError(cors, 400, 'invalid_request_error', 'Please enter a valid email address.');
  }
  // Control characters stripped; an empty name is stored as null.
  const rawName = typeof (body && body.full_name) === 'string' ? body.full_name.replace(/[\u0000-\u001f\u007f]/g, '').trim() : '';
  if (rawName.length > FULL_NAME_MAX) return jsonError(cors, 400, 'invalid_request_error', `Name must be ${FULL_NAME_MAX} characters or fewer.`);
  const fullName = rawName || null;
  const role = body && body.role;
  if (!INVITE_ROLES.includes(role)) return jsonError(cors, 400, 'invalid_request_error', 'Role must be manager or viewer.');

  const appUrl = inviteAppUrl(env, origin);
  if (!appUrl) return jsonError(cors, 403, 'permission_error', 'Origin not allowed.');

  // The accept page shows who sent the invite and for which company; both
  // come from the database, never the body. No stand-in text: an owner with
  // no name, or a company with no name, cannot send an invite.
  if (!pre.fullName) return jsonError(cors, 400, 'invalid_request_error', 'Your profile has no name yet, so the invite cannot say who it is from.');
  const companyName = await tenantDisplayName(env, pre.tenantId);
  if (companyName === null) return jsonError(cors, 502, 'api_error', USERS_UNAVAILABLE);
  if (!companyName) return jsonError(cors, 400, 'invalid_request_error', 'Your company has no name yet, so the invite cannot say which company it is for.');

  // generate_link on an address that already has a pending (unconfirmed)
  // invite would silently re-issue THAT user's token — so any existing login
  // is refused up front, before Supabase is asked to create anything.
  const exists = await authUserExists(env, email);
  if (exists === null) return jsonError(cors, 502, 'api_error', USERS_UNAVAILABLE);
  if (exists) return jsonError(cors, 409, 'invalid_request_error', 'That email already has a Fleetrix login.');

  // EMAIL SWITCH (see INVITE_EMAIL_ENABLED): when email delivery is set up,
  // the send goes here instead of generate_link. Off until then.
  if (INVITE_EMAIL_ENABLED) return jsonError(cors, 501, 'api_error', 'Invite emails are not set up yet.');

  // No redirect_to: the Supabase action_link (which would need the redirect
  // allow-list) is never used. Only hashed_token leaves this call.
  const startedAt = Date.now();
  const linkRes = await fetch(`${env.SUPABASE_URL}/auth/v1/admin/generate_link`, {
    method: 'POST',
    headers: adminHeaders(env, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({ type: 'invite', email }),
  });
  const link = await linkRes.json().catch(() => null);
  if (!linkRes.ok || !link) {
    const code = link && (link.error_code || link.code);
    if (linkRes.status === 422 && code === 'email_exists') {
      return jsonError(cors, 409, 'invalid_request_error', 'That email already has a Fleetrix login.');
    }
    reportMessage(`generate_link failed ${linkRes.status}`, 'error', { upstream: 'supabase', http_status: linkRes.status });
    return jsonError(cors, 502, 'api_error', 'Could not create the invite. Please try again.');
  }
  // GoTrue's REST reply is the user object with the link fields at the top
  // level; supabase-js nests them under properties/user. Accept both.
  const props = link.properties && typeof link.properties === 'object' ? link.properties : link;
  const newUser = link.user && typeof link.user === 'object' ? link.user : link;
  const newId = newUser.id;
  const hashedToken = props.hashed_token;
  if (typeof newId !== 'string' || !UUID_RE.test(newId) || typeof hashedToken !== 'string' || !hashedToken) {
    reportMessage('generate_link reply unrecognised', 'error', { upstream: 'supabase' });
    return jsonError(cors, 502, 'api_error', 'Could not create the invite. Please try again.');
  }
  // Belt and braces for the pre-check above: a login created before this
  // call started was NOT made by us — never attach it or delete it.
  const createdAt = Date.parse(newUser.created_at || '');
  if (!Number.isNaN(createdAt) && createdAt < startedAt - 60 * 1000) {
    return jsonError(cors, 409, 'invalid_request_error', 'That email already has a Fleetrix login.');
  }

  // Profile row with the secret key — tenant is the CALLER's, from ownerPrelude.
  // Project rule: return=representation + a row check (204 lies).
  let inserted = false;
  try {
    const pRes = await fetch(`${env.SUPABASE_URL}/rest/v1/profiles`, {
      method: 'POST',
      headers: adminHeaders(env, { 'Content-Type': 'application/json', Prefer: 'return=representation' }),
      body: JSON.stringify({ id: newId, tenant_id: pre.tenantId, email, full_name: fullName, role }),
    });
    const rows = pRes.ok ? await pRes.json().catch(() => null) : null;
    inserted = Array.isArray(rows) && rows.length === 1;
    if (!inserted) reportMessage(`profile insert failed ${pRes.status}`, 'error', { upstream: 'supabase', http_status: pRes.status });
  } catch {
    inserted = false;
    reportMessage('profile insert unreachable', 'error', { upstream: 'supabase' });
  }
  if (!inserted) {
    // Never leave a half-made account: remove the login just created.
    try {
      const d = await deleteAuthUser(env, newId);
      if (!d.ok) reportMessage(`invite rollback failed ${d.status}`, 'error', { upstream: 'supabase', http_status: d.status });
    } catch {
      reportMessage('invite rollback unreachable', 'error', { upstream: 'supabase' });
    }
    return jsonError(cors, 502, 'api_error', 'Could not create the invite. Please try again.');
  }

  // The token rides in the #fragment: browsers never send it to the web
  // server or in a Referer, and link previewers cannot spend it (it is only
  // used by the page's Save button). email, inviter, company and role are for
  // display only — the token alone decides which login is activated, and the
  // role that counts is the profile row written above.
  const fragment = new URLSearchParams({
    token_hash: hashedToken, email, inviter: pre.fullName, company: companyName, role,
  }).toString();
  return jsonOk(cors, {
    invite_url: `${appUrl}accept.html#${fragment}`,
    expires_at: new Date(startedAt + INVITE_LINK_TTL_S * 1000).toISOString(),
  });
}

// ── Route: POST /users/remove ────────────────────────────────────────────────
// Deletes the auth user; the profile row cascades away. An Owner is never
// removed here: the secret key skips the database's own "only the system can
// remove an Owner" check (auth.uid() is null), so the Worker refuses first.
// Supabase's own error text stays in the Worker log — the browser only ever
// gets a plain message.
async function handleUsersRemove(request, env, cors) {
  const pre = await ownerPrelude(request, env, cors);
  if (pre.fail) return pre.fail;

  const { body, error } = await readJsonBody(request, MAX_BODY_USERS);
  if (error) return jsonError(cors, 400, 'invalid_request_error', error);

  const target = typeof (body && body.user_id) === 'string' ? body.user_id.trim().toLowerCase() : '';
  if (!UUID_RE.test(target)) return jsonError(cors, 400, 'invalid_request_error', 'Missing or invalid user.');
  if (target === String(pre.user.id).toLowerCase()) {
    return jsonError(cors, 400, 'invalid_request_error', 'You cannot remove yourself.');
  }

  // Must be in the caller's own tenant. Someone in another company gets the
  // same answer as someone who does not exist.
  const lookup = await fetch(
    `${env.SUPABASE_URL}/rest/v1/profiles?id=eq.${encodeURIComponent(target)}&tenant_id=eq.${encodeURIComponent(pre.tenantId)}&select=id,role`,
    { headers: adminHeaders(env) }
  );
  if (!lookup.ok) {
    reportMessage(`target profile read failed ${lookup.status}`, 'error', { upstream: 'supabase', http_status: lookup.status });
    return jsonError(cors, 502, 'api_error', USERS_UNAVAILABLE);
  }
  const rows = await lookup.json().catch(() => null);
  if (!Array.isArray(rows) || rows.length !== 1) {
    return jsonError(cors, 404, 'not_found_error', 'That person is not in your company.');
  }
  // Checked before anything is deleted. Anything other than a known
  // non-owner role is refused too, so an unreadable role never slips through.
  if (rows[0].role !== 'manager' && rows[0].role !== 'viewer') {
    return jsonError(cors, 403, 'permission_error', "An Owner can't be removed.");
  }

  const del = await deleteAuthUser(env, target);
  if (!del.ok) {
    const e = await del.json().catch(() => null);
    const msg = e && typeof (e.msg || e.message) === 'string' ? String(e.msg || e.message).slice(0, 200) : '';
    console.error('remove user failed:', del.status, redactString(msg)); // SB-4w-b: Supabase's own text
    reportMessage(`remove user failed ${del.status}`, 'error', { upstream: 'supabase', http_status: del.status });
    return jsonError(cors, del.status >= 500 ? 502 : 409, 'api_error', "Couldn't remove this person. Please try again.");
  }
  return jsonOk(cors, { ok: true });
}

// ── Content whitelisting ─────────────────────────────────────────────────────
const BASE64_RE = /^[A-Za-z0-9+/=\r\n]+$/;

function validBase64Source(src, mediaTypes) {
  return (
    src &&
    src.type === 'base64' &&
    mediaTypes.includes(src.media_type) &&
    typeof src.data === 'string' &&
    src.data.length > 0 &&
    BASE64_RE.test(src.data)
  );
}

// Rebuilds the messages array from scratch, keeping only recognised block
// types with recognised fields. Returns null if the shape is wrong.
function sanitiseMessages(messages, opts) {
  if (!Array.isArray(messages) || messages.length !== 1) return null;
  const m = messages[0];
  if (!m || m.role !== 'user' || !Array.isArray(m.content) || m.content.length === 0 || m.content.length > 4) return null;
  const content = [];
  for (const block of m.content) {
    if (!block || typeof block !== 'object') return null;
    if (block.type === 'document' && opts.allowDocument) {
      if (!validBase64Source(block.source, ['application/pdf'])) return null;
      content.push({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: block.source.data } });
    } else if (block.type === 'image' && opts.allowImage) {
      if (!validBase64Source(block.source, ['image/jpeg', 'image/png', 'image/webp'])) return null;
      content.push({ type: 'image', source: { type: 'base64', media_type: block.source.media_type, data: block.source.data } });
    } else if (block.type === 'text' && opts.allowText) {
      if (typeof block.text !== 'string' || block.text.length === 0 || block.text.length > 8000) return null;
      content.push({ type: 'text', text: block.text });
    } else {
      return null;
    }
  }
  if (!content.some((b) => b.type === 'document' || b.type === 'image')) return null;
  return [{ role: 'user', content }];
}

function extractSingleImage(messages) {
  if (!Array.isArray(messages) || messages.length !== 1) return null;
  const m = messages[0];
  if (!m || !Array.isArray(m.content)) return null;
  const images = m.content.filter((b) => b && b.type === 'image');
  if (images.length !== 1) return null;
  const src = images[0].source;
  if (!validBase64Source(src, ['image/jpeg', 'image/png', 'image/webp'])) return null;
  return { type: 'image', source: { type: 'base64', media_type: src.media_type, data: src.data } };
}

// ── Photo retention cron (gap F, 2026-09-18) ─────────────────────────────────
// Runs monthly (wrangler.jsonc "triggers", PRODUCTION ONLY — the dev env
// clears the cron because both Workers share the same real storage).
//
// The rules, as agreed with Greg 2026-09-18:
//   • Odometer photos referenced by an odometer_readings row are deleted when
//     older than RETENTION_PHOTO_DAYS (12 months) — a blanket rule, all
//     tenants, REGARDLESS of the reading's status. Reading rows are never
//     touched; the dashboard already shows "Photo unavailable" for a missing
//     photo. Soft-deleted readings count as referencing their photo too (a
//     restorable reading still owns it), so their photos age out under this
//     rule, never the orphan rule.
//   • ORPHANS — files no odometer_readings row references — belong to no
//     reading, so the 12-month rule does NOT apply to them: they may be
//     deleted once older than RETENTION_ORPHAN_DAYS (7 days), which clears
//     the 30-minute photo→submit token window many times over.
//   • INVOICE FILES are NEVER deleted, referenced or orphaned. The tyre and
//     maintenance invoices share this bucket (index.html uploadInvoiceFile)
//     and are financial records. Protected twice: by the invoice_url
//     reference sets AND by INVOICE_FILE_RE on the filename.
//   • DRY RUN: deletes happen only when PHOTO_RETENTION_DRY_RUN is exactly
//     "false". Anything else — missing var, typo — logs what WOULD be
//     deleted and deletes nothing. Fails safe.
//   • Any failure reading the reference tables ABORTS the run before any
//     delete: an incomplete reference set would make referenced photos look
//     like orphans.
// Everything is storage calls + read-only REST reads on the secret key; this
// cron never writes to the database.
const RETENTION_PHOTO_DAYS = 365;
const RETENTION_ORPHAN_DAYS = 7;
const RETENTION_PAGE = 1000;         // page size for storage lists + REST reads
const RETENTION_DELETE_BATCH = 100;  // objects per bulk-delete call
const RETENTION_MAX_DELETES = 500;   // per-run cap; the rest goes next month
const INVOICE_FILE_RE = /(^|\/)(tyre|maint)-invoice_/;

function retentionDryRun(env) {
  return env.PHOTO_RETENTION_DRY_RUN !== 'false';
}

// photo_path / photo_url / invoice_url → object path within the bucket, or
// null. Mirrors the app's normalisation (index.html invoiceObjectPath): legacy rows hold
// a full public/sign URL, newer rows "odometer-photos/<path>".
function bucketPathFromRef(ref) {
  if (typeof ref !== 'string' || !ref) return null;
  const m = ref.match(/\/object\/(?:public|sign)\/odometer-photos\/([^?]+)/);
  let p;
  if (m) {
    // URL paths may be percent-encoded; the storage list returns raw names.
    try { p = decodeURIComponent(m[1]); } catch { p = m[1]; }
  } else {
    p = ref.replace(/^odometer-photos\//, '');
  }
  return p || null;
}

function retentionHeaders(env) {
  return { apikey: env.SUPABASE_SECRET_KEY, Authorization: `Bearer ${env.SUPABASE_SECRET_KEY}`, 'Content-Type': 'application/json' };
}

// Read-only REST paging. Throws on any bad page — see the abort rule above.
async function fetchAllRows(env, table, select, filter) {
  const rows = [];
  for (let offset = 0; ; offset += RETENTION_PAGE) {
    const url = `${env.SUPABASE_URL}/rest/v1/${table}?select=${select}&${filter}&order=id.asc&limit=${RETENTION_PAGE}&offset=${offset}`;
    const res = await fetch(url, { headers: retentionHeaders(env) });
    if (!res.ok) throw new Error(`retention: ${table} read failed ${res.status}`);
    const page = await res.json();
    if (!Array.isArray(page)) throw new Error(`retention: ${table} read returned non-array`);
    rows.push(...page);
    if (page.length < RETENTION_PAGE) return rows;
  }
}

// Every bucket path any odometer_readings row references, soft-deleted
// rows included (see the rules above).
async function fetchReferencedPhotoPaths(env) {
  const rows = await fetchAllRows(env, 'odometer_readings', 'photo_path,photo_url',
    'or=(photo_path.not.is.null,photo_url.not.is.null)');
  const set = new Set();
  rows.forEach((r) => {
    const a = bucketPathFromRef(r.photo_path);
    const b = bucketPathFromRef(r.photo_url);
    if (a) set.add(a);
    if (b) set.add(b);
  });
  return set;
}

// Invoice references from both tables that store them (see the rules above).
async function fetchProtectedInvoicePaths(env) {
  const set = new Set();
  for (const table of ['tyres', 'maintenance_jobs']) {
    const rows = await fetchAllRows(env, table, 'invoice_url', 'invoice_url=not.is.null');
    rows.forEach((r) => {
      const p = bucketPathFromRef(r.invoice_url);
      if (p) set.add(p);
    });
  }
  return set;
}

async function storageListPage(env, prefix, offset) {
  const res = await fetch(`${env.SUPABASE_URL}/storage/v1/object/list/${ODO_PHOTO_BUCKET}`, {
    method: 'POST',
    headers: retentionHeaders(env),
    body: JSON.stringify({ prefix, limit: RETENTION_PAGE, offset, sortBy: { column: 'name', order: 'asc' } }),
  });
  if (!res.ok) throw new Error(`retention: storage list "${prefix}" failed ${res.status}`);
  const page = await res.json();
  if (!Array.isArray(page)) throw new Error('retention: storage list returned non-array');
  return page;
}

// The bucket is one level deep: legacy files at the root (pre-build#4b) plus
// one folder per tenant. List entries with a null id are folders. Returns
// [{path, createdAt}] for every file.
async function listAllBucketFiles(env, summary) {
  const files = [];
  const folders = [];
  const walk = async (prefix) => {
    for (let offset = 0; ; offset += RETENTION_PAGE) {
      const page = await storageListPage(env, prefix, offset);
      for (const o of page) {
        if (!o || typeof o.name !== 'string') continue;
        const path = prefix ? `${prefix}/${o.name}` : o.name;
        if (o.id === null || o.id === undefined) {
          if (prefix) {
            // A folder below the tenant level is unexpected — skip it rather
            // than recurse into the unknown, and say so in the summary.
            summary.skippedUnexpected++;
            console.warn('retention: unexpected nested folder skipped:', redactPathCode(path)); // SB-4w-c
          } else {
            folders.push(path);
          }
        } else {
          files.push({ path, createdAt: o.created_at });
        }
      }
      if (page.length < RETENTION_PAGE) break;
    }
  };
  await walk('');
  for (const f of folders) await walk(f);
  return files;
}

// Bulk delete — the same endpoint storage-js remove() uses. A failed batch is
// counted and reported but does not stop the remaining batches.
async function deleteStorageBatch(env, paths) {
  const res = await fetch(`${env.SUPABASE_URL}/storage/v1/object/${ODO_PHOTO_BUCKET}`, {
    method: 'DELETE',
    headers: retentionHeaders(env),
    body: JSON.stringify({ prefixes: paths }),
  });
  if (!res.ok) throw new Error(`retention: bulk delete failed ${res.status}`);
}

// The run. Never throws: every failure is caught, logged and Sentry-reported,
// and the summary line prints whatever happened. agedPhotos/orphans count the
// files that QUALIFIED; deleted counts what was actually removed (0 in a dry
// run); deferred = qualified but beyond the per-run cap.
async function runPhotoRetention(env) {
  const dryRun = retentionDryRun(env);
  const summary = {
    dryRun, scanned: 0, agedPhotos: 0, orphans: 0, deleted: 0,
    skippedYoung: 0, skippedProtected: 0, skippedUnexpected: 0, skippedNoDate: 0, deferred: 0, errors: 0,
  };
  try { Sentry.setTag('route', 'photo-retention'); } catch { /* monitoring must never break the run */ }
  try {
    if (!env.SUPABASE_SECRET_KEY) throw new Error('retention: SUPABASE_SECRET_KEY not set — nothing scanned');

    const referenced = await fetchReferencedPhotoPaths(env);
    const protectedInvoices = await fetchProtectedInvoicePaths(env);
    const files = await listAllBucketFiles(env, summary);
    summary.scanned = files.length;

    const now = Date.now();
    const toDelete = [];
    for (const f of files) {
      if (INVOICE_FILE_RE.test(f.path) || protectedInvoices.has(f.path)) {
        summary.skippedProtected++;
        continue;
      }
      // Never delete a file without a trustworthy timestamp.
      const created = Date.parse(f.createdAt || '');
      if (Number.isNaN(created)) {
        summary.errors++;
        summary.skippedNoDate++;
        console.warn('retention: no usable created_at, skipped:', redactPathCode(f.path)); // SB-4w-c
        continue;
      }
      const ageDays = (now - created) / 86400000;
      if (referenced.has(f.path)) {
        if (ageDays <= RETENTION_PHOTO_DAYS) { summary.skippedYoung++; continue; }
        summary.agedPhotos++;
      } else {
        if (ageDays <= RETENTION_ORPHAN_DAYS) { summary.skippedYoung++; continue; }
        summary.orphans++;
      }
      if (toDelete.length >= RETENTION_MAX_DELETES) { summary.deferred++; continue; }
      toDelete.push(f.path);
    }

    if (dryRun) {
      toDelete.forEach((p) => console.log('retention DRY RUN — would delete:', redactPathCode(p))); // SB-4w-c
    } else {
      for (let i = 0; i < toDelete.length; i += RETENTION_DELETE_BATCH) {
        const batch = toDelete.slice(i, i + RETENTION_DELETE_BATCH);
        try {
          await deleteStorageBatch(env, batch);
          summary.deleted += batch.length;
          batch.forEach((p) => console.log('retention deleted:', redactPathCode(p))); // SB-4w-c
        } catch (err) {
          summary.errors++;
          console.error('retention: batch delete failed:', redactString(err && err.message)); // SB-4w-b
          try { Sentry.captureException(err); } catch { /* never break the run */ }
        }
      }
    }
  } catch (err) {
    summary.errors++;
    console.error('retention run aborted:', redactString(err && err.message)); // SB-4w-b
    try { Sentry.captureException(err); } catch { /* never break the run */ }
  }
  console.log('retention summary:', JSON.stringify(summary));
  return summary;
}

// ── Sentry Cron Monitor for the retention run (job 2, 2026-10-06) ───────────
// One check-in at the start (in_progress, carrying the schedule so Sentry
// creates/updates the monitor itself and flags a MISSED run) and one at the
// end: ok, or error when the run counted any error or skipped any file
// (nested folder, or a file with no usable date). A run that dies half-way
// sends no end check-in, so Sentry marks it failed after maxRuntime.
// Check-ins carry only the slug, status, duration, environment and release —
// never a path. Skipped files are also reported as a warning, COUNTS ONLY.
// PRODUCTION ONLY: a manual dev run would otherwise start a "development"
// monitor that then alerts "missed" every month.
const RETENTION_MONITOR_SLUG = 'photo-retention';
const RETENTION_MONITOR_CONFIG = {
  schedule: { type: 'crontab', value: '17 2 1 * *' }, // keep in step with wrangler.jsonc "triggers"
  timezone: 'UTC',
  checkinMargin: 60, // minutes late before Sentry calls the run missed
  maxRuntime: 30,    // minutes in progress before Sentry calls it failed
};

function retentionCheckIn(env, checkIn, config) {
  if (env.SENTRY_ENVIRONMENT !== 'production') return undefined;
  try {
    return Sentry.captureCheckIn({ monitorSlug: RETENTION_MONITOR_SLUG, ...checkIn }, config);
  } catch {
    return undefined; // monitoring must never break the run
  }
}

async function runPhotoRetentionMonitored(env) {
  const started = Date.now();
  const checkInId = retentionCheckIn(env, { status: 'in_progress' }, RETENTION_MONITOR_CONFIG);
  const summary = await runPhotoRetention(env);
  const skipped = summary.skippedUnexpected + summary.skippedNoDate;
  if (skipped > 0) {
    reportMessage(
      `retention skipped: ${summary.skippedUnexpected} nested folder(s), ${summary.skippedNoDate} file(s) with no usable date`,
      'warning',
      { route: 'photo-retention' }
    );
  }
  // Same checkInId as the start, and the SAME config again: the SDK buffers
  // both check-ins and sends them in parallel at flush, so the end one can
  // reach Sentry first — without a config it is then rejected as "Monitor not
  // found" (seen in the 2026-10-06 local test).
  if (checkInId) {
    retentionCheckIn(env, {
      checkInId,
      status: summary.errors > 0 || skipped > 0 ? 'error' : 'ok',
      duration: (Date.now() - started) / 1000,
    }, RETENTION_MONITOR_CONFIG);
  }
  return summary;
}

// ── Router ───────────────────────────────────────────────────────────────────
// Wrapped with Sentry.withSentry (options from sentryOptions above). The
// wrapper only adds reporting around fetch(); every response the client sees
// is still built here, exactly as before.
const handler = {
  async fetch(request, env) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin');
    const path = url.pathname.replace(/\/+$/, '') || '/';
    Sentry.setTag('route', ROUTE_TAGS[path] || 'other');
    Sentry.setContext('client', { user_agent: request.headers.get('User-Agent') || '' });

    // Monitoring self-test (GET, keyed, throttled, no upstream calls).
    if (path === '/monitor/test') return handleMonitorTest(request, env, url);

    // Uptime probe (GET, open, no upstream calls) — before the POST-only gate.
    if (path === '/health') return handleHealth(request, env);

    const aiLike = AI_PATHS.includes(path);
    const driverLike = path === '/driver/init' || path === '/driver/photo' || path === '/driver/submit';
    const usersLike = path === '/users/invite' || path === '/users/remove';
    const known = aiLike || driverLike || usersLike;
    // Every signed-in route shares the dashboard throttles (same identity);
    // every driver-code route shares the driver throttles.
    const dashboardLike = aiLike || usersLike;

    // {} unless the Origin is on this environment's allowlist.
    const cors = corsHeaders(env, origin);
    const allowed = Object.keys(cors).length > 0;

    // Preflight: only for known routes and allowed origins; otherwise the
    // browser gets no CORS headers and blocks the call.
    if (request.method === 'OPTIONS') {
      if (!known || !allowed) return new Response(null, { status: 404 });
      return new Response(null, { status: 204, headers: cors });
    }

    if (!known) return new Response('Not found', { status: 404, headers: { 'Cache-Control': 'no-store' } });
    if (request.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { Allow: 'POST, OPTIONS' } });

    // Browser calls always carry Origin on a cross-site POST. Anything without
    // an allowed Origin (curl, other sites) is refused outright.
    if (!allowed) return jsonError(cors, 403, 'permission_error', 'Origin not allowed.');

    // Per-IP throttle before anything that costs us a Supabase or Anthropic
    // call. Driver 60/min (SA mobile carriers put many phones behind one
    // address, so this stays loose); dashboard 40/min (also blunts a token
    // spray against Supabase Auth through us).
    const ipBinding = dashboardLike ? 'DASHBOARD_IP_LIMIT' : 'DRIVER_IP_LIMIT';
    if (await rateLimited(env, ipBinding, clientIp(request))) return rateLimitResponse(cors, ipBinding);

    // /users/* never call Anthropic, so they are exempt from the AI key check
    // — but they refuse to run without the secret key (no anon fallback).
    if (usersLike) {
      if (!env.SUPABASE_URL || !env.SUPABASE_ANON_KEY || !env.SUPABASE_SECRET_KEY) {
        return jsonError(cors, 500, 'api_error', 'Proxy is not configured.');
      }
      try {
        if (path === '/users/invite') return await handleUsersInvite(request, env, cors, origin);
        return await handleUsersRemove(request, env, cors);
      } catch (err) {
        console.error('fleet-proxy error:', redactString(err && err.message)); // SB-4w-b: scrubbed like Sentry's copy
        Sentry.captureException(err);
        return jsonError(cors, 502, 'api_error', USERS_UNAVAILABLE);
      }
    }

    // /ai/* read the caller's role with the secret key (job 2) — no anon
    // fallback, so they refuse to run without it.
    if ((!env.ANTHROPIC_API_KEY && path !== '/driver/init' && path !== '/driver/submit') || !env.SUPABASE_URL || !env.SUPABASE_ANON_KEY || (aiLike && !env.SUPABASE_SECRET_KEY)) { // V107 E4: /driver/init + /driver/submit never call Anthropic, so they run without its key; /ai/* + /driver/photo still need it
      return jsonError(cors, 500, 'api_error', 'Proxy is not configured.');
    }

    try {
      if (path === '/ai/dashboard') return await handleDashboard(request, env, cors);
      if (path === '/ai/compliance') return await handleCompliance(request, env, cors);
    } catch (err) {
      // Never echo internals to the client. Sentry gets the error class and
      // message (scrubbed in beforeSend) plus the route/upstream tags.
      console.error('fleet-proxy error:', redactString(err && err.message)); // SB-4w-b: scrubbed like Sentry's copy
      Sentry.captureException(err);
      return jsonError(cors, 502, 'api_error', 'The AI service could not be reached. Please try again.');
    }

    // B-80: the driver routes have their own catch and their own words.
    try {
      if (path === '/driver/init') return await handleDriverInit(request, env, cors);
      if (path === '/driver/photo') return await handleDriverPhoto(request, env, cors);
      return await handleDriverSubmit(request, env, cors);
    } catch (err) {
      console.error('fleet-proxy error:', redactString(err && err.message)); // SB-4w-b: scrubbed like Sentry's copy
      Sentry.captureException(err);
      return jsonError(cors, 502, 'api_error', 'Could not save the reading. Please try again.');
    }
  },

  // Monthly photo-retention run (gap F) — see "Photo retention cron" above.
  // runPhotoRetention catches everything itself, so a bad run can never
  // affect the fetch routes; waitUntil lets it finish in the background (the
  // Sentry wrapper waits for it before flushing). Check-ins: see "Sentry Cron
  // Monitor" above.
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(runPhotoRetentionMonitored(env));
  },
};

export default Sentry.withSentry(sentryOptions, handler);
