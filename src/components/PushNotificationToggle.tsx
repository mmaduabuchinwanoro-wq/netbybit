import React, { useEffect, useState } from 'react';
import { Bell, BellOff, Send, CheckCircle2, AlertCircle } from 'lucide-react';
import {
  PushStatusInfo,
  getPushStatus,
  enableWebPush,
  disableWebPush,
  sendTestPushNotification,
} from '../lib/webPushClient';

interface PushNotificationToggleProps {
  compact?: boolean;
  label?: string;
}

export const PushNotificationToggle: React.FC<PushNotificationToggleProps> = ({
  compact = false,
  label = 'Support Push Alerts',
}) => {
  const [status, setStatus] = useState<PushStatusInfo | null>(null);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  const loadStatus = async () => {
    try {
      const info = await getPushStatus();
      setStatus(info);
    } catch {}
  };

  useEffect(() => {
    loadStatus();
  }, []);

  const handleToggle = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const result = status?.subscribed ? await disableWebPush() : await enableWebPush();
      setFeedback({ type: result.success ? 'success' : 'error', text: result.message });
      if (result.status) {
        setStatus(result.status);
      } else {
        await loadStatus();
      }
    } finally {
      setBusy(false);
    }
  };

  const handleTest = async () => {
    setBusy(true);
    setFeedback(null);
    try {
      const result = await sendTestPushNotification();
      setFeedback({ type: result.success ? 'success' : 'error', text: result.message });
    } finally {
      setBusy(false);
    }
  };

  const isSubscribed = Boolean(status?.subscribed);
  const isUnconfigured = Boolean(status && !status.configured);
  const needsIOSInstall = Boolean(status && status.isIOS && !status.isStandalone && !status.supported);

  if (isUnconfigured) {
    return (
      <div className="p-2.5 rounded-xl bg-neutral-900/70 border border-neutral-800/80 flex items-center space-x-2 text-[10px] text-neutral-400">
        <BellOff className="w-3.5 h-3.5 text-neutral-500 shrink-0" />
        <span>Phone push alerts are off for now — in-app and email alerts remain active.</span>
      </div>
    );
  }

  return (
    <div
      className={`${
        compact ? 'p-2.5 rounded-xl' : 'p-3 rounded-xl'
      } bg-neutral-900/90 border border-neutral-800 space-y-2`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center space-x-2 min-w-0">
          {isSubscribed ? (
            <Bell className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
          ) : (
            <BellOff className="w-3.5 h-3.5 text-neutral-400 shrink-0" />
          )}
          <div className="min-w-0">
            <span className="text-[11px] font-bold text-neutral-100 block truncate">{label}</span>
            {!compact && (
              <span className="text-[10px] text-neutral-400 block">
                {isSubscribed
                  ? `Active on ${status?.deviceCount || 1} device(s)`
                  : needsIOSInstall
                  ? 'iPhone: Share → Add to Home Screen first'
                  : 'Get lock-screen alerts for support chats'}
              </span>
            )}
          </div>
        </div>

        <div className="flex items-center space-x-1.5 shrink-0">
          {isSubscribed && (
            <button
              type="button"
              disabled={busy}
              onClick={handleTest}
              className="px-2 py-1 rounded-lg bg-neutral-800 hover:bg-neutral-700 border border-neutral-700 text-amber-300 text-[10px] font-semibold flex items-center space-x-1 disabled:opacity-50"
              title="Send a test notification to this device"
            >
              <Send className="w-2.5 h-2.5" />
              <span>Test</span>
            </button>
          )}
          <button
            type="button"
            disabled={busy}
            onClick={handleToggle}
            className={`px-2.5 py-1 rounded-lg text-[10px] font-bold transition-colors disabled:opacity-50 ${
              isSubscribed
                ? 'bg-emerald-500/15 hover:bg-red-500/20 text-emerald-300 hover:text-red-300 border border-emerald-500/30 hover:border-red-500/30'
                : 'bg-amber-500 hover:bg-amber-400 text-neutral-950'
            }`}
          >
            {busy ? '...' : isSubscribed ? 'On' : 'Enable'}
          </button>
        </div>
      </div>

      {feedback && (
        <div
          className={`flex items-start space-x-1.5 text-[10px] px-2 py-1.5 rounded-lg border ${
            feedback.type === 'success'
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : 'bg-red-500/10 border-red-500/30 text-red-300'
          }`}
        >
          {feedback.type === 'success' ? (
            <CheckCircle2 className="w-3 h-3 shrink-0 mt-0.5" />
          ) : (
            <AlertCircle className="w-3 h-3 shrink-0 mt-0.5" />
          )}
          <span className="leading-snug">{feedback.text}</span>
        </div>
      )}
    </div>
  );
};
