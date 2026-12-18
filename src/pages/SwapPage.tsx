import React, { useState } from 'react';
import { useAuth } from '../context/AuthContext';
import { ASSET_METADATA, SupportedAsset, normalizeNetworkFees } from '../types';
import { CryptoIcon } from '../components/CryptoIcon';
import { PageHeader } from '../components/PageHeader';
import { api } from '../lib/api';
import { Repeat, ArrowDown, CheckCircle2, AlertCircle, Clock, ShieldCheck, Lock } from 'lucide-react';
import { doc, setDoc } from 'firebase/firestore';
import { db } from '../lib/firebase';
import { toFriendlyErrorMessage } from '../lib/errorUtils';

export const SwapPage: React.FC = () => {
  const { user, prices, networkFees, refreshNetworkFees, getValidAssetPrice, refreshUser } = useAuth();
  const [fromAsset, setFromAsset] = useState<SupportedAsset>('BTC');
  const [toAsset, setToAsset] = useState<SupportedAsset>('USDT_ERC20');
  const [fromAmount, setFromAmount] = useState('');
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  if (!user) return null;

  const fromPrice = getValidAssetPrice(fromAsset);
  const toPrice = getValidAssetPrice(toAsset) || 1;

  const parsedFrom = parseFloat(fromAmount) || 0;
  const estimatedToAmount = toPrice > 0 ? (parsedFrom * fromPrice) / toPrice : 0;
  const availableFromBal = user.balances[fromAsset] || 0;

  const ethBalance = user.balances['ETH'] || 0;
  const trxBalance = user.balances['TRX'] || 0;

  const handleSwapAssets = () => {
    const temp = fromAsset;
    setFromAsset(toAsset);
    setToAsset(temp);
  };

  const handleExecuteSwap = async (e: React.FormEvent) => {
    e.preventDefault();
    if (parsedFrom <= 0) {
      setMessage({ type: 'error', text: 'Please enter a valid swap amount' });
      return;
    }
    if (parsedFrom > availableFromBal) {
      setMessage({ type: 'error', text: `Insufficient ${fromAsset} balance` });
      return;
    }

    // Network Fee Validation (reads current admin-configured swap fees)
    let latestFees = normalizeNetworkFees(networkFees);
    try {
      latestFees = normalizeNetworkFees(await api.getNetworkFees());
      refreshNetworkFees().catch(() => {});
    } catch {}

    if (fromAsset === 'USDT_ERC20' && ethBalance < latestFees.usdtErc20SwapFee) {
      const ethErrorMsg = "Network Fee Required: Insufficient Ethereum (ETH) balance. Kindly deposit Ethereum to complete this swap.";
      setMessage({
        type: 'error',
        text: ethErrorMsg,
      });
      return;
    }

    if (fromAsset === 'USDT_TRC20' && trxBalance < latestFees.usdtTrc20SwapFee) {
      const tronErrorMsg = "Network Fee Required: Insufficient Tron (TRX) balance. Kindly deposit Tron to complete this swap.";
      setMessage({
        type: 'error',
        text: tronErrorMsg,
      });
      return;
    }

    setLoading(true);
    setMessage(null);

    try {
      const res = await api.createTransaction({
        type: 'swap',
        asset: fromAsset,
        amount: parsedFrom,
        usdtEquivalent: estimatedToAmount,
        fromAsset,
        toAsset,
      });

      // Save document to Firestore swaps collection
      const swapTx = res.transaction;
      const swapDocId = swapTx?.id || `swap_${Date.now()}_${Math.random().toString(36).substring(2, 6)}`;
      const swapData = {
        id: swapDocId,
        userId: user.id,
        userEmail: user.email,
        fromAsset,
        toAsset,
        amount: parsedFrom,
        usdtEquivalent: estimatedToAmount,
        assets: `${fromAsset} ➔ ${toAsset}`,
        amounts: `${parsedFrom} ${fromAsset} ➔ ${estimatedToAmount.toFixed(4)} ${toAsset}`,
        status: 'pending',
        timestamp: new Date().toISOString(),
        date: new Date().toISOString(),
        type: 'swap',
      };

      try {
        await setDoc(doc(db, 'swaps', swapDocId), swapData, { merge: true });
      } catch (firestoreErr) {
        console.error('Firestore swap doc save warning:', firestoreErr);
      }

      await refreshUser();
      setMessage({
        type: 'success',
        text: 'Your crypto swap order has been submitted successfully.',
      });
      setFromAmount('');
    } catch (err: any) {
      setMessage({ type: 'error', text: toFriendlyErrorMessage(err, 'Unable to complete swap right now. Please try again.') });
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="max-w-md mx-auto space-y-8 pb-12">
      {/* Page Header with Back Button */}
      <PageHeader
        title="Swap Cryptocurrencies"
        subtitle="Institutional multi-pair digital asset liquidity and conversion terminal"
        icon={Repeat}
      />

      <div className="bg-neutral-900/95 border border-amber-500/30 rounded-3xl p-6 sm:p-8 shadow-2xl space-y-6 backdrop-blur-xl relative overflow-hidden">
        <div className="absolute top-0 right-0 w-64 h-64 bg-amber-500/5 rounded-full blur-3xl pointer-events-none" />

        {message && (
          <div
            className={`p-4 rounded-2xl text-xs flex items-center space-x-3 shadow-lg ${
              message.type === 'success'
                ? 'bg-emerald-500/15 text-emerald-300 border border-emerald-500/40'
                : 'bg-red-500/15 text-red-300 border border-red-500/40'
            }`}
          >
            {message.type === 'success' ? (
              <CheckCircle2 className="w-5 h-5 shrink-0 text-emerald-400" />
            ) : (
              <AlertCircle className="w-5 h-5 shrink-0 text-red-400" />
            )}
            <span className="font-medium">{message.text}</span>
          </div>
        )}

        <form onSubmit={handleExecuteSwap} className="space-y-5">
          {/* FROM ASSET */}
          <div className="p-4 bg-neutral-950/90 border border-neutral-800 rounded-2xl space-y-2 shadow-inner">
            <div className="flex justify-between items-center text-xs">
              <span className="text-neutral-400 font-medium">You Pay</span>
              <span className="text-neutral-500 font-mono text-[11px]">
                Available:{' '}
                <button
                  type="button"
                  onClick={() => setFromAmount(availableFromBal.toString())}
                  className="text-amber-400 hover:underline font-bold"
                >
                  {availableFromBal.toFixed(4)} {fromAsset}
                </button>
              </span>
            </div>

            <div className="flex items-center space-x-3">
              <input
                type="number"
                step="any"
                required
                value={fromAmount}
                onChange={(e) => setFromAmount(e.target.value)}
                placeholder="0.00"
                className="flex-1 bg-transparent text-xl font-bold font-mono text-neutral-100 focus:outline-none"
              />
              <select
                value={fromAsset}
                onChange={(e) => setFromAsset(e.target.value as SupportedAsset)}
                className="bg-neutral-900 border border-neutral-700 rounded-xl px-3 py-2 text-xs font-bold text-neutral-200 focus:outline-none focus:border-amber-500/50"
              >
                {Object.values(ASSET_METADATA).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.symbol} ({a.network})
                  </option>
                ))}
              </select>
            </div>
          </div>

          {/* SWAP TOGGLE BUTTON & LIVE RATE */}
          <div className="flex flex-col items-center justify-center -my-2 relative z-10 gap-1.5">
            <button
              type="button"
              onClick={handleSwapAssets}
              className="p-2.5 rounded-full bg-amber-500 hover:bg-amber-400 text-neutral-950 shadow-lg shadow-amber-500/30 transition-transform hover:scale-110 active:rotate-180 duration-200"
              title="Reverse Swap Direction"
            >
              <Repeat className="w-4 h-4" />
            </button>
            {fromPrice > 0 && toPrice > 0 && (
              <div className="flex flex-col items-center space-y-1">
                <span className="text-[11px] font-mono text-neutral-300 bg-neutral-900/90 px-3 py-1 rounded-full border border-neutral-800 shadow-sm flex items-center space-x-1.5">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse" />
                  <span>
                    1 {ASSET_METADATA[fromAsset]?.symbol || fromAsset} ≈{' '}
                    <strong className="text-amber-300 font-bold">
                      {(fromPrice / toPrice).toLocaleString('en-US', { maximumFractionDigits: 6 })}
                    </strong>{' '}
                    {ASSET_METADATA[toAsset]?.symbol || toAsset}
                  </span>
                </span>
                <span className="text-[10px] font-mono text-neutral-500">
                  Market Valuation: {ASSET_METADATA[fromAsset]?.symbol} = ${fromPrice >= 1 ? fromPrice.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : fromPrice.toFixed(4)} • {ASSET_METADATA[toAsset]?.symbol} = ${toPrice >= 1 ? toPrice.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : toPrice.toFixed(4)}
                </span>
              </div>
            )}
          </div>

          {/* TO ASSET */}
          <div className="p-4 bg-neutral-950/90 border border-neutral-800 rounded-2xl space-y-2 shadow-inner">
            <div className="flex justify-between items-center text-xs">
              <span className="text-neutral-400 font-medium">You Receive (Estimated)</span>
              <span className="text-[10px] font-mono text-neutral-500">Live Rate Valuation</span>
            </div>

            <div className="flex items-center space-x-3">
              <div className="flex-1 text-xl font-bold font-mono text-amber-300">
                {estimatedToAmount > 0 ? estimatedToAmount.toFixed(4) : '0.0000'}
              </div>
              <select
                value={toAsset}
                onChange={(e) => setToAsset(e.target.value as SupportedAsset)}
                className="bg-neutral-900 border border-neutral-700 rounded-xl px-3 py-2 text-xs font-bold text-neutral-200 focus:outline-none focus:border-amber-500/50"
              >
                {Object.values(ASSET_METADATA).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.symbol} ({a.network})
                  </option>
                ))}
              </select>
            </div>
          </div>

          <div className="p-3.5 bg-neutral-950/80 border border-neutral-800 rounded-2xl space-y-1 text-[11px] text-neutral-400">
            <div className="flex items-center space-x-1.5 text-amber-400 font-semibold">
              <Lock className="w-3.5 h-3.5" />
              <span>Custody Conversion Policy</span>
            </div>
            <p className="leading-relaxed">
              Upon placing your swap, the source asset is reserved in your vault and converted at the locked institutional liquidity rate.
            </p>
          </div>

          <button
            type="submit"
            disabled={loading}
            className="w-full py-3.5 rounded-2xl bg-gradient-to-r from-amber-500 via-yellow-400 to-amber-500 text-neutral-950 font-black text-xs shadow-lg shadow-amber-500/20 hover:from-amber-400 hover:to-yellow-300 transition-all flex items-center justify-center space-x-2 disabled:opacity-50 active:scale-[0.99]"
          >
            <span>{loading ? 'Processing Swap...' : `Submit Swap Order`}</span>
            <Repeat className="w-4 h-4" />
          </button>
        </form>
      </div>
    </div>
  );
};
