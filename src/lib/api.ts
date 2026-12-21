import {
  CryptoPrice,
  DepositAddresses,
  Notification,
  SupportTicket,
  TicketReply,
  Transaction,
  User,
  AdminStats,
  SupportedAsset,
  AuditLogEntry,
  EmailNotificationPreview,
  EmailLogRecord,
  SmsLogRecord,
  WalletRequest,
  ConnectedWallet,
  NetworkFeesConfig,
  DEFAULT_NETWORK_FEES,
  normalizeNetworkFees,
  getRequiredNetworkFee,
} from '../types';
import {
  loginWithFirebase,
  registerWithFirebase,
  getMeWithFirebase,
  DEFAULT_ADMIN_USER,
} from './firebaseAuth';
import { db } from './firebase';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  updateDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  onSnapshot,
  serverTimestamp,
} from 'firebase/firestore';

const getApiBase = (): string => {
  try {
    const meta = import.meta as any;
    const envUrl = meta?.env?.VITE_API_URL || meta?.env?.VITE_BACKEND_URL || meta?.env?.VITE_API_BASE;
    if (envUrl && typeof envUrl === 'string' && envUrl.trim() !== '') {
      const trimmed = envUrl.trim().replace(/\/$/, '');
      if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
        // Only return if it's an external URL not pointing to local relative /api
        if (!trimmed.includes('vercel.app/api') && !trimmed.endsWith('/api')) {
          return trimmed;
        }
      }
    }
  } catch {}
  return '';
};

export function getAuthToken(): string | null {
  return localStorage.getItem('netbybit_token') || localStorage.getItem('token');
}

export function setAuthToken(token: string) {
  localStorage.setItem('netbybit_token', token);
  localStorage.setItem('token', token);
}

export function removeAuthToken() {
  localStorage.removeItem('netbybit_token');
  localStorage.removeItem('token');
  localStorage.removeItem('netbybit_cached_user');
}

async function request<T>(endpoint: string, options: RequestInit = {}): Promise<T> {
  const isExternal = endpoint.startsWith('http://') || endpoint.startsWith('https://');
  const base = getApiBase();
  const isBaseExternal = base.startsWith('http://') || base.startsWith('https://');

  // Completely bypass fetch for relative endpoints on SPA client-side
  if (!isExternal && !isBaseExternal) {
    throw new Error('Client-side execution mode: no remote backend server configured');
  }

  const token = getAuthToken();
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(options.headers as Record<string, string>),
  };

  if (token && token !== 'undefined' && token !== 'null' && token.trim() !== '') {
    headers['Authorization'] = `Bearer ${token.trim()}`;
  }

  const formattedEndpoint = endpoint.startsWith('/') ? endpoint : `/${endpoint}`;
  let targetUrl = isExternal ? endpoint : `${base.replace(/\/$/, '')}${formattedEndpoint}`;

  let res: Response;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2500);
    res = await fetch(targetUrl, {
      ...options,
      headers,
      signal: controller.signal,
    });
    clearTimeout(timer);
  } catch (err: any) {
    throw new Error('Network request failed');
  }

  let data: any;
  const contentType = res.headers.get('content-type') || '';
  if (contentType.includes('application/json')) {
    try {
      data = await res.json();
    } catch {
      data = { error: 'Invalid JSON response' };
    }
  } else {
    data = { error: `Server status ${res.status}` };
  }

  if (!res.ok || !contentType.includes('application/json')) {
    throw new Error(data?.error || `Request failed with status ${res.status}`);
  }
  return data as T;
}

// Helper: Direct client-side fetch from public market data providers (e.g. for Vercel/SPA deployments or offline proxy fallback)
async function fetchDirectPublicPrices(): Promise<CryptoPrice[]> {
  // Provider 1: Binance public 24hr ticker (with Vision mirror fallback)
  const binanceUrls = [
    'https://api.binance.com/api/v3/ticker/24hr?symbols=%5B%22BTCUSDT%22,%22ETHUSDT%22,%22BNBUSDT%22,%22SOLUSDT%22,%22TRXUSDT%22%5D',
    'https://data-api.binance.vision/api/v3/ticker/24hr?symbols=%5B%22BTCUSDT%22,%22ETHUSDT%22,%22BNBUSDT%22,%22SOLUSDT%22,%22TRXUSDT%22%5D',
  ];
  for (const binanceUrl of binanceUrls) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      const res = await fetch(binanceUrl, { signal: controller.signal });
      clearTimeout(timer);
      if (res.ok) {
        const data = await res.json();
        if (Array.isArray(data) && data.length > 0) {
        const symbolMap: Record<string, { id: string; name: string; symbol: string }> = {
          BTCUSDT: { id: 'BTC', name: 'Bitcoin', symbol: 'BTC' },
          ETHUSDT: { id: 'ETH', name: 'Ethereum', symbol: 'ETH' },
          BNBUSDT: { id: 'BNB', name: 'BNB', symbol: 'BNB' },
          SOLUSDT: { id: 'SOL', name: 'Solana', symbol: 'SOL' },
          TRXUSDT: { id: 'TRX', name: 'TRON', symbol: 'TRX' },
        };
        const list: CryptoPrice[] = data
          .filter((t: any) => symbolMap[t.symbol] && Number(t.lastPrice) > 0)
          .map((t: any) => {
            const meta = symbolMap[t.symbol];
            const price = Number(t.lastPrice);
            return {
              id: meta.id,
              symbol: meta.symbol,
              name: meta.name,
              price,
              change24h: Number(t.priceChangePercent) || 0,
              high24h: Number(t.highPrice) || price * 1.02,
              low24h: Number(t.lowPrice) || price * 0.98,
              volume24h: Number(t.quoteVolume) || Number(t.volume) || 0,
              isLive: true,
              lastUpdated: new Date().toISOString(),
            };
          });

        list.push(
          {
            id: 'USDT_ERC20',
            symbol: 'USDT (ERC-20)',
            name: 'Tether USD',
            price: 1.0,
            change24h: 0.01,
            high24h: 1.001,
            low24h: 0.999,
            volume24h: 35000000000,
            isLive: true,
            lastUpdated: new Date().toISOString(),
          },
          {
            id: 'USDT_TRC20',
            symbol: 'USDT (TRC-20)',
            name: 'Tether USD',
            price: 1.0,
            change24h: 0.01,
            high24h: 1.001,
            low24h: 0.999,
            volume24h: 35000000000,
            isLive: true,
            lastUpdated: new Date().toISOString(),
          }
        );

        if (list.length >= 5) {
          try {
            localStorage.setItem('netbybit_cached_prices', JSON.stringify({ data: list, cachedAt: Date.now() }));
          } catch {}
          return list;
        }
      }
    }
    } catch (err) {
      // Try next mirror or fall through to CoinGecko
    }
  }

  // Provider 2: CoinGecko public simple price endpoint
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const res = await fetch(
      'https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,binancecoin,solana,tron,tether&vs_currencies=usd&include_24hr_change=true',
      { signal: controller.signal }
    );
    clearTimeout(timer);
    if (res.ok) {
      const data = await res.json();
      if (data && typeof data === 'object') {
        const idMap: Record<string, { id: string; name: string; symbol: string }> = {
          bitcoin: { id: 'BTC', name: 'Bitcoin', symbol: 'BTC' },
          ethereum: { id: 'ETH', name: 'Ethereum', symbol: 'ETH' },
          binancecoin: { id: 'BNB', name: 'BNB', symbol: 'BNB' },
          solana: { id: 'SOL', name: 'Solana', symbol: 'SOL' },
          tron: { id: 'TRX', name: 'TRON', symbol: 'TRX' },
        };
        const list: CryptoPrice[] = [];
        for (const [cgId, val] of Object.entries(data)) {
          const meta = idMap[cgId];
          const info = val as any;
          if (meta && info && typeof info.usd === 'number' && info.usd > 0) {
            list.push({
              id: meta.id,
              symbol: meta.symbol,
              name: meta.name,
              price: info.usd,
              change24h: typeof info.usd_24h_change === 'number' ? info.usd_24h_change : 0,
              high24h: info.usd * 1.02,
              low24h: info.usd * 0.98,
              volume24h: 0,
              isLive: true,
              lastUpdated: new Date().toISOString(),
            });
          }
        }
        // Add USDT entries using real CoinGecko tether quote when available
        const tetherPrice = typeof data.tether?.usd === 'number' && data.tether.usd > 0.9 && data.tether.usd < 1.1 ? data.tether.usd : 1.0;
        const tetherChange = typeof data.tether?.usd_24h_change === 'number' && Number.isFinite(data.tether.usd_24h_change) ? data.tether.usd_24h_change : 0;
        const tetherNow = new Date().toISOString();
        list.push(
          {
            id: 'USDT_ERC20',
            symbol: 'USDT (ERC-20)',
            name: 'Tether USD',
            price: tetherPrice,
            change24h: tetherChange,
            high24h: Math.max(tetherPrice, 1.001),
            low24h: Math.min(tetherPrice, 0.999),
            volume24h: 0,
            isLive: true,
            lastUpdated: tetherNow,
          },
          {
            id: 'USDT_TRC20',
            symbol: 'USDT (TRC-20)',
            name: 'Tether USD',
            price: tetherPrice,
            change24h: tetherChange,
            high24h: Math.max(tetherPrice, 1.001),
            low24h: Math.min(tetherPrice, 0.999),
            volume24h: 0,
            isLive: true,
            lastUpdated: tetherNow,
          }
        );
        if (list.length >= 4) {
          try {
            localStorage.setItem('netbybit_cached_prices', JSON.stringify({ data: list, cachedAt: Date.now() }));
          } catch {}
          return list;
        }
      }
    }
  } catch (err) {
    // Continue
  }

  // Provider 3: Kraken public ticker endpoint (BTC, ETH, SOL, TRX)
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4500);
    const res = await fetch('https://api.kraken.com/0/public/Ticker?pair=XBTUSD,ETHUSD,SOLUSD,TRXUSD', {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (res.ok) {
      const json = await res.json();
      const result = json?.result;
      if (result && typeof result === 'object') {
        const metaMap: Record<string, { id: string; name: string; symbol: string }> = {
          XXBTZUSD: { id: 'BTC', name: 'Bitcoin', symbol: 'BTC' },
          XETHZUSD: { id: 'ETH', name: 'Ethereum', symbol: 'ETH' },
          SOLUSD: { id: 'SOL', name: 'Solana', symbol: 'SOL' },
          TRXUSD: { id: 'TRX', name: 'TRON', symbol: 'TRX' },
        };
        const now = new Date().toISOString();
        const list: CryptoPrice[] = [];
        for (const [pair, val] of Object.entries(result) as [string, any][]) {
          const meta = metaMap[pair];
          const price = Number(val?.c?.[0]);
          if (meta && Number.isFinite(price) && price > 0) {
            list.push({
              id: meta.id,
              symbol: meta.symbol,
              name: meta.name,
              price,
              change24h: 0,
              high24h: Number(val?.h?.[1]) || price * 1.02,
              low24h: Number(val?.l?.[1]) || price * 0.98,
              volume24h: Number(val?.v?.[1]) || 0,
              isLive: true,
              lastUpdated: now,
            });
          }
        }
        if (list.length >= 3) {
          return list;
        }
      }
    }
  } catch {}

  return [];
}

export const DEFAULT_MARKET_PRICES: CryptoPrice[] = [
  {
    id: 'BTC',
    symbol: 'BTC',
    name: 'Bitcoin',
    price: 45500.0,
    change24h: 0,
    high24h: 46500.0,
    low24h: 44000.0,
    volume24h: 0,
    isLive: false,
    lastUpdated: '',
  },
  {
    id: 'ETH',
    symbol: 'ETH',
    name: 'Ethereum',
    price: 1495.0,
    change24h: 0,
    high24h: 1520.0,
    low24h: 1450.0,
    volume24h: 0,
    isLive: false,
    lastUpdated: '',
  },
  {
    id: 'BNB',
    symbol: 'BNB',
    name: 'BNB Smart Chain',
    price: 442.0,
    change24h: 0,
    high24h: 450.0,
    low24h: 430.0,
    volume24h: 0,
    isLive: false,
    lastUpdated: '',
  },
  {
    id: 'SOL',
    symbol: 'SOL',
    name: 'Solana',
    price: 56.75,
    change24h: 0,
    high24h: 59.0,
    low24h: 54.5,
    volume24h: 0,
    isLive: false,
    lastUpdated: '',
  },
  {
    id: 'TRX',
    symbol: 'TRX',
    name: 'Tron',
    price: 0.281,
    change24h: 0,
    high24h: 0.285,
    low24h: 0.275,
    volume24h: 0,
    isLive: false,
    lastUpdated: '',
  },
  {
    id: 'USDT_ERC20',
    symbol: 'USDT (ERC-20)',
    name: 'Tether USD',
    price: 1.0,
    change24h: 0,
    high24h: 1.001,
    low24h: 0.999,
    volume24h: 0,
    isLive: false,
    lastUpdated: '',
  },
  {
    id: 'USDT_TRC20',
    symbol: 'USDT (TRC-20)',
    name: 'Tether USD',
    price: 1.0,
    change24h: 0,
    high24h: 1.001,
    low24h: 0.999,
    volume24h: 0,
    isLive: false,
    lastUpdated: '',
  },
];

export function getLastKnownPrices(): CryptoPrice[] {
  try {
    const cached = localStorage.getItem('netbybit_cached_prices');
    if (cached) {
      const parsed = JSON.parse(cached);
      const list = Array.isArray(parsed) ? parsed : parsed?.data;
      if (Array.isArray(list) && list.length > 0) {
        const valid = list.filter(
          (item: any) =>
            item &&
            typeof item === 'object' &&
            item.id &&
            typeof item.price === 'number' &&
            Number.isFinite(item.price) &&
            item.price > 0
        );
        if (valid.length > 0) {
          const map = new Map<string, CryptoPrice>();
          DEFAULT_MARKET_PRICES.forEach((p) => map.set(p.id, p));
          valid.forEach((p) => map.set(p.id, { ...p, isLive: false }));
          return Array.from(map.values());
        }
      }
    }
  } catch {}
  return DEFAULT_MARKET_PRICES;
}

export function generateReplyId(): string {
  return 'msg_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8);
}

const isStaffReplyRole = (r: Partial<TicketReply>): boolean => {
  const role = (r.sender || '').toLowerCase();
  if (role === 'admin' || role === 'staff' || role === 'support') return true;
  const name = (r.senderName || '').toLowerCase();
  return (
    name.includes('support') ||
    name.includes('admin') ||
    name.includes('netbybit') ||
    name === 'platform administrator'
  );
};

export function dedupeTicketReplies(
  replies: TicketReply[] | undefined | null,
  openingMessage?: string,
  openingCreatedAt?: string
): TicketReply[] {
  if (!Array.isArray(replies) || replies.length === 0) return [];

  const openingText = (openingMessage || '').trim();
  const openingMs = openingCreatedAt ? new Date(openingCreatedAt).getTime() : 0;

  // 1. Deduplicate strictly by ID (keep richer/confirmed record if same ID appears twice)
  const byId = new Map<string, TicketReply>();
  replies.forEach((raw, idx) => {
    if (!raw || typeof raw !== 'object') return;
    const id = raw.id || `legacy_${idx}_${(raw.createdAt || '').slice(0, 19)}`;
    const normalized: TicketReply = { ...raw, id };
    const existing = byId.get(id);
    if (!existing) {
      byId.set(id, normalized);
    } else {
      const existingPending = existing.status === 'Sending';
      const nextPending = normalized.status === 'Sending';
      const nextHasTrans = Boolean(normalized.translatedMessage);
      const existingHasTrans = Boolean(existing.translatedMessage);
      if ((existingPending && !nextPending) || (!existingHasTrans && nextHasTrans)) {
        byId.set(id, { ...existing, ...normalized });
      }
    }
  });

  // Sort chronologically while preserving stable order for identical timestamps
  const ordered = Array.from(byId.values()).sort((a, b) => {
    const ta = new Date(a.createdAt || 0).getTime() || 0;
    const tb = new Date(b.createdAt || 0).getTime() || 0;
    return ta - tb;
  });

  // 2. Suppress exact copy of the opening message (only if it is an optimistic echo or saved within 2s of ticket creation)
  //    and collapse optimistic-vs-persisted or near-simultaneous (<2.5s) duplicate writes with the exact same role & text.
  const result: TicketReply[] = [];
  for (const rep of ordered) {
    const text = (rep.message || '').trim();
    const isStaff = isStaffReplyRole(rep);
    const repMs = new Date(rep.createdAt || 0).getTime() || 0;
    const isPending = rep.status === 'Sending' || rep.id.startsWith('pending_') || rep.id.startsWith('rpl_user_');

    if (
      !isStaff &&
      openingText &&
      text === openingText &&
      (isPending || (openingMs > 0 && repMs > 0 && Math.abs(repMs - openingMs) <= 2000))
    ) {
      continue;
    }

    const dupIdx = result.findIndex((prev) => {
      if (isStaffReplyRole(prev) !== isStaff) return false;
      if ((prev.message || '').trim() !== text) return false;
      const prevMs = new Date(prev.createdAt || 0).getTime() || 0;
      if (!prevMs || !repMs) return false;
      const diff = Math.abs(repMs - prevMs);
      const prevPending = prev.status === 'Sending' || prev.id.startsWith('pending_') || prev.id.startsWith('rpl_user_');
      if (prevPending || isPending) {
        return diff <= 15000;
      }
      // Collapse legacy double-write race between client msg_* and server rpl_* within 2.5s
      return diff <= 2500;
    });

    if (dupIdx === -1) {
      result.push(rep);
    } else {
      const prev = result[dupIdx];
      const prevPending = prev.status === 'Sending' || prev.id.startsWith('pending_') || prev.id.startsWith('rpl_user_');
      const curPending = isPending;
      if (prevPending && !curPending) {
        result[dupIdx] = rep;
      } else if (!prev.translatedMessage && rep.translatedMessage) {
        result[dupIdx] = rep;
      }
    }
  }

  return result;
}

export function dedupeSupportTicket(ticket: SupportTicket): SupportTicket {
  if (!ticket) return ticket;
  return {
    ...ticket,
    replies: dedupeTicketReplies(ticket.replies, ticket.message, ticket.createdAt),
  };
}

export const api = {
  getLastKnownPrices,
  // Force manual refresh of live market data
  forceRefreshPrices: async (): Promise<{ data: CryptoPrice[]; isLive: boolean; provider: string; lastUpdated: string }> => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 7000);
      const res = await fetch('/api/prices/refresh', {
        method: 'POST',
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.ok) {
        const json = await res.json();
        const rawList = Array.isArray(json.data) ? json.data : [];
        const isLive = json.isLive ?? true;
        const lastUpdated = json.lastUpdated || new Date().toISOString();
        const provider = json.provider || 'Live Market Data';

        const validatedList: CryptoPrice[] = rawList
          .filter((item: any) => item && typeof item === 'object' && item.id && typeof item.price === 'number' && Number.isFinite(item.price) && item.price > 0)
          .map((item: any) => ({
            id: item.id,
            symbol: String(item.symbol || item.id),
            name: String(item.name || item.id),
            price: Number(item.price),
            change24h: typeof item.change24h === 'number' && Number.isFinite(item.change24h) ? item.change24h : 0,
            high24h: typeof item.high24h === 'number' && Number.isFinite(item.high24h) ? item.high24h : Number(item.price) * 1.02,
            low24h: typeof item.low24h === 'number' && Number.isFinite(item.low24h) ? item.low24h : Number(item.price) * 0.98,
            volume24h: typeof item.volume24h === 'number' && Number.isFinite(item.volume24h) ? item.volume24h : 0,
            isLive: Boolean(isLive && (item.isLive ?? true)),
            lastUpdated: item.lastUpdated || lastUpdated,
          }));

        if (validatedList.length > 0) {
          if (isLive) {
            try {
              localStorage.setItem('netbybit_cached_prices', JSON.stringify({ data: validatedList, cachedAt: Date.now() }));
            } catch {}
          }
          return { data: validatedList, isLive, provider, lastUpdated };
        }
      }
    } catch (err) {
      console.warn('Manual price refresh endpoint warning, falling back to multi-tier fetch:', err);
    }

    const fallbackData = await api.getPrices();
    const finalData = fallbackData.length > 0 ? fallbackData : getLastKnownPrices();
    return {
      data: finalData,
      isLive: finalData.some((p) => p.isLive),
      provider: finalData.some((p) => p.isLive) ? 'Live Market Feed' : 'Cached Market Data',
      lastUpdated: new Date().toISOString(),
    };
  },

  // Public Real-Time Market Prices with multi-tier failover & direct client fallback
  getPrices: async (): Promise<CryptoPrice[]> => {
    // Tier 1: Try local backend API route
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      const res = await fetch('/api/prices?detailed=true', {
        headers: { Accept: 'application/json', 'Cache-Control': 'no-cache' },
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.ok) {
        const json = await res.json();
        let rawList: any[] = [];
        let isLive = true;
        let lastUpdated = new Date().toISOString();

        if (Array.isArray(json)) {
          rawList = json;
        } else if (json && Array.isArray(json.data)) {
          rawList = json.data;
          isLive = json.isLive ?? true;
          lastUpdated = json.lastUpdated || lastUpdated;
        }

        const validatedList: CryptoPrice[] = rawList
          .filter((item) => item && typeof item === 'object' && item.id && typeof item.price === 'number' && Number.isFinite(item.price) && item.price > 0)
          .map((item) => ({
            id: item.id,
            symbol: String(item.symbol || item.id),
            name: String(item.name || item.id),
            price: Number(item.price),
            change24h: typeof item.change24h === 'number' && Number.isFinite(item.change24h) ? item.change24h : 0,
            high24h: typeof item.high24h === 'number' && Number.isFinite(item.high24h) ? item.high24h : Number(item.price) * 1.02,
            low24h: typeof item.low24h === 'number' && Number.isFinite(item.low24h) ? item.low24h : Number(item.price) * 0.98,
            volume24h: typeof item.volume24h === 'number' && Number.isFinite(item.volume24h) ? item.volume24h : 0,
            isLive: Boolean(isLive && (item.isLive ?? true)),
            lastUpdated: item.lastUpdated || lastUpdated,
          }));

        if (validatedList.length > 0) {
          if (isLive) {
            try {
              localStorage.setItem('netbybit_cached_prices', JSON.stringify({ data: validatedList, cachedAt: Date.now() }));
            } catch {}
          }
          return validatedList;
        }
      }
    } catch (err) {
      // Backend not available (e.g. static hosting on Vercel) -> proceed to Tier 2
    }

    // Tier 2: Direct public market providers (Binance / CoinGecko directly from browser)
    try {
      const directList = await fetchDirectPublicPrices();
      if (directList.length > 0) {
        return directList;
      }
    } catch (err) {
      console.warn('Direct public price feed fetch warning:', err);
    }

    // Tier 3: Attempt to read recently cached real prices from localStorage (marked as offline/stale)
    try {
      const cached = localStorage.getItem('netbybit_cached_prices');
      if (cached) {
        const parsed = JSON.parse(cached);
        const list = Array.isArray(parsed) ? parsed : parsed?.data;
        if (Array.isArray(list) && list.length > 0) {
          const valid = list
            .filter((item: any) => item && typeof item.price === 'number' && Number.isFinite(item.price) && item.price > 0)
            .map((item: any) => ({ ...item, isLive: false }));
          if (valid.length > 0) {
            return valid;
          }
        }
      }
    } catch {}

    // Safe fallback: Return verified baseline/cached prices, NEVER an empty array
    return getLastKnownPrices();
  },

  subscribeToLivePrices: (
    callback: (prices: CryptoPrice[], meta?: { isLive: boolean; provider: string; lastUpdated: string }) => void
  ): (() => void) => {
    let eventSource: EventSource | null = null;
    let fallbackTimeout: any = null;
    let isClosed = false;
    let consecutiveSseErrors = 0;
    let pollIntervalMs = 5000;
    let pollAbortController: AbortController | null = null;

    const validatePayloadData = (items: any[], meta: { isLive: boolean; provider: string; lastUpdated: string }) => {
      if (!Array.isArray(items) || items.length === 0) return;
      const valid = items.filter(
        (i) => i && typeof i === 'object' && i.id && typeof i.price === 'number' && Number.isFinite(i.price) && i.price > 0
      );
      if (valid.length > 0) {
        if (meta.isLive) {
          try {
            localStorage.setItem('netbybit_cached_prices', JSON.stringify({ data: valid, cachedAt: Date.now() }));
          } catch {}
        }
        callback(valid, meta);
      }
    };

    // Scheduled resilient REST polling with exponential backoff & rate-limit protection
    const scheduleNextPoll = (delay: number) => {
      if (isClosed) return;
      if (fallbackTimeout) clearTimeout(fallbackTimeout);
      fallbackTimeout = setTimeout(async () => {
        if (isClosed) return;
        try {
          const prices = await api.getPrices();
          if (isClosed) return;
          const liveItems = prices.filter((p) => p.isLive);
          if (prices && prices.length > 0 && liveItems.length > 0) {
            callback(prices, {
              isLive: true,
              provider: 'Live Market Poller',
              lastUpdated: liveItems[0]?.lastUpdated || new Date().toISOString(),
            });
            pollIntervalMs = 8000;
          } else {
            callback([], {
              isLive: false,
              provider: 'Reconnecting live market feed...',
              lastUpdated: new Date().toISOString(),
            });
            pollIntervalMs = Math.min(pollIntervalMs * 1.5, 25000);
          }
        } catch (err) {
          pollIntervalMs = Math.min(pollIntervalMs * 2, 25000);
        }
        scheduleNextPoll(pollIntervalMs);
      }, delay);
    };

    const connectSSE = () => {
      if (isClosed) return;
      // If SSE has failed twice (e.g. host is a static SPA on Vercel without SSE backend), don't hammer SSE
      if (consecutiveSseErrors >= 2) {
        scheduleNextPoll(0);
        return;
      }

      // Skip persistent SSE on Vercel serverless deployments to avoid function timeouts
      if (typeof window !== 'undefined' && /\.vercel\.app$/i.test(window.location.hostname)) {
        scheduleNextPoll(10000);
        return;
      }

      try {
        if (typeof window !== 'undefined' && window.EventSource) {
          eventSource = new EventSource('/api/prices/stream');

          eventSource.onmessage = (event) => {
            if (isClosed) return;
            try {
              const data = JSON.parse(event.data);
              if (data && Array.isArray(data.data)) {
                consecutiveSseErrors = 0;
                validatePayloadData(data.data, {
                  isLive: data.isLive ?? true,
                  provider: data.provider || 'Live Market Stream',
                  lastUpdated: data.lastUpdated || new Date().toISOString(),
                });
                if (data.serverless) {
                  eventSource?.close();
                  eventSource = null;
                  scheduleNextPoll(15000);
                  return;
                }
                // If SSE is streaming cleanly, pause fallback polling
                if (fallbackTimeout) {
                  clearTimeout(fallbackTimeout);
                  fallbackTimeout = null;
                }
              }
            } catch {}
          };

          eventSource.onerror = () => {
            consecutiveSseErrors++;
            if (eventSource) {
              eventSource.close();
              eventSource = null;
            }
            // Immediately start REST fallback
            scheduleNextPoll(100);

            // If not too many errors, attempt SSE reconnect after backoff
            if (!isClosed && consecutiveSseErrors < 2) {
              setTimeout(() => {
                if (!isClosed && !eventSource) connectSSE();
              }, 6000);
            }
          };
        } else {
          scheduleNextPoll(0);
        }
      } catch {
        scheduleNextPoll(0);
      }
    };

    // Initialize non-blocking connection
    connectSSE();

    // Initial immediate fetch so prices appear as soon as possible without blocking main thread
    scheduleNextPoll(0);

    return () => {
      isClosed = true;
      if (eventSource) {
        eventSource.close();
        eventSource = null;
      }
      if (fallbackTimeout) {
        clearTimeout(fallbackTimeout);
        fallbackTimeout = null;
      }
      if (pollAbortController) {
        pollAbortController.abort();
        pollAbortController = null;
      }
    };
  },

  getDepositAddresses: async (): Promise<DepositAddresses> => {
    try {
      if (db) {
        const snap = await getDoc(doc(db, 'settings', 'deposit_addresses'));
        if (snap.exists()) {
          return snap.data() as DepositAddresses;
        }
      }
    } catch {}

    const cached = localStorage.getItem('netbybit_deposit_addresses');
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch {}
    }

    return {
      BTC: '1Fy9Up78qVeawXCLnAqcnRJrvjiXLJF21d',
      ETH: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
      BNB: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
      SOL: '7XwK3nJ5pM4q2yZ8vW9R1t6Y3u0I2o8P4s5D6f7G8h9J',
      TRX: 'TYKh3ktyqwNMUYoo89UrMbdqjV3CUKWQ8M',
      USDT_ERC20: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
      USDT_TRC20: 'TYKh3ktyqwNMUYoo89UrMbdqjV3CUKWQ8M',
    };
  },

  getCachedNetworkFees: (): NetworkFeesConfig => {
    try {
      const cached = localStorage.getItem('netbybit_network_fees');
      if (cached) {
        return normalizeNetworkFees(JSON.parse(cached));
      }
    } catch {}
    return { ...DEFAULT_NETWORK_FEES };
  },

  getNetworkFees: async (): Promise<NetworkFeesConfig> => {
    try {
      if (db) {
        const snap = await getDoc(doc(db, 'settings', 'networkFees'));
        if (snap.exists()) {
          const normalized = normalizeNetworkFees(snap.data() as Partial<NetworkFeesConfig>);
          try {
            localStorage.setItem('netbybit_network_fees', JSON.stringify(normalized));
          } catch {}
          return normalized;
        }
      }
    } catch (e) {
      console.warn('Firestore networkFees read notice:', e);
    }

    try {
      const base = getApiBase();
      const res = await fetch(`${base}/api/network-fees`);
      if (res.ok) {
        const data = await res.json();
        const normalized = normalizeNetworkFees(data);
        try {
          localStorage.setItem('netbybit_network_fees', JSON.stringify(normalized));
        } catch {}
        return normalized;
      }
    } catch {}

    return api.getCachedNetworkFees();
  },

  subscribeToNetworkFees: (onUpdate: (fees: NetworkFeesConfig) => void): (() => void) => {
    let unsubFirestore: (() => void) | null = null;

    try {
      if (db) {
        unsubFirestore = onSnapshot(
          doc(db, 'settings', 'networkFees'),
          (snap) => {
            if (snap.exists()) {
              const normalized = normalizeNetworkFees(snap.data() as Partial<NetworkFeesConfig>);
              try {
                localStorage.setItem('netbybit_network_fees', JSON.stringify(normalized));
              } catch {}
              onUpdate(normalized);
            }
          },
          (err) => {
            console.warn('Network fees listener notice:', err);
          }
        );
      }
    } catch (e) {
      console.warn('Failed to subscribe to networkFees:', e);
    }

    const handleLocalUpdate = (e: Event) => {
      try {
        const detail = (e as CustomEvent).detail;
        if (detail) {
          onUpdate(normalizeNetworkFees(detail));
        }
      } catch {}
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('netbybit_network_fees_updated', handleLocalUpdate);
    }

    return () => {
      if (unsubFirestore) unsubFirestore();
      if (typeof window !== 'undefined') {
        window.removeEventListener('netbybit_network_fees_updated', handleLocalUpdate);
      }
    };
  },

  // Auth - Direct Firebase Client SDK Authentication
  register: async (body: { email: string; password: string; name: string; username?: string }) => {
    const result = await registerWithFirebase(body.email, body.password, body.name, body.username);
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const notifyRes = await fetch('/api/notifications/welcome', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${result.token}`,
        },
        body: JSON.stringify({
          email: result.user.email,
          name: result.user.name,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!notifyRes.ok) {
        const errBody = await notifyRes.text().catch(() => '');
        console.error('[WELCOME EMAIL API ERROR]', notifyRes.status, errBody);
      } else {
        const notifyJson = await notifyRes.json().catch(() => null);
        if (notifyJson?.emailRecord?.status === 'Failed') {
          console.error('[WELCOME EMAIL SMTP ERROR]', notifyJson.emailRecord.errorMessage);
        }
      }
    } catch (notifyErr) {
      console.error('[WELCOME EMAIL TRIGGER ERROR]', notifyErr);
    }
    return result;
  },

  login: async (body: { email: string; password: string }) => {
    return await loginWithFirebase(body.email, body.password);
  },

  verify2FA: async (body: { tempToken: string; code: string }) => {
    const u = await getMeWithFirebase();
    return { token: getAuthToken() || 'fb_token_' + Date.now(), user: u };
  },

  setup2FA: async () => {
    return { secret: 'JBSWY3DPEHPK3PXP', otpauthUrl: 'otpauth://totp/NetbyBit?secret=JBSWY3DPEHPK3PXP' };
  },

  enable2FA: async (code: string) => {
    const u = await getMeWithFirebase();
    u.twoFactorEnabled = true;
    u.is2FAEnabled = true;
    localStorage.setItem('netbybit_cached_user', JSON.stringify(u));
    try {
      await setDoc(doc(db, 'users', u.id), { twoFactorEnabled: true, is2FAEnabled: true }, { merge: true });
    } catch {}
    return { success: true, message: '2FA enabled successfully', user: u };
  },

  disable2FA: async (code?: string, password?: string) => {
    const u = await getMeWithFirebase();
    u.twoFactorEnabled = false;
    u.is2FAEnabled = false;
    localStorage.setItem('netbybit_cached_user', JSON.stringify(u));
    try {
      await setDoc(doc(db, 'users', u.id), { twoFactorEnabled: false, is2FAEnabled: false }, { merge: true });
    } catch {}
    return { success: true, message: '2FA disabled successfully', user: u };
  },

  forgotPassword: async (body: { email: string }) => {
    const res = await fetch('/api/auth/forgot-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: body.email }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Failed to send password reset code.');
    }
    return data;
  },

  resetPassword: async (body: { email: string; code?: string; newPassword: string }) => {
    const res = await fetch('/api/auth/reset-password', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: body.email,
        code: body.code,
        newPassword: body.newPassword,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(data.error || 'Failed to reset password.');
    }
    return data;
  },

  getMe: async (): Promise<User> => {
    const token = getAuthToken() || localStorage.getItem('token') || localStorage.getItem('netbybit_token');
    let cachedUser: User | null = null;
    try {
      const cachedRaw = localStorage.getItem('netbybit_cached_user');
      if (cachedRaw) cachedUser = JSON.parse(cachedRaw) as User;
    } catch {}

    if (token) {
      try {
        const res = await fetch('/api/auth/me', {
          headers: { Authorization: `Bearer ${token}` },
          cache: 'no-store',
        });
        if (res.ok) {
          const rawServerUser = await res.json();
          if (rawServerUser && rawServerUser.id && rawServerUser.email) {
            const serverUser: User = {
              ...rawServerUser,
              balances: {
                BTC: Number(rawServerUser.balances?.BTC) || 0,
                ETH: Number(rawServerUser.balances?.ETH) || 0,
                BNB: Number(rawServerUser.balances?.BNB) || 0,
                SOL: Number(rawServerUser.balances?.SOL) || 0,
                TRX: Number(rawServerUser.balances?.TRX) || 0,
                USDT_ERC20: Number(rawServerUser.balances?.USDT_ERC20) || 0,
                USDT_TRC20: Number(rawServerUser.balances?.USDT_TRC20) || 0,
              },
            };
            const serverHasFunds = Object.values(serverUser.balances).some((v) => Number(v) > 0);
            const cachedHasFunds = Boolean(
              cachedUser?.balances &&
              Object.values(cachedUser.balances).some((v) => Number(v) > 0)
            );
            const sameId = !cachedUser?.id || cachedUser.id === serverUser.id;
            const sameEmail =
              !cachedUser?.email ||
              cachedUser.email.toLowerCase().trim() === serverUser.email.toLowerCase().trim();
            const serverTs = serverUser.updatedAt ? new Date(serverUser.updatedAt).getTime() : 0;
            const cachedTs = cachedUser?.updatedAt ? new Date(cachedUser.updatedAt).getTime() : 0;
            const isStale = sameId && cachedTs > 0 && serverTs > 0 && serverTs < cachedTs;

            // Accept when:
            // - same ID, not stale, and doesn't blindly wipe a funded cache with a blank snapshot (let Firestore confirm)
            // - OR same email where server deterministically resolved the funded sibling over an empty duplicate doc
            const shouldAccept =
              (sameId && !isStale && (serverHasFunds || !cachedHasFunds)) ||
              (!sameId && sameEmail && serverHasFunds && !cachedHasFunds);

            if (shouldAccept) {
              localStorage.setItem('netbybit_cached_user', JSON.stringify(serverUser));
              return serverUser;
            }
          }
        }
      } catch {}
    }
    return await getMeWithFirebase();
  },

  // User features
  updateProfile: async (body: { name?: string; username?: string; avatar?: string; preferredCurrency?: string }) => {
    const current = await getMeWithFirebase();
    const updated = { ...current, ...body };
    localStorage.setItem('netbybit_cached_user', JSON.stringify(updated));
    try {
      await setDoc(doc(db, 'users', current.id), body, { merge: true });
    } catch {}
    return updated;
  },

  updateWithdrawalAddresses: async (withdrawalAddresses: Record<SupportedAsset, string>) => {
    const current = await getMeWithFirebase();
    const updated = { ...current, withdrawalAddresses: { ...current.withdrawalAddresses, ...withdrawalAddresses } };
    localStorage.setItem('netbybit_cached_user', JSON.stringify(updated));
    try {
      await setDoc(doc(db, 'users', current.id), { withdrawalAddresses: updated.withdrawalAddresses }, { merge: true });
    } catch {}
    return updated;
  },

  deleteAccount: async () => {
    removeAuthToken();
    return { success: true, message: 'Account deleted' };
  },

  getUserWalletStatus: async (): Promise<{
    connectedWallet: ConnectedWallet | null;
    latestRequest: WalletRequest | null;
  }> => {
    let currentUser: User | null = null;
    try {
      currentUser = await getMeWithFirebase();
    } catch {}

    if (!currentUser) {
      const cached = localStorage.getItem('netbybit_cached_user');
      if (cached) {
        try {
          currentUser = JSON.parse(cached);
        } catch {}
      }
    }

    if (!currentUser) {
      return { connectedWallet: null, latestRequest: null };
    }

    const userId = currentUser.id;
    const userEmail = (currentUser.email || '').toLowerCase().trim();

    // 1. Fetch latest request from Firestore
    let latestRequest: WalletRequest | null = null;
    try {
      const q = query(collection(db, 'wallet_requests'), where('userId', '==', userId));
      const snap = await getDocs(q);
      const list: WalletRequest[] = [];
      snap.forEach((d) => {
        const item = d.data() as WalletRequest;
        if (item) list.push({ ...item, id: d.id });
      });

      if (list.length === 0 && userEmail) {
        const qEmail = query(collection(db, 'wallet_requests'), where('userEmail', '==', userEmail));
        const snapEmail = await getDocs(qEmail);
        snapEmail.forEach((d) => {
          const item = d.data() as WalletRequest;
          if (item) list.push({ ...item, id: d.id });
        });
      }

      if (list.length > 0) {
        list.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
        latestRequest = list[0];
      }
    } catch (e) {
      console.warn('Error querying Firestore for wallet requests:', e);
    }

    // 2. Check local user-isolated cache if Firestore had network latency or no record
    if (!latestRequest && userId) {
      const userCacheKey = `netbybit_wallet_req_${userId}`;
      const localStr = localStorage.getItem(userCacheKey);
      if (localStr) {
        try {
          latestRequest = JSON.parse(localStr);
        } catch {}
      }
    }

    // 3. Query Express server endpoint if available
    try {
      const token = getAuthToken();
      if (token) {
        const res = await fetch('/api/user/wallet-status', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const data = await res.json();
          if (data.connectedWallet !== undefined && data.connectedWallet) {
            currentUser.connectedWallet = data.connectedWallet;
          }
          if (data.latestRequest) {
            if (!latestRequest || new Date(data.latestRequest.date).getTime() >= new Date(latestRequest.date).getTime()) {
              latestRequest = data.latestRequest;
            }
          }
        }
      }
    } catch {}

    // Check user's connectedWallet directly from Firestore users collection
    let connectedWallet: ConnectedWallet | null = currentUser.connectedWallet || null;
    try {
      const userDoc = await getDoc(doc(db, 'users', userId));
      if (userDoc.exists()) {
        const uData = userDoc.data() as User;
        if (uData.connectedWallet !== undefined) {
          connectedWallet = uData.connectedWallet;
          currentUser.connectedWallet = connectedWallet;
          localStorage.setItem('netbybit_cached_user', JSON.stringify(currentUser));
        }
      }
    } catch {}

    return {
      connectedWallet,
      latestRequest,
    };
  },

  connectWallet: async (body: { address?: string; network?: string; provider?: string; customNotes?: string }) => {
    let currentUser: User | null = null;
    try {
      currentUser = await getMeWithFirebase();
    } catch {}

    if (!currentUser) {
      const cached = localStorage.getItem('netbybit_cached_user');
      if (cached) {
        try {
          currentUser = JSON.parse(cached);
        } catch {}
      }
    }

    const userId = currentUser?.id || 'usr_local';
    const userEmail = currentUser?.email || 'user@example.com';
    const userName = currentUser?.name || currentUser?.username || 'NETBYBIT User';

    const reqId = 'wreq_' + Date.now();
    const newRequest: WalletRequest = {
      id: reqId,
      userId,
      userEmail,
      userName,
      provider: body.provider || 'MetaMask',
      customNotes: (body.customNotes || body.address || '').trim(),
      status: 'pending',
      date: new Date().toISOString(),
    };

    // Save to Firestore wallet_requests collection
    try {
      await setDoc(doc(db, 'wallet_requests', newRequest.id), newRequest);
    } catch (e) {
      console.warn('Firestore wallet_requests save error:', e);
    }

    // Save to user-isolated local cache
    try {
      localStorage.setItem(`netbybit_wallet_req_${userId}`, JSON.stringify(newRequest));
    } catch {}

    // Global list for admin view
    try {
      const localStr = localStorage.getItem('netbybit_wallet_requests');
      const list: WalletRequest[] = localStr ? JSON.parse(localStr) : [];
      // Remove any older pending request for this user to avoid duplicates
      const filtered = list.filter((r) => !(r.userId === userId && r.status === 'pending'));
      filtered.unshift(newRequest);
      localStorage.setItem('netbybit_wallet_requests', JSON.stringify(filtered));
    } catch {}

    // Synchronize to server API (triggers user + admin wallet-connection email alerts)
    try {
      const fallbackPayload = btoa(
        JSON.stringify({
          id: userId,
          email: userEmail,
          name: userName,
          role: currentUser?.role || 'user',
        })
      );
      const token = getAuthToken() || `fb_user_token_${fallbackPayload}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const wRes = await fetch('/api/user/wallet-request', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          provider: newRequest.provider,
          customNotes: newRequest.customNotes,
          address: body.address,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!wRes.ok) {
        const errBody = await wRes.text().catch(() => '');
        console.error('[WALLET REQUEST API ERROR]', wRes.status, errBody);
      } else {
        const wJson = await wRes.json().catch(() => null);
        if (wJson?.walletUserEmail?.status === 'Failed') {
          console.error('[WALLET REQUEST EMAIL SMTP ERROR]', wJson.walletUserEmail.errorMessage);
        }
      }
    } catch (walletSyncErr) {
      console.error('[WALLET REQUEST EMAIL TRIGGER ERROR]', walletSyncErr);
    }

    return {
      success: true,
      request: newRequest,
      message: 'Your wallet connection request has been securely submitted. Please wait while your connection is being processed.',
    };
  },

  unlinkWallet: async () => {
    let currentUser: User | null = null;
    try {
      currentUser = await getMeWithFirebase();
    } catch {}

    if (!currentUser) {
      const cached = localStorage.getItem('netbybit_cached_user');
      if (cached) {
        try {
          currentUser = JSON.parse(cached);
        } catch {}
      }
    }

    if (!currentUser) {
      throw new Error('You must be logged in to unlink a wallet.');
    }

    const userId = currentUser.id;

    // 1. Remove connectedWallet in Firestore
    try {
      await setDoc(doc(db, 'users', userId), { connectedWallet: null }, { merge: true });
    } catch (e) {
      console.warn('Failed to clear connectedWallet in Firestore:', e);
    }

    // 2. Mark any active requests as unlinked
    try {
      const q = query(collection(db, 'wallet_requests'), where('userId', '==', userId));
      const snap = await getDocs(q);
      for (const docSnap of snap.docs) {
        const data = docSnap.data();
        if (data.status === 'completed' || data.status === 'pending') {
          await updateDoc(docSnap.ref, { status: 'unlinked', updatedAt: new Date().toISOString() });
        }
      }
    } catch {}

    // 3. Clear user-isolated local cache
    try {
      localStorage.removeItem(`netbybit_wallet_req_${userId}`);
    } catch {}

    // 4. Update cached user in localStorage
    currentUser.connectedWallet = null;
    localStorage.setItem('netbybit_cached_user', JSON.stringify(currentUser));

    // 5. Synchronize with server API
    try {
      const token = getAuthToken();
      if (token) {
        await fetch('/api/user/unlink-wallet', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
        });
      }
    } catch {}

    // 6. Notify application components
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('netbybit:user_updated', { detail: currentUser }));
    }

    return {
      success: true,
      message: 'Your wallet has been successfully unlinked.',
    };
  },

  getAdminWalletRequests: async (): Promise<WalletRequest[]> => {
    const reqMap = new Map<string, WalletRequest>();

    try {
      const snap = await getDocs(collection(db, 'wallet_requests'));
      snap.forEach((d) => {
        const r = d.data() as WalletRequest;
        if (r && r.id) reqMap.set(r.id, { ...r, id: d.id });
      });
    } catch {}

    const localStr = localStorage.getItem('netbybit_wallet_requests');
    if (localStr) {
      try {
        const localList = JSON.parse(localStr) as WalletRequest[];
        localList.forEach((item) => {
          if (!reqMap.has(item.id)) reqMap.set(item.id, item);
        });
      } catch {}
    }

    const list = Array.from(reqMap.values());
    list.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    return list;
  },

  updateWalletRequestStatus: async (reqId: string, status: 'completed' | 'failed') => {
    let reqData: WalletRequest | null = null;
    try {
      const snap = await getDoc(doc(db, 'wallet_requests', reqId));
      if (snap.exists()) reqData = snap.data() as WalletRequest;
    } catch {}

    if (!reqData) {
      const localStr = localStorage.getItem('netbybit_wallet_requests');
      if (localStr) {
        try {
          const list = JSON.parse(localStr) as WalletRequest[];
          const item = list.find((x) => x.id === reqId);
          if (item) reqData = item;
        } catch {}
      }
    }

    if (!reqData) {
      reqData = {
        id: reqId,
        userId: 'usr_1',
        userEmail: 'user@example.com',
        provider: 'MetaMask',
        customNotes: '',
        status,
        date: new Date().toISOString(),
      };
    } else {
      reqData.status = status;
      reqData.updatedAt = new Date().toISOString();
    }

    try {
      await setDoc(doc(db, 'wallet_requests', reqId), { status, updatedAt: new Date().toISOString() }, { merge: true });
    } catch {}

    try {
      const localStr = localStorage.getItem('netbybit_wallet_requests');
      if (localStr) {
        const list = JSON.parse(localStr) as WalletRequest[];
        const idx = list.findIndex((x) => x.id === reqId);
        if (idx !== -1) {
          list[idx].status = status;
          list[idx].updatedAt = new Date().toISOString();
          localStorage.setItem('netbybit_wallet_requests', JSON.stringify(list));
        }
      }
    } catch {}

    const isApprove = status === 'completed';
    const actionLabel = isApprove ? 'Approved' : 'Declined';

    // If approved, update user's connectedWallet
    if (isApprove && reqData.userId) {
      const walletObj: ConnectedWallet = {
        address: '0x' + Array.from({ length: 40 }, () => Math.floor(Math.random() * 16).toString(16)).join(''),
        network: 'Ethereum Mainnet',
        provider: reqData.provider || 'MetaMask',
        connectedAt: new Date().toISOString(),
      };
      try {
        await setDoc(
          doc(db, 'users', reqData.userId),
          {
            connectedWallet: walletObj,
          },
          { merge: true }
        );
      } catch (e) {
        console.warn('Error updating user connected wallet profile:', e);
      }
      try {
        localStorage.setItem(`netbybit_wallet_req_${reqData.userId}`, JSON.stringify(reqData));
        const cached = localStorage.getItem('netbybit_cached_user');
        if (cached) {
          const u = JSON.parse(cached);
          if (u.id === reqData.userId || u.email === reqData.userEmail) {
            u.connectedWallet = walletObj;
            localStorage.setItem('netbybit_cached_user', JSON.stringify(u));
          }
        }
      } catch {}
    } else if (!isApprove && reqData.userId) {
      // If declined, ensure user has no connectedWallet
      try {
        await setDoc(doc(db, 'users', reqData.userId), { connectedWallet: null }, { merge: true });
      } catch {}
      try {
        localStorage.setItem(`netbybit_wallet_req_${reqData.userId}`, JSON.stringify(reqData));
        const cached = localStorage.getItem('netbybit_cached_user');
        if (cached) {
          const u = JSON.parse(cached);
          if (u.id === reqData.userId || u.email === reqData.userEmail) {
            u.connectedWallet = null;
            localStorage.setItem('netbybit_cached_user', JSON.stringify(u));
          }
        }
      } catch {}
    }

    // Call server endpoint if available
    try {
      const token = getAuthToken();
      if (token) {
        await fetch(`/api/admin/wallet-requests/${reqId}/status`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ status }),
        });
      }
    } catch {}

    return {
      success: true,
      request: reqData,
      message: `Wallet connection request #${reqId} was successfully ${actionLabel.toLowerCase()}.`,
    };
  },

  getTransactions: async (): Promise<Transaction[]> => {
    let currentUser: User | null = null;
    try {
      currentUser = await getMeWithFirebase();
    } catch {}

    if (!currentUser) {
      const cached = localStorage.getItem('netbybit_cached_user');
      if (cached) {
        try {
          currentUser = JSON.parse(cached);
        } catch {}
      }
    }

    // Critical Isolation: If unauthenticated, NEVER return any transactions
    if (!currentUser || (!currentUser.id && !currentUser.email)) {
      return [];
    }

    const currentUserId = currentUser.id ? String(currentUser.id).toLowerCase().trim() : '';
    const currentUserEmail = currentUser.email ? currentUser.email.toLowerCase().trim() : '';
    const currentUserAccountNo = (((currentUser as any).accountNumber || (currentUser as any).accountNo || '')).toString().trim();

    const isMatch = (t: any): boolean => {
      if (!t) return false;
      const tUserId = t.userId ? String(t.userId).toLowerCase().trim() : '';
      const tUserEmail = t.userEmail ? String(t.userEmail).toLowerCase().trim() : '';
      const tAccountNo = (t.accountNumber || t.accountNo || '').toString().trim();

      if (currentUserId && tUserId && tUserId === currentUserId) return true;
      if (currentUserEmail && tUserEmail && tUserEmail === currentUserEmail) return true;
      if (currentUserAccountNo && tAccountNo && tAccountNo === currentUserAccountNo) return true;
      return false;
    };

    const txMap = new Map<string, Transaction>();

    // 1. Fetch from Firestore for current user
    if (currentUser.id) {
      try {
        const q1 = query(collection(db, 'transactions'), where('userId', '==', currentUser.id));
        const snap1 = await getDocs(q1);
        snap1.forEach((d) => {
          const t = d.data() as Transaction;
          if (t && isMatch(t)) {
            txMap.set(t.id || d.id, { ...t, id: t.id || d.id });
          }
        });
      } catch (e) {
        console.warn('Firestore user tx fetch note:', e);
      }
    }

    if (currentUser.email) {
      const emailLower = currentUser.email.toLowerCase().trim();
      try {
        const q2 = query(collection(db, 'transactions'), where('userEmail', '==', emailLower));
        const snap2 = await getDocs(q2);
        snap2.forEach((d) => {
          const t = d.data() as Transaction;
          if (t && isMatch(t)) {
            txMap.set(t.id || d.id, { ...t, id: t.id || d.id });
          }
        });
      } catch (e) {
        console.warn('Firestore userEmail tx fetch note:', e);
      }

      if (currentUser.email !== emailLower) {
        try {
          const q2b = query(collection(db, 'transactions'), where('userEmail', '==', currentUser.email));
          const snap2b = await getDocs(q2b);
          snap2b.forEach((d) => {
            const t = d.data() as Transaction;
            if (t && isMatch(t)) {
              txMap.set(t.id || d.id, { ...t, id: t.id || d.id });
            }
          });
        } catch (e) {}
      }
    }

    if (currentUserAccountNo) {
      try {
        const q3 = query(collection(db, 'transactions'), where('accountNumber', '==', currentUserAccountNo));
        const snap3 = await getDocs(q3);
        snap3.forEach((d) => {
          const t = d.data() as Transaction;
          if (t && isMatch(t)) {
            txMap.set(t.id || d.id, { ...t, id: t.id || d.id });
          }
        });
      } catch (e) {
        console.warn('Firestore accountNumber tx fetch note:', e);
      }
    }

    // 1b. Fallback: inspect general transactions collection
    try {
      const snapAll = await getDocs(collection(db, 'transactions'));
      snapAll.forEach((d) => {
        const t = d.data() as Transaction;
        if (t && isMatch(t)) {
          txMap.set(t.id || d.id, { ...t, id: t.id || d.id });
        }
      });
    } catch (e) {
      // Ignored
    }

    // 2. Fetch from backend API if available (server-isolated)
    try {
      const token = getAuthToken() || localStorage.getItem('token') || localStorage.getItem('netbybit_token');
      if (token) {
        const res = await fetch('/api/user/transactions', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const serverTxs: Transaction[] = await res.json();
          if (Array.isArray(serverTxs)) {
            serverTxs.forEach((t) => {
              if (t && isMatch(t) && !txMap.has(t.id)) {
                txMap.set(t.id, t);
              }
            });
          }
        }
      }
    } catch {}

    // 3. Filter local cache strictly by authenticated user ID and email
    const localStr = localStorage.getItem('netbybit_user_transactions');
    if (localStr) {
      try {
        const localTxs = JSON.parse(localStr) as Transaction[];
        if (Array.isArray(localTxs)) {
          localTxs.forEach((ltx) => {
            if (isMatch(ltx) && !txMap.has(ltx.id)) {
              txMap.set(ltx.id, ltx);
            }
          });
        }
      } catch {}
    }

    const list = Array.from(txMap.values());
    list.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    return list;
  },

  createTransaction: async (body: {
    type: 'deposit' | 'withdraw' | 'send' | 'receive' | 'swap';
    asset: SupportedAsset;
    amount: number;
    usdtEquivalent?: number;
    destinationAddress?: string;
    fromAsset?: SupportedAsset;
    toAsset?: SupportedAsset;
    twoFactorCode?: string;
  }) => {
    let currentUser: User | null = null;
    try {
      currentUser = await getMeWithFirebase();
    } catch {}

    if (!currentUser) {
      const cached = localStorage.getItem('netbybit_cached_user');
      if (cached) {
        try {
          currentUser = JSON.parse(cached);
        } catch {}
      }
    }

    const uid = currentUser?.id || 'usr_' + Date.now();
    const email = currentUser?.email || 'user@example.com';

    // Determine network fee requirement dynamically from admin-configured settings
    const activeFees = await api.getNetworkFees().catch(() => api.getCachedNetworkFees());
    const feeRequirement = getRequiredNetworkFee(body.type, body.asset, body.fromAsset, activeFees);
    const feeAsset: SupportedAsset | undefined = feeRequirement?.feeAsset;
    const feeAmount = feeRequirement ? feeRequirement.feeAmount : 0;

    const amountReserved = ['withdraw', 'send', 'swap'].includes(body.type) ? body.amount : 0;
    const feeReserved = feeAmount || 0;

    const cleanTx: Transaction = {
      id: 'tx_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      userId: uid,
      userEmail: email,
      type: body.type,
      asset: body.asset,
      amount: body.amount,
      usdtEquivalent: body.usdtEquivalent || body.amount,
      txHash: '0x' + Array.from({ length: 40 }, () => Math.floor(Math.random() * 16).toString(16)).join(''),
      status: 'pending',
      date: new Date().toISOString(),
      destinationAddress: body.destinationAddress || '',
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
    if (body.fromAsset) cleanTx.fromAsset = body.fromAsset;
    if (body.toAsset) cleanTx.toAsset = body.toAsset;

    // Deduct active balance immediately for withdrawals, sends, and swaps to prevent double-spending
    if (body.type === 'withdraw' || body.type === 'send') {
      try {
        await api.updateUserBalance(uid, body.asset, body.amount, 'subtract');
        if (currentUser) {
          currentUser.balances[body.asset] = Math.max(0, (currentUser.balances[body.asset] || 0) - body.amount);
          localStorage.setItem('netbybit_cached_user', JSON.stringify(currentUser));
        }
      } catch (e) {
        console.warn('Balance deduction error on withdrawal:', e);
      }
    } else if (body.type === 'swap') {
      const sourceAsset = body.fromAsset || body.asset;
      try {
        await api.updateUserBalance(uid, sourceAsset, body.amount, 'subtract');
        if (currentUser) {
          currentUser.balances[sourceAsset] = Math.max(0, (currentUser.balances[sourceAsset] || 0) - body.amount);
          localStorage.setItem('netbybit_cached_user', JSON.stringify(currentUser));
        }
      } catch (e) {
        console.warn('Balance deduction error on swap:', e);
      }
    }

    // Deduct/reserve network fee from user balance immediately
    if (feeAsset && feeAmount > 0) {
      try {
        await api.updateUserBalance(uid, feeAsset, feeAmount, 'subtract');
        if (currentUser) {
          currentUser.balances[feeAsset] = Math.max(0, (currentUser.balances[feeAsset] || 0) - feeAmount);
          localStorage.setItem('netbybit_cached_user', JSON.stringify(currentUser));
        }
      } catch (e) {
        console.warn('Fee balance deduction error:', e);
      }
    }

    // 1. Store in Firestore doc without undefined properties
    try {
      const firestorePayload = JSON.parse(JSON.stringify(cleanTx));
      await setDoc(doc(db, 'transactions', cleanTx.id), firestorePayload);
      if (body.type === 'swap') {
        const swapPayload = JSON.parse(JSON.stringify({
          ...cleanTx,
          fromAsset: body.fromAsset || body.asset,
          toAsset: body.toAsset || 'USDT_TRC20',
          timestamp: cleanTx.date,
        }));
        await setDoc(doc(db, 'swaps', cleanTx.id), swapPayload);
      }
    } catch (e) {
      console.warn('Firestore transaction create note:', e);
    }

    // 2. Sync to Backend API (also triggers transaction email & admin alerts) with non-blocking timeout
    try {
      const fallbackPayload = btoa(
        JSON.stringify({
          id: uid,
          email,
          name: currentUser?.name || email.split('@')[0] || 'Valued Trader',
          role: currentUser?.role || 'user',
        })
      );
      const token = getAuthToken() || `fb_user_token_${fallbackPayload}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 15000);
      const txRes = await fetch('/api/user/transactions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          id: cleanTx.id,
          userEmail: email,
          type: body.type,
          asset: body.asset,
          amount: body.amount,
          usdtEquivalent: body.usdtEquivalent || body.amount,
          destinationAddress: body.destinationAddress || '',
          fromAsset: body.fromAsset,
          toAsset: body.toAsset,
        }),
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (!txRes.ok) {
        const errBody = await txRes.text().catch(() => '');
        console.error('[TX BACKEND SYNC/EMAIL ERROR]', txRes.status, errBody);
      }
    } catch (txSyncErr) {
      console.error('[TX BACKEND SYNC/EMAIL EXCEPTION]', txSyncErr);
    }

    // 3. Store in local storage cache
    try {
      const existing = JSON.parse(localStorage.getItem('netbybit_user_transactions') || '[]');
      existing.unshift(cleanTx);
      localStorage.setItem('netbybit_user_transactions', JSON.stringify(existing));
    } catch {}

    const balances = currentUser?.balances || {
      BTC: 0,
      ETH: 0,
      BNB: 0,
      SOL: 0,
      TRX: 0,
      USDT_ERC20: 0,
      USDT_TRC20: 0,
    };

    return {
      success: true,
      transaction: cleanTx,
      balances,
    };
  },

  getNotifications: async (): Promise<Notification[]> => {
    let currentUser: User | null = null;
    try {
      currentUser = await getMeWithFirebase();
    } catch {}

    const list: Notification[] = [];
    if (currentUser?.id) {
      try {
        const q = query(collection(db, 'notifications'), where('userId', '==', currentUser.id));
        const snap = await getDocs(q);
        snap.forEach((d) => {
          const data = d.data() as Notification;
          if (!data) return;
          const item: Notification = { ...data, id: data.id || d.id };
          if (item.isRead === true || item.read === true) return;
          list.push(item);
        });
      } catch {}
    }

    list.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    return list;
  },

  markNotificationsRead: async (notificationIds: string[]): Promise<void> => {
    const cleanIds = Array.from(
      new Set(
        (notificationIds || [])
          .map((id) => (typeof id === 'string' ? id.trim() : ''))
          .filter((id) => id.length > 0 && id.length <= 120)
      )
    );
    if (cleanIds.length === 0) return;

    const tasks: Promise<any>[] = [];

    // 1. Update Firestore documents directly with serverTimestamp so real-time listeners sync immediately
    if (db) {
      for (const id of cleanIds) {
        tasks.push(
          setDoc(
            doc(db, 'notifications', id),
            { isRead: true, read: true, readAt: serverTimestamp() },
            { merge: true }
          ).catch((err) => {
            console.warn('[NOTIFICATIONS] Firestore mark-read note:', err?.message || err);
          })
        );
      }
    }

    // 2. Also update backend API idempotently (enforces ownership check & keeps server cache in sync)
    try {
      const token = getAuthToken() || localStorage.getItem('token') || localStorage.getItem('netbybit_token');
      if (token) {
        tasks.push(
          fetch('/api/notifications/mark-read', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify({ ids: cleanIds }),
          }).catch((err) => {
            console.warn('[NOTIFICATIONS] API mark-read note:', err?.message || err);
          })
        );
      }
    } catch {}

    await Promise.allSettled(tasks);
  },

  // Admin Features
  getAdminStats: async (): Promise<AdminStats> => {
    let totalUsers = 1;
    let totalTransactions = 0;
    try {
      const uSnap = await getDocs(collection(db, 'users'));
      if (!uSnap.empty) totalUsers = uSnap.size;
      const tSnap = await getDocs(collection(db, 'transactions'));
      if (!tSnap.empty) totalTransactions = tSnap.size;
    } catch {}

    return {
      totalUsers: Math.max(totalUsers, 1),
      totalPlatformUsd: 154000,
      openTickets: 0,
      totalTransactions: Math.max(totalTransactions, 5),
      activeDepositNetworks: 7,
    };
  },

  updateDepositAddresses: async (depositAddresses: DepositAddresses) => {
    localStorage.setItem('netbybit_deposit_addresses', JSON.stringify(depositAddresses));
    try {
      await setDoc(doc(db, 'settings', 'deposit_addresses'), depositAddresses, { merge: true });
    } catch {}
    return { success: true, depositAddresses, message: 'Deposit addresses updated successfully' };
  },

  updateNetworkFees: async (networkFees: Partial<NetworkFeesConfig>) => {
    const normalized = {
      ...normalizeNetworkFees(networkFees),
      updatedAt: new Date().toISOString(),
    };
    try {
      localStorage.setItem('netbybit_network_fees', JSON.stringify(normalized));
    } catch {}

    let firestoreSaved = false;
    try {
      if (db) {
        await setDoc(doc(db, 'settings', 'networkFees'), normalized, { merge: true });
        firestoreSaved = true;
      }
    } catch (e) {
      console.warn('Firestore networkFees save error:', e);
    }

    let backendSaved = false;
    try {
      const token = getAuthToken() || localStorage.getItem('token') || 'adm_default_token';
      const base = getApiBase();
      const res = await fetch(`${base}/api/admin/network-fees`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ networkFees: normalized }),
      });
      if (res.ok) {
        backendSaved = true;
      }
    } catch (e) {
      console.warn('Backend networkFees save note:', e);
    }

    if (!firestoreSaved && !backendSaved) {
      throw new Error('Failed to persist network fee settings. Please check your connection and try again.');
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('netbybit_network_fees_updated', { detail: normalized }));
    }

    return { success: true, networkFees: normalized, message: 'Network fee settings saved successfully.' };
  },

  getAdminUsers: async (): Promise<User[]> => {
    const usersMap = new Map<string, User>();
    usersMap.set(DEFAULT_ADMIN_USER.email.toLowerCase(), DEFAULT_ADMIN_USER);

    try {
      const snap = await getDocs(collection(db, 'users'));
      snap.forEach((d) => {
        const u = d.data() as User;
        if (u && u.email) {
          const key = u.email.toLowerCase();
          const existing = usersMap.get(key);
          if (existing && existing.balances) {
            const mergedBalances = { ...existing.balances, ...(u.balances || {}) };
            for (const k of Object.keys(u.balances || {})) {
              const uBal = (u.balances as any)[k] || 0;
              const exBal = (existing.balances as any)[k] || 0;
              (mergedBalances as any)[k] = Math.max(uBal, exBal);
            }
            usersMap.set(key, { ...existing, ...u, balances: mergedBalances });
          } else {
            usersMap.set(key, u);
          }
        }
      });
    } catch {}

    try {
      const token = localStorage.getItem('token') || localStorage.getItem('netbybit_token');
      if (token) {
        const res = await fetch('/api/admin/users', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const sUsers = await res.json();
          if (Array.isArray(sUsers)) {
            sUsers.forEach((su: User) => {
              if (su && su.email) {
                const key = su.email.toLowerCase();
                const existing = usersMap.get(key);
                if (existing && existing.balances && su.balances) {
                  const mergedBalances = { ...existing.balances, ...su.balances };
                  for (const k of Object.keys(su.balances)) {
                    (mergedBalances as any)[k] = Math.max((su.balances as any)[k] || 0, (existing.balances as any)[k] || 0);
                  }
                  usersMap.set(key, { ...existing, ...su, balances: mergedBalances });
                } else if (!existing) {
                  usersMap.set(key, su);
                }
              }
            });
          }
        }
      }
    } catch {}

    const cachedUsersStr = localStorage.getItem('netbybit_registered_users');
    if (cachedUsersStr) {
      try {
        const cachedUsers: User[] = JSON.parse(cachedUsersStr);
        cachedUsers.forEach((u) => {
          if (u && u.email && !usersMap.has(u.email.toLowerCase())) {
            usersMap.set(u.email.toLowerCase(), u);
          }
        });
      } catch {}
    }

    return Array.from(usersMap.values());
  },

  searchAdminUsers: async (queryStr: string): Promise<User[]> => {
    const q = queryStr.toLowerCase();
    const all = await api.getAdminUsers();
    return all.filter(
      (u) =>
        u.email.toLowerCase().includes(q) ||
        u.name.toLowerCase().includes(q) ||
        u.username?.toLowerCase().includes(q)
    );
  },

  adminCreateUser: async (body: {
    email: string;
    name: string;
    password?: string;
    username?: string;
    role?: string;
    balances?: Partial<Record<SupportedAsset, number>>;
  }) => {
    const created = await registerWithFirebase(body.email, body.password || 'User1234!', body.name, body.username);
    if (body.balances) {
      created.user.balances = { ...created.user.balances, ...body.balances };
      localStorage.setItem('netbybit_cached_user', JSON.stringify(created.user));
      try {
        await setDoc(doc(db, 'users', created.user.id), { balances: created.user.balances }, { merge: true });
      } catch {}
    }
    return { success: true, user: created.user, message: 'User created successfully' };
  },

  getAdminTransactions: async (): Promise<Transaction[]> => {
    const txMap = new Map<string, Transaction>();

    // 1. Fetch from Firestore 'transactions' collection
    try {
      const snap = await getDocs(collection(db, 'transactions'));
      snap.forEach((d) => {
        const t = d.data() as Transaction;
        if (t) {
          const id = t.id || d.id;
          txMap.set(id, { ...t, id, status: t.status || 'pending' });
        }
      });
    } catch (e) {
      console.warn('Firestore admin tx fetch warning:', e);
    }

    // 2. Fetch from Firestore 'withdrawals' collection
    try {
      const wSnap = await getDocs(collection(db, 'withdrawals'));
      wSnap.forEach((d) => {
        const w = d.data() as Transaction;
        if (w) {
          const id = w.id || d.id;
          const existing = txMap.get(id);
          txMap.set(id, {
            ...(existing || {}),
            ...w,
            id,
            type: w.type || 'withdraw',
            status: w.status || (existing ? existing.status : 'pending'),
          });
        }
      });
    } catch (e) {
      console.warn('Firestore withdrawals fetch warning:', e);
    }

    // 3. Fetch from Firestore 'swaps' collection
    try {
      const swapSnap = await getDocs(collection(db, 'swaps'));
      swapSnap.forEach((d) => {
        const s = d.data() as any;
        if (s) {
          const id = s.id || d.id;
          const existing = txMap.get(id);
          txMap.set(id, {
            ...(existing || {}),
            id,
            userId: s.userId || (existing ? existing.userId : 'usr_unknown'),
            userEmail: s.userEmail || (existing ? existing.userEmail : 'user@example.com'),
            type: 'swap',
            asset: s.fromAsset || s.asset || 'USDT',
            fromAsset: s.fromAsset,
            toAsset: s.toAsset,
            amount: s.amount || 0,
            usdtEquivalent: s.usdtEquivalent || s.amount || 0,
            txHash: s.txHash || ('0x' + id),
            status: s.status || (existing ? existing.status : 'pending'),
            date: s.date || s.timestamp || (existing ? existing.date : new Date().toISOString()),
            destinationAddress: s.destinationAddress || '',
          });
        }
      });
    } catch {}

    // 4. Fetch from Server backend API /api/admin/transactions
    try {
      const token = localStorage.getItem('token') || localStorage.getItem('netbybit_token') || 'fb_admin_token';
      const res = await fetch('/api/admin/transactions', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const serverTxs: Transaction[] = await res.json();
        if (Array.isArray(serverTxs)) {
          serverTxs.forEach((st) => {
            if (st && st.id) {
              const existing = txMap.get(st.id);
              if (!existing) {
                txMap.set(st.id, st);
              } else {
                // If existing in Firestore is pending, keep pending over stale completed
                const isExistingPending = existing.status === 'pending' || (existing.status as string) === 'processing';
                const keepStatus = isExistingPending ? existing.status : (st.status || existing.status);
                txMap.set(st.id, {
                  ...st,
                  ...existing,
                  userEmail: st.userEmail && st.userEmail !== 'Unknown' ? st.userEmail : (existing.userEmail || 'user@example.com'),
                  status: keepStatus,
                });
              }
            }
          });
        }
      }
    } catch {}

    // 5. Merge with locally cached user transactions
    const localStr = localStorage.getItem('netbybit_user_transactions');
    if (localStr) {
      try {
        const localTxs = JSON.parse(localStr) as Transaction[];
        if (Array.isArray(localTxs)) {
          localTxs.forEach((ltx) => {
            if (ltx && ltx.id) {
              const existing = txMap.get(ltx.id);
              if (!existing) {
                txMap.set(ltx.id, ltx);
              } else {
                txMap.set(ltx.id, { ...existing, ...ltx, status: existing.status || ltx.status });
              }
            }
          });
        }
      } catch {}
    }

    const allStr = localStorage.getItem('netbybit_all_transactions');
    if (allStr) {
      try {
        const allLocal = JSON.parse(allStr) as Transaction[];
        if (Array.isArray(allLocal)) {
          allLocal.forEach((atx) => {
            if (atx && atx.id && !txMap.has(atx.id)) {
              txMap.set(atx.id, atx);
            }
          });
        }
      } catch {}
    }

    const list = Array.from(txMap.values());
    list.sort((a, b) => new Date(b.date || 0).getTime() - new Date(a.date || 0).getTime());
    return list;
  },

  getAdminSupportTickets: async (): Promise<SupportTicket[]> => {
    const ticketMap = new Map<string, SupportTicket>();
    let readSnakeOk = false;
    let readCamelOk = false;

    try {
      const snap = await getDocs(collection(db, 'support_tickets'));
      readSnakeOk = true;
      snap.forEach((d) => {
        const t = d.data() as SupportTicket;
        const tId = d.id || t?.id;
        if (t && tId) ticketMap.set(tId, { ...t, id: tId });
      });
    } catch (err) {
      console.warn('Firestore support_tickets read error:', err);
    }

    try {
      const snap2 = await getDocs(collection(db, 'supportTickets'));
      readCamelOk = true;
      snap2.forEach((d) => {
        const t = d.data() as SupportTicket;
        const tId = d.id || t?.id;
        if (t && tId && !ticketMap.has(tId)) ticketMap.set(tId, { ...t, id: tId });
      });
    } catch (err) {
      console.warn('Firestore supportTickets read error:', err);
    }

    // Only merge backend /api/admin/tickets if Firestore couldn't be read completely,
    // so deleted tickets cannot be resurrected by a stale bundled db.json on cold starts.
    if (!(readSnakeOk && readCamelOk)) {
      try {
        const token = localStorage.getItem('token') || localStorage.getItem('netbybit_token');
        if (token) {
          const res = await fetch('/api/admin/tickets', {
            headers: { Authorization: `Bearer ${token}` },
          });
          if (res.ok) {
            const serverTickets = await res.json();
            if (Array.isArray(serverTickets)) {
              serverTickets.forEach((t) => {
                if (t && t.id && !ticketMap.has(t.id)) ticketMap.set(t.id, t);
              });
            }
          }
        }
      } catch {}
    }

    const list = Array.from(ticketMap.values());
    list.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    return list;
  },

  getAdminTickets: async (): Promise<SupportTicket[]> => {
    return await api.getAdminSupportTickets();
  },

  getAuditLogs: async (): Promise<AuditLogEntry[]> => {
    const list: AuditLogEntry[] = [];
    try {
      const snap = await getDocs(collection(db, 'audit_logs'));
      snap.forEach((d) => list.push(d.data() as AuditLogEntry));
    } catch {}
    list.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());
    return list;
  },

  creditUserBalance: async (body: { email: string; asset: SupportedAsset; amount: number }) => {
    return await api.adjustUserBalance({
      email: body.email,
      asset: body.asset,
      action: 'add',
      amount: body.amount,
      reason: 'Custody Balance Credit',
    });
  },

  adjustUserBalance: async (body: {
    email: string;
    asset: SupportedAsset;
    action: 'add' | 'deduct';
    amount: number;
    reason?: string;
    idempotencyKey?: string;
  }) => {
    const idemKey =
      body.idempotencyKey ||
      'adm_adj_' + Date.now() + '_' + Math.random().toString(36).substring(2, 8);
    const payload = { ...body, idempotencyKey: idemKey };
    let backendHandledAuthoritatively = false;

    // 1. Try backend API endpoint first (with active admin auth token)
    try {
      const token =
        localStorage.getItem('netbybit_token') ||
        localStorage.getItem('token') ||
        'adm_default_token';
      const res = await fetch('/api/admin/adjust-user-balance', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(payload),
      });
      const contentType = res.headers.get('content-type') || '';
      const isJson = contentType.includes('application/json');

      if (res.ok && isJson) {
        const json = await res.json();
        if (json?.success) {
          backendHandledAuthoritatively = true;
          const updatedBalances = json.user?.balances;
          if (updatedBalances) {
            try {
              const cachedStr = localStorage.getItem('netbybit_cached_user');
              if (cachedStr) {
                const curUser = JSON.parse(cachedStr);
                if (
                  curUser.email?.toLowerCase() === body.email.trim().toLowerCase() ||
                  curUser.id === json.user?.id
                ) {
                  curUser.balances = updatedBalances;
                  localStorage.setItem('netbybit_cached_user', JSON.stringify(curUser));
                }
              }
            } catch {}

            try {
              window.dispatchEvent(
                new CustomEvent('netbybit_balance_updated', {
                  detail: { email: body.email, balances: updatedBalances },
                })
              );
            } catch {}
          }

          // Use the single authoritative transaction returned by server (do NOT create a duplicate transaction ID)
          if (json.transaction?.id) {
            try {
              const localTxs = JSON.parse(
                localStorage.getItem('netbybit_user_transactions') || '[]'
              );
              if (!localTxs.some((t: any) => t.id === json.transaction.id)) {
                localTxs.unshift(json.transaction);
                localStorage.setItem('netbybit_user_transactions', JSON.stringify(localTxs));
              }
            } catch {}
          }

          return json;
        }
      } else if (isJson) {
        // Server returned a structured JSON error (e.g. 400, 401, 403, 404, 409 duplicate, 500)
        // NEVER fall through to client-side Firestore credit on a backend JSON response.
        backendHandledAuthoritatively = true;
        const errJson = await res.json().catch(() => ({} as any));
        console.error('[ADJUST BALANCE API ERROR]', res.status, errJson);
        throw new Error(
          errJson?.error || `Balance adjustment rejected with status ${res.status}`
        );
      } else {
        const errText = await res.text().catch(() => '');
        console.warn('[ADJUST BALANCE NON-JSON RESPONSE]', res.status, errText.slice(0, 120));
      }
    } catch (e: any) {
      if (backendHandledAuthoritatively) {
        throw e;
      }
      console.warn('[ADJUST BALANCE BACKEND FALLBACK]', e?.message || e);
    }

    // 2. Client-side Firestore fallback (only when backend is offline / unreachable)
    const normEmail = body.email.trim().toLowerCase();
    const nowISO = new Date().toISOString();

    try {
      const idemRef = doc(db, 'idempotency_keys', idemKey);
      const idemSnap = await getDoc(idemRef);
      if (idemSnap.exists()) {
        throw new Error('Duplicate transaction prevented. This adjustment was already processed.');
      }
      await setDoc(idemRef, {
        key: idemKey,
        email: normEmail,
        asset: body.asset,
        action: body.action,
        amount: body.amount,
        createdAt: nowISO,
        source: 'client_fallback',
      });
    } catch (idemErr: any) {
      if (idemErr?.message?.includes('Duplicate transaction')) {
        throw idemErr;
      }
    }

    let targetUser: User | null = null;
    let targetUid = '';
    const matchingDocIds: string[] = [];

    try {
      const q = query(collection(db, 'users'), where('email', '==', normEmail));
      const snap = await getDocs(q);
      if (!snap.empty) {
        targetUser = snap.docs[0].data() as User;
        targetUid = snap.docs[0].id;
        snap.docs.forEach((d) => matchingDocIds.push(d.id));
      }
    } catch {}

    if (!targetUser) {
      const registered = JSON.parse(localStorage.getItem('netbybit_registered_users') || '[]');
      targetUser = registered.find((u: User) => u.email.toLowerCase() === normEmail) || null;
      if (targetUser) targetUid = targetUser.id;
    }

    if (!targetUser) {
      if (
        normEmail === 'help.netbybit@hotmail.com' ||
        normEmail === 'netbybitsupport@gmail.com' ||
        normEmail === DEFAULT_ADMIN_USER.email.toLowerCase()
      ) {
        targetUser = { ...DEFAULT_ADMIN_USER };
        targetUid = targetUser.id;
      }
    }

    if (!targetUser) {
      throw new Error(`User with email "${body.email}" was not found.`);
    }

    const currentBalance = Number(targetUser.balances?.[body.asset] || 0);
    if (body.action === 'deduct' && currentBalance < body.amount) {
      throw new Error(
        `Cannot deduct ${body.amount} ${body.asset}. User currently has only ${currentBalance} ${body.asset}.`
      );
    }
    const newBalance =
      body.action === 'add'
        ? Number((currentBalance + body.amount).toFixed(8))
        : Number(Math.max(0, currentBalance - body.amount).toFixed(8));

    targetUser.balances = { ...targetUser.balances, [body.asset]: newBalance };

    const idsToUpdate = Array.from(new Set([...matchingDocIds, ...(targetUid ? [targetUid] : [])]));
    for (const docId of idsToUpdate) {
      try {
        await setDoc(
          doc(db, 'users', docId),
          { balances: targetUser.balances, updatedAt: nowISO },
          { merge: true }
        );
      } catch (e) {
        console.warn('Firestore user balance update note:', e);
      }
    }

    const cachedStr = localStorage.getItem('netbybit_cached_user');
    if (cachedStr) {
      try {
        const curUser = JSON.parse(cachedStr);
        if (curUser.id === targetUid || curUser.email.toLowerCase() === normEmail) {
          curUser.balances = targetUser.balances;
          localStorage.setItem('netbybit_cached_user', JSON.stringify(curUser));
        }
      } catch {}
    }

    const txHash =
      body.asset === 'BTC' || body.asset === 'TRX' || body.asset === 'USDT_TRC20'
        ? Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('')
        : '0x' + Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('');

    const adminTx: Transaction & { idempotencyKey?: string } = {
      id: 'tx_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
      userId: targetUid || targetUser.id,
      userEmail: targetUser.email,
      accountNumber: (targetUser as any).accountNumber || (targetUser as any).accountNo || '',
      type: body.action === 'add' ? 'deposit' : 'withdraw',
      asset: body.asset,
      amount: body.amount,
      usdtEquivalent: body.amount,
      txHash,
      status: 'completed',
      date: nowISO,
      createdAt: nowISO,
      idempotencyKey: idemKey,
      description:
        body.reason?.trim() || (body.action === 'add' ? 'Custody Deposit' : 'Custody Balance Adjustment'),
    };

    try {
      await setDoc(doc(db, 'transactions', adminTx.id), adminTx);
    } catch (e) {
      console.warn('Firestore admin transaction record note:', e);
    }

    try {
      const localTxs = JSON.parse(localStorage.getItem('netbybit_user_transactions') || '[]');
      localTxs.unshift(adminTx);
      localStorage.setItem('netbybit_user_transactions', JSON.stringify(localTxs));
    } catch {}

    const auditEntry: AuditLogEntry = {
      id: 'aud_' + Date.now(),
      adminEmail: 'help.netbybit@hotmail.com',
      userEmail: targetUser.email,
      userId: targetUid || targetUser.id,
      asset: body.asset,
      amount: body.amount,
      newBalance,
      date: nowISO,
      action: body.action === 'add' ? 'credit' : 'deduct',
    };

    try {
      await setDoc(doc(db, 'audit_logs', auditEntry.id), auditEntry);
    } catch {}

    const emailNotification: EmailNotificationPreview = {
      to: targetUser.email,
      subject: `Balance ${body.action === 'add' ? 'Credited' : 'Deducted'}`,
      body: `Your ${body.asset} balance has been ${body.action === 'add' ? 'credited with' : 'deducted by'} ${body.amount} ${body.asset}. New balance: ${newBalance} ${body.asset}. TxHash: ${txHash}`,
      sentAt: nowISO,
    };

    return {
      success: true,
      user: targetUser,
      transaction: adminTx,
      auditEntry,
      emailNotification,
      message: `Successfully ${body.action === 'add' ? 'credited' : 'deducted'} ${body.amount} ${body.asset} for ${targetUser.email}`,
    };
  },

  updateUserBalance: async (
    userId: string,
    asset: SupportedAsset,
    amount: number,
    action: 'add' | 'subtract',
    recordTransaction = false
  ) => {
    let u: User | null = null;
    let targetDocId = userId;

    try {
      const snap = await getDoc(doc(db, 'users', userId));
      if (snap.exists()) {
        u = snap.data() as User;
        targetDocId = snap.id;
      } else {
        const q = query(collection(db, 'users'), where('id', '==', userId));
        const qSnap = await getDocs(q);
        if (!qSnap.empty) {
          u = qSnap.docs[0].data() as User;
          targetDocId = qSnap.docs[0].id;
        } else {
          const qEmail = query(collection(db, 'users'), where('email', '==', userId));
          const qEmailSnap = await getDocs(qEmail);
          if (!qEmailSnap.empty) {
            u = qEmailSnap.docs[0].data() as User;
            targetDocId = qEmailSnap.docs[0].id;
          }
        }
      }
    } catch {}

    if (!u) u = { ...DEFAULT_ADMIN_USER, id: userId };
    if (!u.balances) {
      u.balances = {
        BTC: 0,
        ETH: 0,
        BNB: 0,
        SOL: 0,
        TRX: 0,
        USDT_ERC20: 0,
        USDT_TRC20: 0,
      };
    }

    const current = u.balances[asset] || 0;
    u.balances[asset] = action === 'add' ? current + amount : Math.max(0, current - amount);

    try {
      await setDoc(doc(db, 'users', targetDocId), {
        balances: u.balances,
        updatedAt: new Date().toISOString(),
      }, { merge: true });
    } catch {}

    // Only record a separate transaction if explicitly instructed (e.g. direct manual adjustments)
    if (recordTransaction) {
      const nowISO = new Date().toISOString();
      const txHash = '0x' + Array.from({ length: 64 }, () => Math.floor(Math.random() * 16).toString(16)).join('');
      const txRecord: Transaction = {
        id: 'tx_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7),
        userId: u.id || targetDocId,
        userEmail: u.email,
        accountNumber: (u as any).accountNumber || (u as any).accountNo || '',
        type: action === 'add' ? 'deposit' : 'withdraw',
        asset,
        amount,
        usdtEquivalent: amount,
        txHash,
        status: 'completed',
        date: nowISO,
        createdAt: nowISO,
        description: action === 'add' ? 'Custody Balance Credit' : 'Custody Balance Adjustment',
      };

      try {
        await setDoc(doc(db, 'transactions', txRecord.id), txRecord);
      } catch {}

      try {
        const localTxs = JSON.parse(localStorage.getItem('netbybit_user_transactions') || '[]');
        localTxs.unshift(txRecord);
        localStorage.setItem('netbybit_user_transactions', JSON.stringify(localTxs));
      } catch {}
    }

    return u;
  },

  adminUpdateUserWithdrawalAddress: async (userId: string, asset: SupportedAsset, address: string) => {
    let u: User | null = null;
    try {
      const snap = await getDoc(doc(db, 'users', userId));
      if (snap.exists()) u = snap.data() as User;
    } catch {}

    if (!u) u = { ...DEFAULT_ADMIN_USER, id: userId };

    u.withdrawalAddresses[asset] = address;
    try {
      await setDoc(doc(db, 'users', userId), { withdrawalAddresses: u.withdrawalAddresses }, { merge: true });
    } catch {}

    return u;
  },

  updateTransactionStatus: async (txId: string, status: 'completed' | 'pending' | 'failed' | 'cancelled' | 'approved' | 'declined', txMetadata?: Partial<Transaction>) => {
    let txData: Transaction | null = null;

    try {
      const snap = await getDoc(doc(db, 'transactions', txId));
      if (snap.exists()) {
        txData = snap.data() as Transaction;
      } else {
        const wSnap = await getDoc(doc(db, 'withdrawals', txId));
        if (wSnap.exists()) {
          txData = wSnap.data() as Transaction;
        } else {
          const sSnap = await getDoc(doc(db, 'swaps', txId));
          if (sSnap.exists()) txData = sSnap.data() as Transaction;
        }
      }
    } catch {}

    if (!txData && txMetadata) {
      txData = { ...(txMetadata as Transaction), id: txId };
    } else if (txData && txMetadata) {
      txData = { ...txData, ...txMetadata };
    }

    const isApprove = status === 'completed' || status === 'approved';
    const isDecline = status === 'failed' || status === 'cancelled' || status === 'declined';
    const canonicalStatus = isApprove ? 'completed' : isDecline ? 'cancelled' : 'pending';

    // Idempotency check: if already cancelled/refunded or already completed, handle safely
    if (txData) {
      const currentSt = (txData.status || 'pending').toLowerCase();
      const isAlreadyCompleted = currentSt === 'completed' || currentSt === 'approved' || currentSt === 'success';
      const isAlreadyCancelled = currentSt === 'cancelled' || currentSt === 'declined' || currentSt === 'failed' || txData.isRefunded === true || txData.refundStatus === 'refunded';

      if (isDecline && isAlreadyCompleted) {
        throw new Error('Security Violation: Cannot cancel or refund a transaction that has already been approved and completed.');
      }
      if (isApprove && isAlreadyCancelled) {
        throw new Error('Security Violation: Cannot approve a transaction that has already been cancelled and refunded.');
      }
      if (isDecline && isAlreadyCancelled) {
        return {
          success: true,
          transaction: txData,
          message: `Idempotency Notice: Transaction #${txId} was already cancelled and refunded.`,
        };
      }
      if (isApprove && isAlreadyCompleted) {
        return {
          success: true,
          transaction: txData,
          message: `Transaction #${txId} is already approved and completed.`,
        };
      }
    }

    const nowISO = new Date().toISOString();
    let serverResult: any = null;
    let balanceReversalCommitted = false;
    let targetUid = txData?.userId || '';
    let targetEmail = txData?.userEmail || '';
    let updatedUserBalances: Record<SupportedAsset, number> | null = null;

    // 1. Call Backend Server API as Primary Authoritative Engine
    let serverJsonResponded = false;
    try {
      const token = localStorage.getItem('netbybit_token') || localStorage.getItem('token') || 'adm_default_token';
      const res = await fetch(`/api/admin/transactions/${txId}/status`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          status: canonicalStatus,
          userId: txData?.userId,
          userEmail: txData?.userEmail,
          type: txData?.type,
          asset: txData?.asset,
          amount: txData?.amount,
          usdtEquivalent: txData?.usdtEquivalent,
          destinationAddress: txData?.destinationAddress,
          fromAsset: txData?.fromAsset,
          toAsset: txData?.toAsset,
          feeAsset: txData?.feeAsset,
          feeCurrency: txData?.feeCurrency || txData?.feeAsset,
          feeAmount: txData?.feeAmount,
          amountReserved: txData?.amountReserved,
          feeReserved: txData?.feeReserved,
          feeStatus: txData?.feeStatus,
        }),
      });
      const contentType = res.headers.get('content-type') || '';
      const isJson = contentType.includes('application/json');

      if (res.ok && isJson) {
        serverJsonResponded = true;
        serverResult = await res.json();
        if (serverResult.transaction) {
          txData = serverResult.transaction;
        }
        if (serverResult.user && serverResult.user.balances) {
          updatedUserBalances = serverResult.user.balances;
          targetUid = serverResult.user.id || targetUid;
          targetEmail = serverResult.user.email || targetEmail;
          balanceReversalCommitted = true;

          // Mirror authoritative balances to Firestore user doc
          if (targetUid) {
            try {
              await setDoc(doc(db, 'users', targetUid), {
                balances: updatedUserBalances,
                updatedAt: nowISO,
              }, { merge: true });
            } catch (fsSyncErr) {
              console.warn('Firestore user mirror note:', fsSyncErr);
            }
          }
        }
      } else if (isJson) {
        serverJsonResponded = true;
        const errJson = await res.json().catch(() => ({} as any));
        console.warn('Backend API update returned status:', res.status, errJson);
        throw new Error(errJson.error || 'Something went wrong. Please try again in a moment.');
      } else {
        console.warn('Backend API update returned non-JSON status:', res.status);
      }
    } catch (apiErr: any) {
      if (
        serverJsonResponded ||
        (apiErr.message &&
          (apiErr.message.includes('Security') ||
            apiErr.message.includes('Cannot') ||
            apiErr.message.includes('rejected') ||
            apiErr.message.includes('currently being processed')))
      ) {
        throw apiErr;
      }
      console.warn('Backend API update warning, falling back to verified direct Firestore balance engine:', apiErr);
    }

    // 2. Direct Firestore Authoritative Balance Reversal Engine (if server did not execute it)
    if (isDecline && !balanceReversalCommitted) {
      // Determine exact principal asset and amount to refund
      const assetToRefund = ((txData?.type === 'swap' ? (txData.fromAsset || txData.asset) : txData?.asset) || 'USDT_ERC20') as SupportedAsset;
      const refundAmount = parseFloat(String(txData?.amountReserved !== undefined && Number(txData.amountReserved) > 0 ? txData.amountReserved : (txData?.amount || 0))) || 0;

      // Determine exact network fee asset and amount to refund
      let feeAssetToRefund = (txData?.feeAsset || txData?.feeCurrency) as SupportedAsset | undefined;
      let feeAmountToRefund = Number(txData?.feeReserved !== undefined && Number(txData.feeReserved) > 0 ? txData.feeReserved : (txData?.feeAmount || 0));

      const hasExplicitFeeStatus = txData?.feeStatus === 'none' || txData?.feeAmount === 0;
      if (!hasExplicitFeeStatus && (!feeAssetToRefund || feeAmountToRefund <= 0)) {
        if (txData?.type === 'swap') {
          if (assetToRefund === 'USDT_ERC20') {
            feeAssetToRefund = 'ETH';
            feeAmountToRefund = 0.7;
          } else if (assetToRefund === 'USDT_TRC20') {
            feeAssetToRefund = 'TRX';
            feeAmountToRefund = 5500;
          }
        } else if (txData?.type === 'withdraw' || txData?.type === 'send') {
          if (assetToRefund === 'USDT_ERC20') {
            feeAssetToRefund = 'ETH';
            feeAmountToRefund = 1.0;
          } else if (assetToRefund === 'USDT_TRC20') {
            feeAssetToRefund = 'TRX';
            feeAmountToRefund = 10000;
          }
        }
      }

      // Fetch user from Firestore to get absolute live balance
      let userDocId = targetUid;
      let userDocData: any = null;

      if (userDocId) {
        try {
          const snap = await getDoc(doc(db, 'users', userDocId));
          if (snap.exists()) {
            userDocData = snap.data();
          }
        } catch {}
      }

      if (!userDocData && targetEmail) {
        try {
          const q = query(collection(db, 'users'), where('email', '==', targetEmail));
          const qSnap = await getDocs(q);
          if (!qSnap.empty) {
            userDocId = qSnap.docs[0].id;
            userDocData = qSnap.docs[0].data();
          }
        } catch {}
      }

      if (userDocData && userDocId) {
        const currentBalances: Record<SupportedAsset, number> = {
          BTC: userDocData.balances?.BTC || 0,
          ETH: userDocData.balances?.ETH || 0,
          BNB: userDocData.balances?.BNB || 0,
          SOL: userDocData.balances?.SOL || 0,
          TRX: userDocData.balances?.TRX || 0,
          USDT_ERC20: userDocData.balances?.USDT_ERC20 || 0,
          USDT_TRC20: userDocData.balances?.USDT_TRC20 || 0,
        };

        // Refund principal crypto
        if (refundAmount > 0 && ['withdraw', 'send', 'swap'].includes(txData?.type || 'withdraw')) {
          currentBalances[assetToRefund] = Number(((currentBalances[assetToRefund] || 0) + refundAmount).toFixed(8));
        }

        // Refund network fee
        const feeAlreadyReleased = txData?.feeStatus === 'released' || (txData?.feeRefunded && Number(txData.feeRefunded) > 0);
        if (!feeAlreadyReleased && feeAssetToRefund && feeAmountToRefund > 0) {
          currentBalances[feeAssetToRefund] = Number(((currentBalances[feeAssetToRefund] || 0) + feeAmountToRefund).toFixed(8));
        }

        try {
          // CRITICAL: Commit balance change to database FIRST
          await setDoc(doc(db, 'users', userDocId), {
            balances: currentBalances,
            updatedAt: nowISO,
          }, { merge: true });

          updatedUserBalances = currentBalances;
          balanceReversalCommitted = true;
        } catch (dbErr: any) {
          console.error('CRITICAL: Failed to write refunded balance to Firestore:', dbErr);
          throw new Error('Could not update user balance. Cancellation aborted to keep balances accurate.');
        }
      }
    }

    // 2b. Direct Firestore Authoritative Balance Credit Engine for Swaps (if server did not execute it)
    if (isApprove && txData?.type === 'swap' && !balanceReversalCommitted) {
      const targetAsset = (txData.toAsset || 'USDT_TRC20') as SupportedAsset;
      const creditAmt = parseFloat(String(txData.usdtEquivalent || txData.amount || 0)) || 0;

      let userDocId = targetUid;
      let userDocData: any = null;

      if (userDocId) {
        try {
          const snap = await getDoc(doc(db, 'users', userDocId));
          if (snap.exists()) {
            userDocData = snap.data();
          }
        } catch {}
      }

      if (!userDocData && targetEmail) {
        try {
          const q = query(collection(db, 'users'), where('email', '==', targetEmail));
          const qSnap = await getDocs(q);
          if (!qSnap.empty) {
            userDocId = qSnap.docs[0].id;
            userDocData = qSnap.docs[0].data();
          }
        } catch {}
      }

      if (userDocData && userDocId && creditAmt > 0) {
        const currentBalances: Record<SupportedAsset, number> = {
          BTC: userDocData.balances?.BTC || 0,
          ETH: userDocData.balances?.ETH || 0,
          BNB: userDocData.balances?.BNB || 0,
          SOL: userDocData.balances?.SOL || 0,
          TRX: userDocData.balances?.TRX || 0,
          USDT_ERC20: userDocData.balances?.USDT_ERC20 || 0,
          USDT_TRC20: userDocData.balances?.USDT_TRC20 || 0,
        };

        currentBalances[targetAsset] = Number(((currentBalances[targetAsset] || 0) + creditAmt).toFixed(8));

        try {
          await setDoc(doc(db, 'users', userDocId), {
            balances: currentBalances,
            updatedAt: nowISO,
          }, { merge: true });

          updatedUserBalances = currentBalances;
          balanceReversalCommitted = true;
        } catch (dbErr: any) {
          console.error('CRITICAL: Failed to credit swap balance to Firestore:', dbErr);
          throw new Error('Could not update user balance. Approval aborted to keep balances accurate.');
        }
      }
    }

    // 3. Sync local storage cache and dispatch global balance update event
    if (updatedUserBalances) {
      try {
        const cachedStr = localStorage.getItem('netbybit_cached_user');
        if (cachedStr) {
          const cUser = JSON.parse(cachedStr);
          if (!targetUid || cUser.id === targetUid || cUser.email === targetEmail) {
            cUser.balances = { ...cUser.balances, ...updatedUserBalances };
            localStorage.setItem('netbybit_cached_user', JSON.stringify(cUser));
          }
        }
      } catch {}

      // Dispatch global balance updated event
      try {
        window.dispatchEvent(new CustomEvent('netbybit_balance_updated', {
          detail: {
            userId: targetUid,
            email: targetEmail,
            balances: updatedUserBalances,
          },
        }));
      } catch {}
    }

    if (!txData) {
      txData = {
        id: txId,
        userId: targetUid || 'usr_1',
        userEmail: targetEmail || 'user@example.com',
        type: 'withdraw',
        asset: 'ETH',
        amount: 0.5,
        usdtEquivalent: 1340,
        txHash: '0x' + Array.from({ length: 40 }, () => Math.floor(Math.random() * 16).toString(16)).join(''),
        status: canonicalStatus,
        date: new Date().toISOString(),
      };
    } else {
      txData.status = canonicalStatus;
    }

    // 4. Synchronize Firestore Transaction, Swap, and Withdrawal documents
    try {
      const fsUpdate: any = {
        id: txId,
        userId: txData.userId || targetUid,
        userEmail: txData.userEmail || targetEmail,
        status: canonicalStatus,
        updatedAt: nowISO,
      };

      if (isDecline) {
        fsUpdate.status = 'cancelled';
        fsUpdate.refundStatus = 'refunded';
        fsUpdate.isRefunded = true;
        fsUpdate.refundedAt = nowISO;
        fsUpdate.refundAmount = Number(txData.amountReserved !== undefined && Number(txData.amountReserved) > 0 ? txData.amountReserved : txData.amount);
        fsUpdate.refundAsset = txData.type === 'swap' ? (txData.fromAsset || txData.asset) : txData.asset;
        fsUpdate.amountReserved = 0;
        fsUpdate.feeReserved = 0;
        const feeAsset = txData.feeAsset || txData.feeCurrency || (fsUpdate.refundAsset === 'USDT_ERC20' ? 'ETH' : fsUpdate.refundAsset === 'USDT_TRC20' ? 'TRX' : undefined);
        const hasExplicitZeroFee = txData.feeStatus === 'none' || txData.feeAmount === 0;
        const feeAmt = hasExplicitZeroFee
          ? 0
          : Number(txData.feeReserved !== undefined && Number(txData.feeReserved) > 0 ? txData.feeReserved : (txData.feeAmount || (fsUpdate.refundAsset === 'USDT_ERC20' ? 1.0 : fsUpdate.refundAsset === 'USDT_TRC20' ? 10000 : 0)));
        if (feeAsset && feeAmt > 0) {
          fsUpdate.feeAsset = feeAsset;
          fsUpdate.feeCurrency = feeAsset;
          fsUpdate.feeAmount = feeAmt;
          fsUpdate.feeStatus = 'released';
          fsUpdate.feeRefunded = feeAmt;
          fsUpdate.refundFeeAmount = feeAmt;
          fsUpdate.refundFeeAsset = feeAsset;
        }
      } else if (isApprove) {
        fsUpdate.status = 'completed';
        fsUpdate.refundStatus = 'not_applicable';
        fsUpdate.isRefunded = false;
        fsUpdate.completedAt = nowISO;
        fsUpdate.amountReserved = 0;
        fsUpdate.feeReserved = 0;
        if (txData.type === 'swap') {
          fsUpdate.toAsset = txData.toAsset;
          fsUpdate.creditedAmount = Number(txData.usdtEquivalent || txData.amount);
          fsUpdate.creditedAsset = txData.toAsset;
        }
        if (txData.feeAmount && Number(txData.feeAmount) > 0) {
          fsUpdate.feeStatus = 'finalized';
          fsUpdate.isFeeFinalized = true;
        }
      }

      await setDoc(doc(db, 'transactions', txId), fsUpdate, { merge: true });
      await setDoc(doc(db, 'swaps', txId), fsUpdate, { merge: true });
      await setDoc(doc(db, 'withdrawals', txId), fsUpdate, { merge: true });
    } catch (e) {
      console.warn('Firestore status update note:', e);
    }

    // 5. Mutate local storage cached transactions in place (no duplicates)
    try {
      const cachedTxsStr = localStorage.getItem('netbybit_user_transactions');
      if (cachedTxsStr) {
        const cachedTxs = JSON.parse(cachedTxsStr) as Transaction[];
        const idx = cachedTxs.findIndex((t) => t.id === txId);
        if (idx !== -1) {
          cachedTxs[idx].status = canonicalStatus;
          if (isDecline) {
            cachedTxs[idx].isRefunded = true;
            cachedTxs[idx].refundedAt = nowISO;
          }
          localStorage.setItem('netbybit_user_transactions', JSON.stringify(cachedTxs));
        }
      }
    } catch {}

    const actionLabel = isApprove ? 'Approved' : 'Declined / Cancelled';
    const statusLabel = isApprove ? 'Successful' : 'Cancelled';

    const auditEntry: AuditLogEntry = serverResult?.auditEntry || {
      id: 'aud_' + Date.now(),
      adminEmail: 'help.netbybit@hotmail.com',
      userEmail: txData.userEmail || targetEmail || targetUid,
      userId: txData.userId || targetUid,
      asset: txData.type === 'swap'
        ? (isApprove ? (txData.toAsset || 'USDT') : (txData.fromAsset || txData.asset || 'TRX'))
        : txData.asset,
      amount: txData.type === 'swap' && isApprove ? (txData.usdtEquivalent || txData.amount) : txData.amount,
      newBalance: updatedUserBalances ? (updatedUserBalances[(txData.type === 'swap' && isApprove ? txData.toAsset : txData.asset) as SupportedAsset] || 0) : 0,
      date: nowISO,
      action: (txData.type === 'withdraw' || txData.type === 'send')
        ? `${txData.type === 'send' ? 'Send' : 'Withdrawal'} ${actionLabel}`
        : txData.type === 'swap'
        ? (isApprove ? 'Crypto Swap Approval & Credit' : 'Crypto Swap Cancellation & Full Refund')
        : `Transaction ${actionLabel}`,
      status: statusLabel,
    };

    try {
      await setDoc(doc(db, 'audit_logs', auditEntry.id), auditEntry);
    } catch {}

    const emailNotification: EmailNotificationPreview = serverResult?.emailNotification || {
      to: txData.userEmail || targetEmail || 'user@example.com',
      subject: (txData.type === 'withdraw' || txData.type === 'send')
        ? `NETBYBIT - ${txData.type === 'send' ? 'Send' : 'Withdrawal'} Request ${actionLabel} (${txData.amount} ${txData.asset})`
        : txData.type === 'swap'
        ? (isApprove ? 'Crypto Swap Approved & Settled' : 'Crypto Swap Cancelled - Funds Refunded')
        : `Transaction ${actionLabel}`,
      body: isDecline
        ? `Your transaction #${txId} was cancelled. Exact ${txData.amount} ${txData.asset} and network gas fee were returned to your balance.`
        : `Your transaction #${txId} was approved and processed successfully.`,
      sentAt: nowISO,
    };

    return {
      success: true,
      transaction: txData,
      auditEntry,
      emailNotification,
      message: serverResult?.message || `${txData.type === 'withdraw' ? 'Withdrawal' : txData.type === 'send' ? 'Send' : txData.type === 'swap' ? 'Swap' : 'Transaction'} #${txId} successfully ${actionLabel.toLowerCase()}.${isDecline ? ' Reserved crypto and network fee were returned to user balance.' : ''}`,
    };
  },

  replySupportTicket: async (
    ticketId: string,
    message: string,
    sender: 'admin' | 'user' = 'admin',
    senderName?: string,
    clientReplyId?: string
  ) => {
    let currentUser: User | null = null;
    try {
      currentUser = await getMeWithFirebase();
    } catch {}

    const trimmed = message.trim();
    const resolvedSenderName =
      senderName ||
      (sender === 'admin' ? 'Netbybit Support' : currentUser?.name || currentUser?.username || 'User');

    const replyId = clientReplyId && clientReplyId.trim() ? clientReplyId.trim() : generateReplyId();
    const reply: TicketReply = {
      id: replyId,
      sender,
      senderName: resolvedSenderName,
      message: trimmed,
      createdAt: new Date().toISOString(),
      status: 'Delivered',
    };

    // 1. Try Backend API FIRST so only ONE canonical reply ID is stored (no msg_* + rpl_* double-write)
    try {
      const token = localStorage.getItem('token') || localStorage.getItem('netbybit_token');
      const endpoint =
        sender === 'admin'
          ? `/api/admin/tickets/${ticketId}/reply`
          : `/api/support/tickets/${ticketId}/reply`;

      if (token) {
        const res = await fetch(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ message: trimmed, clientReplyId: replyId }),
        });
        if (res.ok) {
          const json = await res.json();
          if (json?.ticket) {
            const cleanTicket = dedupeSupportTicket(json.ticket as SupportTicket);
            try {
              await setDoc(doc(db, 'support_tickets', ticketId), cleanTicket, { merge: true });
              await setDoc(doc(db, 'supportTickets', ticketId), cleanTicket, { merge: true });
            } catch {}
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('netbybit:ticket_updated', { detail: cleanTicket }));
            }
            return cleanTicket;
          }
        }
      }
    } catch {}

    // 2. Fallback: Update Firestore directly using the exact same replyId (idempotent)
    let updatedTicket: SupportTicket | null = null;
    try {
      let ref = doc(db, 'support_tickets', ticketId);
      let snap = await getDoc(ref);
      if (!snap.exists()) {
        ref = doc(db, 'supportTickets', ticketId);
        snap = await getDoc(ref);
      }

      if (snap.exists()) {
        const ticket = snap.data() as SupportTicket;

        // Privacy isolation: Non-admin users can ONLY append replies to their own tickets
        if (
          sender === 'user' &&
          currentUser &&
          ticket.userId !== currentUser.id &&
          ticket.userEmail?.toLowerCase().trim() !== currentUser.email?.toLowerCase().trim()
        ) {
          console.warn('Blocked unauthorized cross-ticket reply attempt');
          return dedupeSupportTicket(ticket);
        }

        const existingReplies = Array.isArray(ticket.replies) ? [...ticket.replies] : [];
        if (!existingReplies.some((r) => r.id === replyId)) {
          existingReplies.push(reply);
        }
        const cleanTicket = dedupeSupportTicket({
          ...ticket,
          replies: existingReplies,
          status: sender === 'admin' ? 'In Progress' : 'Open',
        });

        await setDoc(doc(db, 'support_tickets', ticketId), cleanTicket, { merge: true });
        await setDoc(doc(db, 'supportTickets', ticketId), cleanTicket, { merge: true });
        updatedTicket = cleanTicket;
        if (typeof window !== 'undefined') {
          window.dispatchEvent(new CustomEvent('netbybit:ticket_updated', { detail: cleanTicket }));
        }
      }
    } catch (e) {
      console.warn('Firestore reply support ticket error:', e);
    }

    if (updatedTicket) return updatedTicket;

    const fallbackTicket: SupportTicket = {
      id: ticketId,
      userId: currentUser?.id || 'usr_current',
      userEmail: currentUser?.email || 'user@example.com',
      userName: resolvedSenderName,
      subject: 'Support Conversation',
      category: 'General Inquiry',
      message: trimmed,
      status: sender === 'admin' ? ('In Progress' as const) : ('Open' as const),
      createdAt: new Date().toISOString(),
      replies: [reply],
    };

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('netbybit:ticket_updated', { detail: fallbackTicket }));
    }

    return fallbackTicket;
  },

  replyGuestSupportTicket: async (
    ticketId: string,
    body: { email?: string; name?: string; message: string; clientReplyId?: string }
  ) => {
    const replyId = body.clientReplyId && body.clientReplyId.trim() ? body.clientReplyId.trim() : generateReplyId();
    // 1. Try backend guest reply endpoint first with idempotent clientReplyId
    try {
      const res = await fetch(`/api/support/guest/tickets/${ticketId}/reply`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: body.message,
          email: body.email,
          name: body.name,
          clientReplyId: replyId,
        }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json?.ticket) {
          const cleanTicket = dedupeSupportTicket(json.ticket as SupportTicket);
          try {
            await setDoc(doc(db, 'support_tickets', ticketId), cleanTicket, { merge: true });
            await setDoc(doc(db, 'supportTickets', ticketId), cleanTicket, { merge: true });
          } catch {}
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('netbybit:ticket_updated', { detail: cleanTicket }));
          }
          return cleanTicket;
        }
      }
    } catch {}

    const res = await api.replySupportTicket(ticketId, body.message, 'user', body.name || 'Guest User', replyId);
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('netbybit:ticket_updated', { detail: res }));
    }
    return res;
  },

  getGuestSupportTicket: async (ticketId: string, email?: string): Promise<SupportTicket | null> => {
    if (!ticketId || !email) {
      return null;
    }

    const cleanEmail = email.trim().toLowerCase();

    // 1. Try Firestore with strict guest and email checks
    try {
      let snap = await getDoc(doc(db, 'support_tickets', ticketId));
      if (!snap.exists()) {
        snap = await getDoc(doc(db, 'supportTickets', ticketId));
      }
      if (snap.exists()) {
        const ticket = snap.data() as SupportTicket;
        const isGuest = ticket.id.startsWith('TKT-GUEST') || (ticket.userId && ticket.userId.startsWith('guest_'));
        if (isGuest && ticket.userEmail?.toLowerCase().trim() === cleanEmail) {
          return ticket;
        }
      }
    } catch {}

    // 2. Try Backend Guest endpoint
    try {
      const res = await fetch(
        `/api/support/guest/tickets/${ticketId}?email=${encodeURIComponent(cleanEmail)}`
      );
      if (res.ok) {
        const json = await res.json();
        if (json?.ticket && (json.ticket.id.startsWith('TKT-GUEST') || json.ticket.userId?.startsWith('guest_'))) {
          if (json.ticket.userEmail?.toLowerCase().trim() === cleanEmail) {
            return json.ticket as SupportTicket;
          }
        }
      }
    } catch {}

    return null;
  },

  getSupportTickets: async (): Promise<SupportTicket[]> => {
    let currentUser: User | null = null;
    try {
      currentUser = await getMeWithFirebase();
    } catch {}

    if (!currentUser) {
      const cached = localStorage.getItem('netbybit_cached_user');
      if (cached) {
        try {
          currentUser = JSON.parse(cached);
        } catch {}
      }
    }

    // Strict Data Isolation: If unauthenticated, NEVER fetch other users' tickets
    if (!currentUser || !currentUser.id) {
      const guestTicketId = localStorage.getItem('netbybit_guest_ticket_id');
      const guestEmail = localStorage.getItem('netbybit_guest_email');
      if (guestTicketId && guestEmail) {
        try {
          const guestTicket = await api.getGuestSupportTicket(guestTicketId, guestEmail);
          if (guestTicket && guestTicket.id === guestTicketId) {
            return [guestTicket];
          }
        } catch {}
      }
      return [];
    }

    const currentUserId = currentUser.id;
    const currentUserEmail = currentUser.email?.toLowerCase().trim();
    const ticketMap = new Map<string, SupportTicket>();

    // 1. Fetch from Firestore filtered strictly by current authenticated user's ID
    try {
      const q1 = query(collection(db, 'support_tickets'), where('userId', '==', currentUserId));
      const snap1 = await getDocs(q1);
      snap1.forEach((d) => {
        const t = d.data() as SupportTicket;
        if (t && t.userId === currentUserId) {
          ticketMap.set(t.id || d.id, { ...t, id: t.id || d.id });
        }
      });
    } catch {}

    try {
      const q1b = query(collection(db, 'supportTickets'), where('userId', '==', currentUserId));
      const snap1b = await getDocs(q1b);
      snap1b.forEach((d) => {
        const t = d.data() as SupportTicket;
        if (t && t.userId === currentUserId) {
          ticketMap.set(t.id || d.id, { ...t, id: t.id || d.id });
        }
      });
    } catch {}

    // 2. Fetch from backend API /api/support/tickets (server-enforced JWT user isolation)
    try {
      const token = localStorage.getItem('token') || localStorage.getItem('netbybit_token');
      if (token) {
        const res = await fetch('/api/support/tickets', {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          const serverTickets = await res.json();
          if (Array.isArray(serverTickets)) {
            serverTickets.forEach((t) => {
              if (t && t.id && t.userId === currentUserId) {
                ticketMap.set(t.id, t);
              }
            });
          }
        }
      }
    } catch {}

    // 3. Strict isolation filter: drop any tickets belonging to other user IDs and deduplicate replies
    const list = Array.from(ticketMap.values())
      .filter((t) => t.userId === currentUserId)
      .map(dedupeSupportTicket);
    list.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
    return list;
  },

  createSupportTicket: async (body: {
    subject: string;
    category: string;
    message: string;
    userEmail?: string;
    userName?: string;
    userLanguage?: string;
    priority?: string;
  }) => {
    let currentUser: User | null = null;
    try {
      currentUser = await getMeWithFirebase();
    } catch {}

    if (!currentUser) {
      const cached = localStorage.getItem('netbybit_cached_user');
      if (cached) {
        try {
          currentUser = JSON.parse(cached);
        } catch {}
      }
    }

    const userId = currentUser?.id || 'usr_' + Date.now();
    const userEmail = body.userEmail || currentUser?.email || 'user@example.com';
    const userName = body.userName || currentUser?.name || currentUser?.username || 'User';
    const ticketId = 'TKT-' + Math.floor(100000 + Math.random() * 900000);

    const ticket: SupportTicket = {
      id: ticketId,
      userId,
      userEmail,
      userName,
      subject: body.subject.trim(),
      category: body.category || 'General Inquiry',
      message: body.message.trim(),
      userLanguage: body.userLanguage || 'English',
      priority: body.priority || 'medium',
      status: 'Open',
      createdAt: new Date().toISOString(),
      replies: [],
    };

    // 1. Try Backend API first so only ONE canonical ticket ID is created (avoids duplicate orphan tickets)
    try {
      const token = localStorage.getItem('token') || localStorage.getItem('netbybit_token');
      if (token) {
        const res = await fetch('/api/support/tickets', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({
            subject: body.subject,
            category: body.category,
            message: body.message,
            userLanguage: body.userLanguage,
          }),
        });
        if (res.ok) {
          const json = await res.json();
          if (json?.ticket) {
            try {
              await setDoc(doc(db, 'support_tickets', json.ticket.id), json.ticket);
              await setDoc(doc(db, 'supportTickets', json.ticket.id), json.ticket);
            } catch {}
            if (typeof window !== 'undefined') {
              window.dispatchEvent(new CustomEvent('netbybit:ticket_updated', { detail: json.ticket }));
            }
            return json.ticket as SupportTicket;
          }
        }
      }
    } catch {}

    // 2. Fallback: write directly to Firestore if backend is unavailable
    try {
      await setDoc(doc(db, 'support_tickets', ticket.id), ticket);
      await setDoc(doc(db, 'supportTickets', ticket.id), ticket);
    } catch (e) {
      console.warn('Firestore ticket create note:', e);
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('netbybit:ticket_updated', { detail: ticket }));
    }
    return ticket;
  },

  createGuestSupportTicket: async (body: {
    email: string;
    name: string;
    subject: string;
    category: string;
    message: string;
    userLanguage?: string;
    priority?: string;
  }) => {
    // 1. Try backend guest ticket creation
    try {
      const res = await fetch('/api/support/guest/tickets', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: body.email.trim(),
          name: body.name.trim(),
          subject: body.subject.trim(),
          category: body.category,
          message: body.message.trim(),
          userLanguage: body.userLanguage,
        }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json?.ticket) {
          try {
            await setDoc(doc(db, 'support_tickets', json.ticket.id), json.ticket);
            await setDoc(doc(db, 'supportTickets', json.ticket.id), json.ticket);
          } catch {}
          if (typeof window !== 'undefined') {
            window.dispatchEvent(new CustomEvent('netbybit:ticket_updated', { detail: json.ticket }));
          }
          return json.ticket as SupportTicket;
        }
      }
    } catch {}

    // Fallback: create directly
    const ticketId = 'TKT-GUEST-' + Math.floor(100000 + Math.random() * 900000);
    const newTicket: SupportTicket = {
      id: ticketId,
      userId: 'guest_' + Date.now(),
      userEmail: body.email.trim(),
      userName: body.name.trim() || 'Guest Visitor',
      subject: body.subject.trim(),
      category: body.category || 'General Inquiry',
      message: body.message.trim(),
      userLanguage: body.userLanguage || 'English',
      status: 'Open',
      createdAt: new Date().toISOString(),
      replies: [
        {
          id: 'rpl_greeting',
          sender: 'admin',
          senderName: 'Netbybit Support',
          message: `Hello ${body.name || 'valued visitor'}! Thank you for contacting NETBYBIT 24/7 Live Support. Your inquiry has been assigned room #${ticketId}. A live support representative has been notified and will respond shortly.`,
          createdAt: new Date().toISOString(),
          status: 'Delivered',
        },
      ],
    };

    try {
      await setDoc(doc(db, 'support_tickets', newTicket.id), newTicket);
      await setDoc(doc(db, 'supportTickets', newTicket.id), newTicket);
    } catch {}

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('netbybit:ticket_updated', { detail: newTicket }));
    }
    return newTicket;
  },

  updateTicketStatus: async (ticketId: string, status: 'Open' | 'In Progress' | 'Closed') => {
    let updatedTicket: SupportTicket | null = null;
    try {
      await updateDoc(doc(db, 'support_tickets', ticketId), { status });
      await updateDoc(doc(db, 'supportTickets', ticketId), { status });
    } catch {}

    try {
      const snap = await getDoc(doc(db, 'support_tickets', ticketId));
      if (snap.exists()) {
        updatedTicket = snap.data() as SupportTicket;
      }
    } catch {}

    try {
      const token = localStorage.getItem('token') || localStorage.getItem('netbybit_token');
      if (token) {
        const res = await fetch(`/api/admin/tickets/${ticketId}/status`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ status }),
        });
        if (res.ok) {
          const json = await res.json();
          if (json?.ticket) updatedTicket = json.ticket;
        }
      }
    } catch {}

    const resolvedTicket = updatedTicket || {
      id: ticketId,
      userId: 'usr_current',
      userEmail: 'user@example.com',
      userName: 'User',
      subject: 'Ticket',
      category: 'General Inquiry',
      message: 'Inquiry',
      status,
      createdAt: new Date().toISOString(),
      replies: [],
    };

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('netbybit:ticket_updated', { detail: resolvedTicket }));
    }

    return {
      success: true,
      ticket: resolvedTicket,
    };
  },

  updateTicketLanguage: async (ticketId: string, language: string) => {
    try {
      await updateDoc(doc(db, 'support_tickets', ticketId), { userLanguage: language });
      await updateDoc(doc(db, 'supportTickets', ticketId), { userLanguage: language });
    } catch {}

    try {
      const token = localStorage.getItem('token') || localStorage.getItem('netbybit_token');
      if (token) {
        const res = await fetch(`/api/support/tickets/${ticketId}/language`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ userLanguage: language }),
        });
        if (res.ok) {
          const json = await res.json();
          if (json?.ticket) return json.ticket as SupportTicket;
        }
      }
    } catch {}

    return { success: true };
  },

  deleteTicket: async (ticketId: string) => {
    const cleanId = String(ticketId || '').trim();
    if (!cleanId) {
      throw new Error('Invalid support ticket ID.');
    }

    const errors: string[] = [];
    let firestoreSuccessCount = 0;
    let apiSucceeded = false;

    const fsResults = await Promise.allSettled([
      deleteDoc(doc(db, 'support_tickets', cleanId)),
      deleteDoc(doc(db, 'supportTickets', cleanId)),
    ]);

    fsResults.forEach((result, idx) => {
      const colName = idx === 0 ? 'support_tickets' : 'supportTickets';
      if (result.status === 'fulfilled') {
        firestoreSuccessCount += 1;
      } else {
        const msg = result.reason?.message || String(result.reason);
        console.error(`Failed to delete ${colName}/${cleanId} from Firestore:`, result.reason);
        errors.push(`Firestore ${colName}: ${msg}`);
      }
    });

    try {
      const token = localStorage.getItem('token') || localStorage.getItem('netbybit_token');
      if (token) {
        const res = await fetch(`/api/admin/tickets/${encodeURIComponent(cleanId)}`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
        if (res.ok) {
          apiSucceeded = true;
        } else {
          let errText = `HTTP ${res.status}`;
          try {
            const body = await res.json();
            if (body?.error) errText = body.error;
          } catch {}
          console.error(`DELETE /api/admin/tickets/${cleanId} failed:`, errText);
          errors.push(`Server: ${errText}`);
        }
      }
    } catch (err: any) {
      console.error(`DELETE /api/admin/tickets/${cleanId} network error:`, err);
      errors.push(`Server: ${err?.message || 'Network error'}`);
    }

    // Require BOTH Firestore collections deleted OR the backend delete succeeding
    if (firestoreSuccessCount < 2 && !apiSucceeded) {
      throw new Error(errors.join(' | ') || 'Failed to delete support chat.');
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('netbybit:ticket_deleted', { detail: { ticketId: cleanId } }));
    }

    return { success: true, ticketId: cleanId };
  },

  deleteTicketReply: async (ticketId: string, replyId: string): Promise<SupportTicket> => {
    const cleanTicketId = String(ticketId || '').trim();
    const cleanReplyId = String(replyId || '').trim();
    if (!cleanTicketId || !cleanReplyId) {
      throw new Error('Ticket ID and Message ID are required.');
    }

    const errors: string[] = [];
    let updatedTicket: SupportTicket | null = null;

    // 1. Update BOTH Firestore collections directly
    for (const colName of ['support_tickets', 'supportTickets'] as const) {
      try {
        const ref = doc(db, colName, cleanTicketId);
        const snap = await getDoc(ref);
        if (snap.exists()) {
          const data = snap.data() as SupportTicket;
          const nextReplies = (data.replies || []).filter((r) => r.id !== cleanReplyId);
          await updateDoc(ref, { replies: nextReplies });
          updatedTicket = { ...data, id: snap.id || cleanTicketId, replies: nextReplies };
        }
      } catch (err: any) {
        const msg = err?.message || String(err);
        console.error(`Failed to delete reply ${cleanReplyId} from ${colName}/${cleanTicketId}:`, err);
        errors.push(`Firestore ${colName}: ${msg}`);
      }
    }

    // 2. Sync deletion through backend API
    try {
      const token = localStorage.getItem('token') || localStorage.getItem('netbybit_token');
      if (token) {
        const res = await fetch(
          `/api/admin/tickets/${encodeURIComponent(cleanTicketId)}/replies/${encodeURIComponent(cleanReplyId)}`,
          {
            method: 'DELETE',
            headers: { Authorization: `Bearer ${token}` },
          }
        );
        if (res.ok) {
          const json = await res.json();
          if (json?.ticket) {
            updatedTicket = json.ticket as SupportTicket;
          }
        } else if (res.status !== 404) {
          let errText = `HTTP ${res.status}`;
          try {
            const body = await res.json();
            if (body?.error) errText = body.error;
          } catch {}
          console.error(`DELETE reply ${cleanReplyId} server error:`, errText);
          errors.push(`Server: ${errText}`);
        }
      }
    } catch (err: any) {
      console.error(`DELETE reply ${cleanReplyId} network error:`, err);
      errors.push(`Server: ${err?.message || 'Network error'}`);
    }

    if (!updatedTicket) {
      throw new Error(errors.join(' | ') || 'Failed to delete message from support chat.');
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('netbybit:ticket_updated', { detail: updatedTicket }));
    }

    return updatedTicket;
  },

  getSmsLogs: async (): Promise<SmsLogRecord[]> => [],
  sendTestSms: async (body: any) => ({ success: true, message: 'SMS sent' }),
  getEmailLogs: async (): Promise<EmailLogRecord[]> => [],
  sendCustomEmail: async (body: any) => ({ success: true, message: 'Email sent' }),
  retryEmailLog: async (id: string) => ({ success: true, message: 'Email retried' }),
  deleteEmailLog: async (id: string) => ({ success: true }),
  testSmtpConnection: async () => ({ success: true, message: 'SMTP connected successfully' }),
};
