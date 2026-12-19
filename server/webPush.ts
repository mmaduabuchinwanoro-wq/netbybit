import crypto from 'crypto';
import { Firestore, doc, setDoc, getDoc, getDocs, deleteDoc, collection, query, where } from 'firebase/firestore';

// web-push@4 is pure ESM ("type": "module"); load it via native dynamic import so
// esbuild's CommonJS bundle (dist/server.cjs on Vercel) never emits require("web-push").
const nativeDynamicImport = new Function('specifier', 'return import(specifier)') as (
  specifier: string
) => Promise<any>;

let cachedWebPushModule: any = null;
async function getWebPush(): Promise<any> {
  if (!cachedWebPushModule) {
    const mod = await nativeDynamicImport('web-push');
    cachedWebPushModule = mod?.default ?? mod;
  }
  return cachedWebPushModule;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
}

export interface PushSubscriptionRecord {
  id: string;
  userId: string;
  userEmail: string;
  role: 'admin' | 'user';
  endpoint: string;
  keys: {
    p256dh: string;
    auth: string;
  };
  userAgent?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  ticketId?: string;
  icon?: string;
  badge?: string;
}

const PUSH_COLLECTION = 'push_subscriptions';
const ALLOWED_PUSH_HOST_SUFFIXES = [
  'googleapis.com',
  'push.services.mozilla.com',
  'notify.windows.com',
  'push.apple.com',
  'web.push.apple.com',
  'push.opera.com',
  'push.samsung.com',
];

const DEDUP_TTL_MS = 60_000;
const RATE_WINDOW_MS = 60_000;
const MAX_PUSH_PER_WINDOW = 5;
const TEST_COOLDOWN_MS = 10_000;

const recentDedupKeys = new Map<string, number>();
const rateHistory = new Map<string, number[]>();
const lastTestPushByUser = new Map<string, number>();

interface VapidState {
  publicKey: string;
  privateKey: string;
  configuredFromEnv: boolean;
  subject: string;
}

const IS_PRODUCTION_RUNTIME = Boolean(
  process.env.VERCEL || process.env.NODE_ENV === 'production'
);

function cleanEnvValue(raw: string | undefined): string {
  const trimmed = (raw || '').trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function normalizeVapidSubject(raw: string | undefined): string {
  const cleaned = cleanEnvValue(raw) || 'help.netbybit@hotmail.com';
  if (cleaned.startsWith('mailto:') || cleaned.startsWith('https://')) {
    return cleaned;
  }
  const angleMatch = cleaned.match(/<([^>]+@[^>]+)>/);
  const email = angleMatch ? angleMatch[1].trim() : cleaned;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ? `mailto:${email}`
    : 'mailto:help.netbybit@hotmail.com';
}

function getVapidStateSync(): VapidState | null {
  const envPublic = cleanEnvValue(process.env.VAPID_PUBLIC_KEY);
  const envPrivate = cleanEnvValue(process.env.VAPID_PRIVATE_KEY);
  const subject = normalizeVapidSubject(process.env.SENDER_EMAIL);

  if (envPublic && envPrivate) {
    return {
      publicKey: envPublic,
      privateKey: envPrivate,
      configuredFromEnv: true,
      subject,
    };
  }

  // Never use temporary in-memory keys in production / Vercel.
  if (IS_PRODUCTION_RUNTIME) {
    return null;
  }

  const globalCache = globalThis as { __NETBYBIT_VAPID_KEYS__?: { publicKey: string; privateKey: string } };
  if (globalCache.__NETBYBIT_VAPID_KEYS__) {
    return {
      publicKey: globalCache.__NETBYBIT_VAPID_KEYS__.publicKey,
      privateKey: globalCache.__NETBYBIT_VAPID_KEYS__.privateKey,
      configuredFromEnv: false,
      subject,
    };
  }

  return null;
}

async function getVapidStateAsync(): Promise<VapidState | null> {
  const existing = getVapidStateSync();
  if (existing) return existing;

  if (IS_PRODUCTION_RUNTIME) {
    console.warn('[PUSH] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY missing in production — push notifications disabled until configured.');
    return null;
  }

  const webPush = await getWebPush();
  const globalCache = globalThis as { __NETBYBIT_VAPID_KEYS__?: { publicKey: string; privateKey: string } };
  if (!globalCache.__NETBYBIT_VAPID_KEYS__) {
    globalCache.__NETBYBIT_VAPID_KEYS__ = webPush.generateVAPIDKeys();
    console.warn('[PUSH] VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY not set — using ephemeral in-memory keys for preview.');
  }

  return getVapidStateSync();
}

let configuredVapidSignature = '';

async function ensureWebPushConfigured(): Promise<{
  webPush: any;
  state: VapidState;
} | null> {
  const state = await getVapidStateAsync();
  if (!state) return null;
  const webPush = await getWebPush();
  const sig = `${state.subject}:${state.publicKey}:${state.privateKey.length}`;
  if (configuredVapidSignature !== sig) {
    webPush.setVapidDetails(state.subject, state.publicKey, state.privateKey);
    configuredVapidSignature = sig;
  }
  return { webPush, state };
}

export async function getPublicVapidInfo(): Promise<{
  publicKey: string;
  configured: boolean;
  isEphemeral: boolean;
  reason?: string;
}> {
  const envPublic = cleanEnvValue(process.env.VAPID_PUBLIC_KEY);
  const envPrivate = cleanEnvValue(process.env.VAPID_PRIVATE_KEY);
  if (IS_PRODUCTION_RUNTIME && (!envPublic || !envPrivate)) {
    return {
      publicKey: '',
      configured: false,
      isEphemeral: false,
      reason: !envPublic && !envPrivate
        ? 'missing_vapid_env'
        : !envPublic
        ? 'missing_vapid_public_key'
        : 'missing_vapid_private_key',
    };
  }

  try {
    const ready = await ensureWebPushConfigured();
    if (!ready) {
      return { publicKey: '', configured: false, isEphemeral: false, reason: 'missing_vapid_env' };
    }
    return {
      publicKey: ready.state.publicKey,
      configured: true,
      isEphemeral: !ready.state.configuredFromEnv,
      reason: 'ok',
    };
  } catch (err: any) {
    const msg = String(err?.message || err || '');
    console.warn('[PUSH] VAPID initialization error:', msg);
    const isModuleError = /cannot find package|cannot find module|err_module_not_found/i.test(msg);
    return {
      publicKey: '',
      configured: false,
      isEphemeral: false,
      reason: isModuleError ? 'module_load_error' : 'invalid_vapid_config',
    };
  }
}

export function makeSubscriptionDocId(endpoint: string): string {
  return 'push_' + crypto.createHash('sha256').update(endpoint).digest('hex').slice(0, 40);
}

export function isValidPushEndpoint(endpoint: string): boolean {
  if (typeof endpoint !== 'string' || endpoint.length < 16 || endpoint.length > 2048) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '0.0.0.0' ||
    hostname.startsWith('10.') ||
    hostname.startsWith('192.168.') ||
    hostname.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(hostname) ||
    hostname.endsWith('.local')
  ) {
    return false;
  }
  return ALLOWED_PUSH_HOST_SUFFIXES.some(
    (suffix) => hostname === suffix || hostname.endsWith(`.${suffix}`)
  );
}

export function validateSubscriptionInput(input: any): PushSubscriptionInput | null {
  if (!input || typeof input !== 'object') return null;
  const endpoint = typeof input.endpoint === 'string' ? input.endpoint.trim() : '';
  const p256dh = typeof input.keys?.p256dh === 'string' ? input.keys.p256dh.trim() : '';
  const auth = typeof input.keys?.auth === 'string' ? input.keys.auth.trim() : '';

  if (!isValidPushEndpoint(endpoint)) return null;
  if (p256dh.length < 20 || p256dh.length > 256) return null;
  if (auth.length < 10 || auth.length > 128) return null;

  return { endpoint, keys: { p256dh, auth } };
}

function isDuplicateAndMark(dedupKey?: string): boolean {
  if (!dedupKey) return false;
  const now = Date.now();
  // Prune expired entries occasionally
  if (recentDedupKeys.size > 500) {
    for (const [k, ts] of recentDedupKeys.entries()) {
      if (now - ts > DEDUP_TTL_MS) recentDedupKeys.delete(k);
    }
  }
  const prev = recentDedupKeys.get(dedupKey);
  if (prev && now - prev < DEDUP_TTL_MS) {
    return true;
  }
  recentDedupKeys.set(dedupKey, now);
  return false;
}

function isRateLimitedAndMark(rateKey?: string): boolean {
  if (!rateKey) return false;
  const now = Date.now();
  const list = (rateHistory.get(rateKey) || []).filter((ts) => now - ts < RATE_WINDOW_MS);
  if (list.length >= MAX_PUSH_PER_WINDOW) {
    rateHistory.set(rateKey, list);
    return true;
  }
  list.push(now);
  rateHistory.set(rateKey, list);
  return false;
}

export function checkTestPushCooldown(userId: string): number {
  const now = Date.now();
  const prev = lastTestPushByUser.get(userId) || 0;
  const remaining = TEST_COOLDOWN_MS - (now - prev);
  if (remaining > 0) {
    return Math.ceil(remaining / 1000);
  }
  lastTestPushByUser.set(userId, now);
  return 0;
}

export async function savePushSubscription(
  dbInstance: Firestore | null,
  params: {
    userId: string;
    userEmail: string;
    role: 'admin' | 'user';
    subscription: PushSubscriptionInput;
    userAgent?: string;
  }
): Promise<PushSubscriptionRecord> {
  const now = new Date().toISOString();
  const docId = makeSubscriptionDocId(params.subscription.endpoint);
  const record: PushSubscriptionRecord = {
    id: docId,
    userId: String(params.userId),
    userEmail: String(params.userEmail || '').toLowerCase().trim(),
    role: params.role === 'admin' ? 'admin' : 'user',
    endpoint: params.subscription.endpoint,
    keys: {
      p256dh: params.subscription.keys.p256dh,
      auth: params.subscription.keys.auth,
    },
    userAgent: typeof params.userAgent === 'string' ? params.userAgent.slice(0, 200) : '',
    createdAt: now,
    updatedAt: now,
  };

  if (dbInstance) {
    const ref = doc(dbInstance, PUSH_COLLECTION, docId);
    const existing = await getDoc(ref).catch(() => null);
    if (existing?.exists()) {
      const prev = existing.data() as Partial<PushSubscriptionRecord>;
      if (prev?.createdAt) record.createdAt = prev.createdAt;
    }
    await setDoc(ref, record, { merge: true });
  }

  return record;
}

export async function removePushSubscription(
  dbInstance: Firestore | null,
  endpoint: string,
  requester: { id: string; role: string }
): Promise<boolean> {
  if (!dbInstance || !endpoint) return false;
  const docId = makeSubscriptionDocId(endpoint);
  const ref = doc(dbInstance, PUSH_COLLECTION, docId);
  const snap = await getDoc(ref).catch(() => null);
  if (!snap || !snap.exists()) return false;
  const data = snap.data() as Partial<PushSubscriptionRecord>;
  if (data.userId !== requester.id && requester.role !== 'admin') {
    return false;
  }
  await deleteDoc(ref);
  return true;
}

export async function getUserPushDeviceCount(
  dbInstance: Firestore | null,
  userId: string
): Promise<number> {
  if (!dbInstance || !userId) return 0;
  try {
    const q = query(collection(dbInstance, PUSH_COLLECTION), where('userId', '==', String(userId)));
    const snap = await getDocs(q);
    return snap.size;
  } catch (err) {
    console.warn('[PUSH] Failed to query user device count:', (err as Error)?.message || err);
    return 0;
  }
}

async function deliverToRecords(
  dbInstance: Firestore,
  records: PushSubscriptionRecord[],
  payload: PushPayload
): Promise<{ sent: number; failed: number; pruned: number; lastError?: string }> {
  let sent = 0;
  let failed = 0;
  let pruned = 0;
  let lastError: string | undefined;

  if (records.length === 0) {
    return { sent, failed, pruned };
  }

  const ready = await ensureWebPushConfigured();
  if (!ready) {
    return { sent, failed, pruned, lastError: 'Push VAPID keys are not configured on the server.' };
  }
  const { webPush } = ready;
  const bodyString = JSON.stringify({
    title: String(payload.title || 'NETBYBIT Support').slice(0, 120),
    body: String(payload.body || '').slice(0, 220),
    url: payload.url || '/?page=support',
    tag: payload.tag || (payload.ticketId ? `support-${payload.ticketId}` : 'support-alert'),
    ticketId: payload.ticketId || '',
    icon: payload.icon || '/pwa-192x192.png?v=2',
    badge: payload.badge || '/favicon-32x32.png?v=2',
  });

  await Promise.allSettled(
    records.map(async (rec) => {
      try {
        await webPush.sendNotification(
          {
            endpoint: rec.endpoint,
            keys: rec.keys,
          },
          bodyString,
          {
            TTL: 60 * 60 * 24,
            urgency: 'high',
          }
        );
        sent += 1;
      } catch (err: any) {
        failed += 1;
        const statusCode = err?.statusCode || err?.status;
        if (statusCode === 404 || statusCode === 410) {
          // Subscription expired or revoked on device — clean up silently
          await deleteDoc(doc(dbInstance, PUSH_COLLECTION, rec.id)).catch(() => {});
          pruned += 1;
          lastError = `Push subscription expired (${statusCode}). Please tap Enable again on this device.`;
        } else {
          const shortBody = typeof err?.body === 'string' ? err.body.slice(0, 120) : '';
          lastError = `Push service rejected delivery (${statusCode || 'error'})${shortBody ? ': ' + shortBody : ''}`;
          console.warn('[PUSH] Delivery skipped/failed:', {
            subId: rec.id,
            statusCode: statusCode || 'unknown',
            message: err?.message || String(err),
          });
        }
      }
    })
  );

  return { sent, failed, pruned, ...(lastError && sent === 0 ? { lastError } : {}) };
}

export async function sendPushToAdmins(
  dbInstance: Firestore | null,
  payload: PushPayload,
  options?: { dedupKey?: string; rateKey?: string }
): Promise<{ sent: number; failed: number; pruned: number; skipped?: string; lastError?: string }> {
  if (!dbInstance) return { sent: 0, failed: 0, pruned: 0, skipped: 'no_db' };
  if (isDuplicateAndMark(options?.dedupKey)) return { sent: 0, failed: 0, pruned: 0, skipped: 'duplicate' };
  if (isRateLimitedAndMark(options?.rateKey || 'admins')) return { sent: 0, failed: 0, pruned: 0, skipped: 'rate_limited' };

  try {
    const q = query(collection(dbInstance, PUSH_COLLECTION), where('role', '==', 'admin'));
    const snap = await getDocs(q);
    const records: PushSubscriptionRecord[] = [];
    snap.forEach((d) => {
      const data = d.data() as PushSubscriptionRecord;
      if (data?.endpoint && data?.keys?.p256dh && data?.keys?.auth) {
        records.push({ ...data, id: d.id });
      }
    });
    return await deliverToRecords(dbInstance, records, payload);
  } catch (err: any) {
    console.warn('[PUSH] sendPushToAdmins error:', err?.message || err);
    return { sent: 0, failed: 0, pruned: 0, skipped: 'error', lastError: 'Could not load push subscriptions.' };
  }
}

export async function sendPushToUser(
  dbInstance: Firestore | null,
  userId: string,
  payload: PushPayload,
  options?: { dedupKey?: string; rateKey?: string }
): Promise<{ sent: number; failed: number; pruned: number; skipped?: string; lastError?: string }> {
  if (!dbInstance || !userId || String(userId).startsWith('guest_')) {
    return { sent: 0, failed: 0, pruned: 0, skipped: 'invalid_target' };
  }
  if (isDuplicateAndMark(options?.dedupKey)) return { sent: 0, failed: 0, pruned: 0, skipped: 'duplicate' };
  if (isRateLimitedAndMark(options?.rateKey || `user:${userId}`)) return { sent: 0, failed: 0, pruned: 0, skipped: 'rate_limited' };

  try {
    const q = query(collection(dbInstance, PUSH_COLLECTION), where('userId', '==', String(userId)));
    const snap = await getDocs(q);
    const records: PushSubscriptionRecord[] = [];
    snap.forEach((d) => {
      const data = d.data() as PushSubscriptionRecord;
      if (data?.endpoint && data?.keys?.p256dh && data?.keys?.auth) {
        records.push({ ...data, id: d.id });
      }
    });
    return await deliverToRecords(dbInstance, records, payload);
  } catch (err: any) {
    console.warn('[PUSH] sendPushToUser error:', err?.message || err);
    return { sent: 0, failed: 0, pruned: 0, skipped: 'error', lastError: 'Could not load push subscriptions.' };
  }
}

export function scheduleBackgroundPush(task: () => Promise<any>): void {
  // Always run after the calling route finishes saving & dispatching email,
  // and swallow every error silently so push issues never cause HTTP 500s.
  setTimeout(() => {
    Promise.resolve()
      .then(task)
      .catch((err) => {
        console.warn('[PUSH] Background push error:', err?.message || err);
      });
  }, 0);
}
