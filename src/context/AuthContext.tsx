import React, { createContext, useContext, useEffect, useState, useRef } from 'react';
import { api, getAuthToken, removeAuthToken, setAuthToken, getLastKnownPrices, DEFAULT_MARKET_PRICES } from '../lib/api';
import { CryptoPrice, DepositAddresses, NetworkFeesConfig, Notification, User } from '../types';
import { fetchLiveFiatRates, formatFiatValue, convertUsdToFiat, SUPPORTED_FIAT_CURRENCIES } from '../lib/currencies';
import { db } from '../lib/firebase';
import { collection, doc, onSnapshot, query, where } from 'firebase/firestore';
import { normalizeBalancesMap, pickCanonicalUserDoc } from '../lib/firebaseAuth';

const PORTFOLIO_USD_CACHE_PREFIX = 'netbybit_last_valid_portfolio_usd_';
const getPortfolioCacheKey = (userId?: string | null) =>
  userId ? `${PORTFOLIO_USD_CACHE_PREFIX}${userId}` : 'netbybit_last_valid_portfolio_usd';
const readCachedPortfolioUsd = (userId?: string | null): number => {
  try {
    const val = Number(localStorage.getItem(getPortfolioCacheKey(userId)));
    if (Number.isFinite(val) && val > 0) return val;
  } catch {}
  return 0;
};
const writeCachedPortfolioUsd = (val: number, userId?: string | null) => {
  try {
    localStorage.setItem(getPortfolioCacheKey(userId), String(val));
  } catch {}
};

interface AuthContextType {
  user: User | null;
  depositAddresses: DepositAddresses;
  networkFees: NetworkFeesConfig;
  prices: CryptoPrice[];
  notifications: Notification[];
  unreadCount: number;
  loading: boolean;
  pricesLoading: boolean;
  isPricesLive: boolean;
  marketDataUnavailable: boolean;
  lastPriceUpdate: string | null;
  priceProvider: string;
  activePage: string;
  setActivePage: (page: string) => void;
  goBack: (fallback?: string) => void;
  // Support & Live Chat Modal Controls
  isSupportChoiceOpen: boolean;
  openSupportChoice: () => void;
  closeSupportChoice: () => void;
  isLiveChatOpen: boolean;
  setIsLiveChatOpen: (open: boolean) => void;
  openLiveChat: () => void;
  // Currency Switcher & Value Conversion
  selectedCurrency: string;
  setSelectedCurrency: (curr: string) => Promise<void>;
  fiatRates: Record<string, number>;
  hideBalances: boolean;
  setHideBalances: React.Dispatch<React.SetStateAction<boolean>>;
  formatFiat: (usdAmount: number) => { formatted: string; amount: number; symbol: string; code: string };
  // Auth Operations
  login: (email: string, pass: string) => Promise<{ requires2FA?: boolean; tempToken?: string; user?: User }>;
  verify2FA: (tempToken: string, code: string) => Promise<User>;
  forgotPassword: (email: string) => Promise<void>;
  resetPassword: (email: string, code: string, newPassword: string) => Promise<void>;
  register: (email: string, pass: string, name: string, username?: string) => Promise<void>;
  logout: () => void;
  refreshUser: () => Promise<void>;
  refreshDepositAddresses: () => Promise<void>;
  refreshNetworkFees: () => Promise<void>;
  refreshPrices: (isBackground?: boolean) => Promise<void>;
  refreshNotifications: () => Promise<void>;
  markNotificationsAsRead: (ids?: string[]) => Promise<void>;
  calculateTotalUsdBalance: (userBalances?: Record<string, number>) => number;
  getValidAssetPrice: (assetId: string) => number;
  lastValidTotalUsd: number;
}

const DEFAULT_DEPOSIT: DepositAddresses = {
  BTC: '1Fy9Up78qVeawXCLnAqcnRJrvjiXLJF21d',
  ETH: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
  BNB: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
  SOL: '7XwK3nJ5pM4q2yZ8vW9R1t6Y3u0I2o8P4s5D6f7G8h9J',
  TRX: 'TYKh3ktyqwNMUYoo89UrMbdqjV3CUKWQ8M',
  USDT_ERC20: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
  USDT_TRC20: 'TYKh3ktyqwNMUYoo89UrMbdqjV3CUKWQ8M',
};

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(() => {
    try {
      const cached = localStorage.getItem('netbybit_cached_user');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (parsed && typeof parsed === 'object' && parsed.id) {
          return {
            ...parsed,
            balances: normalizeBalancesMap(parsed.balances),
          };
        }
      }
    } catch {}
    return null;
  });
  const [depositAddresses, setDepositAddresses] = useState<DepositAddresses>(DEFAULT_DEPOSIT);
  const [networkFees, setNetworkFees] = useState<NetworkFeesConfig>(() => api.getCachedNetworkFees());
  const [prices, setPrices] = useState<CryptoPrice[]>(() => {
    return getLastKnownPrices();
  });
  const [isPricesLive, setIsPricesLive] = useState<boolean>(true);
  const [lastPriceUpdate, setLastPriceUpdate] = useState<string | null>(null);
  const [priceProvider, setPriceProvider] = useState<string>('Live Market Feed');
  const [notifications, setNotifications] = useState<Notification[]>([]);
  const readNotifIdsRef = useRef<Set<string>>(new Set());
  const readNotifUserIdRef = useRef<string | null>(null);

  const loadReadNotifIds = (uid?: string | null): Set<string> => {
    if (!uid) return new Set();
    if (readNotifUserIdRef.current === uid) return readNotifIdsRef.current;
    readNotifUserIdRef.current = uid;
    const next = new Set<string>();
    try {
      const raw = localStorage.getItem(`netbybit_read_notif_ids_${uid}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          parsed.forEach((id) => {
            if (typeof id === 'string' && id) next.add(id);
          });
        }
      }
    } catch {}
    readNotifIdsRef.current = next;
    return next;
  };

  const persistReadNotifIds = (uid: string, set: Set<string>) => {
    try {
      const trimmed = Array.from(set).slice(-300);
      localStorage.setItem(`netbybit_read_notif_ids_${uid}`, JSON.stringify(trimmed));
    } catch {}
  };

  const filterUnreadNotifications = (list: Notification[], uid?: string | null): Notification[] => {
    const readSet = loadReadNotifIds(uid);
    return list
      .filter((n) => n && n.id && n.isRead !== true && n.read !== true && !readSet.has(n.id))
      .sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
  };
  const [loading, setLoading] = useState(true);
  const [pricesLoading, setPricesLoading] = useState(false);
  const [marketDataUnavailable, setMarketDataUnavailable] = useState(false);
  const [pageHistory, setPageHistory] = useState<string[]>([]);
  const [activePage, setActivePageState] = useState<string>(() => {
    if (typeof window !== 'undefined') {
      const path = window.location.pathname.toLowerCase().replace(/\/+$/, '');
      if (path === '/admin-login' || path === '/admin') return 'admin-login';
      if (path === '/login') return 'login';
      if (path === '/register') return 'register';
    }
    try {
      return localStorage.getItem('netbybit_active_page') || 'home';
    } catch {
      return 'home';
    }
  });

  // State-management resilience refs to eliminate $0.00 flashes and race conditions
  const lastValidPricesRef = useRef<Map<string, number>>(new Map());
  const lastValidPortfolioUsdRef = useRef<number>(readCachedPortfolioUsd(user?.id));
  const lastPortfolioUserIdRef = useRef<string | null>(user?.id || null);
  const latestPriceUpdateTimestampRef = useRef<number>(0);
  const priceRequestIdRef = useRef<number>(0);

  // Sync per-user portfolio USD cache ref when the active user ID changes (never leak another account's total)
  useEffect(() => {
    const nextId = user?.id || null;
    if (lastPortfolioUserIdRef.current !== nextId) {
      lastPortfolioUserIdRef.current = nextId;
      lastValidPortfolioUsdRef.current = readCachedPortfolioUsd(nextId);
    }
  }, [user?.id]);

  // Pre-seed last valid prices map
  useEffect(() => {
    prices.forEach((p) => {
      if (typeof p.price === 'number' && Number.isFinite(p.price) && p.price > 0) {
        lastValidPricesRef.current.set(p.id, p.price);
      }
    });
  }, [prices]);

  const getValidAssetPrice = (assetId: string): number => {
    const fromPrices = prices.find((p) => p.id === assetId);
    if (fromPrices && typeof fromPrices.price === 'number' && Number.isFinite(fromPrices.price) && fromPrices.price > 0) {
      return fromPrices.price;
    }
    const fromRef = lastValidPricesRef.current.get(assetId);
    if (typeof fromRef === 'number' && Number.isFinite(fromRef) && fromRef > 0) {
      return fromRef;
    }
    const fromDefault = DEFAULT_MARKET_PRICES.find((p) => p.id === assetId);
    return fromDefault?.price || 1.0;
  };

  const updatePricesAtomically = (
    newPrices: CryptoPrice[],
    meta?: { isLive?: boolean; provider?: string; lastUpdated?: string; requestSeq?: number; timestamp?: number }
  ) => {
    if (!Array.isArray(newPrices) || newPrices.length === 0) return;

    // Race condition prevention: check timestamp and sequence number
    const msgTimestamp = meta?.timestamp || (meta?.lastUpdated ? new Date(meta.lastUpdated).getTime() : Date.now());
    if (meta?.requestSeq !== undefined) {
      if (meta.requestSeq < priceRequestIdRef.current) {
        return; // Discard older/superseded response
      }
    } else if (msgTimestamp < latestPriceUpdateTimestampRef.current) {
      return; // Discard older timestamp
    }
    latestPriceUpdateTimestampRef.current = msgTimestamp;

    // Verify valid positive finite numbers
    const validIncoming = newPrices.filter(
      (p) => p && typeof p === 'object' && p.id && typeof p.price === 'number' && Number.isFinite(p.price) && p.price > 0
    );
    if (validIncoming.length === 0) return;

    const incomingHasLive = meta?.isLive === true || validIncoming.some((p) => p.isLive === true);

    // Atomically merge prices without letting non-live fallback values overwrite verified live prices
    setPrices((prevPrices) => {
      const priceMap = new Map<string, CryptoPrice>();
      DEFAULT_MARKET_PRICES.forEach((p) => priceMap.set(p.id, p));
      prevPrices.forEach((p) => priceMap.set(p.id, p));

      let updatedAny = false;
      validIncoming.forEach((p) => {
        const existing = priceMap.get(p.id);
        const itemIsLive = p.isLive ?? meta?.isLive ?? false;
        // Never overwrite a verified live price with a non-live fallback/baseline
        if (existing?.isLive && !itemIsLive) {
          return;
        }
        priceMap.set(p.id, {
          ...p,
          price: Number(p.price),
          isLive: itemIsLive,
          lastUpdated: p.lastUpdated || meta?.lastUpdated || new Date().toISOString(),
        });
        lastValidPricesRef.current.set(p.id, Number(p.price));
        updatedAny = true;
      });

      const merged = Array.from(priceMap.values());
      if (updatedAny && incomingHasLive) {
        try {
          localStorage.setItem('netbybit_cached_prices', JSON.stringify({ data: merged, cachedAt: Date.now() }));
        } catch {}
      }
      return merged;
    });

    if (meta?.isLive !== undefined) setIsPricesLive(meta.isLive);
    if (incomingHasLive && meta?.lastUpdated) setLastPriceUpdate(meta.lastUpdated);
    if (meta?.provider) setPriceProvider(meta.provider);
    if (incomingHasLive) setMarketDataUnavailable(false);
  };

  const setActivePage = (page: string) => {
    setActivePageState((prev) => {
      if (prev && prev !== page) {
        setPageHistory((history) => [...history.slice(-15), prev]);
      }
      return page;
    });
    localStorage.setItem('netbybit_active_page', page);
  };

  const goBack = (fallback?: string) => {
    setPageHistory((prev) => {
      const copy = [...prev];
      const previous = copy.pop();
      const target = previous || fallback || (user ? (user.role === 'admin' ? 'admin' : 'dashboard') : 'home');
      setActivePageState(target);
      localStorage.setItem('netbybit_active_page', target);
      return copy;
    });
  };

  // Support Choice & Live Chat State
  const [isSupportChoiceOpen, setIsSupportChoiceOpen] = useState(false);
  const [isLiveChatOpen, setIsLiveChatOpen] = useState(false);

  const openSupportChoice = () => {
    setIsSupportChoiceOpen(true);
  };

  const closeSupportChoice = () => {
    setIsSupportChoiceOpen(false);
  };

  const openLiveChat = () => {
    setIsSupportChoiceOpen(false);
    setIsLiveChatOpen(true);
  };

  // Fiat & Privacy State
  const [selectedCurrency, setSelectedCurrencyState] = useState<string>(() => {
    try {
      return localStorage.getItem('netbybit_preferred_currency') || 'USD';
    } catch {
      return 'USD';
    }
  });
  const [fiatRates, setFiatRates] = useState<Record<string, number>>({});
  const [hideBalances, setHideBalances] = useState<boolean>(() => {
    try {
      return localStorage.getItem('netbybit_hide_balances') === 'true';
    } catch {
      return false;
    }
  });

  useEffect(() => {
    try {
      localStorage.setItem('netbybit_hide_balances', String(hideBalances));
    } catch {}
  }, [hideBalances]);

  // Load Fiat Exchange Rates
  const refreshFiatRates = async () => {
    const rates = await fetchLiveFiatRates();
    setFiatRates(rates);
  };

  const refreshPrices = async (isBackground = false) => {
    const thisRequestId = ++priceRequestIdRef.current;
    if (!isBackground) {
      setPricesLoading(true);
    }
    try {
      const res = await api.forceRefreshPrices();
      if (thisRequestId < priceRequestIdRef.current) return;

      if (res.data && res.data.length > 0) {
        updatePricesAtomically(res.data, {
          isLive: res.isLive,
          lastUpdated: res.lastUpdated,
          provider: res.provider,
          requestSeq: thisRequestId,
        });
      } else {
        // DO NOT reset existing valid prices or balances to zero!
        setIsPricesLive(false);
        setMarketDataUnavailable(true);
      }
    } catch (err) {
      console.warn('Crypto prices refresh notice:', err);
      // Retain last known prices, mark live status
      setIsPricesLive(false);
      setMarketDataUnavailable(true);
    } finally {
      if (!isBackground) {
        setPricesLoading(false);
      }
    }
  };

  const refreshDepositAddresses = async () => {
    try {
      const data = await api.getDepositAddresses();
      if (data && Object.keys(data).length > 0) {
        setDepositAddresses(data);
      }
    } catch (err) {
      console.error('Failed to load deposit addresses', err);
    }
  };

  const refreshNetworkFees = async () => {
    try {
      const fees = await api.getNetworkFees();
      setNetworkFees(fees);
    } catch (err) {
      console.warn('Failed to load network fees:', err);
    }
  };

  const refreshNotifications = async () => {
    if (!user?.id) return;
    try {
      const data = await api.getNotifications();
      setNotifications(filterUnreadNotifications(data, user.id));
    } catch (err) {
      console.error('Failed to fetch notifications', err);
    }
  };

  const markNotificationsAsRead = async (ids?: string[]) => {
    if (!user?.id) return;
    const targetIds: string[] = Array.from(
      new Set<string>(
        (ids && ids.length > 0 ? ids : notifications.map((n) => n.id)).filter(
          (id): id is string => typeof id === 'string' && id.trim().length > 0
        )
      )
    );
    if (targetIds.length === 0) return;

    const readSet = loadReadNotifIds(user.id);
    targetIds.forEach((id) => readSet.add(id));
    persistReadNotifIds(user.id, readSet);

    // Immediately drop unread items and bell badge to 0 across desktop & mobile headers
    setNotifications((prev) => prev.filter((n) => !readSet.has(n.id) && n.isRead !== true && n.read !== true));

    try {
      await api.markNotificationsRead(targetIds);
    } catch (err) {
      console.warn('Could not persist read status:', err);
    }
  };

  const refreshUser = async () => {
    const token = getAuthToken();
    if (!token) {
      setUser(null);
      setLoading(false);
      return;
    }
    try {
      const rawUser = await api.getMe();
      const u: User = {
        ...rawUser,
        balances: normalizeBalancesMap(rawUser.balances as any),
      };
      setUser(u);
      if (u.preferredCurrency) {
        setSelectedCurrencyState(u.preferredCurrency);
        localStorage.setItem('netbybit_preferred_currency', u.preferredCurrency);
      }
      const savedPage = localStorage.getItem('netbybit_active_page');
      if (!savedPage || savedPage === 'login' || savedPage === 'register') {
        const targetPage = u.role === 'admin' ? 'admin' : 'dashboard';
        setActivePage(targetPage);
      }
    } catch (err: any) {
      console.error('Session check or refresh error:', err);
      const msg = String(err?.message || '');
      if (
        msg.includes('401') ||
        msg.includes('403') ||
        msg.includes('User not found') ||
        msg.includes('Unauthorized') ||
        msg.includes('Invalid token')
      ) {
        removeAuthToken();
        setUser(null);
        setActivePage('home');
      }
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    // Failsafe timeout: Market data MUST NEVER block the application. Force loading to false after at most 1500ms
    const safetyTimer = setTimeout(() => {
      setPricesLoading(false);
    }, 1500);

    refreshPrices(true);
    refreshFiatRates();
    refreshDepositAddresses();
    refreshNetworkFees();
    refreshUser();

    const unsubscribeNetworkFees = api.subscribeToNetworkFees((updatedFees) => {
      setNetworkFees(updatedFees);
    });

    // Real-time market price subscription with automatic non-blocking poller fallback
    const unsubscribeLivePrices = api.subscribeToLivePrices((newPrices, meta) => {
      // Unblock loading state immediately on first response
      setPricesLoading(false);

      if (newPrices && newPrices.length > 0) {
        updatePricesAtomically(newPrices, meta);
      } else {
        if (meta?.isLive === false) {
          setIsPricesLive(false);
        }
        setMarketDataUnavailable((prev) => prev || (prices.length === 0));
      }
    });

    // Refresh fiat rates every 5 mins
    const fiatInterval = setInterval(refreshFiatRates, 300000);
    return () => {
      clearTimeout(safetyTimer);
      unsubscribeNetworkFees();
      unsubscribeLivePrices();
      clearInterval(fiatInterval);
    };
  }, []);

  useEffect(() => {
    if (user) {
      refreshNotifications();
      if (user.preferredCurrency && user.preferredCurrency !== selectedCurrency) {
        setSelectedCurrencyState(user.preferredCurrency);
        localStorage.setItem('netbybit_preferred_currency', user.preferredCurrency);
      }
    }
  }, [user]);

  // Real-time Firestore listener for active/unread user notifications (support replies, balance alerts)
  useEffect(() => {
    if (!db || !user?.id) {
      setNotifications([]);
      return;
    }
    const activeUserId = user.id;
    loadReadNotifIds(activeUserId);
    let unsubNotifs: (() => void) | null = null;
    try {
      const qNotifs = query(collection(db, 'notifications'), where('userId', '==', activeUserId));
      unsubNotifs = onSnapshot(
        qNotifs,
        (snap) => {
          const list: Notification[] = [];
          snap.forEach((d) => {
            const data = d.data() as Notification;
            if (data) list.push({ ...data, id: data.id || d.id });
          });
          setNotifications(filterUnreadNotifications(list, activeUserId));
        },
        (err) => {
          console.warn('Firestore notifications listener notice:', err?.message || err);
        }
      );
    } catch {}

    return () => {
      if (unsubNotifs) unsubNotifs();
    };
  }, [user?.id]);

  // Navigate smoothly when opening the app from a tapped Web Push notification (e.g., /?page=support)
  useEffect(() => {
    try {
      const params = new URLSearchParams(window.location.search);
      const requestedPage = params.get('page');
      if (requestedPage && ['support', 'admin', 'dashboard', 'deposit', 'send'].includes(requestedPage)) {
        if (requestedPage === 'admin' && user?.role !== 'admin') return;
        setActivePage(requestedPage);
      }
    } catch {}
  }, [user?.role]);

  // Real-time Firestore account balance & profile listener (single authoritative doc per user.id)
  useEffect(() => {
    if (!user?.id && !user?.email) return;

    let unsubDoc: (() => void) | null = null;
    let unsubEmailFallback: (() => void) | null = null;
    let disposed = false;

    const bindEmailFallback = () => {
      if (disposed || unsubEmailFallback || !db || !user?.email) return;
      try {
        const normEmail = user.email.toLowerCase().trim();
        const qEmail = query(collection(db, 'users'), where('email', '==', normEmail));
        unsubEmailFallback = onSnapshot(
          qEmail,
          (snap) => {
            if (snap.empty) return;
            const candidates: User[] = snap.docs.map((d) => {
              const docData = d.data() as User;
              return { ...docData, id: d.id || docData.id };
            });
            const chosen = pickCanonicalUserDoc(candidates, user.id);
            if (!chosen) return;
            setUser((prev) => {
              if (!prev) return chosen;
              const chosenBalances = normalizeBalancesMap(chosen.balances as any);
              const prevBalances = normalizeBalancesMap(prev.balances as any);
              const chosenHasFunds = Object.values(chosenBalances).some((v) => v > 0);
              const prevHasFunds = Object.values(prevBalances).some((v) => v > 0);
              // Never downgrade a funded session to an empty duplicate doc via fallback
              if (!chosenHasFunds && prevHasFunds && chosen.id !== prev.id) {
                return prev;
              }
              const updated: User = {
                ...prev,
                ...chosen,
                balances: chosenBalances,
                withdrawalAddresses: chosen.withdrawalAddresses || prev.withdrawalAddresses,
              };
              localStorage.setItem('netbybit_cached_user', JSON.stringify(updated));
              return updated;
            });
          },
          (err) => {
            console.warn('Real-time email fallback listener note:', err);
          }
        );
      } catch (e) {
        console.warn('Failed to bind fallback email listener:', e);
      }
    };

    try {
      if (db && user.id) {
        const userRef = doc(db, 'users', user.id);
        unsubDoc = onSnapshot(
          userRef,
          (docSnap) => {
            if (docSnap.exists()) {
              const freshData = docSnap.data() as User;
              if (freshData && (!freshData.id || freshData.id === user.id)) {
                const incomingBalances =
                  freshData.balances && typeof freshData.balances === 'object'
                    ? normalizeBalancesMap(freshData.balances as any)
                    : null;
                const incomingHasFunds = Boolean(
                  incomingBalances && Object.values(incomingBalances).some((v) => v > 0)
                );

                // If the session's doc ID is empty ($0.00), perform a read-only sibling check by email
                // so a funded duplicate doc is displayed deterministically instead of flashing $0.00
                if (!incomingHasFunds) {
                  bindEmailFallback();
                }

                setUser((prev) => {
                  const prevBalances = normalizeBalancesMap(prev?.balances as any);
                  const prevHasFunds = Object.values(prevBalances).some((v) => v > 0);
                  // Keep previous funded balances if this doc snapshot is missing balances or appears empty
                  // while the email fallback checks for a funded sibling record (prevents $0.00 flashes).
                  const resolvedBalances =
                    incomingBalances && (incomingHasFunds || !prevHasFunds)
                      ? incomingBalances
                      : prevBalances;
                  const updated: User = {
                    ...(prev || {}),
                    ...freshData,
                    id: user.id,
                    balances: resolvedBalances,
                    withdrawalAddresses: freshData.withdrawalAddresses || prev?.withdrawalAddresses || {
                      BTC: '',
                      ETH: '',
                      BNB: '',
                      SOL: '',
                      TRX: '',
                      USDT_ERC20: '',
                      USDT_TRC20: '',
                    },
                  } as User;
                  localStorage.setItem('netbybit_cached_user', JSON.stringify(updated));
                  return updated;
                });
              }
            } else {
              // Exact doc ID missing — attach deterministic email fallback ONLY in this case
              bindEmailFallback();
            }
          },
          (err) => {
            console.warn('Real-time user listener note:', err);
          }
        );
      } else {
        bindEmailFallback();
      }
    } catch (e) {
      console.warn('Failed to bind real-time user listener:', e);
      bindEmailFallback();
    }

    // Instant local custom event listener
    const handleBalanceEvent = (e: any) => {
      const detail = e.detail;
      if (detail && detail.balances && typeof detail.balances === 'object') {
        const matchesUser =
          (detail.userId && detail.userId === user.id) ||
          (detail.email && user.email && detail.email.toLowerCase().trim() === user.email.toLowerCase().trim());
        if (matchesUser || (!detail.userId && !detail.email)) {
          setUser((prev) => {
            if (!prev) return prev;
            const updated: User = {
              ...prev,
              balances: normalizeBalancesMap({
                ...prev.balances,
                ...detail.balances,
              }),
            };
            localStorage.setItem('netbybit_cached_user', JSON.stringify(updated));
            return updated;
          });
        }
      }
    };

    window.addEventListener('netbybit_balance_updated', handleBalanceEvent);

    return () => {
      disposed = true;
      if (unsubDoc) unsubDoc();
      if (unsubEmailFallback) unsubEmailFallback();
      window.removeEventListener('netbybit_balance_updated', handleBalanceEvent);
    };
  }, [user?.id, user?.email]);

  const setSelectedCurrency = async (curr: string) => {
    const cleanCurr = curr.toUpperCase();
    setSelectedCurrencyState(cleanCurr);
    localStorage.setItem('netbybit_preferred_currency', cleanCurr);

    if (user) {
      try {
        const updatedUser = await api.updateProfile({ preferredCurrency: cleanCurr });
        setUser(updatedUser);
      } catch (e) {
        console.error('Failed to persist currency to backend', e);
      }
    }
  };

  const formatFiat = (usdAmount: number) => {
    return formatFiatValue(usdAmount, selectedCurrency, fiatRates);
  };

  const login = async (email: string, pass: string) => {
    // Clear any previous guest ticket or foreign session remnants before setting user
    localStorage.removeItem('netbybit_guest_ticket_id');
    localStorage.removeItem('netbybit_guest_email');
    localStorage.removeItem('netbybit_guest_name');
    localStorage.removeItem('netbybit_user_transactions');
    localStorage.removeItem('netbybit_wallet_requests');

    const res = await api.login({ email, password: pass });
    if (res.token && res.user) {
      const normalizedUser: User = {
        ...res.user,
        balances: normalizeBalancesMap(res.user.balances as any),
      };
      setAuthToken(res.token);
      lastPortfolioUserIdRef.current = normalizedUser.id;
      lastValidPortfolioUsdRef.current = readCachedPortfolioUsd(normalizedUser.id);
      setUser(normalizedUser);
      if (res.user.preferredCurrency) {
        setSelectedCurrencyState(res.user.preferredCurrency);
        localStorage.setItem('netbybit_preferred_currency', res.user.preferredCurrency);
      }
      if (res.user.role === 'admin') {
        setActivePage('admin');
      } else {
        setActivePage('dashboard');
      }
      if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('netbybit:login', { detail: res.user }));
      }
      return { user: res.user };
    }
    throw new Error('Invalid login response');
  };

  const verify2FA = async (tempToken: string, code: string) => {
    localStorage.removeItem('netbybit_guest_ticket_id');
    localStorage.removeItem('netbybit_guest_email');
    localStorage.removeItem('netbybit_guest_name');
    localStorage.removeItem('netbybit_user_transactions');
    localStorage.removeItem('netbybit_wallet_requests');

    const res = await api.verify2FA({ tempToken, code });
    const normalizedUser: User = {
      ...res.user,
      balances: normalizeBalancesMap(res.user.balances as any),
    };
    setAuthToken(res.token);
    lastPortfolioUserIdRef.current = normalizedUser.id;
    lastValidPortfolioUsdRef.current = readCachedPortfolioUsd(normalizedUser.id);
    setUser(normalizedUser);
    if (res.user.preferredCurrency) {
      setSelectedCurrencyState(res.user.preferredCurrency);
      localStorage.setItem('netbybit_preferred_currency', res.user.preferredCurrency);
    }
    if (res.user.role === 'admin') {
      setActivePage('admin');
    } else {
      setActivePage('dashboard');
    }
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('netbybit:login', { detail: res.user }));
    }
    return res.user;
  };

  const forgotPassword = async (email: string) => {
    await api.forgotPassword({ email });
  };

  const resetPassword = async (email: string, code: string, newPassword: string) => {
    await api.resetPassword({ email, code, newPassword });
  };

  const register = async (email: string, pass: string, name: string, username?: string) => {
    localStorage.removeItem('netbybit_guest_ticket_id');
    localStorage.removeItem('netbybit_guest_email');
    localStorage.removeItem('netbybit_guest_name');
    localStorage.removeItem('netbybit_user_transactions');
    localStorage.removeItem('netbybit_wallet_requests');

    const res = await api.register({ email, password: pass, name, username });
    const normalizedUser: User = {
      ...res.user,
      balances: normalizeBalancesMap(res.user.balances as any),
    };
    setAuthToken(res.token);
    lastPortfolioUserIdRef.current = normalizedUser.id;
    lastValidPortfolioUsdRef.current = 0;
    writeCachedPortfolioUsd(0, normalizedUser.id);
    setUser(normalizedUser);
    setActivePage('dashboard');
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('netbybit:login', { detail: res.user }));
    }
  };

  const logout = () => {
    removeAuthToken();
    try {
      localStorage.removeItem('token');
      localStorage.removeItem('netbybit_token');
      localStorage.removeItem('netbybit_cached_user');
      localStorage.removeItem('netbybit_last_valid_portfolio_usd');
      if (user?.id) {
        localStorage.removeItem(getPortfolioCacheKey(user.id));
      }
      localStorage.removeItem('netbybit_guest_ticket_id');
      localStorage.removeItem('netbybit_guest_email');
      localStorage.removeItem('netbybit_guest_name');
      localStorage.removeItem('netbybit_user_transactions');
      localStorage.removeItem('netbybit_wallet_requests');
    } catch {}
    lastPortfolioUserIdRef.current = null;
    lastValidPortfolioUsdRef.current = 0;
    setUser(null);
    setNotifications([]);
    setIsLiveChatOpen(false);
    setActivePage('home');
    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('netbybit:logout'));
    }
  };

  const calculateTotalUsdBalance = (userBalances?: Record<string, number>): number => {
    const uid = user?.id || null;
    const b = userBalances || user?.balances;
    if (!b || typeof b !== 'object') {
      if (lastValidPortfolioUsdRef.current > 0) {
        return lastValidPortfolioUsdRef.current;
      }
      const stored = readCachedPortfolioUsd(uid);
      if (stored > 0) {
        lastValidPortfolioUsdRef.current = stored;
        return stored;
      }
      return 0;
    }

    const balanceEntries = Object.entries(b).map(([assetId, rawVal]) => {
      const num = Number(rawVal);
      return [assetId, Number.isFinite(num) && num >= 0 ? num : 0] as const;
    });

    const isCompleteBalanceMap = balanceEntries.length >= 7;
    // Genuine $0.00 verification: ONLY reset cached total when all asset keys are present and genuinely zero
    const isAllAuthoritativeZero =
      isCompleteBalanceMap && balanceEntries.every(([_, amount]) => amount <= 0);

    if (isAllAuthoritativeZero) {
      lastValidPortfolioUsdRef.current = 0;
      writeCachedPortfolioUsd(0, uid);
      return 0;
    }

    const hasNonZeroAssets = balanceEntries.some(([_, amount]) => amount > 0);

    let total = 0;
    let hasCalculatedAny = false;

    for (const [assetId, amount] of balanceEntries) {
      if (amount > 0) {
        const price = getValidAssetPrice(assetId);
        if (price > 0) {
          total += amount * price;
          hasCalculatedAny = true;
        }
      }
    }

    if (hasCalculatedAny && total > 0) {
      const rounded = Number(total.toFixed(2));
      lastValidPortfolioUsdRef.current = rounded;
      writeCachedPortfolioUsd(rounded, uid);
      return rounded;
    }

    // If user has non-zero asset quantities (or partial map during hydration) and computed total was 0,
    // NEVER flash $0.00! Keep the last valid calculated portfolio valuation for this user!
    if (hasNonZeroAssets || !isCompleteBalanceMap) {
      if (lastValidPortfolioUsdRef.current > 0) {
        return lastValidPortfolioUsdRef.current;
      }
      const stored = readCachedPortfolioUsd(uid);
      if (stored > 0) {
        lastValidPortfolioUsdRef.current = stored;
        return stored;
      }
    }

    return 0;
  };

  const unreadCount = notifications.filter((n) => n.isRead !== true && n.read !== true).length;

  return (
    <AuthContext.Provider
      value={{
        user,
        depositAddresses,
        networkFees,
        prices,
        notifications,
        unreadCount,
        loading,
        pricesLoading,
        isPricesLive,
        marketDataUnavailable,
        lastPriceUpdate,
        priceProvider,
        activePage,
        setActivePage,
        goBack,
        isSupportChoiceOpen,
        openSupportChoice,
        closeSupportChoice,
        isLiveChatOpen,
        setIsLiveChatOpen,
        openLiveChat,
        selectedCurrency,
        setSelectedCurrency,
        fiatRates,
        hideBalances,
        setHideBalances,
        formatFiat,
        login,
        verify2FA,
        forgotPassword,
        resetPassword,
        register,
        logout,
        refreshUser,
        refreshDepositAddresses,
        refreshNetworkFees,
        refreshPrices,
        refreshNotifications,
        markNotificationsAsRead,
        calculateTotalUsdBalance,
        getValidAssetPrice,
        lastValidTotalUsd: lastValidPortfolioUsdRef.current,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};
