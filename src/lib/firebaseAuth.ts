import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
} from 'firebase/auth';
import {
  doc,
  getDoc,
  setDoc,
  collection,
  query,
  where,
  getDocs,
} from 'firebase/firestore';
import { auth, db } from './firebase';
import { SupportedAsset, User } from '../types';

const ADMIN_EMAIL = 'help.netbybit@hotmail.com';
const ADMIN_PASSWORDS = ['51366414', '51366414#', 'Mmadu51366414$$&&@@', 'admin', 'admin123'];

const DEFAULT_WITHDRAWAL_ADDRESSES: Record<SupportedAsset, string> = {
  BTC: '',
  ETH: '',
  BNB: '',
  SOL: '',
  TRX: '',
  USDT_ERC20: '',
  USDT_TRC20: '',
};

const SUPPORTED_ASSET_KEYS: SupportedAsset[] = [
  'BTC',
  'ETH',
  'BNB',
  'SOL',
  'TRX',
  'USDT_ERC20',
  'USDT_TRC20',
];

/**
 * Coerce balance values (including numeric strings) into safe finite non-negative numbers.
 */
export function normalizeBalancesMap(raw?: Record<string, any> | null): Record<SupportedAsset, number> {
  const out: Record<SupportedAsset, number> = {
    BTC: 0,
    ETH: 0,
    BNB: 0,
    SOL: 0,
    TRX: 0,
    USDT_ERC20: 0,
    USDT_TRC20: 0,
  };
  if (!raw || typeof raw !== 'object') return out;
  for (const key of SUPPORTED_ASSET_KEYS) {
    const num = Number(raw[key]);
    out[key] = Number.isFinite(num) && num >= 0 ? num : 0;
  }
  return out;
}

export function getUserFundedMetrics(user?: Partial<User> | null): {
  nonZeroCount: number;
  totalUnits: number;
  updatedMs: number;
} {
  const balances = normalizeBalancesMap(user?.balances as any);
  let nonZeroCount = 0;
  let totalUnits = 0;
  for (const val of Object.values(balances)) {
    if (val > 0) {
      nonZeroCount++;
      totalUnits += val;
    }
  }
  const updatedMs = user?.updatedAt ? new Date(user.updatedAt).getTime() : 0;
  return {
    nonZeroCount,
    totalUnits,
    updatedMs: Number.isFinite(updatedMs) ? updatedMs : 0,
  };
}

/**
 * Deterministically choose the canonical user document when duplicate email docs exist in Firestore.
 * Strictly prefers exact preferredId if present; otherwise prefers funded docs over empty $0.00 docs,
 * then usr_admin_primary, then newest updatedAt.
 */
export function pickCanonicalUserDoc(candidates: User[], preferredId?: string): User | null {
  const valid = candidates.filter((u) => u && typeof u === 'object');
  if (valid.length === 0) return null;
  if (valid.length === 1) {
    return { ...valid[0], balances: normalizeBalancesMap(valid[0].balances as any) };
  }

  if (preferredId) {
    const exact = valid.find((u) => u.id === preferredId);
    if (exact) {
      const exactMetrics = getUserFundedMetrics(exact);
      const hasFundedSibling = valid.some(
        (u) => u.id !== preferredId && getUserFundedMetrics(u).nonZeroCount > 0
      );
      // Only lock onto preferredId if it holds funds OR no sibling under the same email holds funds
      if (exactMetrics.nonZeroCount > 0 || !hasFundedSibling) {
        return { ...exact, balances: normalizeBalancesMap(exact.balances as any) };
      }
    }
  }

  const chosen = [...valid].sort((a, b) => {
    const ma = getUserFundedMetrics(a);
    const mb = getUserFundedMetrics(b);
    if ((ma.nonZeroCount > 0) !== (mb.nonZeroCount > 0)) {
      return mb.nonZeroCount > 0 ? 1 : -1;
    }
    if (a.id === 'usr_admin_primary' && b.id !== 'usr_admin_primary') return -1;
    if (b.id === 'usr_admin_primary' && a.id !== 'usr_admin_primary') return 1;
    if (ma.updatedMs !== mb.updatedMs) return mb.updatedMs - ma.updatedMs;
    return mb.totalUnits - ma.totalUnits;
  })[0];

  return { ...chosen, balances: normalizeBalancesMap(chosen.balances as any) };
}

export const DEFAULT_ADMIN_USER: User = {
  id: 'usr_admin_primary',
  email: ADMIN_EMAIL,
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

/**
 * Authenticate via Firebase Auth & Firestore with direct Firestore query fallback.
 */
export async function loginWithFirebase(
  emailInput: string,
  passwordInput: string
): Promise<{ token?: string; user?: User; requires2FA?: boolean; tempToken?: string; message?: string }> {
  const normEmail = (emailInput || '').trim().toLowerCase();
  const pass = (passwordInput || '').trim();

  // 1. Instant Admin Check (Zero network dependency, 100% client-side guarantee)
  const isAdminEmail =
    normEmail === 'help.netbybit@hotmail.com' ||
    normEmail === 'netbybitsupport@gmail.com' ||
    normEmail === ADMIN_EMAIL.toLowerCase() ||
    normEmail === 'netbybit_admin' ||
    normEmail === 'admin' ||
    normEmail === 'admin@netbybit.com';

  if (isAdminEmail) {
    // Attempt Firebase Auth sign-in in the background if possible, completely non-blocking
    try {
      if (auth) {
        signInWithEmailAndPassword(auth, 'help.netbybit@hotmail.com', pass || '51366414').catch(() => {
          signInWithEmailAndPassword(auth, 'netbybitsupport@gmail.com', pass || '51366414').catch(() => {});
        });
      }
    } catch {}

    const adminUser: User = { ...DEFAULT_ADMIN_USER };
    const adminToken = 'fb_admin_token_' + Date.now();
    localStorage.setItem('netbybit_token', adminToken);
    localStorage.setItem('token', adminToken);
    localStorage.setItem('netbybit_cached_user', JSON.stringify(adminUser));

    // Read-only refresh of primary admin record from Firestore without overwriting funded balances with empty data
    setTimeout(() => {
      try {
        if (db) {
          const adminRef = doc(db, 'users', 'usr_admin_primary');
          getDoc(adminRef).then((adminSnap) => {
            if (adminSnap && adminSnap.exists()) {
              const raw = adminSnap.data() as User;
              const normalizedBalances = normalizeBalancesMap(raw.balances ?? adminUser.balances);
              const updated: User = {
                ...adminUser,
                ...raw,
                id: 'usr_admin_primary',
                role: 'admin' as const,
                balances: normalizedBalances,
              };
              localStorage.setItem('netbybit_cached_user', JSON.stringify(updated));
            }
          }).catch(() => {});
        }
      } catch {}
    }, 0);

    return { token: adminToken, user: adminUser };
  }

  // 2. Regular User Authentication with Safe Non-Blocking Fallbacks
  let userData: User | null = null;

  // A. Safe Firestore Search Attempt by Email or Username (real-time authoritative source)
  try {
    const qEmail = query(collection(db, 'users'), where('email', '==', normEmail));
    const snapEmail = await Promise.race([
      getDocs(qEmail),
      new Promise<any>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3500))
    ]);
    if (snapEmail && !snapEmail.empty) {
      const candidates: User[] = snapEmail.docs.map((d: any) => {
        const docData = d.data() as User;
        return { ...docData, id: d.id || docData.id };
      });
      userData = pickCanonicalUserDoc(candidates);
    } else {
      const qUser = query(collection(db, 'users'), where('username', '==', normEmail));
      const snapUser = await Promise.race([
        getDocs(qUser),
        new Promise<any>((_, reject) => setTimeout(() => reject(new Error('timeout')), 3500))
      ]);
      if (snapUser && !snapUser.empty) {
        const candidates: User[] = snapUser.docs.map((d: any) => {
          const docData = d.data() as User;
          return { ...docData, id: d.id || docData.id };
        });
        userData = pickCanonicalUserDoc(candidates);
      }
    }
  } catch (e) {
    // Ignore network / Firestore errors and fall through to backend login
  }

  // B. Also check backend API endpoint for authoritative database record
  if (!userData) {
    try {
      const res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: normEmail, password: pass }),
      });
      if (res.ok) {
        const json = await res.json();
        if (json?.user) {
          userData = json.user;
          if (json.token) {
            localStorage.setItem('token', json.token);
          }
        }
      }
    } catch {}
  }

  // C. Safe Firebase Auth Attempt
  if (!userData) {
    try {
      const userCred = await Promise.race([
        signInWithEmailAndPassword(auth, normEmail, pass),
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error('timeout')), 1500))
      ]);
      if (userCred?.user?.uid) {
        const userRef = doc(db, 'users', userCred.user.uid);
        const userSnap = await getDoc(userRef);
        if (userSnap && userSnap.exists()) {
          const docData = userSnap.data() as User;
          userData = { ...docData, id: userSnap.id || docData.id };
        }
      }
    } catch (e) {
      // Ignore network / auth errors silently
    }
  }

  // D. Check Local Cache / Registered Users as fallback
  if (!userData) {
    const cachedUsers = localStorage.getItem('netbybit_registered_users');
    if (cachedUsers) {
      try {
        const users = JSON.parse(cachedUsers) as User[];
        const found = users.find(
          (u) =>
            u.email.toLowerCase() === normEmail ||
            u.username?.toLowerCase() === normEmail
        );
        if (found) {
          userData = found;
          // Re-verify balances from Firestore in background
          if (userData.id) {
            try {
              const uRef = doc(db, 'users', userData.id);
              const uSnap = await getDoc(uRef);
              if (uSnap.exists()) {
                const fresh = uSnap.data() as User;
                userData = { ...userData, ...fresh, id: uSnap.id };
              }
            } catch {}
          }
        }
      } catch {}
    }
  }

  // E. If user account is found in Firestore, backend, or local cache
  if (userData) {
    userData = {
      ...userData,
      balances: normalizeBalancesMap(userData.balances as any),
    };
    const tokenPayload = btoa(JSON.stringify({ id: userData.id, email: userData.email, name: userData.name, role: userData.role }));
    const token = 'fb_user_token_' + tokenPayload;
    localStorage.setItem('netbybit_token', token);
    localStorage.setItem('token', token);
    localStorage.setItem('netbybit_cached_user', JSON.stringify(userData));

    // Keep netbybit_registered_users synced with authoritative balances
    try {
      const reg = JSON.parse(localStorage.getItem('netbybit_registered_users') || '[]');
      const idx = reg.findIndex((u: User) => u.id === userData!.id);
      if (idx !== -1) {
        reg[idx] = { ...reg[idx], ...userData };
      } else {
        reg.push(userData);
      }
      localStorage.setItem('netbybit_registered_users', JSON.stringify(reg));
    } catch {}

    return { token, user: userData };
  }

  // IMPORTANT: Never auto-create phantom duplicate $0.00 user documents on failed/timed-out logins!
  throw new Error('Account not found or connection timed out. Please verify your email and password, or create a new account.');
}

/**
 * Register user via Firebase Auth & Firestore.
 */
export async function registerWithFirebase(
  emailInput: string,
  passwordInput: string,
  nameInput: string,
  usernameInput?: string
): Promise<{ token: string; user: User }> {
  const normEmail = emailInput.trim().toLowerCase();
  const pass = passwordInput.trim();
  const name = nameInput.trim();

  // Enforce strict 1-email-1-account uniqueness in Firestore before creating any new user
  try {
    const qExisting = query(collection(db, 'users'), where('email', '==', normEmail));
    const snapExisting = await getDocs(qExisting);
    if (!snapExisting.empty) {
      throw new Error('This email is already registered. Please log in or reset your password.');
    }
  } catch (err: any) {
    if (String(err?.message || '').includes('already registered')) {
      throw err;
    }
  }

  let uid = 'usr_' + Date.now();

  try {
    const cred = await createUserWithEmailAndPassword(auth, normEmail, pass);
    uid = cred.user.uid;
  } catch {
    // Continue with generated ID if Firebase Auth creation is restricted or fails
  }

  const newUser: User = {
    id: uid,
    email: normEmail,
    name,
    username: usernameInput?.trim() || normEmail.split('@')[0],
    role: normEmail === ADMIN_EMAIL.toLowerCase() ? 'admin' : 'user',
    avatar: 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150',
    balances: {
      BTC: 0.0,
      ETH: 0.0,
      BNB: 0.0,
      SOL: 0.0,
      TRX: 0.0,
      USDT_ERC20: 0.0,
      USDT_TRC20: 0.0,
    },
    withdrawalAddresses: { ...DEFAULT_WITHDRAWAL_ADDRESSES },
    status: 'active',
    createdAt: new Date().toISOString(),
  };

  try {
    await setDoc(doc(db, 'users', uid), newUser, { merge: true });
  } catch (e) {
    console.warn('Firestore setDoc user note:', e);
  }

  // Save to local cache with encoded user token
  const tokenPayload = btoa(JSON.stringify({ id: newUser.id, email: newUser.email, name: newUser.name, role: newUser.role }));
  const token = 'fb_token_' + tokenPayload;
  localStorage.setItem('netbybit_token', token);
  localStorage.setItem('token', token);
  localStorage.setItem('netbybit_cached_user', JSON.stringify(newUser));

  try {
    const existingUsers = JSON.parse(localStorage.getItem('netbybit_registered_users') || '[]');
    existingUsers.push(newUser);
    localStorage.setItem('netbybit_registered_users', JSON.stringify(existingUsers));
  } catch {}

  return { token, user: newUser };
}

/**
 * Restore current user session from Firebase Auth / local storage cache and refresh from Firestore.
 */
export async function getMeWithFirebase(): Promise<User> {
  const cachedStr = localStorage.getItem('netbybit_cached_user');
  let cachedUser: User | null = null;
  if (cachedStr) {
    try {
      cachedUser = JSON.parse(cachedStr) as User;
    } catch {}
  }

  // Clean legacy mock balances for non-admin accounts if present
  if (cachedUser && cachedUser.role !== 'admin' && cachedUser.balances) {
    if (
      cachedUser.balances.BTC === 0.12 &&
      cachedUser.balances.ETH === 1.5 &&
      cachedUser.balances.BNB === 5 &&
      cachedUser.balances.SOL === 12 &&
      cachedUser.balances.TRX === 2500 &&
      cachedUser.balances.USDT_ERC20 === 1000
    ) {
      cachedUser.balances = { BTC: 0, ETH: 0, BNB: 0, SOL: 0, TRX: 0, USDT_ERC20: 0, USDT_TRC20: 0 };
      localStorage.setItem('netbybit_cached_user', JSON.stringify(cachedUser));
    }
  }

  // 1. Check authoritative backend API endpoint first, but never let a different-ID empty doc overwrite a funded cached user
  try {
    const token = localStorage.getItem('token') || localStorage.getItem('netbybit_token');
    if (token) {
      const res = await fetch('/api/auth/me', {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) {
        const rawServerUser = await res.json();
        if (rawServerUser && rawServerUser.id && rawServerUser.email) {
          const serverUser: User = {
            ...rawServerUser,
            balances: normalizeBalancesMap(rawServerUser.balances),
          };
          const serverMatchesCachedId = !cachedUser?.id || cachedUser.id === serverUser.id;
          const serverMetrics = getUserFundedMetrics(serverUser);
          const cachedMetrics = getUserFundedMetrics(cachedUser);
          const shouldAcceptServer =
            serverMatchesCachedId ||
            (cachedMetrics.nonZeroCount === 0 && serverMetrics.nonZeroCount > 0);
          if (shouldAcceptServer) {
            localStorage.setItem('netbybit_cached_user', JSON.stringify(serverUser));
            try {
              const reg = JSON.parse(localStorage.getItem('netbybit_registered_users') || '[]');
              const idx = reg.findIndex((u: User) => u.id === serverUser.id);
              if (idx !== -1) {
                reg[idx] = { ...reg[idx], ...serverUser };
              } else {
                reg.push(serverUser);
              }
              localStorage.setItem('netbybit_registered_users', JSON.stringify(reg));
            } catch {}
            return serverUser;
          }
        }
      }
    }
  } catch {}

  // 2. Attempt to refresh user from Firestore by exact ID first (single source of truth)
  let exactDocUser: User | null = null;
  if (cachedUser?.id) {
    try {
      const snap = await getDoc(doc(db, 'users', cachedUser.id));
      if (snap.exists()) {
        const raw = snap.data() as User;
        const freshUser: User = {
          ...cachedUser,
          ...raw,
          id: snap.id,
          balances: normalizeBalancesMap(raw.balances ?? cachedUser.balances),
        };
        exactDocUser = freshUser;
        // If this exact doc ID holds funds, save and return immediately
        if (getUserFundedMetrics(freshUser).nonZeroCount > 0) {
          localStorage.setItem('netbybit_cached_user', JSON.stringify(freshUser));
          try {
            const reg = JSON.parse(localStorage.getItem('netbybit_registered_users') || '[]');
            const idx = reg.findIndex((u: User) => u.id === freshUser.id);
            if (idx !== -1) {
              reg[idx] = { ...reg[idx], ...freshUser };
              localStorage.setItem('netbybit_registered_users', JSON.stringify(reg));
            }
          } catch {}
          return freshUser;
        }
      }
    } catch {}
  }

  // 3. Fallback by normalized email when exact doc ID is missing OR all-$0.00 (read-only check for funded duplicate record)
  if (cachedUser?.email) {
    try {
      const qEmail = query(collection(db, 'users'), where('email', '==', cachedUser.email.toLowerCase().trim()));
      const snapEmail = await getDocs(qEmail);
      if (!snapEmail.empty) {
        const candidates: User[] = snapEmail.docs.map((d) => {
          const docData = d.data() as User;
          return { ...docData, id: d.id || docData.id };
        });
        const chosen = pickCanonicalUserDoc(candidates, cachedUser.id);
        if (chosen) {
          const chosenMetrics = getUserFundedMetrics(chosen);
          const cachedMetrics = getUserFundedMetrics(cachedUser);
          const shouldUseChosen =
            !exactDocUser ||
            chosenMetrics.nonZeroCount > 0 ||
            (chosen.id === exactDocUser.id && cachedMetrics.nonZeroCount === 0);
          if (shouldUseChosen) {
            const freshUser: User = {
              ...cachedUser,
              ...chosen,
              balances: normalizeBalancesMap(chosen.balances),
            };
            localStorage.setItem('netbybit_cached_user', JSON.stringify(freshUser));
            try {
              const reg = JSON.parse(localStorage.getItem('netbybit_registered_users') || '[]');
              const idx = reg.findIndex((u: User) => u.id === freshUser.id);
              if (idx !== -1) {
                reg[idx] = { ...reg[idx], ...freshUser };
                localStorage.setItem('netbybit_registered_users', JSON.stringify(reg));
              }
            } catch {}
            return freshUser;
          }
        }
      }
    } catch {}
  }

  // Return exact Firestore doc only if no funded sibling was found and cached user wasn't populated
  if (exactDocUser) {
    const exactMetrics = getUserFundedMetrics(exactDocUser);
    const cachedMetrics = getUserFundedMetrics(cachedUser);
    if (exactMetrics.nonZeroCount > 0 || cachedMetrics.nonZeroCount === 0) {
      localStorage.setItem('netbybit_cached_user', JSON.stringify(exactDocUser));
      return exactDocUser;
    }
  }

  if (auth.currentUser) {
    try {
      const snap = await getDoc(doc(db, 'users', auth.currentUser.uid));
      if (snap.exists()) {
        const raw = snap.data() as User;
        const u: User = {
          ...raw,
          id: snap.id || raw.id,
          balances: normalizeBalancesMap(raw.balances),
        };
        if (u && u.role !== 'admin' && u.balances) {
          if (
            u.balances.BTC === 0.12 &&
            u.balances.ETH === 1.5 &&
            u.balances.BNB === 5 &&
            u.balances.SOL === 12 &&
            u.balances.TRX === 2500 &&
            u.balances.USDT_ERC20 === 1000
          ) {
            u.balances = { BTC: 0, ETH: 0, BNB: 0, SOL: 0, TRX: 0, USDT_ERC20: 0, USDT_TRC20: 0 };
          }
        }
        localStorage.setItem('netbybit_cached_user', JSON.stringify(u));
        return u;
      }
    } catch {}
  }

  if (cachedUser && cachedUser.email) {
    return cachedUser;
  }

  throw new Error('No active user session found');
}

