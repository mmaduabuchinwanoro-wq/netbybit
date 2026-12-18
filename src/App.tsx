import React, { useState } from 'react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { Navbar } from './components/Navbar';
import { Footer } from './components/Footer';
import { ConnectWalletModal } from './components/ConnectWalletModal';
import { LiveSupportChatWidget } from './components/LiveSupportChatWidget';
import { SupportChoiceModal } from './components/SupportChoiceModal';

import { HomePage } from './pages/HomePage';
import { LoginPage } from './pages/LoginPage';
import { RegisterPage } from './pages/RegisterPage';
import { DashboardPage } from './pages/DashboardPage';
import { DepositPage } from './pages/DepositPage';
import { WithdrawPage } from './pages/WithdrawPage';
import { SendPage } from './pages/SendPage';
import { ReceivePage } from './pages/ReceivePage';
import { SwapPage } from './pages/SwapPage';
import { TransactionHistoryPage } from './pages/TransactionHistoryPage';
import { ProfilePage } from './pages/ProfilePage';
import { SettingsPage } from './pages/SettingsPage';
import { CustomerSupportPage } from './pages/CustomerSupportPage';
import { AdminPanelPage } from './pages/AdminPanelPage';
import { AdminLoginPage } from './pages/AdminLoginPage';

const AppContent: React.FC = () => {
  const { user, activePage, isSupportChoiceOpen, closeSupportChoice, openLiveChat } = useAuth();
  const [connectWalletOpen, setConnectWalletOpen] = useState(false);

  const renderPage = () => {
    switch (activePage) {
      case 'home':
        return <HomePage />;
      case 'login':
        return <LoginPage />;
      case 'admin-login':
        if (user?.role === 'admin') {
          return <AdminPanelPage />;
        }
        return <AdminLoginPage />;
      case 'register':
        return <RegisterPage />;
      case 'dashboard':
        return <DashboardPage />;
      case 'deposit':
        return <DepositPage />;
      case 'withdraw':
        return <WithdrawPage />;
      case 'send':
        return <SendPage />;
      case 'receive':
        return <ReceivePage />;
      case 'swap':
        return <SwapPage />;
      case 'history':
        return <TransactionHistoryPage />;
      case 'profile':
        return <ProfilePage />;
      case 'settings':
        return <SettingsPage />;
      case 'support':
        return <CustomerSupportPage />;
      case 'admin':
        if (user?.role !== 'admin') {
          return <HomePage />;
        }
        return <AdminPanelPage />;
      default:
        return <HomePage />;
    }
  };

  return (
    <div className="min-h-screen bg-neutral-950 text-neutral-100 flex flex-col font-sans selection:bg-amber-500 selection:text-neutral-950 relative overflow-x-hidden">
      {/* Background Ambient Cyber Lighting Effects */}
      <div className="fixed top-0 left-1/4 w-[500px] h-[500px] bg-amber-500/10 rounded-full blur-[140px] pointer-events-none animate-ambient z-0" />
      <div className="fixed bottom-1/3 right-10 w-[450px] h-[450px] bg-indigo-600/10 rounded-full blur-[150px] pointer-events-none z-0" />
      <div className="fixed top-1/2 left-10 w-[350px] h-[350px] bg-emerald-500/5 rounded-full blur-[120px] pointer-events-none z-0" />

      <Navbar
        onOpenConnectWallet={() => setConnectWalletOpen(true)}
      />

      <main className="flex-1 max-w-7xl w-full mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-12 relative z-10">
        {renderPage()}
      </main>

      <Footer />

      <ConnectWalletModal
        isOpen={connectWalletOpen}
        onClose={() => setConnectWalletOpen(false)}
      />

      {/* Global Live Customer Support Chat Widget (Available to all visitors logged in or logged out) */}
      <LiveSupportChatWidget />

      {/* Support Choice Routing Modal (Live Agent vs NetbyBit Live) */}
      <SupportChoiceModal
        isOpen={isSupportChoiceOpen}
        onClose={closeSupportChoice}
        onSelectNetbybitLive={openLiveChat}
      />
    </div>
  );
};

interface AppErrorBoundaryProps {
  children: React.ReactNode;
}

interface AppErrorBoundaryState {
  hasError: boolean;
}

class AppErrorBoundary extends React.Component<AppErrorBoundaryProps, AppErrorBoundaryState> {
  declare props: AppErrorBoundaryProps;
  state: AppErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): AppErrorBoundaryState {
    return { hasError: true };
  }

  componentDidCatch(error: Error) {
    console.error('[NETBYBIT UI Boundary]', error);
  }

  handleReload = async () => {
    try {
      if ('caches' in window) {
        const keys = await caches.keys();
        await Promise.all(keys.map((k) => caches.delete(k)));
      }
    } catch {}
    window.location.reload();
  };

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-neutral-950 text-neutral-100 flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-neutral-900 border border-neutral-800 rounded-2xl p-6 text-center space-y-4">
            <h1 className="text-xl font-semibold text-white">NETBYBIT Wallet Refresh Required</h1>
            <p className="text-sm text-neutral-400">
              A newer version of the application was deployed. Please refresh to load the latest interface safely.
            </p>
            <button
              type="button"
              onClick={this.handleReload}
              className="w-full py-2.5 px-4 rounded-xl bg-amber-500 hover:bg-amber-400 text-neutral-950 font-semibold transition-colors cursor-pointer"
            >
              Refresh Wallet
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

export default function App() {
  return (
    <AppErrorBoundary>
      <AuthProvider>
        <AppContent />
      </AuthProvider>
    </AppErrorBoundary>
  );
}
