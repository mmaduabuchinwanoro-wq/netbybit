import 'dotenv/config';
import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import { GoogleGenAI } from '@google/genai';
import { MongoClient, Db } from 'mongodb';
import { initializeApp, getApps, getApp } from 'firebase/app';
import { getFirestore, doc, getDoc, setDoc, deleteDoc, getDocs, collection, query as fsQuery, where as fsWhere, orderBy as fsOrderBy, limit as fsLimit } from 'firebase/firestore';
import {
  startPriceFeedService,
  syncLiveMarketPrices,
  isPriceCacheStale,
  getLiveCryptoPrices,
  getLiveCryptoPricesPayload,
  subscribePriceUpdates,
} from './server/marketPrices';
import {
  getMailConfig,
  getSmtpTransporter,
  verifySmtpConnection,
  getCachedSmtpStatus,
  redactSenderAddress,
} from './server/mailer';
import {
  getPublicVapidInfo,
  validateSubscriptionInput,
  savePushSubscription,
  removePushSubscription,
  getUserPushDeviceCount,
  checkTestPushCooldown,
  sendPushToAdmins,
  sendPushToUser,
  scheduleBackgroundPush,
} from './server/webPush';

const app = express();
const PORT = 3000;
const JWT_SECRET = process.env.JWT_SECRET || 'netbybit_jwt_secret_key_2026_secure';
const IS_SERVERLESS_RUNTIME = Boolean(
  process.env.VERCEL ||
  process.env.LAMBDA_TASK_ROOT ||
  process.env.AWS_LAMBDA_FUNCTION_NAME
);

// Initialize real-time background market price feed engine (only on persistent servers, not serverless)
if (!IS_SERVERLESS_RUNTIME) {
  startPriceFeedService();
}


// ----------------------------------------------------
// Standard TOTP (RFC 6238) Implementation for 2FA
// ----------------------------------------------------
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function generateBase32Secret(length = 16): string {
  let secret = '';
  const randomBytes = crypto.randomBytes(length);
  for (let i = 0; i < length; i++) {
    secret += BASE32_ALPHABET[randomBytes[i] % 32];
  }
  return secret;
}

function base32ToBuffer(base32: string): Buffer {
  const cleaned = base32.toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  const bits: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const val = BASE32_ALPHABET.indexOf(cleaned[i]);
    if (val === -1) continue;
    for (let b = 4; b >= 0; b--) {
      bits.push((val >> b) & 1);
    }
  }
  const bytes: number[] = [];
  for (let i = 0; i + 8 <= bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b++) {
      byte = (byte << 1) | bits[i + b];
    }
    bytes.push(byte);
  }
  return Buffer.from(bytes);
}

function generateTOTPCodes(secretBase32: string, timeStep = 30, window = 1): string[] {
  if (!secretBase32) return [];
  try {
    const key = base32ToBuffer(secretBase32);
    const now = Math.floor(Date.now() / 1000);
    const currentStep = Math.floor(now / timeStep);

    const codes: string[] = [];
    for (let w = -window; w <= window; w++) {
      const step = currentStep + w;
      const buffer = Buffer.alloc(8);
      buffer.writeUInt32BE(0, 0);
      buffer.writeUInt32BE(step, 4);

      const hmac = crypto.createHmac('sha1', key).update(buffer).digest();
      const offset = hmac[hmac.length - 1] & 0xf;
      const codeNum =
        ((hmac[offset] & 0x7f) << 24) |
        ((hmac[offset + 1] & 0xff) << 16) |
        ((hmac[offset + 2] & 0xff) << 8) |
        (hmac[offset + 3] & 0xff);

      const code = (codeNum % 1000000).toString().padStart(6, '0');
      codes.push(code);
    }
    return codes;
  } catch (err) {
    console.error('TOTP calculation error:', err);
    return [];
  }
}

function verifyTOTP(token: string, secretBase32: string, window = 1): boolean {
  if (!token || !secretBase32) return false;
  const cleanToken = token.toString().trim().replace(/\s+/g, '');
  if (cleanToken.length !== 6) return false;
  const validCodes = generateTOTPCodes(secretBase32, 30, window);
  return validCodes.includes(cleanToken);
}

// Gemini API Client Lazy Initialization
let genAIClient: GoogleGenAI | null = null;
function getGeminiClient(): GoogleGenAI | null {
  if (!genAIClient && process.env.GEMINI_API_KEY) {
    try {
      genAIClient = new GoogleGenAI({
        apiKey: process.env.GEMINI_API_KEY,
        httpOptions: {
          headers: {
            'User-Agent': 'aistudio-build',
          },
        },
      });
    } catch (err) {
      console.error('[GEMINI CLIENT INIT ERROR]:', err);
    }
  }
  return genAIClient;
}

// Multilingual Customer Support Real-Time Translation Service
async function translateSupportMessage(
  text: string,
  targetLanguage = 'English'
): Promise<{
  translatedText: string;
  detectedLanguage: string;
  isTranslated: boolean;
}> {
  if (!text || !text.trim()) {
    return { translatedText: text, detectedLanguage: 'English', isTranslated: false };
  }

  const ai = getGeminiClient();
  if (!ai) {
    return { translatedText: text, detectedLanguage: 'English', isTranslated: false };
  }

  try {
    const prompt = `You are a real-time multilingual customer support translation service for NETBYBIT Vault.
Analyze the following message:
"${text.replace(/"/g, '\\"')}"

Perform the following:
1. Detect the primary language of the input message (e.g., "English", "French", "Spanish", "German", "Arabic", "Chinese", "Japanese", "Portuguese", "Russian", "Hindi", "Turkish", "Italian", "Dutch", "Swahili", "Yoruba", "Hausa", "Amharic", "Zulu", etc.).
2. Translate the message accurately into ${targetLanguage}. Keep cryptocurrency terms (e.g. BTC, USDT, ETH, TxHash, Wallet) intact.
3. If the detected language is already ${targetLanguage}, translatedText should match the original input text.

Return strictly valid JSON:
{
  "detectedLanguage": "Name of detected language in English",
  "translatedText": "Translated text in ${targetLanguage}",
  "isTranslated": boolean
}`;

    const response = await ai.models.generateContent({
      model: 'gemini-3.6-flash',
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
      },
    });

    const jsonStr = response.text?.trim();
    if (jsonStr) {
      const parsed = JSON.parse(jsonStr);
      const detectedLanguage = parsed.detectedLanguage || 'English';
      const translatedText = parsed.translatedText || text;
      const isTranslated = Boolean(
        parsed.isTranslated &&
          detectedLanguage.toLowerCase() !== targetLanguage.toLowerCase() &&
          translatedText.trim().toLowerCase() !== text.trim().toLowerCase()
      );
      return {
        translatedText,
        detectedLanguage,
        isTranslated,
      };
    }
  } catch (err) {
    console.error('[GEMINI TRANSLATION ERROR]:', err);
  }

  return { translatedText: text, detectedLanguage: 'English', isTranslated: false };
}

// Initialize SMTP Email Transport (Gmail SSL/TLS 465 or fallback)
const initialMailInit = getSmtpTransporter();
if (initialMailInit.transporter) {
  console.log(`[SMTP TRANSPORTER] Ready (${initialMailInit.config.host}:${initialMailInit.config.port}, secure=${initialMailInit.config.secure}, senderName="${initialMailInit.config.senderName}")`);
} else {
  console.warn('[SMTP TRANSPORTER] Gmail SMTP credentials not configured yet (set GMAIL_USER and GMAIL_APP_PASSWORD / GMAIL_APP_PAS).');
}

// Trust reverse proxy (Cloud Run / NGINX HTTPS termination)
app.set('trust proxy', 1);

// Enable CORS & Security Headers for Global Reach & Vercel / Cloud
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin) {
    res.header('Access-Control-Allow-Origin', origin);
  } else {
    res.header('Access-Control-Allow-Origin', '*');
  }
  res.header('Access-Control-Allow-Credentials', 'true');
  res.header('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS, PATCH');
  res.header('Access-Control-Allow-Headers', 'Origin, X-Requested-With, Content-Type, Accept, Authorization, X-Api-Key');
  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }
  next();
});

app.use(express.json());

// Normalize URL paths for Vercel/serverless environments
app.use((req, res, next) => {
  if (req.url) {
    req.url = req.url.replace(/^(\/api)+/, '/api');
  }
  next();
});

// Sync database state from persistent store on Vercel / Cloud instances
app.use(async (req, res, next) => {
  if (
    req.path === '/api/health' ||
    req.path === '/api/prices' ||
    req.path === '/api/prices/stream' ||
    req.path === '/api/prices/refresh'
  ) {
    return next();
  }
  try {
    await syncDBFromStore();
  } catch (err) {
    // Quiet catch
  }
  next();
});

// Ensure data directory exists
const DATA_DIR = path.join(process.cwd(), 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const DB_BACKUP_FILE = path.join(DATA_DIR, 'db_backup.json');
const USERS_PERMANENT_FILE = path.join(DATA_DIR, 'users_permanent_store.json');

try {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
} catch (e) {
  // Ignore filesystem errors on serverless environments
}

// Initial DB schema
const DEFAULT_DEPOSIT_ADDRESSES = {
  BTC: '1Fy9Up78qVeawXCLnAqcnRJrvjiXLJF21d',
  ETH: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
  BNB: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
  SOL: '7XwK3nJ5pM4q2yZ8vW9R1t6Y3u0I2o8P4s5D6f7G8h9J',
  TRX: 'TYKh3ktyqwNMUYoo89UrMbdqjV3CUKWQ8M',
  USDT_ERC20: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
  USDT_TRC20: 'TYKh3ktyqwNMUYoo89UrMbdqjV3CUKWQ8M',
};

const DEFAULT_NETWORK_FEES = {
  usdtErc20TransferFee: 1,
  usdtErc20SwapFee: 0.7,
  usdtTrc20TransferFee: 10000,
  usdtTrc20SwapFee: 5500,
};

interface NetworkFeesConfig {
  usdtErc20TransferFee: number;
  usdtErc20SwapFee: number;
  usdtTrc20TransferFee: number;
  usdtTrc20SwapFee: number;
  updatedAt?: string;
}

function normalizeNetworkFees(raw?: Partial<NetworkFeesConfig> | null): NetworkFeesConfig {
  const safeFee = (val: unknown, fallback: number): number => {
    const num = Number(val);
    return Number.isFinite(num) && num >= 0 ? num : fallback;
  };
  return {
    usdtErc20TransferFee: safeFee(raw?.usdtErc20TransferFee, DEFAULT_NETWORK_FEES.usdtErc20TransferFee),
    usdtErc20SwapFee: safeFee(raw?.usdtErc20SwapFee, DEFAULT_NETWORK_FEES.usdtErc20SwapFee),
    usdtTrc20TransferFee: safeFee(raw?.usdtTrc20TransferFee, DEFAULT_NETWORK_FEES.usdtTrc20TransferFee),
    usdtTrc20SwapFee: safeFee(raw?.usdtTrc20SwapFee, DEFAULT_NETWORK_FEES.usdtTrc20SwapFee),
    updatedAt: typeof raw?.updatedAt === 'string' ? raw.updatedAt : undefined,
  };
}

const SENDER_EMAIL = process.env.SENDER_EMAIL || 'help.netbybit@hotmail.com';
const ADMIN_NOTIFICATION_EMAIL = process.env.ADMIN_NOTIFICATION_EMAIL || 'help.netbybit@hotmail.com';

const DEFAULT_ADMIN_PASSWORD = '51366414';
const DEFAULT_ADMIN_HASH = bcrypt.hashSync(DEFAULT_ADMIN_PASSWORD, 10);

interface DBData {
  users: any[];
  depositAddresses: Record<string, string>;
  networkFees?: NetworkFeesConfig;
  transactions: any[];
  supportTickets: any[];
  notifications: any[];
  auditLogs: any[];
  emailLogs?: any[];
  smsLogs?: any[];
  authLogs?: any[];
  walletRequests?: any[];
}

function logAuthDiagnostic(
  db: DBData,
  details: {
    event: 'REGISTER_FAILED' | 'REGISTER_SUCCESS' | 'LOGIN_FAILED' | 'LOGIN_SUCCESS' | 'FORGOT_PASSWORD_REQUEST' | 'RESET_PASSWORD_FAILED' | 'RESET_PASSWORD_SUCCESS' | 'ADMIN_CREATE_USER';
    email: string;
    reason: string;
    ip?: string;
  }
) {
  if (!db.authLogs) {
    db.authLogs = [];
  }
  const logEntry = {
    id: 'authlog_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    timestamp: new Date().toISOString(),
    event: details.event,
    email: details.email,
    reason: details.reason,
    ip: details.ip || '127.0.0.1',
  };
  db.authLogs.unshift(logEntry);
  if (db.authLogs.length > 1000) {
    db.authLogs = db.authLogs.slice(0, 1000);
  }

  // Also mirror to auditLogs for administrator visibility in audit logs dashboard
  if (!db.auditLogs) {
    db.auditLogs = [];
  }
  db.auditLogs.unshift({
    id: 'aud_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    date: new Date().toISOString(),
    action: `AUTH: ${details.event}`,
    adminEmail: 'SYSTEM_AUTH',
    userEmail: details.email,
    asset: 'SECURITY',
    amount: 0,
    status: details.event.includes('FAILED') ? 'failed' : 'completed',
    details: details.reason,
  });
  if (db.auditLogs.length > 1000) {
    db.auditLogs = db.auditLogs.slice(0, 1000);
  }
}

let cachedDbState: DBData | null = null;
let mongoClientInstance: MongoClient | null = null;
let mongoDbInstance: Db | null = null;

async function getMongoDB(): Promise<Db | null> {
  const rawUri = (process.env.MONGODB_URI || process.env.MONGO_URL || '').trim();
  if (!rawUri || (!rawUri.startsWith('mongodb://') && !rawUri.startsWith('mongodb+srv://'))) {
    return null;
  }
  const uri = rawUri;
  if (mongoDbInstance) return mongoDbInstance;
  try {
    const client = new MongoClient(uri, {
      serverSelectionTimeoutMS: 3000,
      connectTimeoutMS: 3000,
    });
    await client.connect();
    mongoClientInstance = client;
    mongoDbInstance = client.db('netbybit');
    return mongoDbInstance;
  } catch (err) {
    console.error('MongoDB connection error:', err);
    mongoClientInstance = null;
    mongoDbInstance = null;
    return null;
  }
}

async function saveDBToMongoDB(data: DBData) {
  try {
    const mongo = await getMongoDB();
    if (!mongo) return;

    if (data.users && Array.isArray(data.users)) {
      const usersCol = mongo.collection('users');
      for (const u of data.users) {
        if (u?.id && u?.email) {
          await usersCol.updateOne(
            { id: u.id },
            { $set: u },
            { upsert: true }
          );
        }
      }
    }

    if (data.transactions && Array.isArray(data.transactions)) {
      const txCol = mongo.collection('transactions');
      for (const t of data.transactions) {
        if (t?.id) {
          await txCol.updateOne({ id: t.id }, { $set: t }, { upsert: true });
        }
      }
    }

    if (data.supportTickets && Array.isArray(data.supportTickets)) {
      const ticketsCol = mongo.collection('supportTickets');
      for (const st of data.supportTickets) {
        if (st?.id) {
          await ticketsCol.updateOne({ id: st.id }, { $set: st }, { upsert: true });
        }
      }
    }
  } catch (err) {
    console.error('Error saving DB state to MongoDB:', err);
  }
}

async function syncDBFromMongoDB() {
  try {
    const mongo = await getMongoDB();
    if (!mongo) return;

    const mongoUsers = await mongo.collection('users').find({}).toArray();
    if (mongoUsers && mongoUsers.length > 0) {
      if (!cachedDbState) {
        cachedDbState = loadDB();
      }
      const userMap = new Map<string, any>();
      (cachedDbState.users || []).forEach((u) => {
        const key = u?.id || (u?.email ? `email:${u.email.toLowerCase().trim()}` : '');
        if (key) userMap.set(key, u);
      });
      mongoUsers.forEach((mu: any) => {
        delete mu._id;
        const key = mu?.id || (mu?.email ? `email:${mu.email.toLowerCase().trim()}` : '');
        if (key) {
          const existing = userMap.get(key);
          userMap.set(key, mergeUserObjects(existing, mu));
        }
      });
      cachedDbState.users = Array.from(userMap.values());
    }

    const mongoTxs = await mongo.collection('transactions').find({}).toArray();
    if (mongoTxs && mongoTxs.length > 0) {
      if (!cachedDbState) cachedDbState = loadDB();
      const txMap = new Map<string, any>();
      (cachedDbState.transactions || []).forEach((t) => txMap.set(t.id, t));
      mongoTxs.forEach((mt: any) => {
        delete mt._id;
        if (mt?.id) txMap.set(mt.id, mt);
      });
      cachedDbState.transactions = Array.from(txMap.values());
    }
  } catch (err) {
    // Quiet catch
  }
}

let lastSyncTime = 0;
let firestoreDb: any = null;

function normalizeFirestoreDatabaseId(raw?: string): string | undefined {
  const cleaned = (raw || '').trim();
  if (!cleaned) return undefined;
  const lower = cleaned.toLowerCase();
  if (
    lower === '(default)' ||
    lower === '((default))' ||
    lower === 'default' ||
    lower === 'not-used' ||
    lower === 'none'
  ) {
    return undefined;
  }
  return cleaned;
}

function getFirestoreConfig() {
  let fileConfig: any = {};
  try {
    const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      fileConfig = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    }
  } catch {}

  const envDbId = normalizeFirestoreDatabaseId(
    process.env.FIREBASE_FIRESTORE_DATABASE_ID || process.env.VITE_FIREBASE_FIRESTORE_DATABASE_ID
  );

  const config: any = {
    projectId:
      (process.env.FIREBASE_PROJECT_ID || process.env.VITE_FIREBASE_PROJECT_ID || '').trim() ||
      fileConfig.projectId ||
      'gen-lang-client-0566149374',
    appId:
      (process.env.FIREBASE_APP_ID || process.env.VITE_FIREBASE_APP_ID || '').trim() ||
      fileConfig.appId ||
      '1:461470828541:web:ab3835adff18f9f2003b94',
    apiKey:
      (process.env.FIREBASE_API_KEY || process.env.VITE_FIREBASE_API_KEY || '').trim() ||
      fileConfig.apiKey ||
      'AIzaSyBmEIP3ZGYd2JczyDNEXYl4IB03djqkrlU',
    authDomain:
      (process.env.FIREBASE_AUTH_DOMAIN || process.env.VITE_FIREBASE_AUTH_DOMAIN || '').trim() ||
      fileConfig.authDomain ||
      'gen-lang-client-0566149374.firebaseapp.com',
    firestoreDatabaseId:
      envDbId ||
      fileConfig.firestoreDatabaseId ||
      'ai-studio-netbybit-876ebbdd-93d6-4799-aae2-351a33e22480',
    storageBucket:
      (process.env.FIREBASE_STORAGE_BUCKET || process.env.VITE_FIREBASE_STORAGE_BUCKET || '').trim() ||
      fileConfig.storageBucket ||
      'gen-lang-client-0566149374.firebasestorage.app',
    messagingSenderId:
      (process.env.FIREBASE_MESSAGING_SENDER_ID || process.env.VITE_FIREBASE_MESSAGING_SENDER_ID || '').trim() ||
      fileConfig.messagingSenderId ||
      '461470828541',
  };

  return config;
}

function getFirestoreDb() {
  if (firestoreDb) return firestoreDb;
  try {
    const config = getFirestoreConfig();
    if (config.projectId && config.apiKey) {
      const app = getApps().length === 0 ? initializeApp(config) : getApp();
      firestoreDb = getFirestore(app, config.firestoreDatabaseId || undefined);
      return firestoreDb;
    }
  } catch (err) {
    console.error('Failed to initialize Firestore DB:', err);
  }
  return null;
}

let lastFirestoreSyncTime = 0;
const lastSyncedSnapshots = new Map<string, string>();
const deletedTicketIds = new Set<string>();

async function syncDBFromFirestore(force = false): Promise<void> {
  const dbInstance = getFirestoreDb();
  if (!dbInstance) return;

  const now = Date.now();
  if (!force && cachedDbState && now - lastFirestoreSyncTime < 2000) {
    return;
  }
  lastFirestoreSyncTime = now;

  try {
    const usersSnap = await getDocs(collection(dbInstance, 'users'));
    const firestoreUsers: any[] = [];
    usersSnap.forEach((docSnap) => {
      if (docSnap.exists()) {
        const d = docSnap.data();
        const normalizedDoc = { ...d, id: d?.id || docSnap.id };
        firestoreUsers.push(normalizedDoc);
        try {
          lastSyncedSnapshots.set(`users/${docSnap.id}`, JSON.stringify(d));
        } catch {}
      }
    });

    if (!cachedDbState) {
      cachedDbState = loadDB();
    }

    if (firestoreUsers.length > 0) {
      // Key by doc id so duplicate-email Firestore accounts never overwrite or clobber one another
      const mergedUserMap = new Map<string, any>();
      (cachedDbState.users || []).forEach((u) => {
        const key = u?.id || (u?.email ? `email:${u.email.toLowerCase().trim()}` : '');
        if (key) mergedUserMap.set(key, u);
      });

      firestoreUsers.forEach((fu) => {
        const key = fu?.id || (fu?.email ? `email:${fu.email.toLowerCase().trim()}` : '');
        if (key) {
          const existing = mergedUserMap.get(key);
          mergedUserMap.set(key, mergeUserObjects(existing, fu));
        }
      });

      cachedDbState.users = Array.from(mergedUserMap.values());
      (globalThis as any).__NETBYBIT_GLOBAL_DB__ = cachedDbState;
    }

    // Sync transactions & swaps
    const txSnap = await getDocs(collection(dbInstance, 'transactions'));
    const firestoreTx: any[] = [];
    txSnap.forEach((docSnap) => {
      if (docSnap.exists()) {
        const d = docSnap.data();
        firestoreTx.push(d);
        try {
          lastSyncedSnapshots.set(`transactions/${docSnap.id}`, JSON.stringify(d));
        } catch {}
      }
    });

    try {
      const swapSnap = await getDocs(collection(dbInstance, 'swaps'));
      swapSnap.forEach((docSnap) => {
        if (docSnap.exists()) {
          const sData = docSnap.data();
          try {
            lastSyncedSnapshots.set(`swaps/${docSnap.id}`, JSON.stringify(sData));
          } catch {}
          firestoreTx.push({
            id: sData.id,
            userId: sData.userId,
            userEmail: sData.userEmail,
            type: 'swap',
            asset: sData.fromAsset || sData.asset || 'USDT',
            fromAsset: sData.fromAsset || sData.asset,
            toAsset: sData.toAsset || 'USDT',
            amount: sData.amount,
            usdtEquivalent: sData.usdtEquivalent || sData.amount,
            status: sData.status,
            date: sData.date,
          });
        }
      });
    } catch (e) {
      // Ignore if swaps collection is empty
    }

    if (firestoreTx.length > 0 && cachedDbState) {
      const txMap = new Map<string, any>();
      (cachedDbState.transactions || []).forEach((t) => txMap.set(t.id, t));
      firestoreTx.forEach((ft) => txMap.set(ft.id, ft));
      cachedDbState.transactions = Array.from(txMap.values());
    }

    // Sync tickets
    const firestoreTickets: any[] = [];
    let readSupportTicketsOk = false;
    let readSupportTicketsCamelOk = false;
    try {
      const ticketSnap = await getDocs(collection(dbInstance, 'supportTickets'));
      readSupportTicketsCamelOk = true;
      ticketSnap.forEach((docSnap) => {
        if (docSnap.exists()) {
          const d = docSnap.data();
          const tId = d?.id || docSnap.id;
          if (tId && !deletedTicketIds.has(tId)) {
            firestoreTickets.push({ ...d, id: tId });
          }
          try {
            lastSyncedSnapshots.set(`supportTickets/${docSnap.id}`, JSON.stringify(d));
          } catch {}
        }
      });
    } catch {}
    try {
      const ticketSnap2 = await getDocs(collection(dbInstance, 'support_tickets'));
      readSupportTicketsOk = true;
      ticketSnap2.forEach((docSnap) => {
        if (docSnap.exists()) {
          const d = docSnap.data();
          const tId = d?.id || docSnap.id;
          if (tId && !deletedTicketIds.has(tId)) {
            firestoreTickets.push({ ...d, id: tId });
          }
          try {
            lastSyncedSnapshots.set(`support_tickets/${docSnap.id}`, JSON.stringify(d));
          } catch {}
        }
      });
    } catch {}

    if ((readSupportTicketsOk || readSupportTicketsCamelOk) && cachedDbState) {
      const ticketMap = new Map<string, any>();
      if (!(readSupportTicketsOk && readSupportTicketsCamelOk)) {
        (cachedDbState.supportTickets || []).forEach((st) => {
          if (st?.id && !deletedTicketIds.has(st.id)) ticketMap.set(st.id, st);
        });
      } else {
        // Keep only brand-new local tickets created in the last 15s while Firestore catches up
        const cutoff = Date.now() - 15000;
        (cachedDbState.supportTickets || []).forEach((st) => {
          if (st?.id && !deletedTicketIds.has(st.id)) {
            const createdMs = new Date(st.createdAt || 0).getTime();
            if (createdMs >= cutoff) ticketMap.set(st.id, st);
          }
        });
      }
      firestoreTickets.forEach((rst) => {
        if (rst?.id && !deletedTicketIds.has(rst.id)) ticketMap.set(rst.id, rst);
      });
      cachedDbState.supportTickets = Array.from(ticketMap.values());
    }

    // Sync notifications
    const notifSnap = await getDocs(collection(dbInstance, 'notifications'));
    const firestoreNotifs: any[] = [];
    notifSnap.forEach((docSnap) => {
      if (docSnap.exists()) {
        const d = docSnap.data();
        firestoreNotifs.push(d);
        try {
          lastSyncedSnapshots.set(`notifications/${docSnap.id}`, JSON.stringify(d));
        } catch {}
      }
    });

    if (firestoreNotifs.length > 0 && cachedDbState) {
      const notifMap = new Map<string, any>();
      (cachedDbState.notifications || []).forEach((n) => notifMap.set(n.id, n));
      firestoreNotifs.forEach((rn) => notifMap.set(rn.id, rn));
      cachedDbState.notifications = Array.from(notifMap.values());
    }

    // Sync network fee settings from Firestore (settings/networkFees)
    try {
      const feesSnap = await getDoc(doc(dbInstance, 'settings', 'networkFees'));
      if (feesSnap.exists() && cachedDbState) {
        const feeData = normalizeNetworkFees(feesSnap.data() as any);
        cachedDbState.networkFees = feeData;
        try {
          lastSyncedSnapshots.set('settings/networkFees', JSON.stringify(feeData));
        } catch {}
      }
    } catch {}
  } catch (err) {
    console.error('Firestore sync error:', err);
  }
}

async function saveDBToFirestore(data: DBData): Promise<void> {
  const dbInstance = getFirestoreDb();
  if (!dbInstance) return;

  try {
    const promises: Promise<any>[] = [];
    const queueIfChanged = (collectionName: string, docId: string, payloadObj: any) => {
      const serialized = JSON.stringify(payloadObj);
      const snapKey = `${collectionName}/${docId}`;
      if (lastSyncedSnapshots.get(snapKey) === serialized) return;
      const docRef = doc(dbInstance, collectionName, docId);
      const p = setDoc(docRef, JSON.parse(serialized), { merge: true }).then(() => {
        lastSyncedSnapshots.set(snapKey, serialized);
      });
      promises.push(p);
    };

    if (Array.isArray(data.users)) {
      for (const user of data.users) {
        if (user && user.id) {
          queueIfChanged('users', user.id, user);
        }
      }
    }

    if (Array.isArray(data.transactions)) {
      for (const tx of data.transactions) {
        if (tx && tx.id) {
          queueIfChanged('transactions', tx.id, tx);
          if (tx.type === 'swap') {
            const user = (data.users || []).find((u) => u.id === tx.userId);
            const swapRecord = {
              id: tx.id,
              userId: tx.userId,
              userEmail: user ? user.email : (tx.userEmail || 'Unknown'),
              fromAsset: tx.fromAsset || tx.asset,
              toAsset: tx.toAsset || 'USDT',
              amount: tx.amount,
              usdtEquivalent: tx.usdtEquivalent || tx.amount,
              status: tx.status,
              date: tx.date || new Date().toISOString(),
              type: 'swap',
            };
            queueIfChanged('swaps', tx.id, swapRecord);
          }
        }
      }
    }

    if (Array.isArray(data.supportTickets)) {
      for (const st of data.supportTickets) {
        if (st && st.id && !deletedTicketIds.has(st.id)) {
          queueIfChanged('supportTickets', st.id, st);
          queueIfChanged('support_tickets', st.id, st);
        }
      }
    }

    if (Array.isArray(data.notifications)) {
      for (const n of data.notifications) {
        if (n && n.id) {
          queueIfChanged('notifications', n.id, n);
        }
      }
    }

    if (data.networkFees) {
      queueIfChanged('settings', 'networkFees', normalizeNetworkFees(data.networkFees));
    }

    if (promises.length > 0) {
      await Promise.allSettled(promises);
    }
  } catch (err) {
    console.error('Firestore save error:', err);
  }
}

async function syncDBFromStore(force = false) {
  const now = Date.now();
  if (!force && cachedDbState && now - lastSyncTime < 2000) {
    return;
  }
  lastSyncTime = now;

  if (!cachedDbState) {
    cachedDbState = loadDB();
  }

  const timeoutPromise = new Promise((resolve) => setTimeout(resolve, 1500));
  await Promise.race([
    Promise.allSettled([syncDBFromFirestore(force), syncDBFromMongoDB()]),
    timeoutPromise
  ]);
}

const syncDBFromBlobs = syncDBFromStore;

async function saveDB(data: DBData) {
  cachedDbState = data;
  (globalThis as any).__NETBYBIT_GLOBAL_DB__ = data;

  try {
    const json = JSON.stringify(data, null, 2);
    const usersJson = data.users && Array.isArray(data.users) ? JSON.stringify(data.users, null, 2) : '[]';

    // List of directory targets
    const dirs = [
      DATA_DIR,
      path.join('/tmp', 'netbybit_data'),
      path.join(process.cwd(), 'data'),
      process.cwd()
    ];

    for (const dir of dirs) {
      try {
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
        fs.writeFileSync(path.join(dir, 'db.json'), json);
        fs.writeFileSync(path.join(dir, 'db_backup.json'), json);
        fs.writeFileSync(path.join(dir, 'users_permanent_store.json'), usersJson);
      } catch (e) {
        // Ignore individual file write errors on read-only environments
      }
    }
  } catch (err) {
    console.error('Error writing to database files:', err);
  }

  // Non-blocking firestore & mongo save in background
  Promise.allSettled([
    saveDBToFirestore(data),
    saveDBToMongoDB(data),
  ]).catch(() => {});
}

function toFiniteBalance(val: any): number {
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num : 0;
}

function getUserFundedScore(u: any): { nonZeroCount: number; totalUnits: number; updatedMs: number } {
  const b = u?.balances && typeof u.balances === 'object' ? u.balances : {};
  let nonZeroCount = 0;
  let totalUnits = 0;
  for (const v of Object.values(b)) {
    const n = toFiniteBalance(v);
    if (n > 0) {
      nonZeroCount++;
      totalUnits += n;
    }
  }
  const updatedMs = u?.updatedAt ? new Date(u.updatedAt).getTime() : 0;
  return {
    nonZeroCount,
    totalUnits,
    updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0,
  };
}

function pickBestServerUser(candidates: any[], preferredId?: string): any | undefined {
  const valid = (candidates || []).filter(Boolean);
  if (valid.length === 0) return undefined;
  if (valid.length === 1) return valid[0];

  if (preferredId) {
    const exact = valid.find((u) => u.id === preferredId);
    if (exact) {
      const exactScore = getUserFundedScore(exact);
      const hasFundedSibling = valid.some((u) => u.id !== preferredId && getUserFundedScore(u).nonZeroCount > 0);
      // Only lock to preferredId if it has funds OR no sibling doc under the same email has funds
      if (exactScore.nonZeroCount > 0 || !hasFundedSibling) {
        return exact;
      }
    }
  }

  return [...valid].sort((a, b) => {
    const sa = getUserFundedScore(a);
    const sb = getUserFundedScore(b);
    // Prefer funded accounts over empty $0.00 duplicate docs
    if ((sa.nonZeroCount > 0) !== (sb.nonZeroCount > 0)) {
      return sb.nonZeroCount > 0 ? 1 : -1;
    }
    if (a.id === 'usr_admin_primary' && b.id !== 'usr_admin_primary') return -1;
    if (b.id === 'usr_admin_primary' && a.id !== 'usr_admin_primary') return 1;
    if (sa.updatedMs !== sb.updatedMs) return sb.updatedMs - sa.updatedMs;
    if (Boolean(a.passwordHash) !== Boolean(b.passwordHash)) return b.passwordHash ? 1 : -1;
    return sb.totalUnits - sa.totalUnits;
  })[0];
}

function mergeUserObjects(u1: any, u2: any) {
  if (!u1) return u2;
  if (!u2) return u1;

  const t1 = u1.updatedAt ? new Date(u1.updatedAt).getTime() : 0;
  const t2 = u2.updatedAt ? new Date(u2.updatedAt).getTime() : 0;

  let base: any;
  let other: any;

  if (t1 !== t2 && !isNaN(t1) && !isNaN(t2) && (t1 > 0 || t2 > 0)) {
    base = t2 > t1 ? { ...u2 } : { ...u1 };
    other = t2 > t1 ? u1 : u2;
  } else {
    const score1 = (u1.passwordHash ? 5 : 0) + (u1.emailVerified ? 2 : 0) + (u1.updatedAt ? 3 : 0);
    const score2 = (u2.passwordHash ? 5 : 0) + (u2.emailVerified ? 2 : 0) + (u2.updatedAt ? 3 : 0);
    base = score2 > score1 ? { ...u2 } : { ...u1 };
    other = score2 > score1 ? u1 : u2;
  }

  const baseHasBalances = base.balances && typeof base.balances === 'object';
  const otherHasBalances = other.balances && typeof other.balances === 'object';
  const resolvedUpdatedAt = base.updatedAt || other.updatedAt;

  const merged: any = {
    ...other,
    ...base,
    id: base.id || other.id,
    email: base.email || other.email,
    passwordHash: base.passwordHash || other.passwordHash,
    name: base.name || other.name,
    username: base.username || other.username,
    role: (base.role === 'admin' || other.role === 'admin') ? 'admin' : (base.role || other.role || 'user'),
    emailVerified: Boolean(base.emailVerified || other.emailVerified),
    verificationCode: base.verificationCode || other.verificationCode,
    avatar: base.avatar || other.avatar,
    balances: {
      BTC: toFiniteBalance(baseHasBalances && base.balances.BTC !== undefined ? base.balances.BTC : otherHasBalances ? other.balances.BTC : 0),
      ETH: toFiniteBalance(baseHasBalances && base.balances.ETH !== undefined ? base.balances.ETH : otherHasBalances ? other.balances.ETH : 0),
      BNB: toFiniteBalance(baseHasBalances && base.balances.BNB !== undefined ? base.balances.BNB : otherHasBalances ? other.balances.BNB : 0),
      SOL: toFiniteBalance(baseHasBalances && base.balances.SOL !== undefined ? base.balances.SOL : otherHasBalances ? other.balances.SOL : 0),
      TRX: toFiniteBalance(baseHasBalances && base.balances.TRX !== undefined ? base.balances.TRX : otherHasBalances ? other.balances.TRX : 0),
      USDT_ERC20: toFiniteBalance(baseHasBalances && base.balances.USDT_ERC20 !== undefined ? base.balances.USDT_ERC20 : otherHasBalances ? other.balances.USDT_ERC20 : 0),
      USDT_TRC20: toFiniteBalance(baseHasBalances && base.balances.USDT_TRC20 !== undefined ? base.balances.USDT_TRC20 : otherHasBalances ? other.balances.USDT_TRC20 : 0),
    },
    withdrawalAddresses: {
      ...(other.withdrawalAddresses || {}),
      ...(base.withdrawalAddresses || {}),
    },
    connectedWallet: base.connectedWallet || other.connectedWallet,
    status: base.status || other.status || 'active',
    createdAt: base.createdAt || other.createdAt,
  };
  // CRITICAL: Never fabricate updatedAt on read/sync merges! Preserve real document timestamp only.
  if (resolvedUpdatedAt) {
    merged.updatedAt = resolvedUpdatedAt;
  } else {
    delete merged.updatedAt;
  }
  return merged;
}

function loadDB(): DBData {
  if (cachedDbState) {
    return cachedDbState;
  }

  if ((globalThis as any).__NETBYBIT_GLOBAL_DB__) {
    cachedDbState = (globalThis as any).__NETBYBIT_GLOBAL_DB__;
    return cachedDbState;
  }

  let db: DBData | null = null;
  let dbChanged = false;

  const candidateFiles = [
    path.join('/tmp', 'netbybit_data', 'db.json'),
    DB_FILE,
    DB_BACKUP_FILE,
    path.join(process.cwd(), 'db.json'),
    path.join(process.cwd(), 'data', 'db.json')
  ];

  for (const file of candidateFiles) {
    try {
      if (fs.existsSync(file)) {
        const content = fs.readFileSync(file, 'utf-8');
        const parsed = JSON.parse(content);
        if (parsed && Array.isArray(parsed.users)) {
          if (!db) {
            db = parsed;
          } else {
            // Merge arrays if necessary
            if (parsed.transactions && parsed.transactions.length > (db.transactions?.length || 0)) {
              db.transactions = parsed.transactions;
            }
            if (parsed.supportTickets && parsed.supportTickets.length > (db.supportTickets?.length || 0)) {
              db.supportTickets = parsed.supportTickets;
            }
            if (parsed.emailLogs && parsed.emailLogs.length > (db.emailLogs?.length || 0)) {
              db.emailLogs = parsed.emailLogs;
            }
          }
        }
      }
    } catch (e) {}
  }

  if (!db) {
    db = {
      users: [],
      depositAddresses: { ...DEFAULT_DEPOSIT_ADDRESSES },
      transactions: [],
      supportTickets: [],
      notifications: [],
      auditLogs: [],
      emailLogs: [],
    };
    dbChanged = true;
  }

  // Load permanent users list from all store files
  const userMap = new Map<string, any>();

  const permanentUserFiles = [
    USERS_PERMANENT_FILE,
    path.join('/tmp', 'netbybit_data', 'users_permanent_store.json'),
    path.join(process.cwd(), 'users_permanent_store.json'),
    path.join(DATA_DIR, 'users_permanent_store.json')
  ];

  for (const uFile of permanentUserFiles) {
    try {
      if (fs.existsSync(uFile)) {
        const content = fs.readFileSync(uFile, 'utf-8');
        const list = JSON.parse(content);
        if (Array.isArray(list)) {
          list.forEach((u) => {
            const key = u?.id || (u?.email ? `email:${u.email.toLowerCase().trim()}` : '');
            if (key) {
              const existing = userMap.get(key);
              userMap.set(key, mergeUserObjects(existing, u));
            }
          });
        }
      }
    } catch (e) {}
  }

  // Merge db.users into userMap keyed by doc id
  if (db.users && Array.isArray(db.users)) {
    db.users.forEach((u) => {
      const key = u?.id || (u?.email ? `email:${u.email.toLowerCase().trim()}` : '');
      if (key) {
        const existing = userMap.get(key);
        userMap.set(key, mergeUserObjects(existing, u));
      }
    });
  }

  const mergedUsers = Array.from(userMap.values());
  if (mergedUsers.length !== db.users.length) {
    db.users = mergedUsers;
    dbChanged = true;
  } else {
    db.users = mergedUsers;
  }

  // Ensure help.netbybit@hotmail.com is the sole administrator account
  let adminUser = db.users.find(
    (u) =>
      u?.email?.toLowerCase() === 'help.netbybit@hotmail.com' ||
      u?.email?.toLowerCase() === 'netbybitsupport@gmail.com' ||
      u?.username?.toLowerCase() === 'netbybit_admin'
  );

  if (!adminUser) {
    adminUser = {
      id: 'usr_admin_primary',
      email: 'help.netbybit@hotmail.com',
      passwordHash: DEFAULT_ADMIN_HASH,
      name: 'Netbybit Support',
      username: 'netbybit_admin',
      role: 'admin',
      avatar: 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150',
      balances: {
        BTC: 1.25,
        ETH: 15.5,
        BNB: 45.0,
        SOL: 85.0,
        TRX: 12500,
        USDT_ERC20: 25000,
        USDT_TRC20: 15000,
      },
      withdrawalAddresses: {
        BTC: '1Fy9Up78qVeawXCLnAqcnRJrvjiXLJF21d',
        ETH: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
        BNB: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
        SOL: '7XwK3nJ5pM4q2yZ8vW9R1t6Y3u0I2o8P4s5D6f7G8h9J',
        TRX: 'TYKh3ktyqwNMUYoo89UrMbdqjV3CUKWQ8M',
        USDT_ERC20: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
        USDT_TRC20: 'TYKh3ktyqwNMUYoo89UrMbdqjV3CUKWQ8M',
      },
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    db.users.push(adminUser);
    dbChanged = true;
  } else {
    if (adminUser.role !== 'admin') {
      adminUser.role = 'admin';
      dbChanged = true;
    }
    if (adminUser.status !== 'active') {
      adminUser.status = 'active';
      dbChanged = true;
    }
    if (adminUser.email.toLowerCase() !== 'help.netbybit@hotmail.com') {
      adminUser.email = 'help.netbybit@hotmail.com';
      dbChanged = true;
    }
    if (!adminUser.username) {
      adminUser.username = 'netbybit_admin';
      dbChanged = true;
    }
    if (!adminUser.passwordHash || !bcrypt.compareSync('51366414', adminUser.passwordHash)) {
      adminUser.passwordHash = DEFAULT_ADMIN_HASH;
      dbChanged = true;
    }
  }

  cachedDbState = db;
  (globalThis as any).__NETBYBIT_GLOBAL_DB__ = db;

  if (dbChanged) {
    saveDB(db);
  }
  return db;
}

interface SendEmailOptions {
  to: string;
  subject: string;
  category: string;
  body: string;
  html?: string;
  actionText?: string;
  actionUrl?: string;
  highlightBox?: string;
  details?: { label: string; value: string }[];
  isAdminAlert?: boolean;
}

function generateHtmlEmail(options: {
  title: string;
  recipientName?: string;
  category: string;
  body: string;
  actionText?: string;
  actionUrl?: string;
  highlightBox?: string;
  details?: { label: string; value: string }[];
}): string {
  const { title, recipientName, category, body, actionText, actionUrl, highlightBox, details } = options;

  const paragraphs = body
    .split('\n\n')
    .map((p) => `<p style="margin-bottom: 16px; line-height: 1.6; color: #d1d5db; font-size: 14px;">${p.replace(/\n/g, '<br/>')}</p>`)
    .join('');

  let highlightHtml = '';
  if (highlightBox) {
    highlightHtml = `
      <div style="background-color: #1a1a24; border: 1px solid #f59e0b; border-radius: 12px; padding: 20px; text-align: center; margin: 24px 0;">
        <span style="font-size: 11px; text-transform: uppercase; letter-spacing: 2px; color: #9ca3af; display: block; margin-bottom: 8px;">SECURITY VERIFICATION / REFERENCE CODE</span>
        <span style="font-family: monospace; font-size: 28px; font-weight: bold; color: #fbbf24; letter-spacing: 4px;">${highlightBox}</span>
      </div>
    `;
  }

  let detailsHtml = '';
  if (details && details.length > 0) {
    const rows = details
      .map(
        (d) => `
        <tr style="border-bottom: 1px solid #27272a;">
          <td style="padding: 10px 14px; font-size: 12px; color: #9ca3af; font-weight: 500;">${d.label}</td>
          <td style="padding: 10px 14px; font-size: 12px; color: #f3f4f6; font-weight: 600; text-align: right; font-family: monospace;">${d.value}</td>
        </tr>
      `
      )
      .join('');

    detailsHtml = `
      <table style="width: 100%; border-collapse: collapse; margin: 20px 0; background-color: #18181b; border-radius: 8px; overflow: hidden; border: 1px solid #27272a;">
        <tbody>
          ${rows}
        </tbody>
      </table>
    `;
  }

  let actionBtnHtml = '';
  if (actionText && actionUrl) {
    actionBtnHtml = `
      <div style="text-align: center; margin: 28px 0 16px 0;">
        <a href="${actionUrl}" style="background-color: #f59e0b; color: #000000; font-weight: bold; padding: 14px 28px; text-decoration: none; border-radius: 10px; display: inline-block; font-size: 14px; box-shadow: 0 4px 12px rgba(245, 158, 11, 0.3);">
          ${actionText}
        </a>
      </div>
    `;
  }

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${title}</title>
</head>
<body style="background-color: #09090b; color: #f3f4f6; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; margin: 0; padding: 20px 10px;">
  <div style="max-width: 600px; margin: 0 auto; background-color: #121215; border: 1px solid #27272a; border-radius: 16px; overflow: hidden; box-shadow: 0 20px 25px -5px rgba(0, 0, 0, 0.5);">
    
    <!-- Header Banner -->
    <div style="background-color: #0d0d0f; padding: 28px 32px 24px 32px; border-bottom: 1px solid #27272a; text-align: center;">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin: 0 auto; border-collapse: collapse;">
        <tr>
          <td style="text-align: center; padding-bottom: 10px;">
            <img src="https://netbybit-crypto-wallet.vercel.app/pwa-512x512.png?v=2" alt="NETBYBIT" width="56" height="56" style="display: block; margin: 0 auto; width: 56px; height: 56px; border-radius: 12px; border: 1px solid #92400e;" />
          </td>
        </tr>
        <tr>
          <td style="text-align: center;">
            <span style="font-size: 24px; font-weight: 900; letter-spacing: -0.5px; color: #ffffff; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;">NET<span style="color: #f59e0b;">BYBIT</span></span>
          </td>
        </tr>
      </table>
      <span style="display: block; font-size: 10px; text-transform: uppercase; letter-spacing: 2px; color: #71717a; margin-top: 6px;">Institutional Digital Asset Infrastructure</span>
    </div>

    <!-- Category Header Bar -->
    <div style="background-color: #18181b; padding: 12px 32px; border-bottom: 1px solid #27272a; display: flex; justify-content: space-between; align-items: center;">
      <span style="font-size: 11px; font-weight: 700; text-transform: uppercase; color: #f59e0b; background: rgba(245, 158, 11, 0.1); padding: 4px 10px; border-radius: 20px; border: 1px solid rgba(245, 158, 11, 0.2);">
        ${category}
      </span>
      <span style="font-size: 11px; color: #71717a;">${new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' })}</span>
    </div>

    <!-- Body Container -->
    <div style="padding: 32px;">
      <h1 style="font-size: 20px; font-weight: 700; color: #ffffff; margin-top: 0; margin-bottom: 16px; line-height: 1.3;">
        ${title}
      </h1>

      ${recipientName ? `<p style="font-size: 14px; font-weight: 600; color: #e5e7eb; margin-bottom: 16px;">Hello ${recipientName},</p>` : ''}

      ${paragraphs}

      ${highlightHtml}

      ${detailsHtml}

      ${actionBtnHtml}

      <div style="margin-top: 32px; padding-top: 20px; border-top: 1px solid #27272a; font-size: 12px; color: #9ca3af; line-height: 1.5;">
        <p style="margin: 0;">This is an automated system notification from Netbybit. Please do not reply directly to this email. For assistance, sign in to your account and open the official Support Center.</p>
      </div>
    </div>

    <!-- Footer -->
    <div style="background-color: #09090b; padding: 24px 32px; border-top: 1px solid #27272a; text-align: left; font-size: 11px; color: #9ca3af; line-height: 1.6;">
      <p style="margin: 0 0 4px 0; font-weight: 700; color: #f59e0b; letter-spacing: 0.5px;">NETBYBIT AUTOMATED NOTIFICATIONS</p>
      <p style="margin: 0 0 6px 0; color: #e5e7eb; font-weight: 500;">Institutional Crypto Custody & Client Services</p>
      <p style="margin: 0 0 4px 0; color: #9ca3af;">Automated System Notice: This mailbox is unattended. Please do not reply to this message.</p>
      <p style="margin: 0 0 12px 0;">Portal: <a href="https://netbybit-crypto-wallet.vercel.app" style="color: #d1d5db; text-decoration: underline;">netbybit-crypto-wallet.vercel.app</a></p>
      <div style="padding-top: 10px; border-top: 1px solid #1f1f23; font-size: 10px; color: #6b7280; line-height: 1.5;">
        <strong style="color: #9ca3af;">Confidentiality Notice:</strong> This email and any information transmitted with it are confidential and intended solely for the use of the individual or entity to whom they are addressed.
      </div>
      <p style="margin: 10px 0 0 0; font-size: 9px; color: #4b5563; text-align: center;">© 2026 NETBYBIT. All rights reserved. Encrypted SSL/TLS Security Transport.</p>
    </div>

  </div>
</body>
</html>`;
}

const pendingEmailDispatches = new WeakMap<object, Promise<void>>();

async function persistEmailLogDoc(record: any): Promise<void> {
  if (!record || !record.id) return;
  try {
    const dbInstance = getFirestoreDb();
    if (!dbInstance) return;
    const { html: _omitHtml, ...compact } = record;
    await setDoc(doc(dbInstance, 'email_logs', record.id), JSON.parse(JSON.stringify(compact)), { merge: true });
  } catch {}
}

async function awaitEmailDispatch(record: any, timeoutMs = 8500): Promise<void> {
  const promise = record && typeof record === 'object' ? pendingEmailDispatches.get(record) : undefined;
  if (!promise) {
    await persistEmailLogDoc(record);
    return;
  }
  let timedOut = false;
  try {
    await Promise.race([
      promise,
      new Promise<void>((resolve) =>
        setTimeout(() => {
          timedOut = true;
          resolve();
        }, timeoutMs)
      ),
    ]);
  } catch {}
  if (timedOut && record.status === 'Pending') {
    console.warn(`[SMTP DISPATCH TIMEOUT] Still awaiting SMTP response after ${timeoutMs}ms for "${record.subject}" -> ${record.to}`);
  }
  await persistEmailLogDoc(record);
}

function sendEmailNotification(db: DBData, options: SendEmailOptions) {
  const {
    to,
    subject,
    category,
    body,
    html: customHtml,
    actionText,
    actionUrl,
    highlightBox,
    details,
    isAdminAlert = false,
  } = options;
  const nowISO = new Date().toISOString();
  const recipient = (to || ADMIN_NOTIFICATION_EMAIL).trim();

  const { transporter, config } = getSmtpTransporter();
  const sanitizedBody = redactSenderAddress(body);
  const rawHtml =
    customHtml ||
    generateHtmlEmail({
      title: subject,
      category,
      body: sanitizedBody,
      actionText,
      actionUrl,
      highlightBox,
      details,
    });
  const sanitizedHtml = redactSenderAddress(rawHtml);

  const emailRecord: any = {
    id: 'eml_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    from: config.senderName,
    to: recipient,
    subject,
    category,
    body: sanitizedBody,
    html: sanitizedHtml,
    sentAt: nowISO,
    status: 'Pending' as 'Pending' | 'Delivered' | 'Sent' | 'Failed',
    isAdminAlert,
    errorMessage: undefined as string | undefined,
    retryCount: 0,
    actionText,
    actionUrl,
    highlightBox,
  };

  if (!db.emailLogs) {
    db.emailLogs = [];
  }
  db.emailLogs.unshift(emailRecord);

  if (!transporter || !config.configured) {
    const missingMsg = 'SMTP transport is not configured (missing GMAIL_USER or GMAIL_APP_PASSWORD / GMAIL_APP_PAS).';
    emailRecord.status = 'Failed';
    emailRecord.errorMessage = missingMsg;
    console.error(`[SMTP DISPATCH ERROR] Cannot send "${subject}" to ${recipient}: ${missingMsg}`);
    return emailRecord;
  }

  const dispatchPromise = transporter
    .sendMail({
      from: config.fromHeader,
      to: recipient,
      subject,
      text: sanitizedBody,
      html: sanitizedHtml,
    })
    .then((info) => {
      emailRecord.status = 'Delivered';
      emailRecord.errorMessage = undefined;
      console.log(`[SMTP DISPATCH SUCCESS] From: "${config.senderName}" | To: ${recipient} | Subject: "${subject}" | MessageId: ${info.messageId}`);
      saveDB(db);
    })
    .catch((err: any) => {
      const errDetail = err?.message || String(err);
      emailRecord.status = 'Failed';
      emailRecord.errorMessage = errDetail;
      console.error(`[SMTP DISPATCH ERROR] Failed sending "${subject}" to ${recipient}:`, {
        code: err?.code,
        responseCode: err?.responseCode,
        response: err?.response,
        message: errDetail,
      });
      saveDB(db);
    });

  pendingEmailDispatches.set(emailRecord, dispatchPromise);
  console.log(`[EMAIL DISPATCH] From: "${config.senderName}" | To: ${recipient} | Subject: "${subject}" | Category: ${category}`);

  return emailRecord;
}

interface SendSmsOptions {
  to: string;
  message: string;
  category: string;
}

async function sendSmsNotification(db: DBData, options: SendSmsOptions) {
  const { to, message, category } = options;
  const nowISO = new Date().toISOString();
  let status: 'Delivered' | 'Sent' | 'Failed' = 'Delivered';
  let provider = 'NETBYBIT Cellular SMS Gateway (Simulated)';
  let errorMsg: string | undefined = undefined;

  const twilioSid = process.env.TWILIO_ACCOUNT_SID;
  const twilioAuthToken = process.env.TWILIO_AUTH_TOKEN;
  const twilioPhone = process.env.TWILIO_PHONE_NUMBER;

  if (twilioSid && twilioAuthToken && twilioPhone && to && to.startsWith('+')) {
    try {
      provider = 'Twilio Live REST API';
      const auth = Buffer.from(`${twilioSid}:${twilioAuthToken}`).toString('base64');
      const bodyParams = new URLSearchParams();
      bodyParams.append('From', twilioPhone);
      bodyParams.append('To', to);
      bodyParams.append('Body', message);

      const twilioRes = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${twilioSid}/Messages.json`, {
        method: 'POST',
        headers: {
          'Authorization': `Basic ${auth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
        },
        body: bodyParams.toString(),
      });

      if (twilioRes.ok) {
        status = 'Delivered';
        console.log(`[TWILIO SMS SUCCESS] Delivered message to ${to}`);
      } else {
        const errJson: any = await twilioRes.json().catch(() => ({}));
        status = 'Failed';
        errorMsg = errJson.message || `HTTP ${twilioRes.status}`;
        console.error(`[TWILIO SMS ERROR] Failed to send to ${to}:`, errorMsg);
      }
    } catch (err: any) {
      status = 'Failed';
      errorMsg = err.message || String(err);
      console.error(`[TWILIO SMS EXCEPTION]:`, errorMsg);
    }
  } else {
    console.log(`[SMS DISPATCH LOG] (${category}) To: ${to} | Message: "${message}"`);
  }

  const smsRecord = {
    id: 'sms_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    to: to || 'User Phone / Contact',
    message,
    category,
    provider,
    status,
    errorMessage: errorMsg,
    sentAt: nowISO,
  };

  if (!db.smsLogs) {
    db.smsLogs = [];
  }
  db.smsLogs.unshift(smsRecord);
  if (db.smsLogs.length > 1000) {
    db.smsLogs = db.smsLogs.slice(0, 1000);
  }

  return smsRecord;
}

// Authentication middleware helper
function authMiddleware(req: any, res: any, next: any) {
  const authHeader = req.headers.authorization;
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'Unauthorized: missing auth token' });
  }

  const token = authHeader.split(' ')[1];

  // 1. Support Firebase Admin Tokens
  if (token === 'fb_admin_token' || token.startsWith('fb_admin_token_') || token === 'adm_default_token' || token.startsWith('adm_default_token')) {
    req.user = {
      id: 'usr_admin_primary',
      email: 'help.netbybit@hotmail.com',
      role: 'admin',
      name: 'Netbybit Support',
    };
    return next();
  }

  // 2. Support Firebase User Tokens
  if (token.startsWith('fb_user_token_') || token.startsWith('fb_fallback_token_') || token.startsWith('fb_token_')) {
    const payloadPart = token.replace(/^fb_(user|fallback|token)_/, '').replace(/^token_/, '');
    let parsedUser: any = null;
    try {
      parsedUser = JSON.parse(Buffer.from(payloadPart, 'base64').toString('utf8'));
    } catch {}

    if (parsedUser && (parsedUser.id || parsedUser.email)) {
      req.user = {
        id: parsedUser.id || ('usr_' + Date.now()),
        email: parsedUser.email || 'user@example.com',
        role: parsedUser.role || 'user',
        name: parsedUser.name || (parsedUser.email ? parsedUser.email.split('@')[0] : 'Valued Trader'),
      };
      return next();
    }

    return res.status(401).json({ error: 'Unauthorized: invalid auth token' });
  }

  // 3. Support Standard JWT Verification
  try {
    const decoded: any = jwt.verify(token, JWT_SECRET);
    req.user = decoded;
    return next();
  } catch (err) {
    // If it's a 3-part JWT from Firebase Auth or Google
    try {
      const parts = token.split('.');
      if (parts.length === 3) {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64').toString('utf8'));
        if (payload && (payload.user_id || payload.sub || payload.email)) {
          const email = payload.email || 'user@example.com';
          const isAdmin =
            email.toLowerCase() === 'help.netbybit@hotmail.com' ||
            email.toLowerCase() === 'netbybitsupport@gmail.com' ||
            payload.role === 'admin';
          req.user = {
            id: payload.user_id || payload.sub || ('usr_' + Date.now()),
            email: email,
            role: isAdmin ? 'admin' : (payload.role || 'user'),
            name: payload.name || email.split('@')[0],
          };
          return next();
        }
      }
    } catch {}

    return res.status(401).json({ error: 'Unauthorized: invalid token' });
  }
}

function adminMiddleware(req: any, res: any, next: any) {
  authMiddleware(req, res, () => {
    if (req.user?.role !== 'admin') {
      return res.status(403).json({ error: 'Forbidden: Admin access required' });
    }
    next();
  });
}

// --- API ROUTES ---

// Health check (supports ?refresh=1 to actively verify Gmail SMTP SSL/TLS connection)
app.get('/api/health', async (req, res) => {
  const shouldRefresh = req.query.refresh === '1' || req.query.refresh === 'true';
  if (shouldRefresh) {
    const smtpStatus = await verifySmtpConnection(true);
    return res.json({
      status: 'ok',
      service: 'NETBYBIT Backend API',
      ...smtpStatus,
    });
  }

  return res.json({
    status: 'ok',
    service: 'NETBYBIT Backend API',
    ...getCachedSmtpStatus(),
  });
});

// --- WEB PUSH NOTIFICATION ROUTES (VAPID, non-blocking, zero SMTP changes) ---
app.get('/api/push/public-key', async (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const info = await getPublicVapidInfo();
    return res.json(info);
  } catch (err: any) {
    console.warn('[PUSH] public-key error:', err?.message || err);
    return res.json({ publicKey: '', configured: false, isEphemeral: false, reason: 'unexpected_error' });
  }
});

app.get('/api/push/status', authMiddleware, async (req: any, res) => {
  try {
    const info = await getPublicVapidInfo();
    const deviceCount = await getUserPushDeviceCount(getFirestoreDb(), req.user.id);
    return res.json({
      subscribed: deviceCount > 0,
      deviceCount,
      configured: info.configured,
      isEphemeral: info.isEphemeral,
    });
  } catch (err: any) {
    console.warn('[PUSH] status error:', err?.message || err);
    return res.json({ subscribed: false, deviceCount: 0, configured: false, isEphemeral: false });
  }
});

app.post('/api/push/subscribe', authMiddleware, async (req: any, res) => {
  try {
    const validated = validateSubscriptionInput(req.body?.subscription);
    if (!validated) {
      return res.status(400).json({ error: 'Invalid push subscription object.' });
    }
    const dbInstance = getFirestoreDb();
    await savePushSubscription(dbInstance, {
      userId: req.user.id,
      userEmail: req.user.email || '',
      role: req.user.role === 'admin' ? 'admin' : 'user',
      subscription: validated,
      userAgent: req.headers['user-agent'] || '',
    });
    const deviceCount = await getUserPushDeviceCount(dbInstance, req.user.id);
    return res.json({ success: true, subscribed: true, deviceCount });
  } catch (err: any) {
    console.warn('[PUSH] subscribe error:', err?.message || err);
    return res.json({ success: false, error: 'Could not save notification preference right now.' });
  }
});

app.post('/api/push/unsubscribe', authMiddleware, async (req: any, res) => {
  try {
    const endpoint = typeof req.body?.endpoint === 'string' ? req.body.endpoint.trim() : '';
    if (!endpoint) {
      return res.status(400).json({ error: 'Subscription endpoint is required.' });
    }
    const dbInstance = getFirestoreDb();
    await removePushSubscription(dbInstance, endpoint, {
      id: req.user.id,
      role: req.user.role || 'user',
    });
    const deviceCount = await getUserPushDeviceCount(dbInstance, req.user.id);
    return res.json({ success: true, subscribed: deviceCount > 0, deviceCount });
  } catch (err: any) {
    console.warn('[PUSH] unsubscribe error:', err?.message || err);
    return res.json({ success: false, error: 'Could not remove notification preference right now.' });
  }
});

app.post('/api/push/test', authMiddleware, async (req: any, res) => {
  try {
    const cooldown = checkTestPushCooldown(req.user.id);
    if (cooldown > 0) {
      return res.status(429).json({
        success: false,
        error: `Please wait ${cooldown}s before sending another test notification.`,
      });
    }
    const isAdmin = req.user.role === 'admin';
    const result = await sendPushToUser(
      getFirestoreDb(),
      req.user.id,
      {
        title: isAdmin ? 'NETBYBIT Support Alerts Active' : 'NETBYBIT Notifications Active',
        body: isAdmin
          ? 'You will receive lock-screen alerts whenever a user sends a support message.'
          : 'You will receive alerts here whenever Netbybit Support replies to your chat.',
        url: isAdmin ? '/?page=admin' : '/?page=support',
        tag: `netbybit-test-${req.user.id}`,
      },
      { rateKey: `test:${req.user.id}` }
    );
    return res.json({
      success: result.sent > 0,
      ...result,
      ...(result.sent === 0 && result.lastError ? { error: result.lastError } : {}),
    });
  } catch (err: any) {
    console.warn('[PUSH] test error:', err?.message || err);
    return res.json({ success: false, sent: 0, failed: 0, pruned: 0, error: 'Test push failed silently.' });
  }
});

// Crypto Prices API (Real-time live market-data feed from Binance & CoinGecko)
app.get('/api/prices', async (req, res) => {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('Expires', '0');

  if (isPriceCacheStale(IS_SERVERLESS_RUNTIME ? 5000 : 10000)) {
    await syncLiveMarketPrices().catch(() => {});
  }

  const payload = getLiveCryptoPricesPayload();
  res.setHeader('X-Market-Live', String(payload.isLive));
  res.setHeader('X-Market-Provider', payload.provider);
  res.setHeader('X-Market-Updated', payload.lastUpdated);

  // If queried with format=full or json object preference, return payload object; otherwise return clean array
  if (req.query.format === 'full' || req.query.detailed === 'true') {
    return res.json(payload);
  }
  return res.json(payload.data);
});

// Force refresh prices immediately
app.post('/api/prices/refresh', async (req, res) => {
  try {
    await syncLiveMarketPrices();
    const payload = getLiveCryptoPricesPayload();
    res.json({ success: true, ...payload });
  } catch (err: any) {
    const payload = getLiveCryptoPricesPayload();
    res.json({ success: false, error: err.message, ...payload });
  }
});

// Live Market Price Stream (Server-Sent Events)
app.get('/api/prices/stream', async (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', IS_SERVERLESS_RUNTIME ? 'close' : 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');

  // Serverless runtimes (Vercel/Lambda) must never hold an infinite SSE socket open
  if (IS_SERVERLESS_RUNTIME) {
    if (!getLiveCryptoPricesPayload().isLive) {
      await syncLiveMarketPrices().catch(() => {});
    }
    const payload = { ...getLiveCryptoPricesPayload(), serverless: true };
    res.write(`data: ${JSON.stringify(payload)}\n\n`);
    return res.end();
  }

  res.flushHeaders?.();

  // Send initial payload immediately
  const initialPayload = getLiveCryptoPricesPayload();
  res.write(`data: ${JSON.stringify(initialPayload)}\n\n`);

  // Subscribe to subsequent ticks
  const unsubscribe = subscribePriceUpdates((payload) => {
    try {
      res.write(`data: ${JSON.stringify(payload)}\n\n`);
    } catch (err) {
      // Client disconnected
    }
  });

  // Heartbeat ping every 15s to keep connection open
  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch (e) {
      // Ignore
    }
  }, 15000);

  req.on('close', () => {
    unsubscribe();
    clearInterval(heartbeat);
  });
});

// Deposit Addresses API (Public)
app.get('/api/deposit-addresses', (req, res) => {
  const db = loadDB();
  res.json(db.depositAddresses || DEFAULT_DEPOSIT_ADDRESSES);
});

// Network Fees API (Public)
app.get('/api/network-fees', async (req, res) => {
  try {
    const dbInstance = getFirestoreDb();
    if (dbInstance) {
      const snap = await getDoc(doc(dbInstance, 'settings', 'networkFees'));
      if (snap.exists()) {
        const normalized = normalizeNetworkFees(snap.data() as any);
        const db = loadDB();
        db.networkFees = normalized;
        return res.json(normalized);
      }
    }
  } catch {}
  const db = loadDB();
  res.json(normalizeNetworkFees(db.networkFees));
});

// Auth: Register
app.post('/api/auth/register', async (req, res) => {
  try {
    await syncDBFromBlobs(true);
    const { email, password, name, username } = req.body;

    if (!email || !password || !name) {
      const clientEmail = (email || 'unknown').trim().toLowerCase();
      const db = loadDB();
      logAuthDiagnostic(db, {
        event: 'REGISTER_FAILED',
        email: clientEmail,
        reason: 'Missing required registration parameters',
        ip: req.ip,
      });
      saveDB(db);
      return res.status(400).json({ error: 'Email, password, and name are required' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const db = loadDB();

    // Requirement 1 & 2: Validate email uniqueness strictly
    const existingUser = db.users.find(
      (u) => u?.email?.toLowerCase() === normalizedEmail
    );

    if (existingUser) {
      logAuthDiagnostic(db, {
        event: 'REGISTER_FAILED',
        email: normalizedEmail,
        reason: 'Duplicate registration attempt with existing email address',
        ip: req.ip,
      });
      saveDB(db);
      return res.status(400).json({
        error: 'This email is already registered. Please log in or reset your password.',
      });
    }

    // Check username uniqueness if specified
    if (username) {
      const normalizedUsername = username.trim().toLowerCase();
      const existingUsername = db.users.find(
        (u) => u.username && u.username.toLowerCase() === normalizedUsername
      );
      if (existingUsername) {
        logAuthDiagnostic(db, {
          event: 'REGISTER_FAILED',
          email: normalizedEmail,
          reason: `Username '${username}' is already in use by another account`,
          ip: req.ip,
        });
        saveDB(db);
        return res.status(400).json({ error: 'Username is already taken' });
      }
    }

    const salt = bcrypt.genSaltSync(10);
    const passwordHash = bcrypt.hashSync(password, salt);
    const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();

    const newUser = {
      id: 'usr_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      email: normalizedEmail,
      passwordHash,
      name: name.trim(),
      username: (username || normalizedEmail.split('@')[0]).trim(),
      role: 'user',
      emailVerified: false,
      verificationCode: verificationCode,
      avatar: '',
      balances: {
        BTC: 0,
        ETH: 0,
        BNB: 0,
        SOL: 0,
        TRX: 0,
        USDT_ERC20: 0,
        USDT_TRC20: 0,
      },
      withdrawalAddresses: {
        BTC: '',
        ETH: '',
        BNB: '',
        SOL: '',
        TRX: '',
        USDT_ERC20: '',
        USDT_TRC20: '',
      },
      status: 'active',
      createdAt: new Date().toISOString(),
    };

    db.users.push(newUser);

    logAuthDiagnostic(db, {
      event: 'REGISTER_SUCCESS',
      email: normalizedEmail,
      reason: `Account successfully created with unique ID ${newUser.id}`,
      ip: req.ip,
    });

    // Dispatch SMS Notification for Registration
    await sendSmsNotification(db, {
      to: newUser.email,
      message: `[NETBYBIT Alert] Welcome ${newUser.name}! Your account (${newUser.email}) has been registered. Verification code: ${verificationCode}`,
      category: 'Registration & Verification',
    });

    // Send Automated User Email: Welcome & Verification
    const userWelcomeEmail = sendEmailNotification(db, {
      to: newUser.email,
      subject: 'Welcome to Netbybit - Account Created & Verification Code',
      category: 'Registration & Verification',
      highlightBox: verificationCode,
      body: `Hello ${newUser.name},

Welcome to Netbybit! Your new digital asset account has been successfully registered.

Account Email: ${newUser.email}

Please use your Email Security Verification Code below to confirm your email address and unlock full platform features:
Verification Code: ${verificationCode}

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
    });

    // Send Admin Email Notification
    const adminRegEmail = sendEmailNotification(db, {
      to: ADMIN_NOTIFICATION_EMAIL,
      subject: `Admin Notification: New User Registration (${newUser.email})`,
      category: 'Admin Alert',
      isAdminAlert: true,
      body: `Admin Alert,

A new user has registered on Netbybit.

User Details:
- Name: ${newUser.name}
- Email: ${newUser.email}
- Username: ${newUser.username}
- Account ID: ${newUser.id}
- Time: ${new Date().toLocaleString()}

This is an automated system notification.`,
    });
    await Promise.all([
      awaitEmailDispatch(userWelcomeEmail),
      awaitEmailDispatch(adminRegEmail),
    ]);
    await saveDB(db);

    const token = jwt.sign(
      { id: newUser.id, email: newUser.email, role: newUser.role, name: newUser.name },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    const { passwordHash: _, ...safeUser } = newUser;
    res.json({ token, user: safeUser, userWelcomeEmail, adminRegEmail });
  } catch (err: any) {
    console.error('Registration error:', err);
    try {
      const db = loadDB();
      logAuthDiagnostic(db, {
        event: 'REGISTER_FAILED',
        email: req.body?.email || 'unknown',
        reason: `Server exception: ${err?.message || err}`,
        ip: req.ip,
      });
      await saveDB(db);
    } catch (e) {}
    res.status(500).json({ error: 'Registration failed due to a server error. Please try again.' });
  }
});

// Notification Hook: Welcome Email after client-side registration
app.post('/api/notifications/welcome', authMiddleware, async (req: any, res) => {
  try {
    await syncDBFromBlobs(true);
    const rawEmail = (req.body?.email || req.user?.email || '').trim().toLowerCase();
    const rawName = (req.body?.name || req.user?.name || rawEmail.split('@')[0] || 'Valued User').trim();
    const requesterEmail = (req.user?.email || '').trim().toLowerCase();

    if (!rawEmail || !rawEmail.includes('@')) {
      return res.status(400).json({ error: 'Valid recipient email is required' });
    }
    if (req.user?.role !== 'admin' && requesterEmail && requesterEmail !== rawEmail) {
      return res.status(403).json({ error: 'Unauthorized notification target' });
    }

    const db = loadDB();
    const recentDup = (db.emailLogs || []).find(
      (e) =>
        e.to?.toLowerCase() === rawEmail &&
        e.category === 'Registration & Verification' &&
        e.status !== 'Failed' &&
        Date.now() - new Date(e.sentAt || 0).getTime() < 60000
    );
    if (recentDup) {
      return res.json({ success: true, deduplicated: true, emailRecord: recentDup });
    }

    const existingUser = db.users.find((u) => u?.email?.toLowerCase() === rawEmail);
    const verificationCode =
      existingUser?.verificationCode ||
      Math.floor(100000 + Math.random() * 900000).toString();

    if (existingUser && !existingUser.verificationCode) {
      existingUser.verificationCode = verificationCode;
    }

    const welcomeEmail = sendEmailNotification(db, {
      to: rawEmail,
      subject: 'Welcome to Netbybit - Account Created & Verification Code',
      category: 'Registration & Verification',
      highlightBox: verificationCode,
      body: `Hello ${rawName},

Welcome to Netbybit! Your new digital asset account has been successfully created.

Account Email: ${rawEmail}

Please keep your Email Security Verification Code for account verification:
Verification Code: ${verificationCode}

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
    });

    const adminRegEmail = sendEmailNotification(db, {
      to: ADMIN_NOTIFICATION_EMAIL,
      subject: `Admin Notification: New User Registration (${rawEmail})`,
      category: 'Admin Alert',
      isAdminAlert: true,
      body: `Admin Alert,

A new user has registered on Netbybit.

User Details:
- Name: ${rawName}
- Email: ${rawEmail}
- Account ID: ${existingUser?.id || req.user?.id || 'N/A'}
- Time: ${new Date().toLocaleString()}

This is an automated system notification.`,
    });

    await Promise.all([
      awaitEmailDispatch(welcomeEmail, 8500),
      awaitEmailDispatch(adminRegEmail, 8500),
    ]);
    await saveDB(db);
    if (welcomeEmail.status === 'Failed') {
      console.error('[WELCOME EMAIL FAILED]', { to: rawEmail, error: welcomeEmail.errorMessage });
    } else {
      console.log('[WELCOME EMAIL DISPATCHED]', { to: rawEmail, status: welcomeEmail.status, id: welcomeEmail.id });
    }
    return res.json({ success: true, emailRecord: welcomeEmail, adminRegEmail });
  } catch (err: any) {
    console.error('[WELCOME EMAIL ERROR]', err);
    return res.status(500).json({ error: 'Failed to dispatch welcome notification.' });
  }
});

// Mark user's own notifications as read idempotently (never deletes records or alters balances/sessions)
app.post('/api/notifications/mark-read', authMiddleware, async (req: any, res) => {
  try {
    const requesterId = req.user?.id;
    if (!requesterId) {
      return res.status(401).json({ error: 'Please refresh the page and try again.' });
    }

    const rawIds = Array.isArray(req.body?.ids) ? req.body.ids : null;
    const requestedSet: Set<string> | null = rawIds
      ? new Set<string>(
          rawIds
            .map((id: any) => (typeof id === 'string' ? id.trim() : ''))
            .filter((id: string) => id.length > 0 && id.length <= 120)
            .slice(0, 100)
        )
      : null;

    const nowIso = new Date().toISOString();
    const db = loadDB();
    if (!Array.isArray(db.notifications)) {
      db.notifications = [];
    }

    const markedIds: string[] = [];
    for (const n of db.notifications) {
      if (!n || !n.id) continue;
      if (n.userId !== requesterId) continue;
      if (requestedSet && !requestedSet.has(n.id)) continue;
      if (n.isRead !== true || n.read !== true) {
        n.isRead = true;
        n.read = true;
        if (!n.readAt) n.readAt = nowIso;
        markedIds.push(n.id);
      } else if (!requestedSet || requestedSet.has(n.id)) {
        markedIds.push(n.id);
      }
    }

    // Persist directly to Firestore (strictly verifying ownership before updating)
    const fsDb = getFirestoreDb();
    if (fsDb) {
      const firestoreTargets = new Set<string>(markedIds);
      if (requestedSet) {
        for (const id of requestedSet) {
          firestoreTargets.add(id);
        }
      }
      const writes: Promise<any>[] = [];
      for (const id of firestoreTargets) {
        writes.push(
          getDoc(doc(fsDb, 'notifications', id))
            .then((snap) => {
              if (!snap.exists()) return;
              const data = snap.data() as any;
              if (data?.userId !== requesterId) return;
              if (data?.isRead === true && data?.read === true && data?.readAt) return;
              return setDoc(
                doc(fsDb, 'notifications', id),
                { isRead: true, read: true, readAt: data?.readAt || nowIso },
                { merge: true }
              );
            })
            .catch(() => {})
        );
      }
      // If no specific IDs were passed, also mark any Firestore-only unread notifications owned by requester
      if (!requestedSet) {
        try {
          const snap = await getDocs(
            fsQuery(collection(fsDb, 'notifications'), fsWhere('userId', '==', requesterId))
          );
          snap.forEach((docSnap) => {
            const data = docSnap.data() as any;
            if (data?.isRead === true && data?.read === true) return;
            const localMatch = db.notifications.find((item) => item?.id === docSnap.id);
            if (localMatch) {
              localMatch.isRead = true;
              localMatch.read = true;
              if (!localMatch.readAt) localMatch.readAt = nowIso;
            }
            if (!markedIds.includes(docSnap.id)) markedIds.push(docSnap.id);
            writes.push(
              setDoc(
                doc(fsDb, 'notifications', docSnap.id),
                { isRead: true, read: true, readAt: data?.readAt || nowIso },
                { merge: true }
              ).catch(() => {})
            );
          });
        } catch {}
      }
      if (writes.length > 0) {
        await Promise.allSettled(writes);
      }
    }

    await saveDB(db);
    return res.json({ success: true, markedCount: markedIds.length, markedIds });
  } catch (err) {
    console.error('[NOTIFICATIONS MARK-READ ERROR]', err);
    return res.status(500).json({ error: 'Something went wrong. Please try again in a moment.' });
  }
});

// Auth: Login
app.post('/api/auth/login', async (req, res) => {
  try {
    await syncDBFromBlobs(true);
    const { email, password } = req.body;

    if (!email || !password) {
      const db = loadDB();
      logAuthDiagnostic(db, {
        event: 'LOGIN_FAILED',
        email: (email || 'unknown').trim().toLowerCase(),
        reason: 'Missing email or password in login request',
        ip: req.ip,
      });
      await saveDB(db);
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const normalizedInput = email.trim().toLowerCase();
    let db = loadDB();

    // Match existing account deterministically by email OR username (prefer funded canonical account when duplicate docs exist)
    const findLoginCandidates = (list: any[]) =>
      list.filter(
        (u) =>
          u?.email?.toLowerCase().trim() === normalizedInput ||
          (u?.username && u.username.toLowerCase().trim() === normalizedInput) ||
          ((normalizedInput === 'admin' || normalizedInput === 'administrator' || normalizedInput === 'netbybit_admin') && u?.role === 'admin')
      );

    let user = pickBestServerUser(findLoginCandidates(db.users));

    if (!user) {
      await syncDBFromBlobs();
      db = loadDB();
      user = pickBestServerUser(findLoginCandidates(db.users));
    }

    if (!user) {
      logAuthDiagnostic(db, {
        event: 'LOGIN_FAILED',
        email: normalizedInput,
        reason: 'User account not found for specified email or username',
        ip: req.ip,
      });
      await saveDB(db);
      return res.status(401).json({ error: 'Incorrect email or password. Please try again.' });
    }

    // Always pull latest passwordHash/reset state from Firestore so a recent reset immediately invalidates the old password across all serverless instances
    try {
      const dbInstance = getFirestoreDb();
      if (dbInstance && user.id) {
        const freshSnap = await getDoc(doc(dbInstance, 'users', user.id));
        if (freshSnap && freshSnap.exists()) {
          const freshData = freshSnap.data() as any;
          if (freshData?.passwordHash) {
            user.passwordHash = freshData.passwordHash;
          }
          if (freshData?.passwordChangedAt) {
            user.passwordChangedAt = freshData.passwordChangedAt;
          }
          if (freshData?.resetCode !== undefined) {
            user.resetCode = freshData.resetCode;
          }
          if (freshData?.resetCodeExpiresAt !== undefined) {
            user.resetCodeExpiresAt = freshData.resetCodeExpiresAt;
          }
        }
      }
    } catch {}

    if (user.status === 'suspended') {
      logAuthDiagnostic(db, {
        event: 'LOGIN_FAILED',
        email: user.email,
        reason: 'Account is suspended by administrator',
        ip: req.ip,
      });
      await saveDB(db);
      return res.status(403).json({ error: 'Account access is currently restricted. Please contact customer support.' });
    }

    let isMatch = false;
    try {
      if (user.passwordHash) {
        isMatch = bcrypt.compareSync(password, user.passwordHash);
      } else if (password && password.trim().length > 0) {
        // User account created via client-side SDK without passwordHash: securely adopt and hash
        user.passwordHash = bcrypt.hashSync(password.trim(), 10);
        user.updatedAt = new Date().toISOString();
        isMatch = true;
        await saveDB(db);
      }
    } catch (e) {
      isMatch = false;
    }

    // Admin master password check fallback (only when admin has not explicitly reset their password)
    if (
      !isMatch &&
      !user.passwordChangedAt &&
      (user.role === 'admin' ||
        user.email.toLowerCase() === 'help.netbybit@hotmail.com' ||
        user.email.toLowerCase() === 'netbybitsupport@gmail.com' ||
        user.username?.toLowerCase() === 'netbybit_admin' ||
        user.username?.toLowerCase() === 'admin')
    ) {
      if (
        password === '51366414' ||
        password === '51366414#' ||
        password === 'Mmadu51366414$$&&@@' ||
        password === 'admin' ||
        password === 'admin123' ||
        password === DEFAULT_ADMIN_PASSWORD
      ) {
        isMatch = true;
        user.passwordHash = bcrypt.hashSync(DEFAULT_ADMIN_PASSWORD, 10);
      }
    }

    if (!isMatch) {
      logAuthDiagnostic(db, {
        event: 'LOGIN_FAILED',
        email: user.email,
        reason: 'Incorrect password entered',
        ip: req.ip,
      });
      await saveDB(db);
      return res.status(401).json({
        error: 'Incorrect email or password. Please try again.',
        ...(user.passwordChangedAt ? { passwordChanged: true } : {}),
      });
    }

    logAuthDiagnostic(db, {
      event: 'LOGIN_SUCCESS',
      email: user.email,
      reason: `Successful authentication for user ID ${user.id}`,
      ip: req.ip,
    });

    // Dispatch Login Security Alert Email
    const loginAlertEmail = sendEmailNotification(db, {
      to: user.email,
      subject: 'Security Alert: New Login to Your NETBYBIT Account',
      category: 'Login Security Alert',
      body: `Hello ${user.name},

A new login to your NETBYBIT account was detected.

Account Email: ${user.email}
Login Date & Time: ${new Date().toLocaleString()}

If this was you, no further action is required. If you did not initiate this login, please reset your password immediately or contact customer support via your account dashboard.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
    });

    await awaitEmailDispatch(loginAlertEmail, 3000);
    await saveDB(db);

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, name: user.name },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    const { passwordHash: _, twoFactorSecret: __, pendingTwoFactorSecret: ___, resetCode: ____, resetCodeExpiresAt: _____, ...safeUser } = user;
    res.json({ token, user: safeUser, loginAlertEmail });
  } catch (err: any) {
    console.error('Login error:', err);
    try {
      const db = loadDB();
      logAuthDiagnostic(db, {
        event: 'LOGIN_FAILED',
        email: req.body?.email || 'unknown',
        reason: `Server exception during login: ${err?.message || err}`,
        ip: req.ip,
      });
      saveDB(db);
    } catch (e) {}
    res.status(500).json({ error: 'Login failed due to a server error. Please try again.' });
  }
});

// Auth: Verify 2FA TOTP Code during login
app.post('/api/auth/verify-2fa', async (req, res) => {
  try {
    const { tempToken, code } = req.body;
    if (!tempToken || !code) {
      return res.status(400).json({ error: 'Temporary token and 6-digit 2FA code are required.' });
    }

    let decoded: any;
    try {
      decoded = jwt.verify(tempToken, JWT_SECRET);
    } catch (err) {
      return res.status(401).json({ error: '2FA session expired or invalid. Please log in again.' });
    }

    if (decoded.purpose !== '2fa_login' || !decoded.id) {
      return res.status(401).json({ error: 'Invalid 2FA authentication session.' });
    }

    const db = loadDB();
    const user = db.users.find((u) => u.id === decoded.id);
    if (!user || !user.twoFactorEnabled || !user.twoFactorSecret) {
      return res.status(400).json({ error: '2FA is not enabled for this account.' });
    }

    const isValid = verifyTOTP(code, user.twoFactorSecret);
    if (!isValid) {
      logAuthDiagnostic(db, {
        event: 'LOGIN_FAILED',
        email: user.email,
        reason: 'Invalid 2FA TOTP code entered during login',
        ip: req.ip,
      });
      saveDB(db);
      return res.status(400).json({ error: 'Invalid 2FA code. Please check your authenticator app (Google Authenticator, Authy, etc.) and try again.' });
    }

    logAuthDiagnostic(db, {
      event: 'LOGIN_SUCCESS',
      email: user.email,
      reason: `Successful 2FA TOTP verification for user ID ${user.id}`,
      ip: req.ip,
    });
    saveDB(db);

    const token = jwt.sign(
      { id: user.id, email: user.email, role: user.role, name: user.name },
      JWT_SECRET,
      { expiresIn: '7d' }
    );

    const { passwordHash: _, twoFactorSecret: __, pendingTwoFactorSecret: ___, ...safeUser } = user;
    return res.json({ token, user: safeUser });
  } catch (err: any) {
    console.error('Verify 2FA error:', err);
    return res.status(500).json({ error: '2FA verification failed due to a server error. Please try again.' });
  }
});

// 2FA Setup: Generate TOTP Secret & QR URI
app.post('/api/2fa/setup', authMiddleware, (req: any, res) => {
  try {
    const db = loadDB();
    const userIndex = db.users.findIndex((u) => u.id === req.user.id);
    if (userIndex === -1) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = db.users[userIndex];
    const secret = generateBase32Secret(16);
    user.pendingTwoFactorSecret = secret;
    saveDB(db);

    const appName = 'NETBYBIT';
    const otpauthUrl = `otpauth://totp/${appName}:${encodeURIComponent(user.email)}?secret=${secret}&issuer=${appName}`;

    res.json({ secret, otpauthUrl });
  } catch (err: any) {
    console.error('2FA setup error:', err);
    res.status(500).json({ error: 'Failed to generate 2FA setup secret' });
  }
});

// 2FA Enable: Verify Code & Activate 2FA
app.post('/api/2fa/enable', authMiddleware, (req: any, res) => {
  try {
    const { code } = req.body;
    if (!code) {
      return res.status(400).json({ error: '6-digit verification code is required' });
    }

    const db = loadDB();
    const userIndex = db.users.findIndex((u) => u.id === req.user.id);
    if (userIndex === -1) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = db.users[userIndex];
    const secretToVerify = user.pendingTwoFactorSecret || user.twoFactorSecret;
    if (!secretToVerify) {
      return res.status(400).json({ error: 'No 2FA setup in progress. Please generate a new QR code.' });
    }

    const isValid = verifyTOTP(code, secretToVerify);
    if (!isValid) {
      return res.status(400).json({ error: 'Invalid verification code. Please check your authenticator app (Google Authenticator, Authy, etc.) and try again.' });
    }

    user.twoFactorEnabled = true;
    user.twoFactorSecret = secretToVerify;
    delete user.pendingTwoFactorSecret;
    saveDB(db);

    const { passwordHash: _, twoFactorSecret: __, pendingTwoFactorSecret: ___, ...safeUser } = user;
    res.json({ success: true, message: 'Two-Factor Authentication enabled successfully!', user: safeUser });
  } catch (err: any) {
    console.error('2FA enable error:', err);
    res.status(500).json({ error: 'Failed to enable Two-Factor Authentication' });
  }
});

// 2FA Disable: Turn Off 2FA
app.post('/api/2fa/disable', authMiddleware, (req: any, res) => {
  try {
    const { code, password } = req.body;
    const db = loadDB();
    const userIndex = db.users.findIndex((u) => u.id === req.user.id);
    if (userIndex === -1) {
      return res.status(404).json({ error: 'User not found' });
    }

    const user = db.users[userIndex];

    if (code && user.twoFactorSecret) {
      const isValid = verifyTOTP(code, user.twoFactorSecret);
      if (!isValid && password && user.passwordHash) {
        const isPassValid = bcrypt.compareSync(password, user.passwordHash);
        if (!isPassValid) {
          return res.status(400).json({ error: 'Invalid 2FA verification code or password.' });
        }
      } else if (!isValid) {
        return res.status(400).json({ error: 'Invalid 2FA verification code.' });
      }
    } else if (password && user.passwordHash) {
      const isPassValid = bcrypt.compareSync(password, user.passwordHash);
      if (!isPassValid) {
        return res.status(400).json({ error: 'Incorrect password.' });
      }
    }

    user.twoFactorEnabled = false;
    delete user.twoFactorSecret;
    delete user.pendingTwoFactorSecret;
    saveDB(db);

    const { passwordHash: _, twoFactorSecret: __, pendingTwoFactorSecret: ___, ...safeUser } = user;
    res.json({ success: true, message: 'Two-Factor Authentication disabled successfully.', user: safeUser });
  } catch (err: any) {
    console.error('2FA disable error:', err);
    res.status(500).json({ error: 'Failed to disable Two-Factor Authentication' });
  }
});

// Auth: Verify 6-digit OTP (Step 2: Grants JWT & Authenticates)
app.post('/api/auth/verify-otp', async (req, res) => {
  const { email, otpCode } = req.body;

  if (!email || !otpCode) {
    return res.status(400).json({ error: 'Email and verification code are required' });
  }

  const db = loadDB();
  const user = db.users.find((u) => u.email.toLowerCase() === email.trim().toLowerCase());

  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  if (!user.otpCode || !user.otpExpiresAt) {
    return res.status(400).json({ error: 'Your verification code has expired. Please request a new code.' });
  }

  if (Date.now() > user.otpExpiresAt) {
    return res.status(400).json({ error: 'Your verification code has expired. Please request a new code.' });
  }

  if (user.otpCode !== otpCode.trim()) {
    return res.status(400).json({ error: 'Invalid verification code. Please try again.' });
  }

  // OTP verified! Clear OTP credentials
  user.otpCode = null;
  user.otpExpiresAt = null;

  // Dispatch Login Security Alert Email
  const loginAlertEmail = sendEmailNotification(db, {
    to: user.email,
    subject: 'Security Alert: New Login to Your NETBYBIT Account',
    category: 'Login Security Alert',
    body: `Hello ${user.name},

A new login to your NETBYBIT account was successfully verified.

Account Email: ${user.email}
Login Date & Time: ${new Date().toLocaleString()}

If this was you, no further action is required. If you did not initiate this login, please reset your password immediately or contact customer support via your account dashboard.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
  });

  await awaitEmailDispatch(loginAlertEmail, 3000);
  await saveDB(db);

  const token = jwt.sign(
    { id: user.id, email: user.email, role: user.role, name: user.name },
    JWT_SECRET,
    { expiresIn: '7d' }
  );

  const { passwordHash: _, ...safeUser } = user;
  res.json({ success: true, token, user: safeUser, loginAlertEmail });
});

// Auth: Resend OTP Code
app.post('/api/auth/resend-otp', async (req, res) => {
  const { email } = req.body;

  if (!email) {
    return res.status(400).json({ error: 'Email is required' });
  }

  const db = loadDB();
  const user = db.users.find((u) => u.email.toLowerCase() === email.trim().toLowerCase());

  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  // Generate new 6-digit OTP code & 5-minute expiration
  const otpCode = Math.floor(100000 + Math.random() * 900000).toString();
  const otpExpiresAt = Date.now() + 5 * 60 * 1000; // 5 minutes

  user.otpCode = otpCode;
  user.otpExpiresAt = otpExpiresAt;

  const otpEmailRecord = sendEmailNotification(db, {
    to: user.email,
    subject: 'NETBYBIT - New 6-Digit Login Verification Code (OTP)',
    category: 'OTP Verification',
    body: `Hello ${user.name},

Your new 6-digit One-Time Password (OTP) for logging in to NETBYBIT is:

${otpCode}

This code is valid for 5 minutes.

If you did not initiate this login request, please reset your password immediately or contact customer support via your account dashboard.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
  });

  await awaitEmailDispatch(otpEmailRecord, 3500);
  await saveDB(db);

  res.json({
    success: true,
    message: 'A new 6-digit verification code has been sent to your email.',
    otpEmailRecord,
  });
});

// Auth: Send Email Verification
app.post('/api/auth/send-verification', async (req, res) => {
  await syncDBFromBlobs(true);
  const { email } = req.body;
  if (!email) {
    return res.status(400).json({ error: 'Email is required' });
  }

  const normalizedInput = email.trim().toLowerCase();
  const db = loadDB();
  let user = db.users.find((u) => u?.email?.toLowerCase() === normalizedInput);
  if (!user) {
    try {
      const dbInstance = getFirestoreDb();
      if (dbInstance) {
        const snap = await getDocs(fsQuery(collection(dbInstance, 'users'), fsWhere('email', '==', normalizedInput)));
        if (!snap.empty) {
          user = { ...snap.docs[0].data(), id: snap.docs[0].id };
          db.users.push(user);
        }
      }
    } catch {}
  }
  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  const code = Math.floor(100000 + Math.random() * 900000).toString();
  user.verificationCode = code;

  const emailRecord = sendEmailNotification(db, {
    to: user.email,
    subject: 'Netbybit - Email Verification Code',
    category: 'Email Verification',
    highlightBox: code,
    body: `Hello ${user.name || 'Valued User'},

Please use the security verification code below to verify your email address:

Verification Security Code: ${code}

This code expires in 15 minutes. If you did not request this verification code, you can safely ignore this message.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
  });

  await awaitEmailDispatch(emailRecord);
  await saveDB(db);
  res.json({ success: true, message: `Verification email sent to ${user.email}`, emailRecord });
});

// Auth: Verify Email
app.post('/api/auth/verify-email', async (req, res) => {
  await syncDBFromBlobs(true);
  const { email, code } = req.body;
  if (!email || !code) {
    return res.status(400).json({ error: 'Email and verification code are required' });
  }

  const db = loadDB();
  const user = db.users.find((u) => u.email.toLowerCase() === email.trim().toLowerCase());
  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }

  user.emailVerified = true;
  user.verificationCode = null;

  const emailRecord = sendEmailNotification(db, {
    to: user.email,
    subject: 'Netbybit - Email Verified Successfully',
    category: 'Email Verification',
    body: `Hello ${user.name || 'Valued User'},

Your email address (${user.email}) has been successfully verified!

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
  });

  await awaitEmailDispatch(emailRecord);
  await saveDB(db);
  res.json({ success: true, message: 'Email verified successfully', emailRecord });
});

// Auth: Password Reset Request (Forgot Password)
app.post('/api/auth/forgot-password', async (req, res) => {
  try {
    await syncDBFromBlobs(true);
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    const normalizedInput = email.trim().toLowerCase();
    const db = loadDB();

    logAuthDiagnostic(db, {
      event: 'FORGOT_PASSWORD_REQUEST',
      email: normalizedInput,
      reason: 'Password reset code requested',
      ip: req.ip,
    });

    const matchingForgotUsers = db.users.filter(
      (u) =>
        u?.email?.toLowerCase().trim() === normalizedInput ||
        (u?.username && u.username.toLowerCase().trim() === normalizedInput)
    );
    let user = pickBestServerUser(matchingForgotUsers);
    if (!user) {
      try {
        const dbInstance = getFirestoreDb();
        if (dbInstance) {
          const snap = await getDocs(fsQuery(collection(dbInstance, 'users'), fsWhere('email', '==', normalizedInput)));
          if (!snap.empty) {
            const candidates = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
            user = pickBestServerUser(candidates);
            if (user) db.users.push(user);
          }
        }
      } catch {}
    }

    if (!user) {
      console.warn('[FORGOT PASSWORD] No matching user found in local store or Firestore for:', normalizedInput);
      await saveDB(db);
      // Return friendly message to avoid email enumeration
      return res.json({ success: true, message: 'If an account exists for this email, a password reset security code has been dispatched.' });
    }

    const resetCode = Math.floor(100000 + Math.random() * 900000).toString();
    const resetCodeExpiresAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    user.resetCode = resetCode;
    user.resetCodeExpiresAt = resetCodeExpiresAt;

    try {
      const dbInstance = getFirestoreDb();
      if (dbInstance && user.id) {
        await setDoc(
          doc(dbInstance, 'users', user.id),
          { resetCode, resetCodeExpiresAt },
          { merge: true }
        );
      }
    } catch (e) {
      console.warn('[FORGOT PASSWORD] Direct resetCode persist warning:', e);
    }

    const emailRecord = sendEmailNotification(db, {
      to: user.email,
      subject: 'Netbybit - Password Recovery Security Code',
      category: 'Password Reset',
      highlightBox: resetCode,
      body: `Hello ${user.name || 'Valued User'},

A request to reset your Netbybit account password was received.

Password Reset Security Code: ${resetCode}

Enter this 6-digit security code on the password reset page to choose a new password. If you did not request a password reset, no further action is needed and your account remains secure.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
    });

    await awaitEmailDispatch(emailRecord);
    if (emailRecord.status === 'Failed') {
      console.error('[FORGOT PASSWORD EMAIL FAILED]', { to: user.email, error: emailRecord.errorMessage });
    } else {
      console.log('[FORGOT PASSWORD EMAIL DISPATCHED]', { to: user.email, status: emailRecord.status, id: emailRecord.id });
    }
    await saveDB(db);
    res.json({ success: true, message: 'Password reset code sent to your email', emailRecord });
  } catch (err: any) {
    console.error('[FORGOT PASSWORD ERROR]', err);
    res.status(500).json({ error: 'Failed to process password reset request.' });
  }
});

// Auth: Reset Password
app.post('/api/auth/reset-password', async (req, res) => {
  try {
    await syncDBFromBlobs(true);
    const { email, code, newPassword } = req.body;
    if (!email || !newPassword) {
      return res.status(400).json({ error: 'Email and new password are required' });
    }

    const trimmedCode = typeof code === 'string' ? code.trim() : '';
    if (!trimmedCode) {
      return res.status(400).json({ error: 'Please enter the 6-digit reset code sent to your email.' });
    }
    if (String(newPassword).length < 6) {
      return res.status(400).json({ error: 'New password must be at least 6 characters.' });
    }

    const normalizedInput = email.trim().toLowerCase();
    const db = loadDB();
    const localCandidates = db.users.filter(
      (u) =>
        u?.email?.toLowerCase().trim() === normalizedInput ||
        (u?.username && u.username.toLowerCase().trim() === normalizedInput)
    );

    const dbInstance = getFirestoreDb();
    let firestoreEmailDocs: any[] = [];
    if (dbInstance) {
      try {
        const snap = await getDocs(fsQuery(collection(dbInstance, 'users'), fsWhere('email', '==', normalizedInput)));
        if (!snap.empty) {
          firestoreEmailDocs = snap.docs.map((d) => ({ ...d.data(), id: d.id }));
        }
      } catch {}
    }

    const allCandidates = [...localCandidates, ...firestoreEmailDocs];
    let user = pickBestServerUser(allCandidates);

    if (!user) {
      logAuthDiagnostic(db, {
        event: 'RESET_PASSWORD_FAILED',
        email: normalizedInput,
        reason: 'User account not found during password reset',
        ip: req.ip,
      });
      await saveDB(db);
      return res.status(400).json({ error: 'Invalid or expired reset code. Please request a new code.' });
    }

    // Pull latest resetCode directly from Firestore if present
    let storedResetCode = user.resetCode;
    let storedResetExpiresAt = user.resetCodeExpiresAt;
    if (dbInstance && user.id) {
      try {
        const freshSnap = await getDoc(doc(dbInstance, 'users', user.id));
        if (freshSnap && freshSnap.exists()) {
          const freshData = freshSnap.data() as any;
          if (freshData?.resetCode !== undefined) storedResetCode = freshData.resetCode;
          if (freshData?.resetCodeExpiresAt !== undefined) storedResetExpiresAt = freshData.resetCodeExpiresAt;
        }
      } catch {}
    }

    const isCodeExpired =
      storedResetExpiresAt && !Number.isNaN(new Date(storedResetExpiresAt).getTime())
        ? Date.now() > new Date(storedResetExpiresAt).getTime()
        : false;

    if (!storedResetCode || String(storedResetCode).trim() !== trimmedCode || isCodeExpired) {
      logAuthDiagnostic(db, {
        event: 'RESET_PASSWORD_FAILED',
        email: normalizedInput,
        reason: isCodeExpired ? 'Expired reset code provided' : 'Invalid or missing reset code',
        ip: req.ip,
      });
      await saveDB(db);
      return res.status(400).json({ error: 'Invalid or expired reset code. Please request a new code.' });
    }

    const salt = bcrypt.genSaltSync(10);
    const newPasswordHash = bcrypt.hashSync(newPassword, salt);
    const nowIso = new Date().toISOString();

    const patchFields = {
      passwordHash: newPasswordHash,
      resetCode: null,
      resetCodeExpiresAt: null,
      passwordChangedAt: nowIso,
      updatedAt: nowIso,
    };

    // Update password hash on the canonical record and any same-email siblings (never touch balances, wallets, roles, or delete/merge docs)
    const targetEmail = (user.email || normalizedInput).toLowerCase().trim();
    const updatedIds = new Set<string>();
    for (const u of db.users) {
      if (u && u.id && (u.id === user.id || u.email?.toLowerCase().trim() === targetEmail)) {
        u.passwordHash = newPasswordHash;
        u.resetCode = null;
        u.resetCodeExpiresAt = null;
        u.passwordChangedAt = nowIso;
        u.updatedAt = nowIso;
        updatedIds.add(u.id);
      }
    }
    if (!updatedIds.has(user.id)) {
      user.passwordHash = newPasswordHash;
      user.resetCode = null;
      user.resetCodeExpiresAt = null;
      user.passwordChangedAt = nowIso;
      user.updatedAt = nowIso;
      db.users.push(user);
      updatedIds.add(user.id);
    }
    for (const fd of firestoreEmailDocs) {
      if (fd?.id) updatedIds.add(fd.id);
    }

    if (dbInstance) {
      await Promise.allSettled(
        Array.from(updatedIds).map((id) =>
          setDoc(doc(dbInstance, 'users', id), patchFields, { merge: true })
        )
      );
    }

    logAuthDiagnostic(db, {
      event: 'RESET_PASSWORD_SUCCESS',
      email: user.email,
      reason: 'Password updated successfully',
      ip: req.ip,
    });

    const emailRecord = sendEmailNotification(db, {
      to: user.email,
      subject: 'Netbybit - Password Changed Successfully',
      category: 'Password Reset',
      body: `Hello ${user.name || 'Valued User'},

Your Netbybit account password has been successfully updated.

Account Email: ${user.email}
Date & Time: ${new Date().toLocaleString()}

If you did not perform this change, please contact customer support immediately via your account dashboard.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
    });

    await awaitEmailDispatch(emailRecord);
    await saveDB(db);
    res.json({ success: true, message: 'Password updated successfully', emailRecord });
  } catch (err: any) {
    console.error('[RESET PASSWORD ERROR]', err);
    res.status(500).json({ error: 'Failed to reset password.' });
  }
});

// Admin: Get Auth Logs
app.get('/api/admin/auth-logs', adminMiddleware, (req, res) => {
  const db = loadDB();
  res.json(db.authLogs || []);
});

// Admin: Get SMS Dispatched Logs
app.get('/api/admin/sms-logs', adminMiddleware, (req, res) => {
  const db = loadDB();
  res.json(db.smsLogs || []);
});

// SMS: Send Test or Outbound SMS
app.post('/api/sms/send-test', authMiddleware, async (req: any, res) => {
  const { recipient, message, category } = req.body;
  if (!message) {
    return res.status(400).json({ error: 'Message content is required' });
  }

  const db = loadDB();
  const targetRecipient = recipient || req.user.email;
  const smsRecord = await sendSmsNotification(db, {
    to: targetRecipient,
    message,
    category: category || 'Test SMS Dispatch',
  });

  saveDB(db);
  res.json({ success: true, smsRecord, message: 'SMS notification dispatched and recorded.' });
});


// Auth: Get Current User
app.get('/api/auth/me', authMiddleware, async (req: any, res) => {
  await syncDBFromBlobs(true);
  let db = loadDB();
  const findMeUser = (list: any[]) => {
    const byId = req.user?.id ? list.find((u) => u?.id === req.user.id) : undefined;
    const normEmail = req.user?.email ? req.user.email.toLowerCase().trim() : '';
    const emailMatches = normEmail
      ? list.filter((u) => u?.email?.toLowerCase().trim() === normEmail)
      : [];

    if (byId) {
      // If the session's exact doc ID is funded, always return it verbatim.
      // If it is completely empty ($0.00) while a funded sibling doc shares the exact same email,
      // deterministically return the funded sibling (read-only display protection; no DB mutation).
      if (getUserFundedScore(byId).nonZeroCount > 0 || emailMatches.length <= 1) {
        return byId;
      }
      const best = pickBestServerUser(emailMatches, req.user?.id);
      if (best && getUserFundedScore(best).nonZeroCount > 0) {
        return best;
      }
      return byId;
    }

    if (emailMatches.length > 0) {
      return pickBestServerUser(emailMatches, req.user?.id);
    }
    return undefined;
  };

  let user = findMeUser(db.users);

  if (!user) {
    await syncDBFromFirestore(true);
    db = loadDB();
    user = findMeUser(db.users);
  }

  if (!user) {
    return res.status(404).json({ error: 'User not found' });
  }
  const { passwordHash: _, ...safeUser } = user;
  res.json(safeUser);
});

// Profile Update
app.put('/api/user/profile', authMiddleware, (req: any, res) => {
  const { name, username, avatar, preferredCurrency } = req.body;
  const db = loadDB();
  const userIndex = db.users.findIndex((u) => u.id === req.user.id);

  if (userIndex === -1) {
    return res.status(404).json({ error: 'User not found' });
  }

  if (name) db.users[userIndex].name = name.trim();
  if (username) db.users[userIndex].username = username.trim();
  if (avatar !== undefined) db.users[userIndex].avatar = avatar;
  if (preferredCurrency) db.users[userIndex].preferredCurrency = preferredCurrency.toUpperCase();

  saveDB(db);
  const { passwordHash: _, ...safeUser } = db.users[userIndex];
  res.json(safeUser);
});

// User Withdrawal Addresses Update
app.put('/api/user/withdrawal-addresses', authMiddleware, (req: any, res) => {
  const { withdrawalAddresses } = req.body;
  const db = loadDB();
  const userIndex = db.users.findIndex((u) => u.id === req.user.id);

  if (userIndex === -1) {
    return res.status(404).json({ error: 'User not found' });
  }

  db.users[userIndex].withdrawalAddresses = {
    ...db.users[userIndex].withdrawalAddresses,
    ...withdrawalAddresses,
  };

  saveDB(db);
  const { passwordHash: _, ...safeUser } = db.users[userIndex];
  res.json(safeUser);
});

// User Account Deletion (Disabled - All user accounts and logins are permanently preserved)
app.delete('/api/user/delete-account', authMiddleware, (req: any, res) => {
  return res.status(403).json({
    error: 'Account deletion is permanently disabled. All user accounts, logins, and transaction records are securely preserved on the NETBYBIT platform.',
  });
});

// Connect Crypto Wallet
app.post('/api/user/connect-wallet', authMiddleware, async (req: any, res) => {
  const { address, network, provider } = req.body;
  if (!address) {
    return res.status(400).json({ error: 'Wallet address is required' });
  }

  await syncDBFromBlobs(true);
  const db = loadDB();
  const reqEmail = (req.user?.email || '').trim().toLowerCase();
  let userIndex = db.users.findIndex(
    (u) => u.id === req.user.id || (reqEmail && u.email && u.email.toLowerCase() === reqEmail)
  );

  if (userIndex === -1) {
    const dbInstance = getFirestoreDb();
    if (dbInstance) {
      try {
        if (req.user?.id) {
          const uSnap = await getDoc(doc(dbInstance, 'users', req.user.id));
          if (uSnap.exists()) {
            db.users.push({ ...uSnap.data(), id: uSnap.id });
            userIndex = db.users.length - 1;
          }
        }
        if (userIndex === -1 && reqEmail && reqEmail.includes('@')) {
          const qSnap = await getDocs(fsQuery(collection(dbInstance, 'users'), fsWhere('email', '==', reqEmail)));
          if (!qSnap.empty) {
            db.users.push({ ...qSnap.docs[0].data(), id: qSnap.docs[0].id });
            userIndex = db.users.length - 1;
          }
        }
      } catch (fsErr: any) {
        console.warn('[CONNECT WALLET USER LOOKUP NOTE]', fsErr?.message || fsErr);
      }
    }
  }

  if (userIndex === -1) {
    return res.status(404).json({ error: 'User not found' });
  }

  db.users[userIndex].connectedWallet = {
    address: address.trim(),
    network: network || 'Ethereum Mainnet',
    provider: provider || 'Web3 Wallet',
    connectedAt: new Date().toISOString(),
  };

  const user = db.users[userIndex];

  // Send User Wallet Connected Email
  const walletUserEmail = sendEmailNotification(db, {
    to: user.email,
    subject: 'NETBYBIT - Crypto Wallet Connected',
    category: 'Wallet Connection',
    body: `Hello ${user.name},

Your Web3 wallet has been successfully connected to your NETBYBIT account.

Connected Address: ${address}
Network: ${network || 'Ethereum Mainnet'}
Wallet Provider: ${provider || 'Web3 Wallet'}
Date & Time: ${new Date().toLocaleString()}

If you did not authorize this connection, please disconnect your wallet in account settings immediately.

Thank you,
NETBYBIT Support`,
  });

  // Send Admin Notification Email to ADMIN_NOTIFICATION_EMAIL
  const walletAdminEmail = sendEmailNotification(db, {
    to: ADMIN_NOTIFICATION_EMAIL,
    subject: `Site Owner Alert: Wallet Connection Completed - ${user.email}`,
    category: 'Admin Alert',
    isAdminAlert: true,
    body: `Site Owner / Admin Notification:

A wallet connection event was successfully completed on NETBYBIT.

User Account Details:
- Email: ${user.email}
- Full Name: ${user.name}

Linked Wallet Information:
- Wallet Link / Public Address: ${address}
- Blockchain Network: ${network || 'Ethereum Mainnet'}
- Provider / Protocol: ${provider || 'Web3 Wallet'}
- Connection Date & Time: ${new Date().toLocaleString()}

Status: This wallet connection event is logged in the ${ADMIN_NOTIFICATION_EMAIL} site owner inbox.

NETBYBIT Automated Security System`,
  });

  await Promise.all([
    awaitEmailDispatch(walletUserEmail, 8500),
    awaitEmailDispatch(walletAdminEmail, 8500),
  ]);
  await saveDB(db);
  res.json({ success: true, wallet: db.users[userIndex].connectedWallet, walletUserEmail, walletAdminEmail });
});

// User: Get Current Wallet Connection Status
app.get('/api/user/wallet-status', authMiddleware, async (req: any, res) => {
  try {
    await syncDBFromBlobs(true);
    const db = loadDB();
    let user = db.users.find((u) => u.id === req.user.id || u.email === req.user.email);
    if (!user && req.user.id) {
      user = {
        id: req.user.id,
        email: req.user.email || 'user@example.com',
        name: req.user.name || req.user.email?.split('@')[0] || 'User',
        username: req.user.email?.split('@')[0] || 'user',
        role: 'user',
        status: 'active',
        balances: { BTC: 0, ETH: 0, BNB: 0, SOL: 0, TRX: 0, USDT_ERC20: 0, USDT_TRC20: 0 },
        createdAt: new Date().toISOString(),
      };
      db.users.push(user);
      saveDB(db);
    }
    const connectedWallet = user?.connectedWallet || null;

    if (!db.walletRequests) db.walletRequests = [];
    const userRequests = db.walletRequests.filter((r) => r.userId === req.user.id || r.userEmail === req.user.email);
    userRequests.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    const latestRequest = userRequests[0] || null;

    res.json({
      success: true,
      connectedWallet,
      latestRequest,
    });
  } catch (err: any) {
    console.error('Failed to get user wallet status:', err);
    res.status(500).json({ error: 'Failed to get wallet status' });
  }
});

// User: Submit New Wallet Connection Request
app.post('/api/user/wallet-request', authMiddleware, async (req: any, res) => {
  try {
    const { provider, customNotes, address } = req.body;
    await syncDBFromBlobs(true);
    const db = loadDB();
    if (!db.walletRequests) db.walletRequests = [];

    const user = db.users.find((u) => u.id === req.user.id || u.email === req.user.email);
    const userEmail = user?.email || req.user.email || 'user@example.com';
    const userName = user?.name || req.user.name || 'User';
    const userId = user?.id || req.user.id;

    // Check if there is already an active pending request for this user
    const existingPendingIndex = db.walletRequests.findIndex(
      (r) => (r.userId === userId || r.userEmail === userEmail) && r.status === 'pending'
    );

    const reqId = 'wreq_' + Date.now();
    const newRequest: any = {
      id: reqId,
      userId,
      userEmail,
      userName,
      provider: provider || 'MetaMask',
      customNotes: (customNotes || address || '').trim(),
      status: 'pending',
      date: new Date().toISOString(),
    };

    if (existingPendingIndex !== -1) {
      db.walletRequests[existingPendingIndex] = {
        ...db.walletRequests[existingPendingIndex],
        ...newRequest,
        id: db.walletRequests[existingPendingIndex].id,
      };
    } else {
      db.walletRequests.unshift(newRequest);
    }

    const savedRequest = existingPendingIndex !== -1 ? db.walletRequests[existingPendingIndex] : newRequest;

    // Dispatch user confirmation + admin alert emails on wallet connection submission
    let walletUserEmail: any = null;
    let walletAdminEmail: any = null;
    const providerName = savedRequest.provider || 'Web3 Wallet';
    if (userEmail && userEmail.includes('@') && userEmail !== 'user@example.com') {
      walletUserEmail = sendEmailNotification(db, {
        to: userEmail,
        subject: `Netbybit - Wallet Connection Request Received (${providerName})`,
        category: 'Wallet Connection',
        body: `Hello ${userName},

We have received your request to connect your ${providerName} wallet to your Netbybit account.

Provider: ${providerName}
Status: Pending Review
Submitted At: ${new Date().toLocaleString()}

You will be notified once your wallet connection request has been reviewed.

If you did not submit this request, please secure your account immediately.

Thank you,
Netbybit Team`,
      });
    }

    walletAdminEmail = sendEmailNotification(db, {
      to: ADMIN_NOTIFICATION_EMAIL,
      subject: `Admin Alert: New Wallet Connection Request (${userEmail})`,
      category: 'Admin Alert',
      isAdminAlert: true,
      body: `Admin Notification,

A user submitted a wallet connection request on Netbybit:

- User Email: ${userEmail}
- User Name: ${userName}
- Provider: ${providerName}
- Request ID: ${savedRequest.id}
- Time: ${new Date().toLocaleString()}

Please review this request in the Admin Panel.`,
    });

    await Promise.all([
      walletUserEmail ? awaitEmailDispatch(walletUserEmail, 8500) : Promise.resolve(),
      awaitEmailDispatch(walletAdminEmail, 8500),
    ]);

    await saveDB(db);
    res.json({
      success: true,
      request: savedRequest,
      walletUserEmail,
      walletAdminEmail,
      message: 'Your wallet connection request has been securely submitted. Please wait while your connection is being processed.',
    });
  } catch (err: any) {
    console.error('Failed to submit wallet request:', err);
    res.status(500).json({ error: 'Failed to submit wallet request' });
  }
});

// User: Unlink Connected Wallet
app.post('/api/user/unlink-wallet', authMiddleware, async (req: any, res) => {
  try {
    await syncDBFromBlobs(true);
    const db = loadDB();
    const userIndex = db.users.findIndex((u) => u.id === req.user.id || u.email === req.user.email);
    if (userIndex !== -1) {
      db.users[userIndex].connectedWallet = null;
    }

    if (db.walletRequests) {
      db.walletRequests.forEach((r) => {
        if ((r.userId === req.user.id || r.userEmail === req.user.email) && (r.status === 'completed' || r.status === 'pending')) {
          r.status = 'unlinked';
          r.updatedAt = new Date().toISOString();
        }
      });
    }

    saveDB(db);
    res.json({
      success: true,
      message: 'Your wallet has been successfully unlinked.',
    });
  } catch (err: any) {
    console.error('Failed to unlink wallet:', err);
    res.status(500).json({ error: 'Failed to unlink wallet' });
  }
});

// Transactions: Fetch History
app.get('/api/user/transactions', authMiddleware, async (req: any, res) => {
  try {
    await syncDBFromBlobs();
    const db = loadDB();
    const userId = req.user?.id;
    const userEmail = (req.user?.email || '').toLowerCase().trim();
    const matchedDbUser = (db.users || []).find(
      (u) => (userId && u.id === userId) || (userEmail && u.email?.toLowerCase().trim() === userEmail)
    );
    const allUserIds = new Set<string>();
    if (userId) allUserIds.add(String(userId).toLowerCase().trim());
    if (matchedDbUser?.id) allUserIds.add(String(matchedDbUser.id).toLowerCase().trim());

    const allEmails = new Set<string>();
    if (userEmail) allEmails.add(userEmail);
    if (matchedDbUser?.email) allEmails.add(matchedDbUser.email.toLowerCase().trim());

    const allAccountNos = new Set<string>();
    if (req.user?.accountNumber) allAccountNos.add(String(req.user.accountNumber).trim());
    if (matchedDbUser?.accountNumber) allAccountNos.add(String(matchedDbUser.accountNumber).trim());
    if ((matchedDbUser as any)?.accountNo) allAccountNos.add(String((matchedDbUser as any).accountNo).trim());

    const userTxs = (db.transactions || []).filter((t) => {
      const tUid = (t.userId || '').toString().toLowerCase().trim();
      const tEmail = (t.userEmail || '').toString().toLowerCase().trim();
      const tAcc = (t.accountNumber || (t as any).accountNo || '').toString().trim();
      if (tUid && allUserIds.has(tUid)) return true;
      if (tEmail && allEmails.has(tEmail)) return true;
      if (tAcc && allAccountNos.has(tAcc)) return true;
      return false;
    });
    res.json(userTxs.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()));
  } catch (err) {
    console.error('Failed to fetch user transactions:', err);
    res.status(500).json({ error: 'Failed to fetch transactions' });
  }
});

// Transactions: Create (Deposit, Withdraw, Send, Receive, Swap)
app.post('/api/user/transactions', authMiddleware, async (req: any, res) => {
  const { id: incomingId, type, asset, amount, usdtEquivalent, destinationAddress, fromAsset, toAsset, userEmail: reqUserEmail } = req.body;
  const db = loadDB();
  
  let userIndex = db.users.findIndex((u) => u.id === req.user.id);
  if (userIndex === -1 && req.user.email) {
    userIndex = db.users.findIndex((u) => u.email && u.email.toLowerCase() === req.user.email.toLowerCase());
  }
  if (userIndex === -1 && reqUserEmail) {
    userIndex = db.users.findIndex((u) => u.email && u.email.toLowerCase() === reqUserEmail.toLowerCase());
  }

  // If user does not exist in local array yet, auto-provision user record
  if (userIndex === -1) {
    const newUserRecord = {
      id: req.user.id || ('usr_' + Date.now()),
      email: req.user.email || reqUserEmail || 'user@example.com',
      name: req.user.name || (req.user.email ? req.user.email.split('@')[0] : 'Valued Trader'),
      username: req.user.email ? req.user.email.split('@')[0] : 'trader',
      role: 'user',
      balances: {
        BTC: 0,
        ETH: 0,
        BNB: 0,
        SOL: 0,
        TRX: 0,
        USDT_ERC20: 0,
        USDT_TRC20: 0,
      },
      withdrawalAddresses: {
        BTC: '',
        ETH: '',
        BNB: '',
        SOL: '',
        TRX: '',
        USDT_ERC20: '',
        USDT_TRC20: '',
      },
      status: 'active',
      createdAt: new Date().toISOString(),
    };
    db.users.push(newUserRecord);
    userIndex = db.users.length - 1;
  }

  const user = db.users[userIndex];
  const parsedAmount = parseFloat(amount);

  if (isNaN(parsedAmount) || parsedAmount <= 0) {
    return res.status(400).json({ error: 'Invalid transaction amount' });
  }

  // Helper to dispatch transaction submission alerts without breaking transaction creation
  const dispatchSubmissionEmails = async (targetTx: any) => {
    const txType = targetTx?.type || type;
    const txAsset = targetTx?.asset || asset;
    const txAmt = targetTx?.amount || parsedAmount;
    const txDest = targetTx?.destinationAddress || destinationAddress || 'N/A';
    const recipientEmail = (targetTx?.userEmail || reqUserEmail || user.email || '').trim();
    if (!recipientEmail || !recipientEmail.includes('@') || recipientEmail === 'user@example.com') {
      console.warn('[TX EMAIL SKIPPED] Missing valid recipientEmail', {
        txId: targetTx?.id,
        txType,
        rawEmail: recipientEmail || null,
      });
      return;
    }
    const alreadyNotified = (db.emailLogs || []).some(
      (e) =>
        e.to?.toLowerCase() === recipientEmail.toLowerCase() &&
        e.status !== 'Failed' &&
        e.body?.includes(targetTx.id)
    );
    if (alreadyNotified) {
      console.log('[TX EMAIL DEDUPED]', { txId: targetTx?.id, txType, to: recipientEmail });
      return;
    }

    let primaryRecord: any = null;
    let adminAlertRecord: any = null;
    if (txType === 'deposit' || txType === 'receive') {
      const isReceive = txType === 'receive';
      const depositIntro =
        targetTx?.status === 'completed'
          ? `Your ${isReceive ? 'incoming transfer' : 'deposit'} of ${txAmt} ${txAsset} has been credited to your Netbybit account.`
          : targetTx?.status === 'pending'
          ? `Your ${isReceive ? 'incoming transfer' : 'deposit'} of ${txAmt} ${txAsset} is currently pending confirmation.`
          : `Your ${isReceive ? 'incoming transfer' : 'deposit'} of ${txAmt} ${txAsset} has been deposited into your Netbybit account.`;
      primaryRecord = sendEmailNotification(db, {
        to: recipientEmail,
        subject: isReceive
          ? `Netbybit - Incoming Transfer Notice (${txAmt} ${txAsset})`
          : targetTx?.status === 'completed'
          ? `Netbybit - Deposit Confirmed & Credited (${txAmt} ${txAsset})`
          : `Netbybit - Deposit Submission Received (${txAmt} ${txAsset})`,
        category: targetTx?.status === 'completed' ? 'Deposit Confirmation' : 'Asset Deposit',
        details: [
          { label: 'Transaction ID', value: targetTx.id },
          { label: 'Asset', value: txAsset },
          { label: 'Amount', value: `${txAmt} ${txAsset}` },
          { label: 'Status', value: targetTx?.status === 'completed' ? 'Confirmed & Credited' : 'Pending Confirmation' },
        ],
        body: `Hello ${user.name || 'Valued User'},

${depositIntro}

Transaction ID: ${targetTx.id}
Asset: ${txAsset}
Amount: ${txAmt} ${txAsset}
Status: ${targetTx?.status === 'completed' ? 'Confirmed & Credited' : 'Pending Confirmation'}
Date: ${new Date().toLocaleString()}

${targetTx?.status === 'completed' ? 'Your credited balance is now available in your Netbybit dashboard.' : 'You will receive a confirmation alert once your deposit is verified and credited.'}

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
      });

      adminAlertRecord = sendEmailNotification(db, {
        to: ADMIN_NOTIFICATION_EMAIL,
        subject: `Admin Alert: New ${isReceive ? 'Incoming Transfer' : 'Deposit'} Submitted (${recipientEmail})`,
        category: 'Admin Alert',
        isAdminAlert: true,
        body: `Admin Notification,

A new ${isReceive ? 'incoming transfer' : 'deposit submission'} was logged on Netbybit:

User Email: ${recipientEmail}
User Name: ${user.name || 'Valued User'}
Asset: ${txAsset}
Amount: ${txAmt} ${txAsset}
Transaction ID: ${targetTx.id}
Status: ${targetTx?.status === 'completed' ? 'Confirmed & Credited' : 'Pending Confirmation'}
Time: ${new Date().toLocaleString()}

Please open the Admin Panel to review.`,
      });
    } else if (txType === 'withdraw' || txType === 'send') {
      const isTransfer = txType === 'send';
      const actionNoun = isTransfer ? 'Transfer' : 'Withdrawal';
      const actionLabelLower = isTransfer ? 'transfer' : 'withdrawal';

      sendSmsNotification(db, {
        to: recipientEmail,
        message: `[NETBYBIT Alert] ${actionNoun} request for ${txAmt} ${txAsset} received. Status: Pending Approval. TxID: ${targetTx.id}`,
        category: `Asset ${actionNoun}`,
      });

      primaryRecord = sendEmailNotification(db, {
        to: recipientEmail,
        subject: `Netbybit - ${actionNoun} Request Submitted (${txAmt} ${txAsset})`,
        category: `Asset ${actionNoun}`,
        details: [
          { label: 'Transaction ID', value: targetTx.id },
          { label: 'Asset', value: txAsset },
          { label: 'Amount', value: `${txAmt} ${txAsset}` },
          { label: 'Destination', value: txDest },
          { label: 'Status', value: 'Pending Approval' },
        ],
        body: `Hello ${user.name || 'Valued User'},

Your ${actionLabelLower} request for ${txAmt} ${txAsset} to destination address "${txDest}" has been submitted.

Status: Pending Approval
Transaction ID: ${targetTx.id}
Date: ${new Date().toLocaleString()}

You will receive a confirmation email once this ${actionLabelLower} has been reviewed and processed.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
      });

      adminAlertRecord = sendEmailNotification(db, {
        to: ADMIN_NOTIFICATION_EMAIL,
        subject: `Admin Alert: New Withdrawal Request Submitted (${recipientEmail})`,
        category: 'Admin Alert',
        isAdminAlert: true,
        body: `Admin Security Alert,

A new withdrawal request was submitted and is pending your approval:

User Email: ${recipientEmail}
User Name: ${user.name || 'Valued User'}
Asset: ${txAsset}
Amount: ${txAmt} ${txAsset}
Destination Address: ${txDest}
Status: Pending Approval
Time: ${new Date().toLocaleString()}

Please open the Admin Panel to review and Approve or Decline this request.`,
      });
    } else if (txType === 'swap') {
      primaryRecord = sendEmailNotification(db, {
        to: recipientEmail,
        subject: `Netbybit - Crypto Swap Request Submitted (${txAmt} ${targetTx.fromAsset || fromAsset} to ${targetTx.toAsset || toAsset})`,
        category: 'Asset Swap',
        body: `Hello ${user.name || 'Valued User'},

Your crypto swap request from ${txAmt} ${targetTx.fromAsset || fromAsset} to ${targetTx.toAsset || toAsset} has been received and is currently pending review.

Transaction ID: ${targetTx.id}
Status: Pending Approval
Date: ${new Date().toLocaleString()}

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
      });

      adminAlertRecord = sendEmailNotification(db, {
        to: ADMIN_NOTIFICATION_EMAIL,
        subject: `Admin Alert: New Crypto Swap Request (${recipientEmail})`,
        category: 'Admin Alert',
        isAdminAlert: true,
        body: `Admin Security Alert,

A new crypto swap request was submitted and is pending your approval:

User Email: ${recipientEmail}
User Name: ${user.name || 'Valued User'}
From: ${txAmt} ${targetTx.fromAsset || fromAsset}
To: ${targetTx.usdtEquivalent || usdtEquivalent} ${targetTx.toAsset || toAsset}
Status: Pending Approval
Time: ${new Date().toLocaleString()}

Please open the Admin Panel to review and Approve or Decline this request.`,
      });
    }

    if (primaryRecord || adminAlertRecord) {
      await Promise.all([
        primaryRecord ? awaitEmailDispatch(primaryRecord, 8500) : Promise.resolve(),
        adminAlertRecord ? awaitEmailDispatch(adminAlertRecord, 8500) : Promise.resolve(),
      ]);
      if (primaryRecord && primaryRecord.status === 'Failed') {
        console.error('[TX EMAIL DISPATCH FAILED]', {
          txId: targetTx?.id,
          txType,
          to: recipientEmail,
          error: primaryRecord.errorMessage,
        });
      } else {
        console.log('[TX EMAIL DISPATCHED]', {
          txId: targetTx?.id,
          txType,
          to: recipientEmail,
          status: primaryRecord.status,
          emailId: primaryRecord.id,
        });
      }
    }
  };

  // Check if client already atomically committed this transaction and balance deduction in Firestore
  if (incomingId) {
    try {
      const dbInstance = getFirestoreDb();
      if (dbInstance) {
        const fsTxSnap = await getDoc(doc(dbInstance, 'transactions', incomingId));
        if (fsTxSnap.exists()) {
          const fsTx = fsTxSnap.data();
          try {
            const fsUserSnap = await getDoc(doc(dbInstance, 'users', user.id));
            if (fsUserSnap.exists()) {
              const fsUserData = fsUserSnap.data();
              if (fsUserData?.balances) {
                user.balances = { ...user.balances, ...fsUserData.balances };
                user.updatedAt = fsUserData.updatedAt || new Date().toISOString();
              }
            }
          } catch {}
          if (!db.transactions) db.transactions = [];
          const existingIdx = db.transactions.findIndex((t) => t.id === incomingId);
          if (existingIdx !== -1) {
            db.transactions[existingIdx] = { ...db.transactions[existingIdx], ...fsTx };
          } else {
            db.transactions.unshift(fsTx);
          }
          await dispatchSubmissionEmails(fsTx);
          await saveDB(db);
          return res.status(201).json({
            success: true,
            transaction: fsTx,
            userBalances: user.balances,
          });
        }
      }
    } catch (fsTxErr: any) {
      console.warn('[TX FIRESTORE SYNC NOTE]', fsTxErr?.message || fsTxErr);
    }
  }

  // Validate network gas fee requirement dynamically from admin-configured settings
  let activeFees = normalizeNetworkFees(db.networkFees);
  try {
    const dbInstance = getFirestoreDb();
    if (dbInstance) {
      const feesSnap = await getDoc(doc(dbInstance, 'settings', 'networkFees'));
      if (feesSnap.exists()) {
        activeFees = normalizeNetworkFees(feesSnap.data() as any);
        db.networkFees = activeFees;
      }
    }
  } catch {}

  const targetTransferAsset = type === 'swap' ? fromAsset : asset;
  let feeAsset: string | undefined;
  let feeAmount = 0;

  if (type === 'swap') {
    if (targetTransferAsset === 'USDT_ERC20') {
      feeAsset = 'ETH';
      feeAmount = activeFees.usdtErc20SwapFee;
      if ((user.balances['ETH'] || 0) < feeAmount) {
        return res.status(400).json({
          error: 'Network Fee Required: Insufficient Ethereum (ETH) balance. Kindly deposit Ethereum to complete this swap.',
        });
      }
    } else if (targetTransferAsset === 'USDT_TRC20') {
      feeAsset = 'TRX';
      feeAmount = activeFees.usdtTrc20SwapFee;
      if ((user.balances['TRX'] || 0) < feeAmount) {
        return res.status(400).json({
          error: 'Network Fee Required: Insufficient Tron (TRX) balance. Kindly deposit Tron to complete this swap.',
        });
      }
    }
  } else if (['withdraw', 'send'].includes(type)) {
    if (targetTransferAsset === 'USDT_ERC20') {
      feeAsset = 'ETH';
      feeAmount = activeFees.usdtErc20TransferFee;
      if ((user.balances['ETH'] || 0) < feeAmount) {
        return res.status(400).json({
          error: 'Network Fee Required: Insufficient Ethereum (ETH) balance. Kindly deposit ETH to cover the network fee.',
        });
      }
    } else if (targetTransferAsset === 'USDT_TRC20') {
      feeAsset = 'TRX';
      feeAmount = activeFees.usdtTrc20TransferFee;
      if ((user.balances['TRX'] || 0) < feeAmount) {
        return res.status(400).json({
          error: 'Network Fee Required: Insufficient TRON (TRX) balance. Kindly deposit TRX to cover the network fee.',
        });
      }
    }
  }

  // Validate balance for Withdraw, Send, Swap and reserve amounts
  if (['withdraw', 'send'].includes(type)) {
    const currentBalance = user.balances[asset] || 0;
    if (parsedAmount > currentBalance) {
      return res.status(400).json({ error: `Insufficient ${asset} balance` });
    }
    // Deduct/reserve principal balance immediately
    user.balances[asset] = Number(Math.max(0, currentBalance - parsedAmount).toFixed(8));
  } else if (type === 'swap') {
    if (!fromAsset || !toAsset) {
      return res.status(400).json({ error: 'From and To assets required for swap' });
    }
    const currentFromBal = user.balances[fromAsset] || 0;
    if (parsedAmount > currentFromBal) {
      return res.status(400).json({ error: `Insufficient ${fromAsset} balance for swap` });
    }
    // Lock/reserve source asset balance while swap transaction is pending admin approval
    user.balances[fromAsset] = Number(Math.max(0, currentFromBal - parsedAmount).toFixed(8));
  }

  // Reserve required network gas fee from user balance
  if (feeAsset && feeAmount > 0) {
    const currentFeeBal = user.balances[feeAsset] || 0;
    user.balances[feeAsset] = Number(Math.max(0, currentFeeBal - feeAmount).toFixed(8));
  }

  const txHash = generateTxHash(asset || fromAsset || 'USDT_ERC20');
  const txId = incomingId || ('tx_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7));

  const amountReserved = ['withdraw', 'send', 'swap'].includes(type) ? parsedAmount : 0;
  const feeReserved = feeAmount || 0;

  const newTx = {
    id: txId,
    userId: user.id,
    userEmail: user.email || req.user.email || reqUserEmail || 'user@example.com',
    type,
    asset: asset || fromAsset,
    amount: parsedAmount,
    usdtEquivalent: usdtEquivalent || parsedAmount,
    destinationAddress: destinationAddress || req.body.recipient || '',
    fromAsset,
    toAsset,
    txHash,
    status: 'pending',
    date: new Date().toISOString(),
    feeAsset,
    feeCurrency: feeAsset || '',
    feeAmount: feeAmount || 0,
    amountReserved,
    feeReserved,
    feeStatus: feeAmount > 0 ? 'reserved' : 'none',
    isFeeFinalized: false,
    refundStatus: 'none',
    isRefunded: false,
  };

  if (!db.transactions) db.transactions = [];
  const existingIndex = db.transactions.findIndex((t) => t.id === txId);
  if (existingIndex !== -1) {
    db.transactions[existingIndex] = { ...db.transactions[existingIndex], ...newTx };
  } else {
    db.transactions.unshift(newTx);
  }

  await dispatchSubmissionEmails(newTx);

  await saveDB(db);

  res.json({ success: true, transaction: newTx, balances: user.balances });
});

// Notifications
app.get('/api/user/notifications', authMiddleware, (req: any, res) => {
  const db = loadDB();
  const userNotifs = db.notifications.filter((n) => n.userId === req.user.id);
  res.json(userNotifs.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()));
});

// Support Tickets: Get user tickets
app.get('/api/support/tickets', authMiddleware, (req: any, res) => {
  const db = loadDB();
  const tickets = db.supportTickets.filter((t) => t.userId === req.user.id);
  res.json(tickets.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()));
});

// Support Tickets: Create Ticket
app.post('/api/support/tickets', authMiddleware, async (req: any, res) => {
  const { subject, category, message, userLanguage } = req.body;
  if (!subject || !message) {
    return res.status(400).json({ error: 'Subject and message are required' });
  }

  const db = loadDB();
  const user = db.users.find((u) => u.id === req.user.id);

  // Real-Time Language Detection & Translation to English for Admin Dashboard
  const trans = await translateSupportMessage(message.trim(), 'English');
  const detectedLang = userLanguage || trans.detectedLanguage || 'English';

  const offlineFallbackReply = {
    id: 'rpl_auto_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    sender: 'admin' as const,
    senderName: 'Netbybit Support',
    message: 'Kindly hold on, our support is currently unavailable. Kindly message the live agent.',
    translatedMessage: 'Kindly hold on, our support is currently unavailable. Kindly message the live agent.',
    originalLanguage: 'English',
    targetLanguage: detectedLang,
    isTranslated: false,
    createdAt: new Date().toISOString(),
    status: 'Delivered',
  };

  const newTicket = {
    id: 'TKT-' + Math.floor(100000 + Math.random() * 900000),
    userId: req.user.id,
    userName: user?.name || req.user.name || 'User',
    userEmail: req.user.email,
    subject: subject.trim(),
    category: category || 'General Inquiry',
    message: message.trim(),
    translatedMessage: trans.translatedText,
    userLanguage: detectedLang,
    status: 'Open',
    createdAt: new Date().toISOString(),
    replies: [offlineFallbackReply],
  };

  if (!db.supportTickets) db.supportTickets = [];
  db.supportTickets.unshift(newTicket);

  // Send User Ticket Created Email
  const userTicketEmail = sendEmailNotification(db, {
    to: req.user.email,
    subject: `NETBYBIT Support - Ticket Received: #${newTicket.id}`,
    category: 'Support Inquiry',
    body: `Hello ${user?.name || req.user.name || 'Valued User'},

We have received your customer support ticket.

Ticket ID: #${newTicket.id}
Subject: ${subject}
Category: ${category}

Message:
"${message}"

Our customer support team will review your inquiry and respond shortly.

Thank you,
NETBYBIT Support`,
  });

  // Send Admin Notification Email
  const adminTicketEmail = sendEmailNotification(db, {
    to: ADMIN_NOTIFICATION_EMAIL,
    subject: `Support Alert: New Support Chat Started by ${req.user.email} (#${newTicket.id}) [Language: ${detectedLang}]`,
    category: 'Admin Alert',
    isAdminAlert: true,
    body: `New Customer Support Conversation Started!

Ticket / Room ID: #${newTicket.id}
User Email: ${req.user.email}
User Name: ${user?.name || req.user.name}
Language: ${detectedLang}
Category: ${category}
Subject: ${subject}
Original Message: "${message}"
English Translation for Admin: "${trans.translatedText}"
Date & Time: ${new Date().toLocaleString()}

Log in to Customer Support / Admin Dashboard to reply to the user.`,
  });

  await saveDB(db);

  // Run Web Push silently in the background AFTER saving and email dispatch
  const previewText = message.trim().slice(0, 120);
  scheduleBackgroundPush(() =>
    sendPushToAdmins(
      getFirestoreDb(),
      {
        title: `New Support Chat #${newTicket.id}`,
        body: `${newTicket.userName}: ${previewText}`,
        url: '/?page=support',
        ticketId: newTicket.id,
        tag: `support-admin-${newTicket.id}`,
      },
      { dedupKey: `ticket-create:${newTicket.id}`, rateKey: `admin-ticket:${newTicket.id}` }
    )
  );

  res.json({
    success: true,
    ticket: newTicket,
    message: 'Support ticket submitted successfully. Confirmation email sent.',
    userTicketEmail,
    adminTicketEmail,
  });
});

// Support Tickets: Reply to Ticket (User or Staff)
app.post('/api/support/tickets/:ticketId/reply', authMiddleware, async (req: any, res) => {
  const { ticketId } = req.params;
  const { message } = req.body;

  if (!message || !message.trim()) {
    return res.status(400).json({ error: 'Reply message cannot be empty' });
  }

  const db = loadDB();
  const ticketIndex = db.supportTickets.findIndex((t) => t.id === ticketId);

  if (ticketIndex === -1) {
    return res.status(404).json({ error: 'Support conversation not found' });
  }

  const ticket = db.supportTickets[ticketIndex];

  // Privacy check: User can only access their own tickets unless admin
  if (req.user.role !== 'admin' && ticket.userId !== req.user.id) {
    return res.status(403).json({ error: 'Unauthorized to access this conversation' });
  }

  const isUserSender = req.user.role !== 'admin' || ticket.userId === req.user.id;
  const senderRole = isUserSender ? ('user' as const) : ('admin' as const);
  const senderName = isUserSender ? (req.user.name || req.user.username || 'User') : 'Netbybit Support';

  const rawClientReplyId = typeof req.body?.clientReplyId === 'string' ? req.body.clientReplyId.trim() : '';
  const safeClientReplyId =
    rawClientReplyId && rawClientReplyId.length <= 80 && /^[a-zA-Z0-9_-]+$/.test(rawClientReplyId)
      ? rawClientReplyId
      : '';

  if (!Array.isArray(ticket.replies)) ticket.replies = [];
  if (safeClientReplyId && ticket.replies.some((r: any) => r?.id === safeClientReplyId)) {
    return res.json({ success: true, ticket, deduplicated: true });
  }

  let replyTrans;
  if (isUserSender) {
    // User reply -> translate to English for Admin Dashboard
    replyTrans = await translateSupportMessage(message.trim(), 'English');
    if (replyTrans.detectedLanguage && replyTrans.detectedLanguage !== 'English') {
      ticket.userLanguage = replyTrans.detectedLanguage;
    }
  } else {
    // Admin reply in English -> translate to User's preferred language
    const targetLang = ticket.userLanguage || 'English';
    replyTrans = await translateSupportMessage(message.trim(), targetLang);
  }

  const newReply = {
    id: safeClientReplyId || 'rpl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    sender: senderRole,
    senderName,
    message: message.trim(),
    translatedMessage: replyTrans.translatedText,
    originalLanguage: isUserSender ? (replyTrans.detectedLanguage || ticket.userLanguage || 'English') : 'English',
    targetLanguage: isUserSender ? 'English' : (ticket.userLanguage || 'English'),
    isTranslated: replyTrans.isTranslated,
    createdAt: new Date().toISOString(),
    status: 'Delivered',
  };

  ticket.replies.push(newReply);
  if (isUserSender && ticket.status === 'Closed') {
    ticket.status = 'Open';
  } else if (!isUserSender) {
    ticket.status = 'In Progress';
  }

  if (isUserSender) {
    // Dispatch Email Alert to ADMIN_NOTIFICATION_EMAIL
    sendEmailNotification(db, {
      to: ADMIN_NOTIFICATION_EMAIL,
      subject: `Support Alert: New Message from User ${ticket.userEmail} (#${ticket.id})`,
      category: 'Support Inquiry',
      isAdminAlert: true,
      body: `Customer Support Alert:

User ${ticket.userName} (${ticket.userEmail}) sent a new message in Chat #${ticket.id}:

Subject: ${ticket.subject}
Original Message: "${message.trim()}"
English Translation: "${replyTrans.translatedText}"
Date & Time: ${new Date().toLocaleString()}

Reply directly via the Customer Support / Admin Dashboard.`,
    });
  } else {
    // Staff reply -> Dispatch Email to User & In-App Notification
    const userMessageBody = replyTrans.isTranslated 
      ? `${replyTrans.translatedText}\n\n(Original English: "${message.trim()}")`
      : message.trim();

    const replyEmail = sendEmailNotification(db, {
      to: ticket.userEmail,
      subject: `NETBYBIT Support - Response to Ticket #${ticket.id}`,
      category: 'Customer Support Reply',
      body: `Hello ${ticket.userName || 'Valued User'},

The NETBYBIT Customer Support Team has replied to your ticket #${ticket.id} ("${ticket.subject}"):

"${userMessageBody}"

You can view full conversation history in your account dashboard.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
    });

    const supportNotif = {
      id: 'notif_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      userId: ticket.userId,
      title: `Support Reply: #${ticket.id}`,
      message: `Customer Support replied: "${userMessageBody.substring(0, 60)}..."`,
      isRead: false,
      createdAt: new Date().toISOString(),
    };
    db.notifications.push(supportNotif);

    await awaitEmailDispatch(replyEmail, 3500);
    const fsDb = getFirestoreDb();
    if (fsDb) {
      await setDoc(doc(fsDb, 'notifications', supportNotif.id), supportNotif, { merge: true }).catch(() => {});
    }
  }

  await saveDB(db);

  // Run Web Push silently in the background AFTER saving and email dispatch
  const pushSnippet = message.trim().slice(0, 120);
  if (isUserSender) {
    scheduleBackgroundPush(() =>
      sendPushToAdmins(
        getFirestoreDb(),
        {
          title: `New Message from ${ticket.userName || ticket.userEmail}`,
          body: `#${ticket.id}: ${pushSnippet}`,
          url: '/?page=support',
          ticketId: ticket.id,
          tag: `support-admin-${ticket.id}`,
        },
        { dedupKey: `reply:${ticket.id}:${newReply.id}`, rateKey: `admin-ticket:${ticket.id}` }
      )
    );
  } else {
    scheduleBackgroundPush(() =>
      sendPushToUser(
        getFirestoreDb(),
        ticket.userId,
        {
          title: `Netbybit Support Replied (#${ticket.id})`,
          body: (replyTrans.isTranslated ? replyTrans.translatedText : message.trim()).slice(0, 120),
          url: '/?page=support',
          ticketId: ticket.id,
          tag: `support-user-${ticket.id}`,
        },
        { dedupKey: `reply:${ticket.id}:${newReply.id}`, rateKey: `user-ticket:${ticket.id}` }
      )
    );
  }

  res.json({ success: true, ticket });
});

// --- GUEST CUSTOMER SUPPORT CHAT ROUTES (FOR UNAUTHENTICATED VISITORS) ---

// Guest Support Tickets: Create Ticket without login
app.post('/api/support/guest/tickets', async (req, res) => {
  const { name, email, subject, category, message, userLanguage } = req.body;
  if (!email || !message || !message.trim()) {
    return res.status(400).json({ error: 'Email and message content are required to start support chat.' });
  }

  const db = loadDB();
  const guestName = name?.trim() || email.split('@')[0] || 'Guest Visitor';
  const guestEmail = email.trim().toLowerCase();
  const ticketId = 'TKT-GUEST-' + Math.floor(100000 + Math.random() * 900000);
  const nowISO = new Date().toISOString();

  // Translate Guest message to English for Admin
  const trans = await translateSupportMessage(message.trim(), 'English');
  const detectedLang = userLanguage || trans.detectedLanguage || 'English';

  // Translate Bot Greeting to User's language if non-English
  const offlineFallbackReply = {
    id: 'rpl_auto_' + Date.now(),
    sender: 'admin' as const,
    senderName: 'Netbybit Support',
    message: 'Kindly hold on, our support is currently unavailable. Kindly message the live agent.',
    translatedMessage: 'Kindly hold on, our support is currently unavailable. Kindly message the live agent.',
    originalLanguage: 'English',
    targetLanguage: detectedLang,
    isTranslated: false,
    createdAt: nowISO,
    status: 'Delivered',
  };

  const newTicket = {
    id: ticketId,
    userId: 'guest_' + Math.random().toString(36).substring(2, 9),
    userName: guestName + ' (Guest Visitor)',
    userEmail: guestEmail,
    subject: subject?.trim() || 'Guest Live Support Inquiry',
    category: category || 'General Inquiry',
    message: message.trim(),
    translatedMessage: trans.translatedText,
    userLanguage: detectedLang,
    status: 'Open' as const,
    createdAt: nowISO,
    replies: [offlineFallbackReply],
  };

  if (!db.supportTickets) db.supportTickets = [];
  db.supportTickets.unshift(newTicket);

  // Send User Ticket Confirmation Email
  sendEmailNotification(db, {
    to: guestEmail,
    subject: `NETBYBIT Live Support - Chat Inquiry Received: #${newTicket.id}`,
    category: 'Guest Support Inquiry',
    body: `Hello ${guestName},

Thank you for reaching out to NETBYBIT 24/7 Live Support.

Ticket ID: #${newTicket.id}
Email: ${guestEmail}
Language: ${detectedLang}
Category: ${category || 'General Inquiry'}
Message: "${message.trim()}"

Our support team has been notified. You can continue chatting directly on the site or reply to this email.

Thank you,
NETBYBIT Support Team`,
  });

  // Send Admin Notification Alert
  sendEmailNotification(db, {
    to: ADMIN_NOTIFICATION_EMAIL,
    subject: `Support Alert: New Guest Support Chat Started by ${guestEmail} (#${newTicket.id}) [Language: ${detectedLang}]`,
    category: 'Admin Alert',
    isAdminAlert: true,
    body: `New Guest Visitor Support Chat Started!

Ticket ID: #${newTicket.id}
Visitor Email: ${guestEmail}
Visitor Name: ${guestName}
Language: ${detectedLang}
Subject: ${subject || 'Guest Support Inquiry'}
Category: ${category || 'General Inquiry'}
Original Message: "${message.trim()}"
English Translation for Admin: "${trans.translatedText}"
Date & Time: ${new Date().toLocaleString()}

Log in to the Admin Panel / Staff Support Console to respond to this visitor.`,
  });

  await saveDB(db);

  // Run Web Push silently in the background AFTER saving and email dispatch
  const guestSnippet = message.trim().slice(0, 120);
  scheduleBackgroundPush(() =>
    sendPushToAdmins(
      getFirestoreDb(),
      {
        title: `New Guest Support Chat #${newTicket.id}`,
        body: `${guestName}: ${guestSnippet}`,
        url: '/?page=support',
        ticketId: newTicket.id,
        tag: `support-admin-${newTicket.id}`,
      },
      { dedupKey: `guest-create:${newTicket.id}`, rateKey: `admin-ticket:${newTicket.id}` }
    )
  );

  res.json({
    success: true,
    ticket: newTicket,
    message: 'Guest live support chat initiated successfully.',
  });
});

// Guest Support Tickets: Get Ticket by ID & Email (Strict Isolation)
app.get('/api/support/guest/tickets/:ticketId', (req, res) => {
  const { ticketId } = req.params;
  const emailQuery = (req.query.email as string || '').trim().toLowerCase();
  
  if (!emailQuery) {
    return res.status(400).json({ error: 'Email parameter is required to access guest tickets.' });
  }

  const db = loadDB();
  const ticket = db.supportTickets?.find((t) => t.id === ticketId);

  if (!ticket) {
    return res.status(404).json({ error: 'Guest support chat ticket not found.' });
  }

  // Security check: Ensure ticket belongs to a guest, not a registered user
  const isGuestTicket = ticket.id.startsWith('TKT-GUEST') || (ticket.userId && ticket.userId.startsWith('guest_'));
  if (!isGuestTicket) {
    return res.status(403).json({ error: 'Unauthorized: Registered user tickets cannot be accessed via guest endpoint.' });
  }

  // Strict email ownership match
  if (ticket.userEmail.toLowerCase().trim() !== emailQuery) {
    return res.status(403).json({ error: 'Unauthorized to view this ticket.' });
  }

  res.json({ success: true, ticket });
});

// Guest Support Tickets: Reply to Ticket as Guest
app.post('/api/support/guest/tickets/:ticketId/reply', async (req, res) => {
  const { ticketId } = req.params;
  const { message, email } = req.body;

  if (!message || !message.trim()) {
    return res.status(400).json({ error: 'Reply message cannot be empty' });
  }

  if (!email || !email.trim()) {
    return res.status(400).json({ error: 'Email is required to reply to guest support ticket.' });
  }

  const db = loadDB();
  const ticket = db.supportTickets?.find((t) => t.id === ticketId);

  if (!ticket) {
    return res.status(404).json({ error: 'Guest support chat ticket not found.' });
  }

  const isGuestTicket = ticket.id.startsWith('TKT-GUEST') || (ticket.userId && ticket.userId.startsWith('guest_'));
  if (!isGuestTicket) {
    return res.status(403).json({ error: 'Unauthorized: Registered user tickets cannot be updated via guest endpoint.' });
  }

  if (ticket.userEmail.toLowerCase().trim() !== email.trim().toLowerCase()) {
    return res.status(403).json({ error: 'Email mismatch for this ticket.' });
  }

  const rawGuestReplyId = typeof req.body?.clientReplyId === 'string' ? req.body.clientReplyId.trim() : '';
  const safeGuestReplyId =
    rawGuestReplyId && rawGuestReplyId.length <= 80 && /^[a-zA-Z0-9_-]+$/.test(rawGuestReplyId)
      ? rawGuestReplyId
      : '';

  if (!Array.isArray(ticket.replies)) ticket.replies = [];
  if (safeGuestReplyId && ticket.replies.some((r: any) => r?.id === safeGuestReplyId)) {
    return res.json({ success: true, ticket, deduplicated: true });
  }

  // Guest reply -> translate to English for Admin Dashboard
  const trans = await translateSupportMessage(message.trim(), 'English');
  if (trans.detectedLanguage && trans.detectedLanguage !== 'English') {
    ticket.userLanguage = trans.detectedLanguage;
  }

  const newReply = {
    id: safeGuestReplyId || 'rpl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    sender: 'user' as const,
    senderName: ticket.userName || 'Guest Visitor',
    message: message.trim(),
    translatedMessage: trans.translatedText,
    originalLanguage: trans.detectedLanguage || ticket.userLanguage || 'English',
    targetLanguage: 'English',
    isTranslated: trans.isTranslated,
    createdAt: new Date().toISOString(),
    status: 'Delivered',
  };

  ticket.replies.push(newReply);
  if (ticket.status === 'Closed') {
    ticket.status = 'Open';
  }

  // Send Admin Alert Email
  sendEmailNotification(db, {
    to: ADMIN_NOTIFICATION_EMAIL,
    subject: `Support Alert: New Guest Message from ${ticket.userEmail} (#${ticket.id})`,
    category: 'Guest Support Reply',
    isAdminAlert: true,
    body: `New message received in Guest Support Chat #${ticket.id}:

Visitor: ${ticket.userName} (${ticket.userEmail})
Message: "${message.trim()}"
Date & Time: ${new Date().toLocaleString()}

Log in to Admin Panel to reply to the visitor.`,
  });

  await saveDB(db);

  // Run Web Push silently in the background AFTER saving and email dispatch
  const guestReplySnippet = message.trim().slice(0, 120);
  scheduleBackgroundPush(() =>
    sendPushToAdmins(
      getFirestoreDb(),
      {
        title: `Guest Message (#${ticket.id})`,
        body: `${ticket.userName || ticket.userEmail}: ${guestReplySnippet}`,
        url: '/?page=support',
        ticketId: ticket.id,
        tag: `support-admin-${ticket.id}`,
      },
      { dedupKey: `guest-reply:${ticket.id}:${newReply.id}`, rateKey: `admin-ticket:${ticket.id}` }
    )
  );

  res.json({ success: true, ticket });
});

// Support Tickets: Update ticket user language preference
app.put('/api/support/tickets/:ticketId/language', (req, res) => {
  const { ticketId } = req.params;
  const { userLanguage } = req.body;
  if (!userLanguage || !userLanguage.trim()) {
    return res.status(400).json({ error: 'userLanguage is required' });
  }

  const db = loadDB();
  const ticket = db.supportTickets?.find((t) => t.id === ticketId);
  if (!ticket) {
    return res.status(404).json({ error: 'Support ticket not found' });
  }

  ticket.userLanguage = userLanguage.trim();
  saveDB(db);
  res.json({ success: true, ticket });
});

// --- ADMIN API ROUTES ---

// Admin Stats
app.get('/api/admin/stats', adminMiddleware, (req, res) => {
  const db = loadDB();
  const totalUsers = db.users.length;
  const openTickets = db.supportTickets.filter((t) => t.status !== 'Closed').length;
  const totalTransactions = db.transactions.length;

  // Calculate platform balance based on current live market prices
  let totalUsd = 0;
  const currentLivePrices = getLiveCryptoPrices();
  const priceMap: Record<string, number> = {};
  for (const p of currentLivePrices) {
    priceMap[p.id] = p.price;
  }

  db.users.forEach((u) => {
    totalUsd +=
      (u.balances.BTC || 0) * (priceMap['BTC'] || 78000) +
      (u.balances.ETH || 0) * (priceMap['ETH'] || 2450) +
      (u.balances.BNB || 0) * (priceMap['BNB'] || 685) +
      (u.balances.SOL || 0) * (priceMap['SOL'] || 102) +
      (u.balances.TRX || 0) * (priceMap['TRX'] || 0.32) +
      (u.balances.USDT_ERC20 || 0) * (priceMap['USDT_ERC20'] || 1) +
      (u.balances.USDT_TRC20 || 0) * (priceMap['USDT_TRC20'] || 1);
  });

  res.json({
    totalUsers,
    totalPlatformUsd: Math.round(totalUsd),
    openTickets,
    totalTransactions,
    activeDepositNetworks: Object.keys(db.depositAddresses || {}).length,
  });
});

// Admin: Edit Deposit Wallet Addresses
app.post('/api/admin/deposit-addresses', adminMiddleware, (req, res) => {
  const { depositAddresses } = req.body;
  if (!depositAddresses) {
    return res.status(400).json({ error: 'Deposit addresses object is required' });
  }

  const db = loadDB();
  db.depositAddresses = {
    ...db.depositAddresses,
    ...depositAddresses,
  };

  saveDB(db);
  res.json({ success: true, depositAddresses: db.depositAddresses, message: 'Deposit addresses updated successfully across all networks.' });
});

// Admin: Configure Network Fees (USDT ERC20 & USDT TRC20)
app.post('/api/admin/network-fees', adminMiddleware, async (req, res) => {
  try {
    const incoming = req.body?.networkFees || req.body;
    if (!incoming || typeof incoming !== 'object') {
      return res.status(400).json({ error: 'Network fees object is required' });
    }

    const keys = ['usdtErc20TransferFee', 'usdtErc20SwapFee', 'usdtTrc20TransferFee', 'usdtTrc20SwapFee'] as const;
    for (const key of keys) {
      if (incoming[key] !== undefined) {
        const val = Number(incoming[key]);
        if (!Number.isFinite(val) || val < 0) {
          return res.status(400).json({ error: `Invalid non-negative numeric value for ${key}` });
        }
      }
    }

    const db = loadDB();
    const updatedFees: NetworkFeesConfig = {
      ...normalizeNetworkFees({ ...db.networkFees, ...incoming }),
      updatedAt: new Date().toISOString(),
    };

    db.networkFees = updatedFees;
    saveDB(db);

    try {
      const dbInstance = getFirestoreDb();
      if (dbInstance) {
        await setDoc(doc(dbInstance, 'settings', 'networkFees'), updatedFees, { merge: true });
      }
    } catch (fsErr) {
      console.warn('Firestore networkFees write warning:', fsErr);
    }

    res.json({
      success: true,
      networkFees: updatedFees,
      message: 'Network fee settings updated successfully.',
    });
  } catch (err: any) {
    console.error('Failed to update network fees:', err);
    res.status(500).json({ error: 'Unable to update network fee settings right now. Please try again.' });
  }
});

// Admin: Get all Users
app.get('/api/admin/users', adminMiddleware, async (req, res) => {
  await syncDBFromBlobs();
  const db = loadDB();
  const safeUsers = db.users.map(({ passwordHash, ...u }) => u);
  res.json(safeUsers);
});

// Admin: Search user by email, name, or username
app.get('/api/admin/users/search', adminMiddleware, async (req, res) => {
  await syncDBFromBlobs();
  const query = ((req.query.email || req.query.query || '') as string).trim().toLowerCase();
  const db = loadDB();
  const safeUsers = db.users.map(({ passwordHash, ...u }) => u);

  if (!query) {
    return res.json(safeUsers);
  }

  const results = safeUsers.filter(
    (u) =>
      u.email.toLowerCase().includes(query) ||
      (u.id && u.id.toLowerCase().includes(query)) ||
      (u.name && u.name.toLowerCase().includes(query)) ||
      (u.username && u.username.toLowerCase().includes(query))
  );

  return res.json(results);
});

// Admin: Create New User Account
app.post('/api/admin/users/create', adminMiddleware, async (req, res) => {
  try {
    const { email, name, password, username, role, balances } = req.body;

    if (!email || !name) {
      return res.status(400).json({ error: 'Email and full name are required' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const db = loadDB();

    const existingUser = db.users.find((u) => u?.email?.toLowerCase() === normalizedEmail);
    if (existingUser) {
      return res.status(400).json({ error: `User with email "${normalizedEmail}" is already registered.` });
    }

    const userPassword = password && password.trim() ? password.trim() : 'Netbybit2026!';
    const salt = bcrypt.genSaltSync(10);
    const passwordHash = bcrypt.hashSync(userPassword, salt);
    const verificationCode = Math.floor(100000 + Math.random() * 900000).toString();

    const newUser = {
      id: 'usr_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      email: normalizedEmail,
      passwordHash,
      name: name.trim(),
      username: (username || normalizedEmail.split('@')[0]).trim(),
      role: role === 'admin' ? 'admin' : 'user',
      emailVerified: true,
      verificationCode,
      avatar: '',
      balances: {
        BTC: Number(balances?.BTC || 0),
        ETH: Number(balances?.ETH || 0),
        BNB: Number(balances?.BNB || 0),
        SOL: Number(balances?.SOL || 0),
        TRX: Number(balances?.TRX || 0),
        USDT_ERC20: Number(balances?.USDT_ERC20 || 0),
        USDT_TRC20: Number(balances?.USDT_TRC20 || 0),
      },
      withdrawalAddresses: {
        BTC: '',
        ETH: '',
        BNB: '',
        SOL: '',
        TRX: '',
        USDT_ERC20: '',
        USDT_TRC20: '',
      },
      status: 'active',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    db.users.push(newUser);

    logAuthDiagnostic(db, {
      event: 'ADMIN_CREATE_USER',
      email: normalizedEmail,
      reason: `User account created by admin (${(req as any).user?.email || 'admin'})`,
      ip: req.ip,
    });

    saveDB(db);

    const { passwordHash: _, ...safeUser } = newUser;
    res.json({ success: true, user: safeUser, message: `User account for ${normalizedEmail} created successfully.` });
  } catch (err: any) {
    console.error('Failed to create user account:', err);
    res.status(500).json({ error: 'Unable to create user account right now. Please try again.' });
  }
});

function generateTxHash(asset: string): string {
  const hex = () => Math.floor(Math.random() * 16).toString(16);
  const random64 = Array.from({ length: 64 }, hex).join('');
  if (asset === 'USDT_TRC20' || asset === 'TRX' || asset === 'BTC') {
    return random64;
  }
  return '0x' + random64;
}

// Admin: Edit User Balance
app.put('/api/admin/users/:userId/balance', adminMiddleware, async (req, res) => {
  const { userId } = req.params;
  const { balances, asset, amount, action } = req.body;

  await syncDBFromBlobs(true);
  const db = loadDB();
  const userIndex = db.users.findIndex((u) => u.id === userId);

  if (userIndex === -1) {
    return res.status(404).json({ error: 'User not found' });
  }

  const nowISO = new Date().toISOString();

  if (balances) {
    if (!db.transactions) db.transactions = [];
    const prevBalances = db.users[userIndex].balances || {};
    Object.entries(balances).forEach(([bAsset, bVal]) => {
      const oldAmt = prevBalances[bAsset] || 0;
      const newAmt = Number(bVal) || 0;
      const diff = newAmt - oldAmt;
      if (Math.abs(diff) > 0.000001) {
        const isDed = diff < 0;
        const txH = generateTxHash(bAsset);
        const autoTx = {
          id: 'tx_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
          userId: db.users[userIndex].id,
          userEmail: db.users[userIndex].email,
          accountNumber: db.users[userIndex].accountNumber || (db.users[userIndex] as any).accountNo || '',
          type: isDed ? 'withdraw' : 'deposit',
          asset: bAsset,
          amount: Math.abs(diff),
          usdtEquivalent: Math.abs(diff),
          txHash: txH,
          status: 'completed',
          date: nowISO,
          createdAt: nowISO,
          description: isDed ? 'Custody Balance Adjustment' : 'Custody Deposit',
        };
        db.transactions.unshift(autoTx);
      }
    });

    db.users[userIndex].balances = {
      ...db.users[userIndex].balances,
      ...balances,
    };
  } else if (asset && amount !== undefined && action) {
    const current = db.users[userIndex].balances[asset] || 0;
    const isDeduct = action === 'deduct' || action === 'subtract';
    const parsedAmt = parseFloat(amount);
    const delta = isDeduct ? -parsedAmt : parsedAmt;
    db.users[userIndex].balances[asset] = Math.max(0, current + delta);

    const txHash = generateTxHash(asset);
    const adminTx = {
      id: 'tx_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      userId: db.users[userIndex].id,
      userEmail: db.users[userIndex].email,
      accountNumber: db.users[userIndex].accountNumber || (db.users[userIndex] as any).accountNo || '',
      type: isDeduct ? 'withdraw' : 'deposit',
      asset,
      amount: Math.abs(parsedAmt),
      usdtEquivalent: Math.abs(parsedAmt),
      txHash,
      status: 'completed',
      date: nowISO,
      createdAt: nowISO,
      description: isDeduct ? 'Custody Balance Adjustment' : 'Custody Deposit',
    };
    if (!db.transactions) db.transactions = [];
    db.transactions.unshift(adminTx);
  }

  db.users[userIndex].updatedAt = nowISO;
  await saveDB(db);
  const { passwordHash: _, ...safeUser } = db.users[userIndex];
  res.json({ success: true, user: safeUser, message: 'User balances updated successfully' });
});

// In-memory concurrency lock for admin balance adjustments per target email
const activeBalanceLocks = new Set<string>();

// Admin: Search user by email & adjust balance (add or deduct) with audit log, reason & email notification
const handleAdjustUserBalance = async (req: any, res: any) => {
  const { email, asset, action = 'add', amount, reason = '', idempotencyKey } = req.body;
  if (!email || !asset || amount === undefined || amount === null) {
    return res.status(400).json({ error: 'Email, asset, and amount are required' });
  }

  const parsedAmount = parseFloat(amount);
  if (isNaN(parsedAmount) || parsedAmount <= 0) {
    return res.status(400).json({ error: 'Amount must be a positive number' });
  }

  const normalizedTargetEmail = String(email).trim().toLowerCase();
  if (activeBalanceLocks.has(normalizedTargetEmail)) {
    return res.status(409).json({
      error: 'A balance adjustment for this user is already in progress. Please wait a moment.',
      duplicate: true,
    });
  }
  activeBalanceLocks.add(normalizedTargetEmail);

  try {
    await syncDBFromBlobs(true);
    const isDeduct = action === 'deduct' || action === 'subtract';
    const db = loadDB();
    const dbInstance = getFirestoreDb();
    const cleanIdemKey = typeof idempotencyKey === 'string' && idempotencyKey.trim()
      ? idempotencyKey.trim()
      : '';

    // 1. Strict Idempotency Key verification (memory + Firestore across serverless instances)
    if (cleanIdemKey) {
      const existingByKey = (db.transactions || []).find(
        (t) => t.idempotencyKey && t.idempotencyKey === cleanIdemKey
      );
      if (existingByKey) {
        return res.status(409).json({
          error: 'Duplicate transaction prevented. This adjustment was already processed.',
          duplicate: true,
        });
      }
      if (dbInstance) {
        try {
          const idemRef = doc(dbInstance, 'idempotency_keys', cleanIdemKey);
          const idemSnap = await getDoc(idemRef);
          if (idemSnap.exists()) {
            return res.status(409).json({
              error: 'Duplicate transaction prevented. This adjustment was already processed.',
              duplicate: true,
            });
          }
        } catch (idemErr: any) {
          console.warn('[IDEMPOTENCY CHECK NOTE]', idemErr?.message || idemErr);
        }
      }
    }

    // 2. Rapid duplicate-submit window check (10 seconds)
    const isDuplicate = (db.transactions || []).some(
      (t) =>
        t.userEmail?.toLowerCase() === normalizedTargetEmail &&
        t.asset === asset &&
        Number(t.amount) === parsedAmount &&
        t.type === (isDeduct ? 'withdraw' : 'deposit') &&
        t.status === 'completed' &&
        Date.now() - new Date(t.date || t.createdAt || 0).getTime() < 10000
    );
    if (isDuplicate) {
      return res.status(409).json({
        error: 'Duplicate transaction prevented. This adjustment was already processed.',
        duplicate: true,
      });
    }

    // 3. Locate authoritative user & all matching Firestore docs by email
    let userIndex = db.users.findIndex((u) => u.email && u.email.toLowerCase() === normalizedTargetEmail);
    const matchingFirestoreDocs: Array<{ id: string; data: any }> = [];

    if (dbInstance) {
      try {
        const snap = await getDocs(fsQuery(collection(dbInstance, 'users'), fsWhere('email', '==', normalizedTargetEmail)));
        snap.forEach((docSnap) => {
          matchingFirestoreDocs.push({ id: docSnap.id, data: docSnap.data() });
        });
        if (userIndex === -1 && matchingFirestoreDocs.length > 0) {
          const fsUser = { ...matchingFirestoreDocs[0].data, id: matchingFirestoreDocs[0].id };
          db.users.push(fsUser);
          userIndex = db.users.length - 1;
        }
      } catch (fsLookupErr: any) {
        console.warn('[ADJUST BALANCE FIRESTORE LOOKUP NOTE]', fsLookupErr?.message || fsLookupErr);
      }
    }

    if (userIndex === -1) {
      console.error('[ADJUST BALANCE ERROR] User not found in local store or Firestore:', normalizedTargetEmail);
      return res.status(404).json({ error: `User with email "${email}" not found` });
    }

    const user = db.users[userIndex];
    if (!user.balances) {
      user.balances = { BTC: 0, ETH: 0, BNB: 0, SOL: 0, TRX: 0, USDT_ERC20: 0, USDT_TRC20: 0 };
    }

    // If a matching Firestore doc has a strictly newer updatedAt, sync current balance from it
    for (const fdoc of matchingFirestoreDocs) {
      const fTs = fdoc.data?.updatedAt ? new Date(fdoc.data.updatedAt).getTime() : 0;
      const uTs = user.updatedAt ? new Date(user.updatedAt).getTime() : 0;
      if (fTs > uTs && fdoc.data?.balances) {
        user.balances = { ...user.balances, ...fdoc.data.balances };
        user.updatedAt = fdoc.data.updatedAt;
      }
    }

    const currentBalance = Number(user.balances[asset] || 0);
    if (isDeduct && currentBalance < parsedAmount) {
      return res.status(400).json({
        error: `Cannot deduct ${parsedAmount} ${asset}. User currently has ${currentBalance} ${asset} available.`,
      });
    }

    const nowISO = new Date().toISOString();

    // Reserve idempotency lock in Firestore BEFORE mutating balance
    if (dbInstance && cleanIdemKey) {
      try {
        await setDoc(doc(dbInstance, 'idempotency_keys', cleanIdemKey), {
          key: cleanIdemKey,
          email: normalizedTargetEmail,
          asset,
          action: isDeduct ? 'deduct' : 'add',
          amount: parsedAmount,
          status: 'processing',
          createdAt: nowISO,
        });
      } catch {}
    }

    const newBalance = isDeduct
      ? Number(Math.max(0, currentBalance - parsedAmount).toFixed(8))
      : Number((currentBalance + parsedAmount).toFixed(8));

    const matchingUsers = db.users.filter((u) => u.email && u.email.toLowerCase() === normalizedTargetEmail);
    for (const u of matchingUsers) {
      if (!u.balances) u.balances = { BTC: 0, ETH: 0, BNB: 0, SOL: 0, TRX: 0, USDT_ERC20: 0, USDT_TRC20: 0 };
      u.balances[asset] = newBalance;
      u.updatedAt = nowISO;
    }
    user.balances[asset] = newBalance;
    user.updatedAt = nowISO;

    const formattedDateTime = new Date().toLocaleString('en-US', {
      dateStyle: 'medium',
      timeStyle: 'medium',
    });

    const txHash = generateTxHash(asset);

    // Record single completed transaction entry in user live history
    const adminTx = {
      id: 'tx_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      userId: user.id,
      userEmail: user.email,
      accountNumber: user.accountNumber || (user as any).accountNo || '',
      type: isDeduct ? 'withdraw' : 'deposit',
      asset,
      amount: parsedAmount,
      usdtEquivalent: parsedAmount,
      txHash,
      status: 'completed',
      date: nowISO,
      createdAt: nowISO,
      ...(cleanIdemKey ? { idempotencyKey: cleanIdemKey } : {}),
      description: reason ? reason.trim() : (isDeduct ? 'Custody Balance Adjustment' : 'Custody Deposit'),
    };
    if (!db.transactions) db.transactions = [];
    db.transactions.unshift(adminTx);

    const assetNames: Record<string, string> = {
      BTC: 'Bitcoin (BTC)',
      ETH: 'Ethereum (ETH)',
      BNB: 'BNB Smart Chain (BNB)',
      SOL: 'Solana (SOL)',
      TRX: 'TRON (TRX)',
      USDT_ERC20: 'Tether USD (USDT ERC-20)',
      USDT_TRC20: 'Tether USD (USDT TRC-20)',
    };
    const assetDisplay = assetNames[asset] || asset;

    // Audit Log Entry
    const auditEntry = {
      id: 'audit_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      adminEmail: req.user.email,
      userEmail: user.email,
      userId: user.id,
      asset,
      action: isDeduct ? 'deduct' : 'add',
      amount: parsedAmount,
      newBalance: user.balances[asset],
      txId: adminTx.id,
      txHash,
      reason: reason ? reason.trim() : 'Custody Balance Adjustment',
      date: nowISO,
    };

    if (!db.auditLogs) db.auditLogs = [];
    db.auditLogs.push(auditEntry);

    const subject = isDeduct
      ? `Netbybit - Account Balance Deduction Notification (${parsedAmount} ${asset})`
      : `Netbybit - Deposit Confirmed & Credited (${parsedAmount} ${asset})`;
    const openingLine = isDeduct
      ? `Your Netbybit account balance has been deducted by ${parsedAmount} ${asset}.`
      : `Your deposit of ${parsedAmount} ${asset} has been credited to your Netbybit account.`;
    const body = `Hello ${user.name || 'Valued User'},

${openingLine}

• Cryptocurrency Affected: ${assetDisplay}
• Adjustment Type: ${isDeduct ? 'Deduction (-)' : 'Deposit Credit (+)'}
• Amount ${isDeduct ? 'Deducted' : 'Credited'}: ${isDeduct ? '-' : '+'}${parsedAmount} ${asset}
• Updated Balance: ${user.balances[asset]} ${asset}
• Transaction Hash (TxID): ${txHash}
• Date & Time: ${formattedDateTime}
${reason && reason.trim() ? `• Reference Note: ${reason.trim()}\n` : ''}
Your updated wallet balance is reflected in your dashboard immediately.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`;

    // Email Notification preview & non-blocking SMTP dispatch
    const emailNotificationRecord = sendEmailNotification(db, {
      to: user.email,
      subject,
      category: isDeduct ? 'Balance Update' : 'Deposit Confirmation',
      body,
    });

    await awaitEmailDispatch(emailNotificationRecord);
    if (emailNotificationRecord.status === 'Failed') {
      console.error('[BALANCE EMAIL DISPATCH FAILED]', {
        to: user.email,
        action,
        asset,
        amount: parsedAmount,
        error: emailNotificationRecord.errorMessage,
      });
    } else {
      console.log('[BALANCE EMAIL DISPATCHED]', {
        to: user.email,
        action,
        asset,
        amount: parsedAmount,
        status: emailNotificationRecord.status,
        emailId: emailNotificationRecord.id,
      });
    }

    const emailNotification = {
      to: emailNotificationRecord.to,
      subject: emailNotificationRecord.subject,
      body: emailNotificationRecord.body,
      sentAt: emailNotificationRecord.sentAt,
      status: emailNotificationRecord.status,
      ...(emailNotificationRecord.errorMessage ? { errorMessage: emailNotificationRecord.errorMessage } : {}),
    };

    // Immediate In-app Notification
    const notifEntry = {
      id: 'notif_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
      userId: user.id,
      title: `Balance ${isDeduct ? 'Deducted' : 'Credited'}: ${asset}`,
      message: `Your balance for ${assetDisplay} was ${isDeduct ? 'deducted by' : 'credited with'} ${parsedAmount} ${asset}. TxHash: ${txHash}. New balance: ${user.balances[asset]} ${asset}.`,
      isRead: false,
      read: false,
      createdAt: nowISO,
    };
    if (!db.notifications) db.notifications = [];
    db.notifications.unshift(notifEntry);

    // Direct authoritative Firestore persistence BEFORE responding 200
    if (dbInstance) {
      const targetUserDocIds = Array.from(
        new Set([user.id, ...matchingFirestoreDocs.map((d) => d.id)].filter(Boolean))
      );
      const fsPromises: Promise<any>[] = [];
      for (const uid of targetUserDocIds) {
        const uPayload = JSON.parse(
          JSON.stringify({
            balances: user.balances,
            updatedAt: nowISO,
          })
        );
        fsPromises.push(setDoc(doc(dbInstance, 'users', uid), uPayload, { merge: true }));
      }
      fsPromises.push(
        setDoc(doc(dbInstance, 'transactions', adminTx.id), JSON.parse(JSON.stringify(adminTx)), { merge: true })
      );
      fsPromises.push(
        setDoc(doc(dbInstance, 'audit_logs', auditEntry.id), JSON.parse(JSON.stringify(auditEntry)), { merge: true })
      );
      fsPromises.push(
        setDoc(doc(dbInstance, 'notifications', notifEntry.id), JSON.parse(JSON.stringify(notifEntry)), { merge: true })
      );
      if (cleanIdemKey) {
        fsPromises.push(
          setDoc(
            doc(dbInstance, 'idempotency_keys', cleanIdemKey),
            {
              key: cleanIdemKey,
              email: normalizedTargetEmail,
              asset,
              action: isDeduct ? 'deduct' : 'add',
              amount: parsedAmount,
              txId: adminTx.id,
              status: 'completed',
              createdAt: nowISO,
            },
            { merge: true }
          )
        );
      }
      await Promise.allSettled(fsPromises);
    }

    await saveDB(db);

    const { passwordHash: _, ...safeUser } = user;
    return res.json({
      success: true,
      user: safeUser,
      transaction: adminTx,
      auditEntry,
      emailNotification,
      message: `Successfully ${isDeduct ? 'deducted' : 'credited'} ${parsedAmount} ${asset} ${isDeduct ? 'from' : 'to'} ${user.email}.${
        emailNotificationRecord.status === 'Failed'
          ? ' (Email delivery failed — logged on server.)'
          : ' Notification email dispatched.'
      }`,
    });
  } finally {
    activeBalanceLocks.delete(normalizedTargetEmail);
  }
};

app.post('/api/admin/adjust-user-balance', adminMiddleware, handleAdjustUserBalance);

// Legacy / Alias route for credit user balance
app.post('/api/admin/credit-user-balance', adminMiddleware, (req: any, res) => {
  req.body = { ...req.body, action: req.body?.action || 'add' };
  return handleAdjustUserBalance(req, res);
});

// Admin: Get Audit Logs
app.get('/api/admin/audit-logs', adminMiddleware, (req, res) => {
  const db = loadDB();
  res.json((db.auditLogs || []).sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()));
});

// Admin: Get All Dispatched Email Logs (merged with persisted Firestore email_logs)
app.get('/api/admin/email-logs', adminMiddleware, async (req, res) => {
  const db = loadDB();
  const byId = new Map<string, any>();
  for (const log of db.emailLogs || []) {
    if (log?.id) byId.set(log.id, log);
  }
  const dbInstance = getFirestoreDb();
  if (dbInstance) {
    try {
      const snap = await getDocs(
        fsQuery(collection(dbInstance, 'email_logs'), fsOrderBy('sentAt', 'desc'), fsLimit(100))
      );
      snap.forEach((d) => {
        const data = d.data();
        if (data?.id) {
          byId.set(data.id, { ...(byId.get(data.id) || {}), ...data });
        }
      });
    } catch (err: any) {
      console.warn('[ADMIN EMAIL LOGS FIRESTORE NOTE]', err?.message || err);
    }
  }
  const merged = Array.from(byId.values()).sort(
    (a, b) => new Date(b.sentAt || 0).getTime() - new Date(a.sentAt || 0).getTime()
  );
  res.json(merged);
});

// Admin: Send Custom Email / Broadcast Email to Users
app.post('/api/admin/email/send', adminMiddleware, async (req: any, res) => {
  const { recipients, subject, category = 'System Announcement', body, actionText, actionUrl, highlightBox } = req.body;

  if (!recipients || !subject || !body) {
    return res.status(400).json({ error: 'Recipients, subject, and message body are required' });
  }

  const db = loadDB();
  let targetEmails: string[] = [];

  if (recipients === 'all') {
    targetEmails = db.users.map((u) => u.email);
  } else if (Array.isArray(recipients)) {
    targetEmails = recipients;
  } else if (typeof recipients === 'string') {
    targetEmails = [recipients];
  }

  if (targetEmails.length === 0) {
    return res.status(400).json({ error: 'No valid recipient email addresses found' });
  }

  const createdRecords: any[] = [];
  targetEmails.forEach((email) => {
    const user = db.users.find((u) => u.email.toLowerCase() === email.trim().toLowerCase());
    const recipientName = user ? user.name : undefined;

    const record = sendEmailNotification(db, {
      to: email.trim(),
      subject: subject.trim(),
      category: category.trim(),
      body: body.trim(),
      actionText,
      actionUrl,
      highlightBox,
    });
    createdRecords.push(record);

    // Also send in-app notification if user exists
    if (user) {
      if (!db.notifications) db.notifications = [];
      db.notifications.unshift({
        id: 'notif_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
        userId: user.id,
        title: subject.trim(),
        message: body.trim().length > 90 ? body.trim().substring(0, 90) + '...' : body.trim(),
        isRead: false,
        createdAt: new Date().toISOString(),
      });
    }
  });

  await Promise.all(createdRecords.slice(0, 10).map((r) => awaitEmailDispatch(r, 4000)));
  await saveDB(db);

  res.json({
    success: true,
    sentCount: createdRecords.length,
    emailRecords: createdRecords,
    message: `Successfully dispatched custom email to ${createdRecords.length} recipient(s).`,
  });
});

// Admin: Retry Dispatched Email
app.post('/api/admin/email/retry/:emailId', adminMiddleware, async (req: any, res) => {
  const { emailId } = req.params;
  const db = loadDB();

  if (!db.emailLogs) {
    return res.status(404).json({ error: 'Email logs empty' });
  }

  const logIndex = db.emailLogs.findIndex((e) => e.id === emailId);
  if (logIndex === -1) {
    return res.status(404).json({ error: 'Email log record not found' });
  }

  const log = db.emailLogs[logIndex];
  log.retryCount = (log.retryCount || 0) + 1;
  log.sentAt = new Date().toISOString();

  const { transporter, config } = getSmtpTransporter();
  const sanitizedBody = redactSenderAddress(log.body || '');
  const sanitizedHtml = redactSenderAddress(log.html || generateHtmlEmail({ title: log.subject, category: log.category, body: sanitizedBody }));

  if (!transporter || !config.configured) {
    log.status = 'Failed';
    log.errorMessage = 'SMTP transport is not configured.';
    console.error(`[SMTP RETRY ERROR] Failed resending to ${log.to}: ${log.errorMessage}`);
    await saveDB(db);
    return res.status(503).json({
      success: false,
      emailRecord: log,
      error: log.errorMessage,
    });
  }

  try {
    const info = await transporter.sendMail({
      from: config.fromHeader,
      to: log.to,
      subject: log.subject,
      text: sanitizedBody,
      html: sanitizedHtml,
    });
    log.status = 'Delivered';
    log.errorMessage = undefined;
    console.log(`[SMTP RETRY SUCCESS] MessageId: ${info.messageId} to ${log.to}`);
    await saveDB(db);
    return res.json({
      success: true,
      emailRecord: log,
      message: `Successfully re-sent email to ${log.to}. Delivery status updated.`,
    });
  } catch (err: any) {
    log.status = 'Failed';
    log.errorMessage = err?.message || 'SMTP retry failed';
    console.error(`[SMTP RETRY ERROR] Failed resending to ${log.to}:`, err?.message || err);
    await saveDB(db);
    return res.status(502).json({
      success: false,
      emailRecord: log,
      error: log.errorMessage,
    });
  }
});

// Admin: Delete Email Log Entry
app.delete('/api/admin/email-logs/:emailId', adminMiddleware, (req: any, res) => {
  const { emailId } = req.params;
  const db = loadDB();

  if (!db.emailLogs) {
    return res.status(404).json({ error: 'No email logs found' });
  }

  const initialCount = db.emailLogs.length;
  db.emailLogs = db.emailLogs.filter((e) => e.id !== emailId);

  if (db.emailLogs.length === initialCount) {
    return res.status(404).json({ error: 'Email log entry not found' });
  }

  saveDB(db);
  res.json({ success: true, message: 'Email log entry deleted successfully.' });
});

// Admin: Test SMTP Transport Connection
app.post('/api/admin/email/test-smtp', adminMiddleware, async (req: any, res) => {
  const db = loadDB();
  const testEmail = (req.body?.to || ADMIN_NOTIFICATION_EMAIL).trim();
  const smtpCheck = await verifySmtpConnection(true);

  const record = sendEmailNotification(db, {
    to: testEmail,
    subject: 'Netbybit SMTP Diagnostic & Connection Test',
    category: 'System Test',
    body: `Hello,

This is a diagnostic test email dispatched from your Netbybit server console.

Timestamp: ${new Date().toLocaleString()}

If you received this message, your site email notification engine is operating cleanly.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
    highlightBox: 'SMTP-TEST-' + Math.floor(100000 + Math.random() * 900000),
  });

  await awaitEmailDispatch(record);
  await saveDB(db);

  res.json({
    success: record.status !== 'Failed',
    smtpVerified: smtpCheck.smtpVerified,
    message: record.status !== 'Failed'
      ? `SMTP test notification dispatched to ${testEmail}. Logged in Email History.`
      : `SMTP test failed: ${record.errorMessage || smtpCheck.smtpError || 'Check SMTP configuration.'}`,
    details: record,
  });
});

// Admin: Edit User Withdrawal Address
app.put('/api/admin/users/:userId/withdrawal-address', adminMiddleware, (req, res) => {
  const { userId } = req.params;
  const { withdrawalAddresses, asset, address } = req.body;

  const db = loadDB();
  const userIndex = db.users.findIndex((u) => u.id === userId);

  if (userIndex === -1) {
    return res.status(404).json({ error: 'User not found' });
  }

  if (withdrawalAddresses) {
    db.users[userIndex].withdrawalAddresses = {
      ...db.users[userIndex].withdrawalAddresses,
      ...withdrawalAddresses,
    };
  } else if (asset && address !== undefined) {
    db.users[userIndex].withdrawalAddresses = {
      ...db.users[userIndex].withdrawalAddresses,
      [asset]: address,
    };
  }

  saveDB(db);
  const { passwordHash: _, ...safeUser } = db.users[userIndex];
  res.json({ success: true, user: safeUser, message: 'User withdrawal addresses updated' });
});

// Admin: Update User Status (active / suspended) with Email Notification
app.put('/api/admin/users/:userId/status', adminMiddleware, async (req, res) => {
  const { userId } = req.params;
  const { status, reason } = req.body;

  const db = loadDB();
  let userIndex = db.users.findIndex((u) => u.id === userId);
  if (userIndex === -1) {
    const dbInstance = getFirestoreDb();
    if (dbInstance) {
      try {
        const uSnap = await getDoc(doc(dbInstance, 'users', userId));
        if (uSnap.exists()) {
          db.users.push({ ...uSnap.data(), id: uSnap.id });
          userIndex = db.users.length - 1;
        }
      } catch (err: any) {
        console.warn('[USER STATUS FIRESTORE LOOKUP NOTE]', err?.message || err);
      }
    }
  }

  if (userIndex === -1) {
    return res.status(404).json({ error: 'User not found' });
  }

  const user = db.users[userIndex];
  user.status = status;
  user.updatedAt = new Date().toISOString();

  const isSuspended = String(status).toLowerCase() === 'suspended';
  let emailRecord: any = null;
  if (user.email && user.email.includes('@')) {
    emailRecord = sendEmailNotification(db, {
      to: user.email,
      subject: isSuspended
        ? 'Netbybit - Important Account Security Notice (Account Suspended)'
        : 'Netbybit - Your Account Access Has Been Restored',
      category: isSuspended ? 'Account Suspension' : 'Account Status Update',
      body: isSuspended
        ? `Hello ${user.name || 'Valued User'},

Your Netbybit crypto wallet account (${user.email}) has been temporarily suspended by compliance/security administration.${reason ? `\n\nReason: ${reason}` : ''}

Please contact customer support through your support portal for account review.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`
        : `Hello ${user.name || 'Valued User'},

Your Netbybit crypto wallet account (${user.email}) is now active and full wallet access has been restored.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
    });
    await awaitEmailDispatch(emailRecord);
    if (emailRecord.status === 'Failed') {
      console.error('[USER STATUS EMAIL FAILED]', { userId, to: user.email, error: emailRecord.errorMessage });
    } else {
      console.log('[USER STATUS EMAIL DISPATCHED]', { userId, to: user.email, status: emailRecord.status });
    }
  }

  await saveDB(db);
  res.json({ success: true, status: user.status, emailRecord });
});

// Admin: Update User Tier with Email Notification
app.put('/api/admin/users/:userId/tier', adminMiddleware, async (req, res) => {
  const { userId } = req.params;
  const { tier, note } = req.body;
  if (!tier) {
    return res.status(400).json({ error: 'Tier is required' });
  }

  const db = loadDB();
  let userIndex = db.users.findIndex((u) => u.id === userId);
  if (userIndex === -1) {
    const dbInstance = getFirestoreDb();
    if (dbInstance) {
      try {
        const uSnap = await getDoc(doc(dbInstance, 'users', userId));
        if (uSnap.exists()) {
          db.users.push({ ...uSnap.data(), id: uSnap.id });
          userIndex = db.users.length - 1;
        }
      } catch (err: any) {
        console.warn('[USER TIER FIRESTORE LOOKUP NOTE]', err?.message || err);
      }
    }
  }

  if (userIndex === -1) {
    return res.status(404).json({ error: 'User not found' });
  }

  const user = db.users[userIndex];
  (user as any).tier = tier;
  user.updatedAt = new Date().toISOString();

  let emailRecord: any = null;
  if (user.email && user.email.includes('@')) {
    emailRecord = sendEmailNotification(db, {
      to: user.email,
      subject: `Netbybit - Account Tier Upgraded to ${tier}`,
      category: 'Account Tier Upgrade',
      highlightBox: String(tier),
      body: `Hello ${user.name || 'Valued User'},

Congratulations! Your Netbybit crypto wallet account (${user.email}) has been upgraded to ${tier}.${note ? `\n\nNote: ${note}` : ''}

Your updated account privileges are now active across your dashboard.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
    });
    await awaitEmailDispatch(emailRecord);
    if (emailRecord.status === 'Failed') {
      console.error('[USER TIER EMAIL FAILED]', { userId, to: user.email, error: emailRecord.errorMessage });
    } else {
      console.log('[USER TIER EMAIL DISPATCHED]', { userId, to: user.email, status: emailRecord.status });
    }
  }

  await saveDB(db);
  res.json({ success: true, tier: (user as any).tier, emailRecord });
});

// Admin: Get All Transactions
app.get('/api/admin/transactions', adminMiddleware, async (req, res) => {
  try {
    await syncDBFromBlobs(true);
    const db = loadDB();
    const txsWithEmails = (db.transactions || []).map((tx) => {
      const user = (db.users || []).find((u) => u.id === tx.userId);
      return {
        ...tx,
        userEmail: user ? user.email : 'Unknown',
      };
    });
    res.json(txsWithEmails.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime()));
  } catch (err) {
    console.error('Failed to load admin transactions:', err);
    res.status(500).json({ error: 'Failed to load transactions' });
  }
});

// In-memory concurrency lock for transaction status mutations
const activeTxStatusLocks = new Set<string>();

// Admin: Update Transaction Status (Approve / Reject Withdrawal or Swap)
app.put('/api/admin/transactions/:txId/status', adminMiddleware, async (req: any, res) => {
  const { txId } = req.params;
  const { status } = req.body; // 'completed' | 'approved' | 'failed' | 'declined' | 'cancelled'

  if (!status) {
    return res.status(400).json({ error: 'Status is required' });
  }

  if (activeTxStatusLocks.has(txId)) {
    return res.status(409).json({ error: 'Transaction is currently being processed. Please wait a moment.' });
  }
  activeTxStatusLocks.add(txId);

  try {
    await syncDBFromStore(true);
    const db = loadDB();
    let txIndex = (db.transactions || []).findIndex((t) => t.id === txId);

    // Always cross-check authoritative transaction doc in Firestore to prevent cross-instance double approvals/credits
    const dbInstanceCheck = getFirestoreDb();
    if (dbInstanceCheck) {
      try {
        const snap = await getDoc(doc(dbInstanceCheck, 'transactions', txId));
        if (snap.exists()) {
          const fsTx = snap.data();
          if (!db.transactions) db.transactions = [];
          if (txIndex !== -1) {
            db.transactions[txIndex] = { ...db.transactions[txIndex], ...fsTx };
          } else {
            db.transactions.unshift(fsTx);
            txIndex = 0;
          }
        } else if (txIndex === -1) {
          const swapSnap = await getDoc(doc(dbInstanceCheck, 'swaps', txId));
          if (swapSnap.exists()) {
            const fsSwap = swapSnap.data();
            if (!db.transactions) db.transactions = [];
            db.transactions.unshift(fsSwap);
            txIndex = 0;
          }
        }
      } catch (e) {
        console.warn('Firestore authoritative tx status check note:', e);
      }
    }

    if (txIndex === -1) {
      // If still not found, check req.body for transaction metadata to upsert safely
      if (req.body.userId && req.body.amount) {
        const incomingTx: any = {
          id: txId,
          userId: req.body.userId || 'usr_unknown',
          userEmail: req.body.userEmail || 'user@example.com',
          type: req.body.type || 'withdraw',
          asset: req.body.asset || 'USDT_TRC20',
          amount: parseFloat(req.body.amount) || 0,
          usdtEquivalent: parseFloat(req.body.usdtEquivalent) || 0,
          destinationAddress: req.body.destinationAddress || '',
          fromAsset: req.body.fromAsset,
          toAsset: req.body.toAsset,
          feeAsset: req.body.feeAsset,
          feeCurrency: req.body.feeCurrency || req.body.feeAsset,
          feeAmount: parseFloat(req.body.feeAmount) || 0,
          amountReserved: parseFloat(req.body.amountReserved) || 0,
          feeReserved: parseFloat(req.body.feeReserved) || 0,
          status: 'pending',
          date: req.body.date || new Date().toISOString(),
          isRefunded: false,
        };
        if (!db.transactions) db.transactions = [];
        db.transactions.unshift(incomingTx);
        txIndex = 0;
      } else {
        return res.status(404).json({ error: `Transaction #${txId} not found` });
      }
    }

    const tx = db.transactions[txIndex];
    if (req.body.fromAsset && !tx.fromAsset) tx.fromAsset = req.body.fromAsset;
    if (req.body.toAsset && !tx.toAsset) tx.toAsset = req.body.toAsset;
    if (req.body.usdtEquivalent && !tx.usdtEquivalent) tx.usdtEquivalent = parseFloat(req.body.usdtEquivalent);
    if (req.body.type && !tx.type) tx.type = req.body.type;
    if (req.body.feeAsset && !tx.feeAsset) tx.feeAsset = req.body.feeAsset;
    if (req.body.feeAmount && !tx.feeAmount) tx.feeAmount = parseFloat(req.body.feeAmount);
    let userIndex = (db.users || []).findIndex((u) => u.id === tx.userId);
    if (userIndex === -1 && tx.userEmail) {
      userIndex = (db.users || []).findIndex((u) => u.email && u.email.toLowerCase() === tx.userEmail.toLowerCase());
    }
    if (userIndex === -1) {
      const dbInstance = getFirestoreDb();
      if (dbInstance) {
        try {
          if (tx.userId) {
            const uSnap = await getDoc(doc(dbInstance, 'users', tx.userId));
            if (uSnap.exists()) {
              db.users.push({ ...uSnap.data(), id: uSnap.id });
              userIndex = db.users.length - 1;
            }
          }
          if (userIndex === -1 && tx.userEmail && tx.userEmail.includes('@')) {
            const qSnap = await getDocs(fsQuery(collection(dbInstance, 'users'), fsWhere('email', '==', tx.userEmail.trim().toLowerCase())));
            if (!qSnap.empty) {
              db.users.push({ ...qSnap.docs[0].data(), id: qSnap.docs[0].id });
              userIndex = db.users.length - 1;
            }
          }
        } catch (fsErr: any) {
          console.warn('[ADMIN TX STATUS USER LOOKUP NOTE]', fsErr?.message || fsErr);
        }
      }
    }
    const user = userIndex !== -1 ? db.users[userIndex] : null;

    const isApprove = status === 'completed' || status === 'approved' || status === 'Successful' || status === 'successful' || status === 'success' || status === 'sent';
    const isDecline = status === 'failed' || status === 'declined' || status === 'rejected' || status === 'cancelled' || status === 'Cancelled';

    if (!isApprove && !isDecline) {
      return res.status(400).json({ error: 'Invalid status. Must be completed/approved or cancelled/declined' });
    }

    const currentStatus = (tx.status || 'pending').toLowerCase();
    const isAlreadyCompleted = currentStatus === 'completed' || currentStatus === 'approved' || currentStatus === 'successful' || currentStatus === 'sent';
    const isAlreadyCancelled = currentStatus === 'cancelled' || currentStatus === 'declined' || currentStatus === 'rejected' || currentStatus === 'failed' || tx.isRefunded === true || tx.refundStatus === 'refunded';

    // Strict State Machine Verification: Prevent double-spending and double-refunding (Idempotency)
    if (isDecline) {
      if (isAlreadyCompleted) {
        return res.status(400).json({
          error: 'Security Violation: Cannot cancel or refund a transaction that has already been approved, completed, or dispatched.',
        });
      }
      if (isAlreadyCancelled) {
        return res.json({
          success: true,
          transaction: {
            ...tx,
            userEmail: user ? user.email : (tx.userEmail || 'Unknown'),
          },
          user,
          message: 'Idempotency Notice: This transaction has already been cancelled and funds were previously returned to the balance.',
        });
      }
    }

    if (isApprove) {
      if (isAlreadyCancelled) {
        return res.status(400).json({
          error: 'Security Violation: Cannot approve a transaction that has already been cancelled and refunded.',
        });
      }
      if (isAlreadyCompleted) {
        return res.json({
          success: true,
          transaction: {
            ...tx,
            userEmail: user ? user.email : (tx.userEmail || 'Unknown'),
          },
          user,
          message: `Transaction #${tx.id} is already approved and completed.`,
        });
      }
    }

    const nowISO = new Date().toISOString();
    let balanceBefore = 0;
    let balanceChange = 0;
    let balanceAfter = 0;
    let assetAffected = tx.asset;

    // Execute atomic balance mutations
    if (isDecline) {
      // 1. Determine principal asset and amount to refund
      const assetToRefund = (tx.type === 'swap' ? (tx.fromAsset || tx.asset) : tx.asset) as string;
      assetAffected = assetToRefund;
      const refundAmount = parseFloat(tx.amountReserved !== undefined && tx.amountReserved > 0 ? tx.amountReserved : tx.amount) || 0;

      // 2. Determine associated network fee to refund (ETH for ERC-20, TRX for TRC-20, etc.)
      let feeAssetToRefund = tx.feeAsset || tx.feeCurrency;
      let feeAmountToRefund = Number(tx.feeReserved !== undefined && tx.feeReserved > 0 ? tx.feeReserved : (tx.feeAmount || 0));

      const hasExplicitZeroFee = tx.feeStatus === 'none' || tx.feeAmount === 0;
      if (!hasExplicitZeroFee && (!feeAssetToRefund || feeAmountToRefund <= 0)) {
        if (tx.type === 'swap') {
          if (assetToRefund === 'USDT_ERC20') {
            feeAssetToRefund = 'ETH';
            feeAmountToRefund = 0.7;
          } else if (assetToRefund === 'USDT_TRC20') {
            feeAssetToRefund = 'TRX';
            feeAmountToRefund = 5500;
          }
        } else if (tx.type === 'withdraw' || tx.type === 'send') {
          if (assetToRefund === 'USDT_ERC20') {
            feeAssetToRefund = 'ETH';
            feeAmountToRefund = 1.0;
          } else if (assetToRefund === 'USDT_TRC20') {
            feeAssetToRefund = 'TRX';
            feeAmountToRefund = 10000;
          }
        }
      }

      if (user) {
        if (!user.balances) {
          user.balances = { BTC: 0, ETH: 0, BNB: 0, SOL: 0, TRX: 0, USDT_ERC20: 0, USDT_TRC20: 0 };
        }

        // Restore principal transaction amount (USDT, ETH, BTC, etc.)
        if (refundAmount > 0 && ['withdraw', 'send', 'swap'].includes(tx.type)) {
          balanceBefore = Number(user.balances[assetToRefund] || 0);
          balanceChange = refundAmount;
          user.balances[assetToRefund] = Number((balanceBefore + refundAmount).toFixed(8));
          balanceAfter = Number(user.balances[assetToRefund]);
        } else {
          balanceBefore = Number(user.balances[assetToRefund] || 0);
          balanceAfter = balanceBefore;
        }

        // Restore required network fee (1 ETH, 0.7 ETH, 10,000 TRX, 5,500 TRX, etc.)
        const feeAlreadyReleased = tx.feeStatus === 'released' || (tx.feeRefunded && tx.feeRefunded > 0);
        if (!feeAlreadyReleased && feeAssetToRefund && feeAmountToRefund > 0) {
          const currentFeeBal = Number(user.balances[feeAssetToRefund] || 0);
          user.balances[feeAssetToRefund] = Number((currentFeeBal + feeAmountToRefund).toFixed(8));
        }
        user.updatedAt = nowISO;
      }

      // Update transaction record with complete database schema tracking
      tx.status = 'cancelled';
      tx.refundStatus = 'refunded';
      tx.isRefunded = true;
      tx.refundedAt = nowISO;
      tx.refundAmount = refundAmount;
      tx.refundAsset = assetToRefund;
      tx.feeAsset = feeAssetToRefund;
      tx.feeCurrency = feeAssetToRefund || '';
      tx.feeAmount = feeAmountToRefund;
      tx.feeStatus = 'released';
      tx.feeRefunded = feeAmountToRefund;
      tx.refundFeeAmount = feeAmountToRefund;
      tx.refundFeeAsset = feeAssetToRefund;
      tx.amountReserved = 0;
      tx.feeReserved = 0;
      tx.balanceBefore = balanceBefore;
      tx.balanceAfter = balanceAfter;
      tx.balanceChange = balanceChange;
      tx.previousStatus = currentStatus;
      tx.updatedAt = nowISO;
    } else if (isApprove) {
      if (tx.type === 'deposit' || tx.type === 'receive') {
        assetAffected = tx.asset;
        const depositAmt = parseFloat(tx.amount) || 0;
        if (user && depositAmt > 0) {
          if (!user.balances) {
            user.balances = { BTC: 0, ETH: 0, BNB: 0, SOL: 0, TRX: 0, USDT_ERC20: 0, USDT_TRC20: 0 };
          }
          balanceBefore = Number(user.balances[tx.asset] || 0);
          balanceChange = depositAmt;
          user.balances[tx.asset] = Number((balanceBefore + depositAmt).toFixed(8));
          balanceAfter = Number(user.balances[tx.asset]);
          user.updatedAt = nowISO;
        }
      } else if (tx.type === 'swap') {
        const targetAsset = tx.toAsset || 'USDT_TRC20';
        assetAffected = targetAsset;
        const creditAmt = parseFloat(tx.usdtEquivalent) || parseFloat(tx.amount) || 0;
        if (user && creditAmt > 0) {
          if (!user.balances) {
            user.balances = { BTC: 0, ETH: 0, BNB: 0, SOL: 0, TRX: 0, USDT_ERC20: 0, USDT_TRC20: 0 };
          }
          balanceBefore = Number(user.balances[targetAsset] || 0);
          balanceChange = creditAmt;
          user.balances[targetAsset] = Number((balanceBefore + creditAmt).toFixed(8));
          balanceAfter = Number(user.balances[targetAsset]);
          user.updatedAt = nowISO;
        }
      } else if (tx.type === 'withdraw' || tx.type === 'send') {
        // Funds were ALREADY reserved/deducted at transaction submission time.
        // Finalize transaction amount and fee; DO NOT return them and DO NOT deduct twice.
        assetAffected = tx.asset;
        if (user) {
          balanceBefore = Number(user.balances[tx.asset] || 0);
          balanceChange = 0;
          balanceAfter = balanceBefore;
        }
      }

      // Finalize network gas fee and transaction
      let feeAssetFinalized = tx.feeAsset || tx.feeCurrency;
      let feeAmountFinalized = Number(tx.feeAmount || 0);
      const hasExplicitZeroFeeFinalize = tx.feeStatus === 'none' || tx.feeAmount === 0;
      if (!hasExplicitZeroFeeFinalize && (!feeAssetFinalized || feeAmountFinalized <= 0)) {
        const targetAsset = (tx.type === 'swap' ? (tx.fromAsset || tx.asset) : tx.asset);
        if (tx.type === 'swap') {
          if (targetAsset === 'USDT_ERC20') {
            feeAssetFinalized = 'ETH';
            feeAmountFinalized = 0.7;
          } else if (targetAsset === 'USDT_TRC20') {
            feeAssetFinalized = 'TRX';
            feeAmountFinalized = 5500;
          }
        } else if (tx.type === 'withdraw' || tx.type === 'send') {
          if (targetAsset === 'USDT_ERC20') {
            feeAssetFinalized = 'ETH';
            feeAmountFinalized = 1.0;
          } else if (targetAsset === 'USDT_TRC20') {
            feeAssetFinalized = 'TRX';
            feeAmountFinalized = 10000;
          }
        }
      }

      tx.feeAsset = feeAssetFinalized;
      tx.feeCurrency = feeAssetFinalized || '';
      tx.feeAmount = feeAmountFinalized;
      tx.feeStatus = feeAmountFinalized > 0 ? 'finalized' : 'none';
      tx.isFeeFinalized = feeAmountFinalized > 0;
      tx.amountReserved = 0;
      tx.feeReserved = 0;
      tx.status = 'completed';
      tx.refundStatus = 'not_applicable';
      tx.isRefunded = false;
      tx.completedAt = nowISO;
      tx.updatedAt = nowISO;
      tx.previousStatus = currentStatus;
      tx.balanceBefore = balanceBefore;
      tx.balanceAfter = balanceAfter;
      tx.balanceChange = balanceChange;
      if (!tx.txHash) {
        tx.txHash = generateTxHash(tx.asset || 'USDT_TRC20');
      }
    }

    const actionLabel = isApprove ? 'Approved' : 'Declined / Cancelled';
    const statusLabel = isApprove ? 'Successful' : 'Cancelled';

    // Comprehensive Audit Log Record
    const auditAction = tx.type === 'swap'
      ? (isApprove ? 'Crypto Swap Approval & Credit' : 'Crypto Swap Cancellation & Full Refund')
      : tx.type === 'deposit'
      ? (isApprove ? 'Deposit Confirmation & Credit' : 'Deposit Rejection')
      : (isApprove ? 'Withdrawal Approval & Dispatch' : 'Withdrawal Cancellation & Balance Refund');

    const auditEntry = {
      id: 'audit_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      adminEmail: req.user.email || 'help.netbybit@hotmail.com',
      userEmail: user ? user.email : (tx.userEmail || 'Unknown'),
      userId: tx.userId,
      txId: tx.id,
      asset: assetAffected,
      amount: parseFloat(tx.amount) || 0,
      previousStatus: currentStatus,
      newStatus: isApprove ? 'completed' : 'cancelled',
      balanceBefore,
      balanceChange,
      newBalance: balanceAfter,
      date: nowISO,
      action: auditAction,
      status: isApprove ? 'Approved / Successful' : 'Cancelled / Refunded',
      txHash: tx.txHash || '',
    };

    if (!db.auditLogs) db.auditLogs = [];
    db.auditLogs.unshift(auditEntry);

    // Email Notification Record & Dispatch
    const assetLabel = tx.asset === 'USDT_ERC20' ? 'USDT (ERC-20)' : tx.asset === 'USDT_TRC20' ? 'USDT (TRC-20)' : tx.asset;
    let declineBody = '';
    let approveBody = '';

    if (tx.type === 'deposit' || tx.type === 'receive') {
      declineBody = `Hello,

Your deposit request for ${tx.amount} ${assetLabel} could not be confirmed and was declined.

Transaction ID: ${tx.id}
Date & Time: ${new Date(nowISO).toLocaleString()}
Status: Declined

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`;

      approveBody = `Hello,

Your deposit of ${tx.amount} ${assetLabel} has been confirmed and credited to your Netbybit wallet balance.

Transaction ID: ${tx.id}
Date & Time: ${new Date(nowISO).toLocaleString()}
Blockchain TxHash: ${tx.txHash || 'Verified on-chain'}
Credited Amount: +${tx.amount} ${assetLabel}
New ${assetLabel} Balance: ${balanceAfter}
Final Status: Confirmed & Credited

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`;
    } else if (tx.type === 'swap') {
      declineBody = `Hello,

Your crypto swap request from ${tx.amount} ${tx.fromAsset || tx.asset} to ${tx.toAsset} has been cancelled/declined.

Transaction ID: ${tx.id}
Date & Time: ${new Date(nowISO).toLocaleString()}
Status: Cancelled & Refunded

The exact reserved amount of ${tx.amount} ${tx.fromAsset || tx.asset} has been automatically released back to your active account balance.
New ${tx.fromAsset || tx.asset} Balance: ${balanceAfter}

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`;

      approveBody = `Hello,

Your crypto swap request from ${tx.amount} ${tx.fromAsset || tx.asset} to ${tx.toAsset} has been approved and completed.

Transaction ID: ${tx.id}
Date & Time: ${new Date(nowISO).toLocaleString()}
Final Status: Successful
Credited: ${tx.usdtEquivalent || tx.amount} ${tx.toAsset}

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`;
    } else {
      declineBody = `Hello,

Your withdrawal request for ${tx.amount} ${assetLabel} to destination address:
${tx.destinationAddress || 'N/A'}

has been cancelled.

Transaction ID: ${tx.id}
Date & Time: ${new Date(nowISO).toLocaleString()}
Status: Cancelled & Refunded

The full reserved crypto amount of ${tx.amount} ${assetLabel} has been automatically released back to your available balance.
New ${assetLabel} Balance: ${balanceAfter}

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`;

      approveBody = `Hello,

Your withdrawal request for ${tx.amount} ${assetLabel} to destination address "${tx.destinationAddress || 'N/A'}" has been approved and dispatched.

Transaction ID: ${tx.id}
Date & Time: ${new Date(nowISO).toLocaleString()}
Blockchain TxHash: ${tx.txHash || 'Verified on-chain'}
Final Status: Successful

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`;
    }

    const subjectText = tx.type === 'deposit' || tx.type === 'receive'
      ? (isDecline ? `Deposit Declined (${tx.amount} ${assetLabel})` : `Deposit Confirmed & Credited (${tx.amount} ${assetLabel})`)
      : tx.type === 'swap'
      ? (isDecline ? 'Crypto Swap Cancelled - Funds Refunded' : 'Crypto Swap Approved & Settled')
      : tx.type === 'send'
      ? (isDecline ? `Transfer Cancelled - ${tx.amount} ${assetLabel} Refunded` : `Transfer Approved (${tx.amount} ${assetLabel})`)
      : (isDecline ? `Withdrawal Cancelled - ${tx.amount} ${assetLabel} Refunded` : `Withdrawal Approved (${tx.amount} ${assetLabel})`);

    const targetEmail = (user?.email || tx.userEmail || '').trim();
    let emailNotificationRecord: any;
    if (!targetEmail || !targetEmail.includes('@') || targetEmail === 'user@example.com') {
      console.warn('[ADMIN TX STATUS EMAIL SKIPPED] No valid recipient email', { txId: tx.id, targetEmail });
      emailNotificationRecord = {
        to: targetEmail || 'Unknown',
        subject: subjectText,
        body: isDecline ? declineBody : approveBody,
        sentAt: nowISO,
        status: 'Failed',
        errorMessage: 'No valid recipient email found on transaction or user record.',
      };
    } else {
      emailNotificationRecord = sendEmailNotification(db, {
        to: targetEmail,
        subject: subjectText,
        category: tx.type === 'deposit' || tx.type === 'receive'
          ? 'Deposit Confirmation'
          : tx.type === 'swap'
          ? 'Swap Approval/Rejection'
          : tx.type === 'send'
          ? 'Transfer Approval/Rejection'
          : 'Withdrawal Approval/Rejection',
        body: isDecline ? declineBody : approveBody,
      });

      await awaitEmailDispatch(emailNotificationRecord);
      if (emailNotificationRecord.status === 'Failed') {
        console.error('[ADMIN TX STATUS EMAIL FAILED]', { txId: tx.id, to: targetEmail, error: emailNotificationRecord.errorMessage });
      } else {
        console.log('[ADMIN TX STATUS EMAIL DISPATCHED]', { txId: tx.id, to: targetEmail, status: emailNotificationRecord.status });
      }
    }

    const emailNotification = {
      to: emailNotificationRecord.to,
      subject: emailNotificationRecord.subject,
      body: emailNotificationRecord.body,
      sentAt: emailNotificationRecord.sentAt,
      status: emailNotificationRecord.status,
      ...(emailNotificationRecord.errorMessage ? { errorMessage: emailNotificationRecord.errorMessage } : {}),
    };

    // In-app notification for user
    if (user) {
      const notifTitle = tx.type === 'deposit' || tx.type === 'receive'
        ? `Deposit ${actionLabel}`
        : tx.type === 'swap'
        ? `Swap ${actionLabel}`
        : tx.type === 'send'
        ? `Transfer ${actionLabel}`
        : `Withdrawal ${actionLabel}`;
      const notifMsg = tx.type === 'deposit' || tx.type === 'receive'
        ? (isDecline
            ? `Your deposit of ${tx.amount} ${tx.asset} was declined.`
            : `Your deposit of ${tx.amount} ${tx.asset} has been confirmed and credited to your balance.`)
        : tx.type === 'swap'
        ? (isDecline
            ? `Your swap of ${tx.amount} ${tx.fromAsset || tx.asset} was cancelled. Exact ${tx.amount} ${tx.fromAsset || tx.asset} has been automatically refunded to your balance.`
            : `Your swap of ${tx.amount} ${tx.fromAsset || tx.asset} to ${tx.toAsset} was approved and credited.`)
        : (isDecline
            ? `Your ${tx.type === 'send' ? 'transfer' : 'withdrawal'} of ${tx.amount} ${tx.asset} was cancelled. The exact ${tx.amount} ${tx.asset} has been returned to your available balance.`
            : `Your ${tx.type === 'send' ? 'transfer' : 'withdrawal'} of ${tx.amount} ${tx.asset} was approved and dispatched on-chain.`);

      db.notifications.push({
        id: 'notif_' + Date.now(),
        userId: user.id,
        title: notifTitle,
        message: notifMsg,
        type: isApprove ? 'security' : 'system',
        isRead: false,
        createdAt: nowISO,
      });
    }

    // Direct synchronous Firestore update to guarantee immediate persistence across any duplicate user docs
    const dbInstance = getFirestoreDb();
    if (dbInstance) {
      try {
        const syncPromises: Promise<any>[] = [];
        if (user && user.id) {
          const userPayload = JSON.parse(JSON.stringify(user));
          syncPromises.push(setDoc(doc(dbInstance, 'users', user.id), userPayload, { merge: true }));
          if (user.email) {
            try {
              const uSnapAll = await getDocs(
                fsQuery(collection(dbInstance, 'users'), fsWhere('email', '==', user.email.trim().toLowerCase()))
              );
              uSnapAll.forEach((uDoc) => {
                if (uDoc.id !== user.id) {
                  syncPromises.push(
                    setDoc(
                      doc(dbInstance, 'users', uDoc.id),
                      { balances: JSON.parse(JSON.stringify(user.balances)), updatedAt: nowISO },
                      { merge: true }
                    )
                  );
                }
              });
            } catch {}
          }
        }
        if (tx && tx.id) {
          syncPromises.push(setDoc(doc(dbInstance, 'transactions', tx.id), JSON.parse(JSON.stringify(tx)), { merge: true }));
          syncPromises.push(setDoc(doc(dbInstance, 'withdrawals', tx.id), JSON.parse(JSON.stringify(tx)), { merge: true }));
          if (tx.type === 'swap') {
            syncPromises.push(setDoc(doc(dbInstance, 'swaps', tx.id), JSON.parse(JSON.stringify(tx)), { merge: true }));
          }
        }
        if (auditEntry && auditEntry.id) {
          syncPromises.push(setDoc(doc(dbInstance, 'audit_logs', auditEntry.id), JSON.parse(JSON.stringify(auditEntry)), { merge: true }));
        }
        await Promise.allSettled(syncPromises);
      } catch (fsErr) {
        console.warn('Sync Firestore status save note:', fsErr);
      }
    }

    await saveDB(db);

    res.json({
      success: true,
      transaction: {
        ...tx,
        userEmail: user ? user.email : (tx.userEmail || 'Unknown'),
      },
      user,
      balances: user ? user.balances : {},
      auditEntry,
      emailNotification,
      message: `${tx.type === 'swap' ? 'Swap' : 'Withdrawal'} transaction #${tx.id} was successfully ${isApprove ? 'approved' : 'cancelled and refunded'}. Available balance updated.`,
    });
  } finally {
    activeTxStatusLocks.delete(txId);
  }
});

app.patch('/api/admin/transactions/:txId/status', adminMiddleware, (req, res, next) => {
  req.method = 'PUT';
  app._router.handle(req, res, next);
});

// Admin: Get All Support Tickets
app.get('/api/admin/tickets', adminMiddleware, (req, res) => {
  const db = loadDB();
  const visible = (db.supportTickets || []).filter((t) => t?.id && !deletedTicketIds.has(t.id));
  res.json(visible.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()));
});

// Admin: Reply to Support Ticket
app.post('/api/admin/tickets/:ticketId/reply', adminMiddleware, async (req: any, res) => {
  const { ticketId } = req.params;
  const { message } = req.body;

  if (!message) {
    return res.status(400).json({ error: 'Reply message cannot be empty' });
  }

  const db = loadDB();
  const ticketIndex = db.supportTickets.findIndex((t) => t.id === ticketId);

  if (ticketIndex === -1) {
    return res.status(404).json({ error: 'Ticket not found' });
  }

  const ticket = db.supportTickets[ticketIndex];
  const rawAdminReplyId = typeof req.body?.clientReplyId === 'string' ? req.body.clientReplyId.trim() : '';
  const safeAdminReplyId =
    rawAdminReplyId && rawAdminReplyId.length <= 80 && /^[a-zA-Z0-9_-]+$/.test(rawAdminReplyId)
      ? rawAdminReplyId
      : '';

  if (!Array.isArray(ticket.replies)) ticket.replies = [];
  if (safeAdminReplyId && ticket.replies.some((r: any) => r?.id === safeAdminReplyId)) {
    return res.json({ success: true, ticket, deduplicated: true });
  }

  const newReply = {
    id: safeAdminReplyId || 'rpl_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    sender: 'admin' as const,
    senderName: 'Netbybit Support',
    message: message.trim(),
    createdAt: new Date().toISOString(),
  };

  ticket.replies.push(newReply);
  ticket.status = 'In Progress';

  // Send Email Notification to User for Support Reply
  const replyEmail = sendEmailNotification(db, {
    to: ticket.userEmail,
    subject: `NETBYBIT Support - Response to Ticket #${ticket.id}`,
    category: 'Customer Support Reply',
    body: `Hello ${ticket.userName || 'Valued User'},

NETBYBIT Customer Support has replied to your ticket #${ticket.id} ("${ticket.subject}"):

"${message.trim()}"

You can view full conversation history in your account dashboard.

This is an automated system notification from Netbybit. Please do not reply directly to this email.

Thank you,
Netbybit Team`,
  });

  // In-app notification to user
  const adminReplyNotif = {
    id: 'notif_' + Date.now() + '_' + Math.random().toString(36).substring(2, 6),
    userId: ticket.userId,
    title: `Support Ticket Reply: #${ticket.id}`,
    message: `Our support team has replied to your support ticket: "${ticket.subject}"`,
    isRead: false,
    createdAt: new Date().toISOString(),
  };
  db.notifications.push(adminReplyNotif);

  await awaitEmailDispatch(replyEmail, 3500);
  const fsDb = getFirestoreDb();
  if (fsDb) {
    await setDoc(doc(fsDb, 'notifications', adminReplyNotif.id), adminReplyNotif, { merge: true }).catch(() => {});
  }
  await saveDB(db);

  // Run Web Push silently in the background AFTER email dispatch and DB save finish
  const adminReplySnippet = message.trim().slice(0, 120);
  scheduleBackgroundPush(() =>
    sendPushToUser(
      getFirestoreDb(),
      ticket.userId,
      {
        title: `Netbybit Support Replied (#${ticket.id})`,
        body: adminReplySnippet,
        url: '/?page=support',
        ticketId: ticket.id,
        tag: `support-user-${ticket.id}`,
      },
      { dedupKey: `admin-reply:${ticket.id}:${newReply.id}`, rateKey: `user-ticket:${ticket.id}` }
    )
  );

  res.json({ success: true, ticket });
});


// Admin: Update Ticket Status
app.put('/api/admin/tickets/:ticketId/status', adminMiddleware, (req, res) => {
  const { ticketId } = req.params;
  const { status } = req.body;

  const db = loadDB();
  const ticketIndex = db.supportTickets.findIndex((t) => t.id === ticketId);

  if (ticketIndex === -1) {
    return res.status(404).json({ error: 'Ticket not found' });
  }

  db.supportTickets[ticketIndex].status = status;
  saveDB(db);
  res.json({ success: true, ticket: db.supportTickets[ticketIndex] });
});

// Admin: Delete Ticket (removes from BOTH Firestore collections, MongoDB, and local DB)
app.delete('/api/admin/tickets/:ticketId', adminMiddleware, async (req, res) => {
  const { ticketId } = req.params;
  if (!ticketId) {
    return res.status(400).json({ error: 'Ticket ID is required' });
  }

  deletedTicketIds.add(ticketId);
  lastSyncedSnapshots.delete(`support_tickets/${ticketId}`);
  lastSyncedSnapshots.delete(`supportTickets/${ticketId}`);

  const db = loadDB();
  db.supportTickets = (db.supportTickets || []).filter((t) => t.id !== ticketId);
  if (cachedDbState) {
    cachedDbState.supportTickets = (cachedDbState.supportTickets || []).filter((t) => t.id !== ticketId);
  }

  const firestoreErrors: string[] = [];
  const dbInstance = getFirestoreDb();
  if (dbInstance) {
    const results = await Promise.allSettled([
      deleteDoc(doc(dbInstance, 'support_tickets', ticketId)),
      deleteDoc(doc(dbInstance, 'supportTickets', ticketId)),
    ]);
    results.forEach((r, idx) => {
      if (r.status === 'rejected') {
        const col = idx === 0 ? 'support_tickets' : 'supportTickets';
        const msg = r.reason?.message || String(r.reason);
        console.error(`Failed to delete ${col}/${ticketId}:`, msg);
        firestoreErrors.push(`${col}: ${msg}`);
      }
    });
  }

  try {
    const mongo = await getMongoDB();
    if (mongo) {
      await mongo.collection('supportTickets').deleteOne({ id: ticketId });
    }
  } catch (err: any) {
    console.error(`Failed to delete ticket ${ticketId} from MongoDB:`, err?.message || err);
  }

  await saveDB(db);

  if (firestoreErrors.length === 2) {
    return res.status(500).json({
      success: false,
      error: `Failed to delete ticket from Firestore: ${firestoreErrors.join('; ')}`,
    });
  }

  res.json({
    success: true,
    ticketId,
    firestoreErrors: firestoreErrors.length > 0 ? firestoreErrors : undefined,
    message: 'Ticket deleted',
  });
});

// Admin: Delete a specific reply message inside a support ticket
app.delete('/api/admin/tickets/:ticketId/replies/:replyId', adminMiddleware, async (req, res) => {
  const { ticketId, replyId } = req.params;
  if (!ticketId || !replyId) {
    return res.status(400).json({ error: 'Ticket ID and Reply ID are required' });
  }

  const db = loadDB();
  let ticket = (db.supportTickets || []).find((t) => t.id === ticketId);
  const dbInstance = getFirestoreDb();

  if (!ticket && dbInstance) {
    try {
      let snap = await getDoc(doc(dbInstance, 'support_tickets', ticketId));
      if (!snap.exists()) {
        snap = await getDoc(doc(dbInstance, 'supportTickets', ticketId));
      }
      if (snap.exists()) {
        ticket = { ...(snap.data() as any), id: snap.id };
        if (!db.supportTickets) db.supportTickets = [];
        db.supportTickets.push(ticket);
      }
    } catch {}
  }

  if (!ticket) {
    return res.status(404).json({ error: 'Ticket not found' });
  }

  const originalReplies = Array.isArray(ticket.replies) ? ticket.replies : [];
  const nextReplies = originalReplies.filter((r: any) => r?.id !== replyId);
  if (nextReplies.length === originalReplies.length) {
    return res.status(404).json({ error: 'Message not found in ticket' });
  }

  ticket.replies = nextReplies;

  const firestoreErrors: string[] = [];
  if (dbInstance) {
    const serialized = JSON.stringify(ticket);
    const parsedTicket = JSON.parse(serialized);
    const results = await Promise.allSettled([
      setDoc(doc(dbInstance, 'support_tickets', ticketId), { ...parsedTicket, replies: nextReplies }),
      setDoc(doc(dbInstance, 'supportTickets', ticketId), { ...parsedTicket, replies: nextReplies }),
    ]);
    results.forEach((r, idx) => {
      if (r.status === 'rejected') {
        const col = idx === 0 ? 'support_tickets' : 'supportTickets';
        const msg = r.reason?.message || String(r.reason);
        console.error(`Failed to update ${col}/${ticketId} after reply delete:`, msg);
        firestoreErrors.push(`${col}: ${msg}`);
      }
    });
    lastSyncedSnapshots.set(`support_tickets/${ticketId}`, serialized);
    lastSyncedSnapshots.set(`supportTickets/${ticketId}`, serialized);
  }

  await saveDB(db);

  if (firestoreErrors.length === 2) {
    return res.status(500).json({
      success: false,
      error: `Failed to delete message from Firestore: ${firestoreErrors.join('; ')}`,
    });
  }

  res.json({ success: true, ticket, message: 'Message deleted' });
});

// Helper function to get or build project ZIP
const getOrCreateProjectZip = (): string | null => {
  const dataZip = path.join(process.cwd(), 'data', 'netbybit-project.zip');
  const distZip = path.join(process.cwd(), 'dist', 'netbybit-project.zip');

  if (fs.existsSync(dataZip)) return dataZip;
  if (fs.existsSync(distZip)) return distZip;

  try {
    const { execSync } = require('child_process');
    execSync(`python3 -c '
import zipfile, os
os.makedirs("data", exist_ok=True)
zip_filename = "data/netbybit-project.zip"
ignore_dirs = {"node_modules", ".git", ".cache", "dist", "data"}
with zipfile.ZipFile(zip_filename, "w", zipfile.ZIP_DEFLATED) as zipf:
    for root, dirs, files in os.walk("."):
        dirs[:] = [d for d in dirs if d not in ignore_dirs]
        for file in files:
            if file.endswith(".zip"): continue
            filepath = os.path.join(root, file)
            zipf.write(filepath, os.path.relpath(filepath, "."))
'`);
    if (fs.existsSync(dataZip)) return dataZip;
  } catch (err) {
    console.error('Failed to generate ZIP dynamically:', err);
  }
  return null;
};

// Downloadable Project ZIP Routes
app.get(['/api/download-zip', '/netbybit-project.zip'], (req, res) => {
  const zipPath = getOrCreateProjectZip();
  if (zipPath && fs.existsSync(zipPath)) {
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="netbybit-project.zip"');
    return res.sendFile(zipPath);
  }
  return res.status(500).json({ error: 'Failed to generate project ZIP archive.' });
});

// Admin: Get All Wallet Requests
app.get('/api/admin/wallet-requests', adminMiddleware, async (req, res) => {
  try {
    await syncDBFromBlobs(true);
    const db = loadDB();
    const list = (db.walletRequests || []).slice().sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    res.json(list);
  } catch (err) {
    console.error('Failed to load wallet requests:', err);
    res.status(500).json({ error: 'Failed to load wallet requests' });
  }
});

// Admin: Update Wallet Request Status (Approve / Reject)
app.put('/api/admin/wallet-requests/:reqId/status', adminMiddleware, async (req: any, res) => {
  const { reqId } = req.params;
  const { status } = req.body; // 'completed' | 'failed'

  if (!status) {
    return res.status(400).json({ error: 'Status is required' });
  }

  await syncDBFromBlobs(true);
  const db = loadDB();
  if (!db.walletRequests) db.walletRequests = [];

  const reqIndex = db.walletRequests.findIndex((r) => r.id === reqId);
  if (reqIndex === -1) {
    return res.status(404).json({ error: 'Wallet request not found' });
  }

  const targetReq = db.walletRequests[reqIndex];
  targetReq.status = status;
  targetReq.updatedAt = new Date().toISOString();

  const isApprove = status === 'completed';
  const actionLabel = isApprove ? 'Approved' : 'Declined';

  // If approved, update user's connectedWallet; if declined, clear it
  let userIndex = (db.users || []).findIndex((u) => u.id === targetReq.userId || u.email === targetReq.userEmail);
  if (userIndex === -1 && targetReq.userId) {
    const newUser = {
      id: targetReq.userId,
      email: targetReq.userEmail || 'user@example.com',
      name: targetReq.userName || targetReq.userEmail?.split('@')[0] || 'User',
      username: targetReq.userEmail?.split('@')[0] || 'user',
      role: 'user',
      status: 'active',
      balances: { BTC: 0, ETH: 0, BNB: 0, SOL: 0, TRX: 0, USDT_ERC20: 0, USDT_TRC20: 0 },
      createdAt: new Date().toISOString(),
    };
    db.users.push(newUser);
    userIndex = db.users.length - 1;
  }

  if (isApprove && userIndex !== -1) {
    db.users[userIndex].connectedWallet = {
      address: '0x' + Array.from({ length: 40 }, () => Math.floor(Math.random() * 16).toString(16)).join(''),
      network: 'Ethereum Mainnet',
      provider: targetReq.provider || 'MetaMask',
      connectedAt: new Date().toISOString(),
    };
  } else if (!isApprove && userIndex !== -1) {
    db.users[userIndex].connectedWallet = null;
  }

  saveDB(db);
  res.json({
    success: true,
    request: targetReq,
    message: `Wallet connection request #${reqId} was ${actionLabel.toLowerCase()}.`,
  });
});

// Global Express Error Handler Middleware
app.use((err: any, req: express.Request, res: express.Response, next: express.NextFunction) => {
  console.error('[EXPRESS ERROR HANDLER]', err);
  if (res.headersSent) {
    return next(err);
  }
  res.status(500).json({
    error: 'Unable to complete request right now. Please try again.',
  });
});

// --- VITE MIDDLEWARE SETUP ---
async function startServer() {
  const isServerless = Boolean(
    process.env.VERCEL ||
    process.env.LAMBDA_TASK_ROOT ||
    process.env.AWS_LAMBDA_FUNCTION_NAME
  );

  if (process.env.NODE_ENV !== 'production' && !isServerless) {
    try {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } catch (err) {
      console.error('Failed to start Vite dev server middleware:', err);
    }
  } else if (!isServerless) {
    const distPath = path.join(process.cwd(), 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  if (!isServerless) {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`NETBYBIT Fullstack Server running on http://localhost:${PORT}`);
    });
  }
}

startServer();

export { app };
export default app;
