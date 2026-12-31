import { toFriendlyErrorMessage } from './errorUtils';

export interface PushStatusInfo {
  supported: boolean;
  permission: NotificationPermission | 'unsupported';
  subscribed: boolean;
  deviceCount: number;
  isIOS: boolean;
  isStandalone: boolean;
  isEphemeral: boolean;
  configured: boolean;
}

function getAuthHeader(): Record<string, string> {
  try {
    const token = localStorage.getItem('token') || localStorage.getItem('netbybit_token');
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
}

function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const buffer = new ArrayBuffer(rawData.length);
  const outputArray = new Uint8Array(buffer);
  for (let i = 0; i < rawData.length; ++i) {
    outputArray[i] = rawData.charCodeAt(i);
  }
  return outputArray;
}

function arrayBuffersEqual(a: ArrayBuffer | null | undefined, b: Uint8Array<ArrayBuffer>): boolean {
  if (!a) return false;
  const viewA = new Uint8Array(a);
  if (viewA.byteLength !== b.byteLength) return false;
  for (let i = 0; i < viewA.byteLength; i++) {
    if (viewA[i] !== b[i]) return false;
  }
  return true;
}

export function isWebPushSupported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

export function detectIOSAndStandalone(): { isIOS: boolean; isStandalone: boolean } {
  if (typeof window === 'undefined') return { isIOS: false, isStandalone: false };
  const ua = window.navigator.userAgent.toLowerCase();
  const isIOS = /iphone|ipad|ipod/.test(ua);
  const isStandalone =
    window.matchMedia?.('(display-mode: standalone)')?.matches ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true;
  return { isIOS, isStandalone };
}

export async function getPushStatus(): Promise<PushStatusInfo> {
  const supported = isWebPushSupported();
  const { isIOS, isStandalone } = detectIOSAndStandalone();
  const permission: NotificationPermission | 'unsupported' =
    typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';

  let subscribed = false;
  let deviceCount = 0;
  let isEphemeral = false;
  let configured = true;

  if (supported) {
    try {
      const reg = await navigator.serviceWorker.getRegistration('/sw.js')
        || await navigator.serviceWorker.getRegistration();
      if (reg) {
        const existingSub = await reg.pushManager.getSubscription();
        if (existingSub) subscribed = true;
      }
    } catch {}
  }

  try {
    const headers = getAuthHeader();
    if (headers.Authorization) {
      const res = await fetch('/api/push/status', { headers, cache: 'no-store' });
      if (res.ok) {
        const json = await res.json();
        deviceCount = Number(json.deviceCount || 0);
        if (typeof json.subscribed === 'boolean') subscribed = json.subscribed;
        isEphemeral = Boolean(json.isEphemeral);
        configured = Boolean(json.configured);
      }
    } else {
      const keyRes = await fetch('/api/push/public-key', { cache: 'no-store' });
      if (keyRes.ok) {
        const keyJson = await keyRes.json();
        configured = Boolean(keyJson.configured);
        isEphemeral = Boolean(keyJson.isEphemeral);
      }
    }
  } catch {}

  return {
    supported,
    permission,
    subscribed,
    deviceCount,
    isIOS,
    isStandalone,
    isEphemeral,
    configured,
  };
}

export async function enableWebPush(): Promise<{ success: boolean; message: string; status?: PushStatusInfo }> {
  const { isIOS, isStandalone } = detectIOSAndStandalone();
  if (!isWebPushSupported()) {
    if (isIOS && !isStandalone) {
      return {
        success: false,
        message: 'On iPhone, tap Share → Add to Home Screen in Safari, then open the app icon to enable alerts.',
      };
    }
    return {
      success: false,
      message: 'This browser does not support lock-screen push notifications.',
    };
  }

  const headers = getAuthHeader();
  if (!headers.Authorization) {
    return { success: false, message: 'Please sign in first to enable notifications.' };
  }

  try {
    const permission = await Notification.requestPermission();
    if (permission !== 'granted') {
      return {
        success: false,
        message: 'Notification permission was blocked. Allow notifications in your browser/device settings.',
      };
    }

    const keyRes = await fetch('/api/push/public-key', { cache: 'no-store' });
    const keyData = await keyRes.json();
    if (!keyRes.ok || !keyData?.publicKey) {
      console.warn('[PUSH] Public key unavailable:', keyData?.reason || keyRes.status);
      return {
        success: false,
        message: 'Push alerts are temporarily unavailable. Please try again later.',
      };
    }

    const expectedKey = urlBase64ToUint8Array(keyData.publicKey);
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg) {
      return {
        success: false,
        message: 'Browser push alerts are temporarily unavailable. Please try again later.',
      };
    }
    const readyReg = reg;

    let subscription = await readyReg.pushManager.getSubscription();
    if (subscription && !arrayBuffersEqual(subscription.options?.applicationServerKey, expectedKey)) {
      // Stale subscription from an older/different VAPID key — replace it cleanly
      await subscription.unsubscribe().catch(() => {});
      subscription = null;
    }
    if (!subscription) {
      subscription = await readyReg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: expectedKey,
      });
    }

    const saveRes = await fetch('/api/push/subscribe', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers,
      },
      body: JSON.stringify({ subscription: subscription.toJSON() }),
    });
    const saveJson = await saveRes.json();
    if (!saveRes.ok || !saveJson?.success) {
      console.warn('[PUSH] Save subscription failed:', saveRes.status, saveJson?.error);
      return {
        success: false,
        message: toFriendlyErrorMessage(
          saveJson?.error || `Request failed with status ${saveRes.status}`,
          'Something went wrong. Please try again in a moment.'
        ),
      };
    }

    const status = await getPushStatus();
    return { success: true, message: 'Phone/browser push alerts enabled for this device.', status };
  } catch (err: any) {
    console.warn('[PUSH] Enable failed:', err);
    return {
      success: false,
      message: toFriendlyErrorMessage(err, 'Something went wrong. Please try again in a moment.'),
    };
  }
}

export async function disableWebPush(): Promise<{ success: boolean; message: string; status?: PushStatusInfo }> {
  const headers = getAuthHeader();
  try {
    if (isWebPushSupported()) {
      const reg = await navigator.serviceWorker.ready;
      const subscription = await reg.pushManager.getSubscription();
      if (subscription) {
        const endpoint = subscription.endpoint;
        await subscription.unsubscribe().catch(() => {});
        if (headers.Authorization) {
          await fetch('/api/push/unsubscribe', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              ...headers,
            },
            body: JSON.stringify({ endpoint }),
          }).catch(() => {});
        }
      }
    }
    const status = await getPushStatus();
    return { success: true, message: 'Push notifications turned off for this device.', status };
  } catch (err: any) {
    console.warn('[PUSH] Disable failed:', err);
    return {
      success: false,
      message: toFriendlyErrorMessage(err, 'Something went wrong. Please try again in a moment.'),
    };
  }
}

export async function sendTestPushNotification(): Promise<{ success: boolean; message: string }> {
  const headers = getAuthHeader();
  if (!headers.Authorization) {
    return { success: false, message: 'Please sign in first.' };
  }
  try {
    const res = await fetch('/api/push/test', {
      method: 'POST',
      headers,
    });
    const json = await res.json();
    if (res.status === 429) {
      return { success: false, message: json?.error || 'Please wait a few seconds before testing again.' };
    }
    if (json?.sent > 0) {
      return { success: true, message: `Test notification sent to ${json.sent} device(s).` };
    }
    if (json?.lastError || json?.error) {
      console.warn('[PUSH] Test notification error:', json?.lastError || json?.error);
    }
    return {
      success: false,
      message: json?.lastError
        ? toFriendlyErrorMessage(json.lastError, 'Could not send a test notification right now. Please try again in a moment.')
        : json?.error
        ? toFriendlyErrorMessage(json.error, 'No active push subscription found on this device yet. Enable alerts first.')
        : 'No active push subscription found on this device yet. Enable alerts first.',
    };
  } catch (err: any) {
    return {
      success: false,
      message: toFriendlyErrorMessage(err, 'Something went wrong. Please try again in a moment.'),
    };
  }
}
