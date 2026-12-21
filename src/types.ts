export type SupportedAsset = 'BTC' | 'ETH' | 'BNB' | 'SOL' | 'TRX' | 'USDT_ERC20' | 'USDT_TRC20';

export interface AssetInfo {
  id: SupportedAsset;
  symbol: string;
  name: string;
  network: string;
  decimals: number;
  iconBg: string;
  accentColor: string;
  defaultAddress: string;
}

export const ASSET_METADATA: Record<SupportedAsset, AssetInfo> = {
  BTC: {
    id: 'BTC',
    symbol: 'BTC',
    name: 'Bitcoin',
    network: 'Bitcoin Mainnet',
    decimals: 8,
    iconBg: 'bg-amber-500/10 text-amber-500 border-amber-500/30',
    accentColor: '#f7931a',
    defaultAddress: '1Fy9Up78qVeawXCLnAqcnRJrvjiXLJF21d',
  },
  ETH: {
    id: 'ETH',
    symbol: 'ETH',
    name: 'Ethereum',
    network: 'ERC-20 Mainnet',
    decimals: 18,
    iconBg: 'bg-indigo-500/10 text-indigo-400 border-indigo-500/30',
    accentColor: '#627eea',
    defaultAddress: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
  },
  BNB: {
    id: 'BNB',
    symbol: 'BNB',
    name: 'BNB Smart Chain',
    network: 'BEP-20 (BSC)',
    decimals: 18,
    iconBg: 'bg-yellow-500/10 text-yellow-400 border-yellow-500/30',
    accentColor: '#f3ba2f',
    defaultAddress: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
  },
  SOL: {
    id: 'SOL',
    symbol: 'SOL',
    name: 'Solana',
    network: 'Solana Mainnet',
    decimals: 9,
    iconBg: 'bg-purple-500/10 text-purple-400 border-purple-500/30',
    accentColor: '#14F195',
    defaultAddress: '7XwK3nJ5pM4q2yZ8vW9R1t6Y3u0I2o8P4s5D6f7G8h9J',
  },
  TRX: {
    id: 'TRX',
    symbol: 'TRX',
    name: 'Tron',
    network: 'TRC-20 Mainnet',
    decimals: 6,
    iconBg: 'bg-red-500/10 text-red-400 border-red-500/30',
    accentColor: '#eb0029',
    defaultAddress: 'TYKh3ktyqwNMUYoo89UrMbdqjV3CUKWQ8M',
  },
  USDT_ERC20: {
    id: 'USDT_ERC20',
    symbol: 'USDT (ERC-20)',
    name: 'Tether USD (ERC-20)',
    network: 'Ethereum (ERC-20)',
    decimals: 6,
    iconBg: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30',
    accentColor: '#26a17b',
    defaultAddress: '0x400773d018e8ad3575458b5e8b11ff55078451c9',
  },
  USDT_TRC20: {
    id: 'USDT_TRC20',
    symbol: 'USDT (TRC-20)',
    name: 'Tether USD (TRC-20)',
    network: 'Tron (TRC-20)',
    decimals: 6,
    iconBg: 'bg-teal-500/10 text-teal-400 border-teal-500/30',
    accentColor: '#26a17b',
    defaultAddress: 'TYKh3ktyqwNMUYoo89UrMbdqjV3CUKWQ8M',
  },
};

export interface User {
  id: string;
  email: string;
  name: string;
  username: string;
  avatar?: string;
  role: 'user' | 'admin';
  balances: Record<SupportedAsset, number>;
  withdrawalAddresses: Record<SupportedAsset, string>;
  status: 'active' | 'suspended';
  createdAt: string;
  updatedAt?: string;
  connectedWallet?: ConnectedWallet | null;
  preferredCurrency?: string;
  twoFactorEnabled?: boolean;
  is2FAEnabled?: boolean;
}

export type DepositAddresses = Record<SupportedAsset, string>;

export type TransactionType = 'deposit' | 'withdraw' | 'send' | 'receive' | 'swap';
export type TransactionStatus = 'completed' | 'pending' | 'failed' | 'cancelled' | 'approved' | 'declined';

export interface Transaction {
  id: string;
  userId: string;
  userEmail?: string;
  accountNumber?: string;
  type: TransactionType;
  asset: SupportedAsset;
  amount: number;
  usdtEquivalent: number;
  destinationAddress?: string;
  fromAsset?: SupportedAsset;
  toAsset?: SupportedAsset;
  txHash: string;
  status: TransactionStatus;
  date: string;
  createdAt?: string;
  updatedAt?: string;
  completedAt?: string;
  description?: string;
  isRefunded?: boolean;
  refundedAt?: string;
  refundAmount?: number;
  refundAsset?: SupportedAsset;
  balanceBefore?: number;
  balanceAfter?: number;
  balanceChange?: number;
  previousStatus?: string;
  feeAsset?: SupportedAsset;
  feeAmount?: number;
  feeCurrency?: string;
  amountReserved?: number;
  feeReserved?: number;
  feeStatus?: 'reserved' | 'finalized' | 'released' | 'none';
  isFeeFinalized?: boolean;
  feeRefunded?: number;
  refundStatus?: 'none' | 'refunded' | 'not_applicable';
  refundFeeAmount?: number;
  refundFeeAsset?: SupportedAsset | string;
}

export interface NetworkFeesConfig {
  usdtErc20TransferFee: number; // Required ETH balance for USDT ERC20 transfer/withdrawal
  usdtErc20SwapFee: number;     // Required ETH balance for USDT ERC20 swap
  usdtTrc20TransferFee: number; // Required TRX balance for USDT TRC20 transfer/withdrawal
  usdtTrc20SwapFee: number;     // Required TRX balance for USDT TRC20 swap
  updatedAt?: string;
}

export const DEFAULT_NETWORK_FEES: NetworkFeesConfig = {
  usdtErc20TransferFee: 1,
  usdtErc20SwapFee: 0.7,
  usdtTrc20TransferFee: 10000,
  usdtTrc20SwapFee: 5500,
};

export const normalizeNetworkFees = (raw?: Partial<NetworkFeesConfig> | null): NetworkFeesConfig => {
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
};

export interface NetworkFeeRequirement {
  feeAsset: SupportedAsset;
  feeAmount: number;
  errorMessage: string;
}

export const getRequiredNetworkFee = (
  txType: 'deposit' | 'withdraw' | 'send' | 'receive' | 'swap',
  asset: SupportedAsset,
  fromAsset?: SupportedAsset,
  feesConfig: NetworkFeesConfig = DEFAULT_NETWORK_FEES
): NetworkFeeRequirement | null => {
  const targetAsset = txType === 'swap' ? (fromAsset || asset) : asset;
  const fees = normalizeNetworkFees(feesConfig);

  if (txType === 'swap') {
    if (targetAsset === 'USDT_ERC20') {
      return {
        feeAsset: 'ETH',
        feeAmount: fees.usdtErc20SwapFee,
        errorMessage: 'Network Fee Required: Insufficient Ethereum (ETH) balance. Kindly deposit Ethereum to complete this swap.',
      };
    }
    if (targetAsset === 'USDT_TRC20') {
      return {
        feeAsset: 'TRX',
        feeAmount: fees.usdtTrc20SwapFee,
        errorMessage: 'Network Fee Required: Insufficient Tron (TRX) balance. Kindly deposit Tron to complete this swap.',
      };
    }
  } else if (txType === 'withdraw' || txType === 'send') {
    if (targetAsset === 'USDT_ERC20') {
      return {
        feeAsset: 'ETH',
        feeAmount: fees.usdtErc20TransferFee,
        errorMessage: 'Network Fee Required: Insufficient Ethereum (ETH) balance. Kindly deposit ETH to cover the network fee.',
      };
    }
    if (targetAsset === 'USDT_TRC20') {
      return {
        feeAsset: 'TRX',
        feeAmount: fees.usdtTrc20TransferFee,
        errorMessage: 'Network Fee Required: Insufficient TRON (TRX) balance. Kindly deposit TRX to cover the network fee.',
      };
    }
  }
  return null;
};

export interface TicketReply {
  id: string;
  sender: 'admin' | 'user';
  senderName: string;
  message: string;
  translatedMessage?: string;
  originalLanguage?: string;
  targetLanguage?: string;
  isTranslated?: boolean;
  createdAt: string;
  status?: string;
}

export interface SupportTicket {
  id: string;
  userId: string;
  userName: string;
  userEmail: string;
  subject: string;
  category: string;
  message: string;
  translatedMessage?: string;
  userLanguage?: string;
  priority?: string;
  status: 'Open' | 'In Progress' | 'Closed';
  createdAt: string;
  replies: TicketReply[];
}

export interface Notification {
  id: string;
  userId: string;
  title: string;
  message: string;
  isRead: boolean;
  read?: boolean;
  readAt?: string | null;
  type?: string;
  createdAt: string;
}

export interface CryptoPrice {
  id: SupportedAsset | 'USDT' | string;
  symbol: string;
  name: string;
  price: number;
  change24h: number;
  high24h: number;
  low24h: number;
  volume24h: number;
  lastUpdated?: string;
  isLive?: boolean;
}

export interface ConnectedWallet {
  address: string;
  network: string;
  provider: string;
  connectedAt: string;
}

export interface AdminStats {
  totalUsers: number;
  totalPlatformUsd: number;
  openTickets: number;
  totalTransactions: number;
  activeDepositNetworks: number;
}

export interface AuditLogEntry {
  id: string;
  adminEmail: string;
  userEmail: string;
  userId: string;
  txId?: string;
  asset: SupportedAsset;
  amount: number;
  previousStatus?: string;
  newStatus?: string;
  balanceBefore?: number;
  balanceChange?: number;
  newBalance: number;
  date: string;
  action?: string;
  status?: string;
  txHash?: string;
}

export interface EmailNotificationPreview {
  to: string;
  subject: string;
  body: string;
  sentAt: string;
}

export interface EmailLogRecord {
  id: string;
  from: string;
  to: string;
  subject: string;
  category: string;
  body: string;
  html?: string;
  sentAt: string;
  status: 'Sent' | 'Delivered' | 'Failed';
  isAdminAlert?: boolean;
  errorMessage?: string;
  retryCount?: number;
  actionText?: string;
  actionUrl?: string;
  highlightBox?: string;
}

export interface SmsLogRecord {
  id: string;
  to: string;
  message: string;
  category: string;
  provider: string;
  status: 'Delivered' | 'Sent' | 'Failed';
  errorMessage?: string;
  sentAt: string;
}

export interface WalletRequest {
  id: string;
  userId: string;
  userEmail: string;
  userName?: string;
  provider: string;
  customNotes: string;
  status: 'pending' | 'completed' | 'failed';
  date: string;
  updatedAt?: string;
}
