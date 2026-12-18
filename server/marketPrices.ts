import { SupportedAsset } from '../src/types';

export interface CryptoPriceItem {
  id: SupportedAsset;
  symbol: string;
  name: string;
  price: number;
  change24h: number;
  high24h: number;
  low24h: number;
  volume24h: number;
  lastUpdated: string;
  isLive: boolean;
}

export interface LiveMarketPricesPayload {
  success: boolean;
  isLive: boolean;
  provider: string;
  lastUpdated: string;
  data: CryptoPriceItem[];
}

interface AssetConfig {
  id: SupportedAsset;
  symbol: string;
  name: string;
  binanceStream: string;
  binanceSymbol: string;
  coingeckoId: string;
  coinbasePair: string;
  minPrice: number;
  maxPrice: number;
}

const ASSET_CONFIGS: AssetConfig[] = [
  {
    id: 'BTC',
    symbol: 'BTC',
    name: 'Bitcoin',
    binanceStream: 'btcusdt@ticker',
    binanceSymbol: 'BTCUSDT',
    coingeckoId: 'bitcoin',
    coinbasePair: 'BTC-USD',
    minPrice: 1000,
    maxPrice: 1000000,
  },
  {
    id: 'ETH',
    symbol: 'ETH',
    name: 'Ethereum',
    binanceStream: 'ethusdt@ticker',
    binanceSymbol: 'ETHUSDT',
    coingeckoId: 'ethereum',
    coinbasePair: 'ETH-USD',
    minPrice: 100,
    maxPrice: 100000,
  },
  {
    id: 'BNB',
    symbol: 'BNB',
    name: 'BNB Smart Chain',
    binanceStream: 'bnbusdt@ticker',
    binanceSymbol: 'BNBUSDT',
    coingeckoId: 'binancecoin',
    coinbasePair: 'BNB-USD',
    minPrice: 10,
    maxPrice: 50000,
  },
  {
    id: 'SOL',
    symbol: 'SOL',
    name: 'Solana',
    binanceStream: 'solusdt@ticker',
    binanceSymbol: 'SOLUSDT',
    coingeckoId: 'solana',
    coinbasePair: 'SOL-USD',
    minPrice: 1,
    maxPrice: 10000,
  },
  {
    id: 'TRX',
    symbol: 'TRX',
    name: 'Tron',
    binanceStream: 'trxusdt@ticker',
    binanceSymbol: 'TRXUSDT',
    coingeckoId: 'tron',
    coinbasePair: 'TRX-USD',
    minPrice: 0.001,
    maxPrice: 100,
  },
];

// Initial in-memory baseline (strictly non-live until a real market provider responds)
let cachedPrices: CryptoPriceItem[] = [
  {
    id: 'BTC',
    symbol: 'BTC',
    name: 'Bitcoin',
    price: 45500.0,
    change24h: 0,
    high24h: 46500.0,
    low24h: 44000.0,
    volume24h: 0,
    lastUpdated: '',
    isLive: false,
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
    lastUpdated: '',
    isLive: false,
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
    lastUpdated: '',
    isLive: false,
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
    lastUpdated: '',
    isLive: false,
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
    lastUpdated: '',
    isLive: false,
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
    lastUpdated: '',
    isLive: false,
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
    lastUpdated: '',
    isLive: false,
  },
];

let lastFetchTimestamp: string = '';
let lastSuccessfulFetchTimeMs: number = 0;
let hasSuccessfulLiveFetch: boolean = false;
let isCurrentlyLive: boolean = false;
let currentProvider: string = 'Connecting live market feed...';
let consecutiveFailures: number = 0;
let inFlightSync: Promise<void> | null = null;

// Provider cooldown tracking to respect rate limits & avoid hammering failing endpoints
const providerCooldowns: Record<string, number> = {
  binance: 0,
  coingecko: 0,
  coinbase: 0,
  kraken: 0,
};

const subscribers: Set<(payload: LiveMarketPricesPayload) => void> = new Set();

let notifyTimeout: any = null;

function scheduleBroadcast() {
  if (notifyTimeout) return;
  // Throttle updates to subscribers (max once per 250ms) to ensure smooth client performance
  notifyTimeout = setTimeout(() => {
    notifyTimeout = null;
    notifySubscribers();
  }, 250);
}

function notifySubscribers() {
  const payload = getLiveCryptoPricesPayload();
  for (const sub of subscribers) {
    try {
      sub(payload);
    } catch {
      // Ignore subscriber delivery exceptions
    }
  }
}

/**
 * Numeric validation functions
 */
function isValidFinitePrice(val: any, min: number = 0.0001, max: number = 10000000): boolean {
  if (typeof val !== 'number') return false;
  if (!Number.isFinite(val) || isNaN(val)) return false;
  if (val < min || val > max) return false;
  return true;
}

function isValidFiniteChange(val: any): boolean {
  if (typeof val !== 'number') return false;
  if (!Number.isFinite(val) || isNaN(val)) return false;
  return val >= -99.99 && val <= 999.99;
}

/**
 * Update Tether prices based on current market data
 */
function updateTetherItems(tetherVol?: number, tetherPrice?: number, tetherChange?: number) {
  const now = new Date().toISOString();
  const baseVol = tetherVol && tetherVol > 0 ? tetherVol : (cachedPrices.find((c) => c.id === 'USDT_ERC20')?.volume24h || 0);
  const price = isValidFinitePrice(tetherPrice, 0.9, 1.1) ? tetherPrice! : 1.0;
  const change = isValidFiniteChange(tetherChange) ? parseFloat(tetherChange!.toFixed(2)) : 0;

  const erc20Idx = cachedPrices.findIndex((c) => c.id === 'USDT_ERC20');
  if (erc20Idx !== -1) {
    cachedPrices[erc20Idx] = {
      ...cachedPrices[erc20Idx],
      price,
      change24h: change,
      high24h: Math.max(price, 1.001),
      low24h: Math.min(price, 0.999),
      volume24h: baseVol,
      lastUpdated: now,
      isLive: hasSuccessfulLiveFetch && isCurrentlyLive,
    };
  }

  const trc20Idx = cachedPrices.findIndex((c) => c.id === 'USDT_TRC20');
  if (trc20Idx !== -1) {
    cachedPrices[trc20Idx] = {
      ...cachedPrices[trc20Idx],
      price,
      change24h: change,
      high24h: Math.max(price, 1.001),
      low24h: Math.min(price, 0.999),
      volume24h: baseVol,
      lastUpdated: now,
      isLive: hasSuccessfulLiveFetch && isCurrentlyLive,
    };
  }
}

// -------------------------------------------------------------
// 1. WEBSOCKET REAL-TIME LIVE STREAM (Primary continuous feed)
// -------------------------------------------------------------
let wsClient: any = null;
let wsReconnectTimeout: any = null;
let wsHeartbeatInterval: any = null;
let isWsConnected = false;
let lastWsMessageTimeMs = 0;

export function connectBinanceWebSocket(): void {
  if (typeof WebSocket === 'undefined') {
    console.warn('[LiveCrypto] WebSocket API not available in runtime, relying on REST poller');
    return;
  }

  if (wsClient && (wsClient.readyState === 0 || wsClient.readyState === 1)) {
    return; // Already connecting or connected
  }

  try {
    const streams = ASSET_CONFIGS.map((a) => a.binanceStream).join('/');
    const url = `wss://stream.binance.com:9443/stream?streams=${streams}`;

    wsClient = new WebSocket(url);

    wsClient.onopen = () => {
      isWsConnected = true;
      lastWsMessageTimeMs = Date.now();
      isCurrentlyLive = true;
      currentProvider = 'Binance Live WebSocket Stream';
      lastSuccessfulFetchTimeMs = Date.now();
      consecutiveFailures = 0;

      // Start ping heartbeat
      if (wsHeartbeatInterval) clearInterval(wsHeartbeatInterval);
      wsHeartbeatInterval = setInterval(() => {
        if (Date.now() - lastWsMessageTimeMs > 15000) {
          // No message in 15 seconds, trigger reconnection
          console.warn('[LiveCrypto] WebSocket quiet for 15s, triggering reconnect');
          try {
            wsClient?.close();
          } catch {}
        }
      }, 5000);
    };

    wsClient.onmessage = (event: any) => {
      try {
        lastWsMessageTimeMs = Date.now();
        lastSuccessfulFetchTimeMs = Date.now();
        hasSuccessfulLiveFetch = true;
        isCurrentlyLive = true;
        currentProvider = 'Binance Live WebSocket Stream';

        const parsed = JSON.parse(event.data);
        const data = parsed?.data;
        const stream = parsed?.stream;

        if (!data || !stream) return;

        // Find matching asset config
        const config = ASSET_CONFIGS.find((a) => a.binanceStream === stream || stream.startsWith(a.binanceStream.split('@')[0]));
        if (!config) return;

        const newPrice = parseFloat(data.c);
        const newChange = parseFloat(data.P);
        const newHigh = parseFloat(data.h);
        const newLow = parseFloat(data.l);
        const newVol = parseFloat(data.q);

        const now = new Date().toISOString();
        const existingIdx = cachedPrices.findIndex((c) => c.id === config.id);

        if (existingIdx !== -1) {
          const prev = cachedPrices[existingIdx];
          const validatedPrice = isValidFinitePrice(newPrice, config.minPrice, config.maxPrice) ? newPrice : prev.price;
          const validatedChange = isValidFiniteChange(newChange) ? parseFloat(newChange.toFixed(2)) : prev.change24h;
          const validatedHigh = isValidFinitePrice(newHigh, config.minPrice, config.maxPrice) ? newHigh : prev.high24h;
          const validatedLow = isValidFinitePrice(newLow, config.minPrice, config.maxPrice) ? newLow : prev.low24h;
          const validatedVol = isValidFinitePrice(newVol, 0, 1e15) ? newVol : prev.volume24h;

          cachedPrices[existingIdx] = {
            id: config.id,
            symbol: config.symbol,
            name: config.name,
            price: validatedPrice,
            change24h: validatedChange,
            high24h: validatedHigh,
            low24h: validatedLow,
            volume24h: validatedVol,
            lastUpdated: now,
            isLive: true,
          };
        }

        lastFetchTimestamp = now;
        updateTetherItems();
        scheduleBroadcast();
      } catch (err) {
        console.error('[LiveCrypto] WebSocket message parsing error:', err);
      }
    };

    wsClient.onerror = (err: any) => {
      console.warn('[LiveCrypto] WebSocket error, initiating fallback:', err?.message || err);
    };

    wsClient.onclose = () => {
      isWsConnected = false;
      wsClient = null;
      if (wsHeartbeatInterval) {
        clearInterval(wsHeartbeatInterval);
        wsHeartbeatInterval = null;
      }

      // Schedule reconnection with backoff
      if (!wsReconnectTimeout) {
        wsReconnectTimeout = setTimeout(() => {
          wsReconnectTimeout = null;
          connectBinanceWebSocket();
        }, 3000);
      }

      // Immediate REST sync cycle while WS reconnects
      syncLiveMarketPrices().catch(() => {});
    };
  } catch (err) {
    console.error('[LiveCrypto] Failed to establish WebSocket connection:', err);
    isWsConnected = false;
    wsClient = null;
    if (!wsReconnectTimeout) {
      wsReconnectTimeout = setTimeout(() => {
        wsReconnectTimeout = null;
        connectBinanceWebSocket();
      }, 5000);
    }
  }
}

// -------------------------------------------------------------
// 2. TIER 1 REST: Binance 24hr Ticker API with mirror fallback
// -------------------------------------------------------------
async function fetchFromBinance(): Promise<boolean> {
  if (Date.now() < providerCooldowns.binance) {
    return false;
  }

  const hosts = [
    'https://api.binance.com',
    'https://api1.binance.com',
    'https://data-api.binance.vision',
  ];

  const symbolList = ASSET_CONFIGS.map((a) => a.binanceSymbol);
  const symbolsQuery = JSON.stringify(symbolList);
  let raw: any[] | null = null;

  for (const host of hosts) {
    try {
      const url = `${host}/api/v3/ticker/24hr?symbols=${encodeURIComponent(symbolsQuery)}`;
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 3500);

      const res = await fetch(url, { signal: controller.signal });
      clearTimeout(timeoutId);

      if (res.ok) {
        const json = await res.json();
        if (Array.isArray(json) && json.length >= 5) {
          raw = json;
          break;
        }
      } else if (res.status === 429 || res.status === 418) {
        // Rate limited on Binance
        providerCooldowns.binance = Date.now() + 30000;
        break;
      }
    } catch {
      // Try next mirror
    }
  }

  if (!raw || raw.length === 0) {
    return false;
  }

  const tickerMap: Record<string, any> = {};
  for (const item of raw) {
    if (item && item.symbol) {
      tickerMap[item.symbol] = item;
    }
  }

  const now = new Date().toISOString();
  for (const config of ASSET_CONFIGS) {
    const ticker = tickerMap[config.binanceSymbol];
    if (!ticker) continue;

    const existingIdx = cachedPrices.findIndex((c) => c.id === config.id);
    const prev = existingIdx !== -1 ? cachedPrices[existingIdx] : null;

    const parsedPrice = parseFloat(ticker.lastPrice);
    const parsedChange = parseFloat(ticker.priceChangePercent);
    const parsedHigh = parseFloat(ticker.highPrice);
    const parsedLow = parseFloat(ticker.lowPrice);
    const parsedVol = parseFloat(ticker.quoteVolume);

    const price = isValidFinitePrice(parsedPrice, config.minPrice, config.maxPrice) ? parsedPrice : (prev?.price || parsedPrice);
    const change24h = isValidFiniteChange(parsedChange) ? parseFloat(parsedChange.toFixed(2)) : (prev?.change24h || 0);
    const high24h = isValidFinitePrice(parsedHigh, config.minPrice, config.maxPrice) ? parsedHigh : (prev?.high24h || price * 1.02);
    const low24h = isValidFinitePrice(parsedLow, config.minPrice, config.maxPrice) ? parsedLow : (prev?.low24h || price * 0.98);
    const volume24h = isValidFinitePrice(parsedVol, 0, 1e15) ? parsedVol : (prev?.volume24h || 0);

    const updatedItem: CryptoPriceItem = {
      id: config.id,
      symbol: config.symbol,
      name: config.name,
      price,
      change24h,
      high24h,
      low24h,
      volume24h,
      lastUpdated: now,
      isLive: true,
    };

    if (existingIdx !== -1) {
      cachedPrices[existingIdx] = updatedItem;
    } else {
      cachedPrices.push(updatedItem);
    }
  }

  lastFetchTimestamp = now;
  lastSuccessfulFetchTimeMs = Date.now();
  hasSuccessfulLiveFetch = true;
  isCurrentlyLive = true;
  updateTetherItems();
  if (!isWsConnected) {
    currentProvider = 'Binance Live Market Data';
  }
  consecutiveFailures = 0;
  return true;
}

// -------------------------------------------------------------
// 3. TIER 2 REST: CoinGecko Simple Price API
// -------------------------------------------------------------
async function fetchFromCoinGecko(): Promise<boolean> {
  if (Date.now() < providerCooldowns.coingecko) {
    return false;
  }

  try {
    const ids = 'bitcoin,ethereum,binancecoin,solana,tron,tether';
    const url = `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_24hr_change=true&include_24hr_vol=true&include_24hr_high=true&include_24hr_low=true`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4000);

    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    clearTimeout(timeoutId);

    if (res.status === 429) {
      providerCooldowns.coingecko = Date.now() + 45000;
      return false;
    }

    if (!res.ok) {
      return false;
    }

    const raw = await res.json();
    if (!raw || typeof raw !== 'object' || !raw.bitcoin || !raw.ethereum) {
      return false;
    }

    const now = new Date().toISOString();
    for (const config of ASSET_CONFIGS) {
      const coinData = raw[config.coingeckoId];
      if (!coinData) continue;

      const existingIdx = cachedPrices.findIndex((c) => c.id === config.id);
      const prev = existingIdx !== -1 ? cachedPrices[existingIdx] : null;

      const rawPrice = coinData.usd;
      const rawChange = coinData.usd_24h_change;
      const rawHigh = coinData.usd_24h_high;
      const rawLow = coinData.usd_24h_low;
      const rawVol = coinData.usd_24h_vol;

      const price = isValidFinitePrice(rawPrice, config.minPrice, config.maxPrice) ? rawPrice : (prev?.price || rawPrice);
      const change24h = isValidFiniteChange(rawChange) ? parseFloat(rawChange.toFixed(2)) : (prev?.change24h || 0);
      const high24h = isValidFinitePrice(rawHigh, config.minPrice, config.maxPrice) ? rawHigh : price * 1.02;
      const low24h = isValidFinitePrice(rawLow, config.minPrice, config.maxPrice) ? rawLow : price * 0.98;
      const volume24h = isValidFinitePrice(rawVol, 0, 1e15) ? rawVol : (prev?.volume24h || 0);

      const updatedItem: CryptoPriceItem = {
        id: config.id,
        symbol: config.symbol,
        name: config.name,
        price,
        change24h,
        high24h,
        low24h,
        volume24h,
        lastUpdated: now,
        isLive: true,
      };

      if (existingIdx !== -1) {
        cachedPrices[existingIdx] = updatedItem;
      } else {
        cachedPrices.push(updatedItem);
      }
    }

    lastFetchTimestamp = now;
    lastSuccessfulFetchTimeMs = Date.now();
    hasSuccessfulLiveFetch = true;
    isCurrentlyLive = true;
    const tetherVol = raw.tether?.usd_24h_vol;
    const tetherPrice = raw.tether?.usd;
    const tetherChange = raw.tether?.usd_24h_change;
    updateTetherItems(tetherVol, tetherPrice, tetherChange);
    if (!isWsConnected) {
      currentProvider = 'CoinGecko Live Feed';
    }
    consecutiveFailures = 0;
    return true;
  } catch {
    return false;
  }
}

// -------------------------------------------------------------
// 4. TIER 3 REST: Coinbase Spot Market API
// -------------------------------------------------------------
async function fetchFromCoinbase(): Promise<boolean> {
  if (Date.now() < providerCooldowns.coinbase) {
    return false;
  }

  try {
    const pairs = ['BTC-USD', 'ETH-USD', 'SOL-USD'];
    const results = await Promise.allSettled(
      pairs.map(async (pair) => {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 3000);
        const res = await fetch(`https://api.coinbase.com/v2/prices/${pair}/spot`, {
          signal: controller.signal,
        });
        clearTimeout(timer);
        if (res.ok) {
          const json = await res.json();
          return { pair, price: parseFloat(json?.data?.amount) };
        }
        throw new Error('Coinbase fetch failed');
      })
    );

    let updatedAny = false;
    const now = new Date().toISOString();

    for (const res of results) {
      if (res.status === 'fulfilled' && res.value) {
        const { pair, price } = res.value;
        const config = ASSET_CONFIGS.find((a) => a.coinbasePair === pair);
        if (config && isValidFinitePrice(price, config.minPrice, config.maxPrice)) {
          const existingIdx = cachedPrices.findIndex((c) => c.id === config.id);
          if (existingIdx !== -1) {
            cachedPrices[existingIdx] = {
              ...cachedPrices[existingIdx],
              price,
              lastUpdated: now,
              isLive: true,
            };
            updatedAny = true;
          }
        }
      }
    }

    if (updatedAny) {
      lastFetchTimestamp = now;
      lastSuccessfulFetchTimeMs = Date.now();
      isCurrentlyLive = true;
      if (!isWsConnected) {
        currentProvider = 'Coinbase Spot Live Feed';
      }
      consecutiveFailures = 0;
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

// -------------------------------------------------------------
// 5. TIER 4 REST: Kraken Public Ticker API
// -------------------------------------------------------------
async function fetchFromKraken(): Promise<boolean> {
  if (Date.now() < providerCooldowns.kraken) {
    return false;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 3500);
    const res = await fetch('https://api.kraken.com/0/public/Ticker?pair=XBTUSD,ETHUSD,SOLUSD,TRXUSD', {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      if (res.status === 429) providerCooldowns.kraken = Date.now() + 30000;
      return false;
    }
    const json = await res.json();
    const result = json?.result;
    if (!result || typeof result !== 'object') return false;

    const map: Record<string, SupportedAsset> = {
      XXBTZUSD: 'BTC',
      XBTUSD: 'BTC',
      XETHZUSD: 'ETH',
      ETHUSD: 'ETH',
      SOLUSD: 'SOL',
      TRXUSD: 'TRX',
    };
    const now = new Date().toISOString();
    let updatedAny = false;
    for (const [k, v] of Object.entries(result) as [string, any][]) {
      const assetId = map[k];
      if (!assetId) continue;
      const config = ASSET_CONFIGS.find((a) => a.id === assetId);
      const price = parseFloat(v?.c?.[0]);
      if (config && isValidFinitePrice(price, config.minPrice, config.maxPrice)) {
        const existingIdx = cachedPrices.findIndex((c) => c.id === config.id);
        if (existingIdx !== -1) {
          const high = parseFloat(v?.h?.[1]);
          const low = parseFloat(v?.l?.[1]);
          cachedPrices[existingIdx] = {
            ...cachedPrices[existingIdx],
            price,
            high24h: isValidFinitePrice(high, config.minPrice, config.maxPrice) ? high : cachedPrices[existingIdx].high24h,
            low24h: isValidFinitePrice(low, config.minPrice, config.maxPrice) ? low : cachedPrices[existingIdx].low24h,
            lastUpdated: now,
            isLive: true,
          };
          updatedAny = true;
        }
      }
    }
    if (updatedAny) {
      lastFetchTimestamp = now;
      lastSuccessfulFetchTimeMs = Date.now();
      hasSuccessfulLiveFetch = true;
      isCurrentlyLive = true;
      updateTetherItems();
      if (!isWsConnected) {
        currentProvider = 'Kraken Live Market Data';
      }
      consecutiveFailures = 0;
      return true;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Perform a single deduplicated sync cycle with cascading failovers
 */
export async function syncLiveMarketPrices(): Promise<void> {
  if (inFlightSync) {
    return inFlightSync;
  }

  inFlightSync = (async () => {
    // 1. Primary REST (Binance + Vision mirror)
    try {
      const success = await fetchFromBinance();
      if (success) {
        notifySubscribers();
        return;
      }
    } catch {}

    // 2. Secondary REST (CoinGecko - covers all 6 assets incl. BNB, TRX, USDT)
    try {
      const success = await fetchFromCoinGecko();
      if (success) {
        notifySubscribers();
        return;
      }
    } catch {}

    // 3. Tertiary REST (Kraken - BTC, ETH, SOL, TRX)
    try {
      const success = await fetchFromKraken();
      if (success) {
        notifySubscribers();
        return;
      }
    } catch {}

    // 4. Quaternary REST (Coinbase Spot)
    try {
      const success = await fetchFromCoinbase();
      if (success) {
        hasSuccessfulLiveFetch = true;
        notifySubscribers();
        return;
      }
    } catch {}

    // All providers failed on this cycle
    consecutiveFailures += 1;
    const elapsedSinceSuccess = Date.now() - lastSuccessfulFetchTimeMs;
    if (!hasSuccessfulLiveFetch || elapsedSinceSuccess > 45000) {
      isCurrentlyLive = false;
      currentProvider = 'Reconnecting live market feed...';
      notifySubscribers();
    }
  })();

  try {
    await inFlightSync;
  } finally {
    inFlightSync = null;
  }
}

export function isPriceCacheStale(maxAgeMs = 8000): boolean {
  return !hasSuccessfulLiveFetch || Date.now() - lastSuccessfulFetchTimeMs > maxAgeMs;
}

let isEngineStarted = false;

/**
 * Start the continuous background market price updating engine
 */
export function startPriceFeedService(): void {
  if (isEngineStarted) return;
  isEngineStarted = true;

  console.log('[LiveCrypto] Initializing market-data engine...');

  // 1. Immediate initial REST fetch to populate live prices immediately
  syncLiveMarketPrices().catch(() => {});

  // 2. Connect persistent WebSocket stream for sub-second tick updates
  connectBinanceWebSocket();

  // 3. Continuous background fallback sync interval (every 3.5s)
  setInterval(() => {
    // If WebSocket is disconnected or has not received a tick in 8 seconds, trigger REST sync
    if (!isWsConnected || Date.now() - lastWsMessageTimeMs > 8000) {
      syncLiveMarketPrices().catch(() => {});
    }
  }, 3500);
}

/**
 * Return raw cached prices array (safe copy)
 */
export function getLiveCryptoPrices(): CryptoPriceItem[] {
  return [...cachedPrices];
}

/**
 * Return full payload with metadata
 */
export function getLiveCryptoPricesPayload(): LiveMarketPricesPayload {
  const isFresh = hasSuccessfulLiveFetch && Date.now() - lastSuccessfulFetchTimeMs < 45000;
  return {
    success: true,
    isLive: isFresh && isCurrentlyLive,
    provider: currentProvider,
    lastUpdated: lastFetchTimestamp || new Date().toISOString(),
    data: cachedPrices.map((p) => ({
      ...p,
      isLive: isFresh && p.isLive,
      lastUpdated: p.lastUpdated || lastFetchTimestamp || new Date().toISOString(),
    })),
  };
}

/**
 * Subscribe to price ticks (used for SSE / WebSockets)
 */
export function subscribePriceUpdates(listener: (payload: LiveMarketPricesPayload) => void): () => void {
  subscribers.add(listener);
  return () => {
    subscribers.delete(listener);
  };
}
