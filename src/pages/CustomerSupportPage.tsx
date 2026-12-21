import React, { useEffect, useState, useRef } from 'react';
import { useAuth } from '../context/AuthContext';
import { SupportTicket, TicketReply } from '../types';
import { api, dedupeSupportTicket, dedupeTicketReplies, generateReplyId } from '../lib/api';
import { db } from '../lib/firebase';
import { doc, onSnapshot, collection, query, where } from 'firebase/firestore';
import { toFriendlyErrorMessage } from '../lib/errorUtils';
import {
  ArrowLeft,
  LifeBuoy,
  Plus,
  MessageSquare,
  Send,
  CheckCircle2,
  AlertCircle,
  Clock,
  Shield,
  Search,
  User as UserIcon,
  CheckCheck,
  X,
  Filter,
  Lock,
  Mail,
  RefreshCw,
  Sparkles,
  HelpCircle,
  ShieldAlert,
  ChevronRight,
  Globe,
  Languages,
  Headphones,
  Copy,
  Check,
  Trash2,
} from 'lucide-react';
import { getInitials, SupportAvatar, isStaffSender } from '../components/LiveSupportChatWidget';
import { PushNotificationToggle } from '../components/PushNotificationToggle';

export const SUPPORT_LANGUAGES = [
  { code: 'English', name: 'English (US/UK)' },
  { code: 'Spanish', name: 'Español (Spanish)' },
  { code: 'French', name: 'Français (French)' },
  { code: 'German', name: 'Deutsch (German)' },
  { code: 'Portuguese', name: 'Português (Portuguese)' },
  { code: 'Arabic', name: 'العربية (Arabic)' },
  { code: 'Chinese', name: '中文 (Chinese Simplified)' },
  { code: 'Japanese', name: '日本語 (Japanese)' },
  { code: 'Russian', name: 'Русский (Russian)' },
  { code: 'Hindi', name: 'हिन्दी (Hindi)' },
  { code: 'Turkish', name: 'Türkçe (Turkish)' },
  { code: 'Italian', name: 'Italiano (Italian)' },
  { code: 'Dutch', name: 'Nederlands (Dutch)' },
  { code: 'Swahili', name: 'Kiswahili (Swahili)' },
  { code: 'Yoruba', name: 'Yorùbá (Yoruba)' },
];

export const CustomerSupportPage: React.FC = () => {
  const { user, goBack, openSupportChoice } = useAuth();
  const [tickets, setTickets] = useState<SupportTicket[]>([]);
  const [adminTickets, setAdminTickets] = useState<SupportTicket[]>([]);
  const [loading, setLoading] = useState(true);

  // Active mode for admins/staff: 'user' or 'staff_console'
  const [viewMode, setViewMode] = useState<'user' | 'staff_console'>(
    user?.role === 'admin' ? 'staff_console' : 'user'
  );

  // User View State
  const [selectedTicketId, setSelectedTicketId] = useState<string | null>(null);
  const [userSearchQuery, setUserSearchQuery] = useState('');
  const [newChatModalOpen, setNewChatModalOpen] = useState(false);

  // New Ticket Form State
  const [subject, setSubject] = useState('');
  const [category, setCategory] = useState('General Inquiry');
  const [priority, setPriority] = useState<'low' | 'medium' | 'high'>('medium');
  const [initialMessage, setInitialMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [notification, setNotification] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Chat reply state
  const [replyText, setReplyText] = useState('');
  const [replying, setReplying] = useState(false);
  const replyingRef = useRef(false);
  const submittingRef = useRef(false);
  const selectedTicketIdRef = useRef<string | null>(null);
  const staffSelectedTicketIdRef = useRef<string | null>(null);

  useEffect(() => {
    selectedTicketIdRef.current = selectedTicketId;
  }, [selectedTicketId]);

  // Admin delete state (inline confirmation, no native confirm/alert)
  const [confirmDeleteChatId, setConfirmDeleteChatId] = useState<string | null>(null);
  const [deletingChatId, setDeletingChatId] = useState<string | null>(null);
  const [confirmDeleteReplyKey, setConfirmDeleteReplyKey] = useState<string | null>(null);
  const [deletingReplyKey, setDeletingReplyKey] = useState<string | null>(null);
  const deletedTicketIdsRef = useRef<Set<string>>(new Set());

  // Multilingual Customer Support Real-Time Translation State
  const [userPreferredLang, setUserPreferredLang] = useState<string>(
    () => localStorage.getItem('netbybit_user_lang') || 'English'
  );
  const [showOriginals, setShowOriginals] = useState<{ [msgId: string]: boolean }>({});
  const [copiedMap, setCopiedMap] = useState<{ [id: string]: boolean }>({});

  const handleCopyEmail = (key: string) => {
    navigator.clipboard.writeText('help.netbybit@hotmail.com');
    setCopiedMap((prev) => ({ ...prev, [key]: true }));
    setTimeout(() => {
      setCopiedMap((prev) => ({ ...prev, [key]: false }));
    }, 2500);
  };

  const toggleShowOriginal = (id: string) => {
    setShowOriginals((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleUpdateLanguage = async (ticketId: string, lang: string) => {
    setUserPreferredLang(lang);
    localStorage.setItem('netbybit_user_lang', lang);
    try {
      const updatedTicket = await api.updateTicketLanguage(ticketId, lang);
      if (updatedTicket) {
        setTickets((prev) => prev.map((t) => (t.id === ticketId ? updatedTicket : t)));
        setAdminTickets((prev) => prev.map((t) => (t.id === ticketId ? updatedTicket : t)));
      }
    } catch (err) {
      console.error('Error updating ticket language:', err);
    }
  };

  // Staff Console Search & Filters
  const [staffEmailSearch, setStaffEmailSearch] = useState('');
  const [staffStatusFilter, setStaffStatusFilter] = useState<'all' | 'Open' | 'In Progress' | 'Closed'>('all');
  const [staffSelectedTicketId, setStaffSelectedTicketId] = useState<string | null>(null);

  useEffect(() => {
    staffSelectedTicketIdRef.current = staffSelectedTicketId;
  }, [staffSelectedTicketId]);

  // Guest User State (when unauthenticated)
  const [guestEmailInput, setGuestEmailInput] = useState(() => localStorage.getItem('netbybit_guest_email') || '');
  const [guestNameInput, setGuestNameInput] = useState(() => localStorage.getItem('netbybit_guest_name') || '');

  const chatContainerRef = useRef<HTMLDivElement>(null);

  // Auto scroll chat to bottom
  const scrollToBottom = () => {
    if (chatContainerRef.current) {
      chatContainerRef.current.scrollTop = chatContainerRef.current.scrollHeight;
    }
  };

  const fetchUserTickets = async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      if (user) {
        const data = await api.getSupportTickets();
        setTickets(data);
        if (data.length > 0) {
          if (!selectedTicketId || !data.some((t) => t.id === selectedTicketId)) {
            setSelectedTicketId(data[0].id);
          }
        } else {
          setSelectedTicketId(null);
        }
      } else {
        const guestTicketId = localStorage.getItem('netbybit_guest_ticket_id');
        const savedGuestEmail = localStorage.getItem('netbybit_guest_email');
        if (guestTicketId) {
          const guestTicket = await api.getGuestSupportTicket(guestTicketId, savedGuestEmail || undefined);
          if (guestTicket && guestTicket.id === guestTicketId) {
            setTickets([guestTicket]);
            setSelectedTicketId(guestTicket.id);
          } else {
            setTickets([]);
            setSelectedTicketId(null);
          }
        } else {
          setTickets([]);
          setSelectedTicketId(null);
        }
      }
    } catch (err) {
      console.error(err);
    } finally {
      if (!silent) setLoading(false);
    }
  };

  const fetchAdminTickets = async (silent = false) => {
    if (user?.role !== 'admin') return;
    if (!silent) setLoading(true);
    try {
      const data = await api.getAdminTickets();
      const filtered = data.filter((t) => !deletedTicketIdsRef.current.has(t.id));
      setAdminTickets(filtered);
      if (filtered.length > 0 && (!staffSelectedTicketId || deletedTicketIdsRef.current.has(staffSelectedTicketId))) {
        setStaffSelectedTicketId(filtered[0].id);
      }
    } catch (err) {
      console.error(err);
    } finally {
      if (!silent) setLoading(false);
    }
  };

  useEffect(() => {
    fetchUserTickets();
    if (user?.role === 'admin') {
      fetchAdminTickets();
    }
  }, [user]);

  // Real-Time Firestore Listener for User Tickets & Admin Tickets
  useEffect(() => {
    let unsubUser: (() => void) | null = null;
    let unsubAdmin: (() => void) | null = null;

    if (user?.id) {
      const qUser = query(collection(db, 'support_tickets'), where('userId', '==', user.id));
      unsubUser = onSnapshot(
        qUser,
        (snap) => {
          const list: SupportTicket[] = [];
          snap.forEach((d) => {
            if (!deletedTicketIdsRef.current.has(d.id)) {
              list.push(dedupeSupportTicket({ ...(d.data() as SupportTicket), id: d.id }));
            }
          });
          list.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
          setTickets(list);
          if (list.length === 0) {
            setSelectedTicketId(null);
          } else if (!selectedTicketIdRef.current || !list.some((t) => t.id === selectedTicketIdRef.current)) {
            setSelectedTicketId(list[0].id);
          }
        },
        (err) => console.warn('Firestore tickets onSnapshot error:', err)
      );
    }

    if (user?.role === 'admin') {
      const qAdmin = collection(db, 'support_tickets');
      unsubAdmin = onSnapshot(
        qAdmin,
        (snap) => {
          const list: SupportTicket[] = [];
          snap.forEach((d) => {
            if (!deletedTicketIdsRef.current.has(d.id)) {
              list.push(dedupeSupportTicket({ ...(d.data() as SupportTicket), id: d.id }));
            }
          });
          list.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
          setAdminTickets(list);
          if (list.length === 0) {
            setStaffSelectedTicketId(null);
          } else if (!staffSelectedTicketIdRef.current || !list.some((t) => t.id === staffSelectedTicketIdRef.current)) {
            setStaffSelectedTicketId(list[0].id);
          }
        },
        (err) => console.warn('Firestore admin tickets onSnapshot error:', err)
      );
    }

    return () => {
      if (unsubUser) unsubUser();
      if (unsubAdmin) unsubAdmin();
    };
  }, [user]);

  // Cross-Component Event Sync Listener
  useEffect(() => {
    const handleTicketUpdated = (e: Event) => {
      const customEvent = e as CustomEvent<SupportTicket>;
      if (customEvent.detail) {
        const updated = dedupeSupportTicket(customEvent.detail);
        if (user && updated.userId !== user.id) {
          // If not admin, ignore tickets from other users
          if (user.role !== 'admin') return;
        }
        setTickets((prev) => {
          if (user && updated.userId !== user.id) return prev;
          const idx = prev.findIndex((t) => t.id === updated.id);
          if (idx >= 0) {
            const copy = [...prev];
            copy[idx] = updated;
            return copy;
          }
          return [updated, ...prev];
        });
        if (user?.role === 'admin') {
          setAdminTickets((prev) => {
            const idx = prev.findIndex((t) => t.id === updated.id);
            if (idx >= 0) {
              const copy = [...prev];
              copy[idx] = updated;
              return copy;
            }
            return [updated, ...prev];
          });
        }
      }
    };

    const handleLogoutEvent = () => {
      setTickets([]);
      setSelectedTicketId(null);
      setAdminTickets([]);
      setStaffSelectedTicketId(null);
      setGuestEmailInput('');
      setGuestNameInput('');
    };

    const handleTicketDeleted = (e: Event) => {
      const customEvent = e as CustomEvent<{ ticketId: string }>;
      const deletedId = customEvent.detail?.ticketId;
      if (!deletedId) return;
      deletedTicketIdsRef.current.add(deletedId);
      setTickets((prev) => prev.filter((t) => t.id !== deletedId));
      setAdminTickets((prev) => prev.filter((t) => t.id !== deletedId));
      setSelectedTicketId((prev) => (prev === deletedId ? null : prev));
      setStaffSelectedTicketId((prev) => (prev === deletedId ? null : prev));
    };

    window.addEventListener('netbybit:ticket_updated', handleTicketUpdated);
    window.addEventListener('netbybit:ticket_deleted', handleTicketDeleted);
    window.addEventListener('netbybit:logout', handleLogoutEvent);
    return () => {
      window.removeEventListener('netbybit:ticket_updated', handleTicketUpdated);
      window.removeEventListener('netbybit:ticket_deleted', handleTicketDeleted);
      window.removeEventListener('netbybit:logout', handleLogoutEvent);
    };
  }, [user?.id, user?.role]);

  // Real-time polling every 2.5 seconds as infallible fallback
  useEffect(() => {
    const interval = setInterval(() => {
      fetchUserTickets(true);
      if (user?.role === 'admin') {
        fetchAdminTickets(true);
      }
    }, 2500);
    return () => clearInterval(interval);
  }, [user, selectedTicketId, staffSelectedTicketId]);

  useEffect(() => {
    scrollToBottom();
  }, [selectedTicketId, staffSelectedTicketId, tickets, adminTickets]);

  // Open New Support Chat Room
  const handleCreateSupportChat = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submittingRef.current) return;
    if (!subject.trim() || !initialMessage.trim()) {
      setNotification({ type: 'error', text: 'Subject and message are required' });
      return;
    }

    if (!user && !guestEmailInput.trim()) {
      setNotification({ type: 'error', text: 'Email address is required for guest support chat.' });
      return;
    }

    submittingRef.current = true;
    setSubmitting(true);
    setNotification(null);

    try {
      let newTicket: SupportTicket;
      if (user) {
        newTicket = (await api.createSupportTicket({
          subject: subject.trim(),
          category,
          priority,
          message: initialMessage.trim(),
          userLanguage: userPreferredLang,
        })) as SupportTicket;
      } else {
        localStorage.setItem('netbybit_guest_email', guestEmailInput.trim());
        if (guestNameInput.trim()) {
          localStorage.setItem('netbybit_guest_name', guestNameInput.trim());
        }
        newTicket = (await api.createGuestSupportTicket({
          name: guestNameInput.trim(),
          email: guestEmailInput.trim(),
          subject: subject.trim(),
          category,
          message: initialMessage.trim(),
          userLanguage: userPreferredLang,
        })) as SupportTicket;
        localStorage.setItem('netbybit_guest_ticket_id', newTicket.id);
      }

      const cleanTicket = dedupeSupportTicket(newTicket);
      setTickets((prev) => [cleanTicket, ...prev.filter((t) => t.id !== cleanTicket.id)]);
      setSelectedTicketId(cleanTicket.id);
      setNotification({ type: 'success', text: 'Support Chat Room created. Support team notified via email.' });
      setSubject('');
      setInitialMessage('');
      setNewChatModalOpen(false);

      if (user?.role === 'admin') {
        await fetchAdminTickets(true);
      }
    } catch (err: any) {
      setNotification({ type: 'error', text: toFriendlyErrorMessage(err) });
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  };

  // Send Reply in active chat
  const handleSendReply = async (e: React.FormEvent, ticketId: string) => {
    e.preventDefault();
    const trimmed = replyText.trim();
    if (!trimmed || replyingRef.current) return;

    const clientReplyId = generateReplyId();
    replyingRef.current = true;
    setReplying(true);
    try {
      let updated: SupportTicket;
      if (viewMode === 'staff_console') {
        updated = (await api.replySupportTicket(
          ticketId,
          trimmed,
          'admin',
          'Netbybit Support',
          clientReplyId
        )) as SupportTicket;
      } else if (user) {
        const userName = user.name || user.username || 'User';
        updated = (await api.replySupportTicket(
          ticketId,
          trimmed,
          'user',
          userName,
          clientReplyId
        )) as SupportTicket;
      } else {
        const savedGuestEmail = localStorage.getItem('netbybit_guest_email') || guestEmailInput;
        const savedGuestName = localStorage.getItem('netbybit_guest_name') || guestNameInput;
        updated = (await api.replyGuestSupportTicket(ticketId, {
          message: trimmed,
          email: savedGuestEmail,
          name: savedGuestName || 'Guest User',
          clientReplyId,
        })) as SupportTicket;
      }
      setReplyText('');

      const cleanUpdated = dedupeSupportTicket(updated);
      // Update local state
      setTickets((prev) => prev.map((t) => (t.id === cleanUpdated.id ? cleanUpdated : t)));
      setAdminTickets((prev) => prev.map((t) => (t.id === cleanUpdated.id ? cleanUpdated : t)));
    } catch (err: any) {
      setNotification({ type: 'error', text: toFriendlyErrorMessage(err) });
    } finally {
      replyingRef.current = false;
      setReplying(false);
    }
  };

  // Toggle/Close Ticket Status
  const handleUpdateStatus = async (ticketId: string, newStatus: 'Open' | 'In Progress' | 'Closed') => {
    try {
      const res = await api.updateTicketStatus(ticketId, newStatus);
      if (res.success && res.ticket) {
        setTickets((prev) => prev.map((t) => (t.id === ticketId ? res.ticket : t)));
        setAdminTickets((prev) => prev.map((t) => (t.id === ticketId ? res.ticket : t)));
      }
    } catch (err: any) {
      setNotification({ type: 'error', text: toFriendlyErrorMessage(err) });
    }
  };

  // Admin: Delete entire support chat
  const handleDeleteChat = async (ticketId: string) => {
    setDeletingChatId(ticketId);
    setNotification(null);
    deletedTicketIdsRef.current.add(ticketId);
    try {
      await api.deleteTicket(ticketId);
      setAdminTickets((prev) => {
        const next = prev.filter((t) => t.id !== ticketId);
        setStaffSelectedTicketId((cur) => (cur === ticketId ? (next[0]?.id || null) : cur));
        return next;
      });
      setTickets((prev) => prev.filter((t) => t.id !== ticketId));
      setConfirmDeleteChatId(null);
      setNotification({ type: 'success', text: `Support chat #${ticketId} deleted permanently.` });
    } catch (err: any) {
      deletedTicketIdsRef.current.delete(ticketId);
      console.error('Staff delete chat error:', err);
      setNotification({ type: 'error', text: toFriendlyErrorMessage(err) });
    } finally {
      setDeletingChatId(null);
    }
  };

  // Admin: Delete single message/reply from support chat
  const handleDeleteReply = async (ticketId: string, replyId: string) => {
    const key = `${ticketId}:${replyId}`;
    setDeletingReplyKey(key);
    setNotification(null);
    try {
      const updated = await api.deleteTicketReply(ticketId, replyId);
      setAdminTickets((prev) => prev.map((t) => (t.id === ticketId ? updated : t)));
      setTickets((prev) => prev.map((t) => (t.id === ticketId ? updated : t)));
      setConfirmDeleteReplyKey(null);
      setNotification({ type: 'success', text: 'Message deleted from support chat.' });
    } catch (err: any) {
      console.error('Staff delete reply error:', err);
      setNotification({ type: 'error', text: toFriendlyErrorMessage(err) });
    } finally {
      setDeletingReplyKey(null);
    }
  };

  // Quick suggestion pills for user chat
  const quickPills = [
    'I need help with a deposit confirmation',
    'Question regarding my withdrawal request',
    'Wallet linking & verification help',
    'Security & 2FA assistance',
  ];

  // Currently selected user ticket
  const currentTicket = tickets.find((t) => t.id === selectedTicketId) || tickets[0];
  // Currently selected admin staff ticket
  const currentStaffTicket = adminTickets.find((t) => t.id === staffSelectedTicketId) || adminTickets[0];

  // Filter user tickets by search
  const filteredUserTickets = tickets.filter(
    (t) =>
      t.subject.toLowerCase().includes(userSearchQuery.toLowerCase()) ||
      t.id.toLowerCase().includes(userSearchQuery.toLowerCase()) ||
      t.message.toLowerCase().includes(userSearchQuery.toLowerCase())
  );

  // Filter staff tickets by user email or subject or status
  const filteredStaffTickets = adminTickets.filter((t) => {
    const matchesEmail =
      !staffEmailSearch ||
      t.userEmail.toLowerCase().includes(staffEmailSearch.toLowerCase()) ||
      t.userName.toLowerCase().includes(staffEmailSearch.toLowerCase()) ||
      t.subject.toLowerCase().includes(staffEmailSearch.toLowerCase()) ||
      t.id.toLowerCase().includes(staffEmailSearch.toLowerCase());
    
    const matchesStatus = staffStatusFilter === 'all' || t.status === staffStatusFilter;
    return matchesEmail && matchesStatus;
  });

  return (
    <div className="max-w-6xl mx-auto space-y-6 pb-12">
      {/* Navigation Back Button */}
      <div className="flex items-center justify-between">
        <button
          onClick={() => goBack('dashboard')}
          className="group inline-flex items-center space-x-2 px-3 py-1.5 rounded-xl bg-neutral-900 hover:bg-neutral-800 border border-neutral-800 hover:border-amber-500/40 text-neutral-300 hover:text-amber-300 text-xs font-semibold transition-all shadow-sm"
        >
          <ArrowLeft className="w-3.5 h-3.5 transition-transform group-hover:-translate-x-1 text-amber-400" />
          <span>Back to Dashboard</span>
        </button>

        <div className="text-[11px] font-mono text-neutral-500">
          NETBYBIT VAULT <span className="text-amber-400">/ SUPPORT CONCIERGE</span>
        </div>
      </div>

      {/* Header Banner */}
      <div className="bg-gradient-to-r from-neutral-900 via-neutral-900 to-amber-950/40 border border-amber-500/30 rounded-2xl p-6 shadow-2xl flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center space-x-3">
            <div className="w-10 h-10 rounded-xl bg-amber-500/20 text-amber-400 flex items-center justify-center border border-amber-500/30 shadow-inner">
              <LifeBuoy className="w-5 h-5" />
            </div>
            <div>
              <div className="flex items-center space-x-2">
                <h1 className="text-2xl font-extrabold text-neutral-100">Customer Support Desk</h1>
                <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-400 border border-emerald-500/30">
                  <span className="w-1.5 h-1.5 rounded-full bg-emerald-400 animate-pulse mr-1" />
                  Live 24/7 Desk
                </span>
              </div>
              <p className="text-xs text-neutral-400 mt-0.5 flex items-center space-x-2">
                <span>Support Concierge Email: <strong className="text-amber-300 font-mono">help.netbybit@hotmail.com</strong></span>
              </p>
            </div>
          </div>
        </div>

        {/* View Mode Toggle for Admin / Support Staff */}
        <div className="flex items-center space-x-2">
          {user?.role === 'admin' && (
            <div className="bg-neutral-950 p-1 rounded-xl border border-neutral-800 flex space-x-1">
              <button
                onClick={() => setViewMode('user')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center space-x-1 ${
                  viewMode === 'user'
                    ? 'bg-amber-500 text-neutral-950 shadow'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                <UserIcon className="w-3.5 h-3.5" />
                <span>My User View</span>
              </button>
              <button
                onClick={() => setViewMode('staff_console')}
                className={`px-3 py-1.5 rounded-lg text-xs font-bold transition-all flex items-center space-x-1 ${
                  viewMode === 'staff_console'
                    ? 'bg-amber-500 text-neutral-950 shadow'
                    : 'text-neutral-400 hover:text-white'
                }`}
              >
                <Shield className="w-3.5 h-3.5" />
                <span>Support Staff Dashboard ({adminTickets.length})</span>
              </button>
            </div>
          )}

          {viewMode === 'user' && (
            <button
              onClick={openSupportChoice}
              className="px-4 py-2.5 rounded-xl bg-gradient-to-r from-amber-500 to-yellow-400 text-neutral-950 font-bold text-xs shadow-lg shadow-amber-500/20 hover:from-amber-400 hover:to-yellow-300 transition-all flex items-center space-x-2 shrink-0 cursor-pointer"
            >
              <Headphones className="w-4 h-4" />
              <span>Contact Support</span>
            </button>
          )}
        </div>
      </div>

      {/* --- MODE 1: USER PRIVATE SUPPORT CHAT VIEW --- */}
      {viewMode === 'user' && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Column: User Conversations List */}
          <div className="lg:col-span-4 bg-neutral-900 border border-neutral-800 rounded-2xl p-4 shadow-xl space-y-4">
            <div className="flex items-center justify-between border-b border-neutral-800 pb-3">
              <div className="flex items-center space-x-2">
                <MessageSquare className="w-4 h-4 text-amber-400" />
                <h2 className="font-bold text-sm text-neutral-100">Your Conversations</h2>
              </div>
              <span className="text-[10px] font-mono bg-neutral-950 px-2 py-0.5 rounded text-neutral-400 border border-neutral-800">
                {tickets.length} total
              </span>
            </div>

            {/* Search conversations */}
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-neutral-500 absolute left-3 top-2.5" />
              <input
                type="text"
                value={userSearchQuery}
                onChange={(e) => setUserSearchQuery(e.target.value)}
                placeholder="Search conversations..."
                className="w-full bg-neutral-950 border border-neutral-800 rounded-xl pl-9 pr-3 py-1.5 text-xs text-neutral-200 focus:outline-none focus:border-amber-500/50"
              />
            </div>

            {loading ? (
              <div className="py-8 text-center text-neutral-500 text-xs flex items-center justify-center space-x-2">
                <RefreshCw className="w-4 h-4 animate-spin text-amber-400" />
                <span>Loading support threads...</span>
              </div>
            ) : filteredUserTickets.length === 0 ? (
              <div className="py-8 text-center text-neutral-500 text-xs space-y-3">
                <HelpCircle className="w-8 h-8 text-neutral-700 mx-auto" />
                <p>No support conversations found.</p>
                <button
                  onClick={() => setNewChatModalOpen(true)}
                  className="px-3 py-1.5 bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/30 rounded-lg font-semibold text-xs transition-all"
                >
                  Start a Support Chat
                </button>
              </div>
            ) : (
              <div className="space-y-2 max-h-[520px] overflow-y-auto pr-1">
                {filteredUserTickets.map((t) => {
                  const isSelected = selectedTicketId === t.id;
                  const lastReply = t.replies && t.replies.length > 0 ? t.replies[t.replies.length - 1] : null;

                  return (
                    <div
                      key={t.id}
                      onClick={() => setSelectedTicketId(t.id)}
                      className={`p-3.5 rounded-xl border cursor-pointer transition-all space-y-2 ${
                        isSelected
                          ? 'bg-amber-500/15 border-amber-500/50 shadow-md'
                          : 'bg-neutral-950 border-neutral-800/80 hover:border-neutral-700 hover:bg-neutral-900/60'
                      }`}
                    >
                      <div className="flex justify-between items-start">
                        <span className="font-bold text-xs text-neutral-100 truncate max-w-[180px]">
                          {t.subject}
                        </span>
                        <span
                          className={`text-[9px] font-extrabold uppercase px-2 py-0.5 rounded ${
                            t.status === 'Closed'
                              ? 'bg-neutral-800 text-neutral-400 border border-neutral-700'
                              : t.status === 'In Progress'
                              ? 'bg-blue-500/20 text-blue-300 border border-blue-500/30'
                              : 'bg-amber-500/20 text-amber-300 border border-amber-500/30'
                          }`}
                        >
                          {t.status}
                        </span>
                      </div>

                      <p className="text-[11px] text-neutral-400 line-clamp-1">
                        {lastReply ? `${lastReply.senderName}: ${lastReply.message}` : t.message}
                      </p>

                      <div className="flex justify-between items-center text-[10px] text-neutral-500 font-mono pt-1 border-t border-neutral-900">
                        <span>#{t.id}</span>
                        <span>{new Date(t.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </div>

          {/* Right Column: Private Real-time Chat Room */}
          <div className="lg:col-span-8 bg-neutral-900 border border-neutral-800 rounded-2xl shadow-2xl flex flex-col h-[650px] overflow-hidden">
            {currentTicket ? (
              <>
                {/* Chat Header */}
                <div className="p-4 bg-neutral-950 border-b border-neutral-800 flex justify-between items-center">
                  <div className="flex items-center space-x-3">
                    <div className="relative">
                      <div className="w-10 h-10 rounded-full bg-amber-500/20 border border-amber-500/40 text-amber-400 flex items-center justify-center font-bold">
                        <Shield className="w-5 h-5 text-amber-400" />
                      </div>
                      <span className="absolute bottom-0 right-0 w-3 h-3 bg-emerald-500 border-2 border-neutral-950 rounded-full" />
                    </div>
                    <div>
                      <div className="flex items-center space-x-2">
                        <h3 className="font-bold text-sm text-neutral-100">{currentTicket.subject}</h3>
                        <span className="text-[10px] font-mono bg-neutral-900 text-amber-400 px-2 py-0.5 rounded border border-neutral-800">
                          #{currentTicket.id}
                        </span>
                      </div>
                      <p className="text-[11px] text-neutral-400 flex items-center space-x-2">
                        <span>NETBYBIT Support Desk</span>
                        <span>•</span>
                        <span className="text-emerald-400 font-medium">Verified Agent Online</span>
                        <span>•</span>
                        <span className="font-mono text-neutral-500">help.netbybit@hotmail.com</span>
                      </p>
                    </div>
                  </div>

                  <div className="flex items-center space-x-2">
                    {/* Real-time Language Selector */}
                    <div className="flex items-center space-x-1.5 bg-neutral-900 px-2.5 py-1.5 rounded-xl border border-neutral-800 text-xs shadow-inner">
                      <Globe className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                      <select
                        value={currentTicket.userLanguage || userPreferredLang}
                        onChange={(e) => handleUpdateLanguage(currentTicket.id, e.target.value)}
                        className="bg-transparent text-neutral-200 font-bold text-xs focus:outline-none cursor-pointer"
                        title="Select preferred chat language"
                      >
                        {SUPPORT_LANGUAGES.map((lang) => (
                          <option key={lang.code} value={lang.code} className="bg-neutral-900 text-white">
                            {lang.name}
                          </option>
                        ))}
                      </select>
                    </div>

                    {currentTicket.status !== 'Closed' ? (
                      <button
                        onClick={() => handleUpdateStatus(currentTicket.id, 'Closed')}
                        className="px-3 py-1.5 bg-neutral-900 hover:bg-neutral-800 text-neutral-300 border border-neutral-700 rounded-xl text-xs font-semibold flex items-center space-x-1"
                        title="Mark conversation as resolved"
                      >
                        <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                        <span>Resolve Chat</span>
                      </button>
                    ) : (
                      <button
                        onClick={() => handleUpdateStatus(currentTicket.id, 'Open')}
                        className="px-3 py-1.5 bg-amber-500/10 hover:bg-amber-500/20 text-amber-300 border border-amber-500/30 rounded-xl text-xs font-semibold flex items-center space-x-1"
                      >
                        <RefreshCw className="w-3.5 h-3.5 text-amber-400" />
                        <span>Reopen Chat</span>
                      </button>
                    )}
                  </div>
                </div>

                {/* Privacy Banner */}
                <div className="bg-amber-500/5 border-b border-amber-500/10 px-4 py-2 text-[11px] text-amber-300/80 flex items-center justify-between font-mono">
                  <div className="flex items-center space-x-1.5">
                    <Lock className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    <span>Private Support Room • All updates dispatched to help.netbybit@hotmail.com</span>
                  </div>
                  <span className="text-[10px] text-neutral-500">Category: {currentTicket.category}</span>
                </div>

                {/* Messages Body Scroll Container */}
                <div ref={chatContainerRef} className="flex-1 overflow-y-auto p-4 space-y-3 bg-neutral-950/60">
                  {/* Opening User Ticket Statement (Outgoing - Right Aligned) */}
                  <div className="w-full flex justify-end items-start gap-2.5 my-2">
                    <div className="max-w-[78%] sm:max-w-[75%] flex flex-col items-end">
                      <div className="flex items-center space-x-1.5 mb-1 pr-1">
                        <span className="font-bold text-xs text-amber-300">
                          {user ? 'You' : (currentTicket.userName || 'You')}
                        </span>
                      </div>
                      <div className="bg-gradient-to-r from-amber-600/35 via-amber-500/25 to-yellow-600/20 border border-amber-500/40 text-amber-50 px-4 py-3 rounded-2xl rounded-tr-xs space-y-1.5 shadow-md break-words">
                        <p className="text-xs leading-relaxed whitespace-pre-wrap">{currentTicket.message}</p>
                      </div>
                      <div className="flex items-center space-x-1.5 mt-1 pr-1 text-[10px] text-neutral-400 font-mono">
                        <span>{new Date(currentTicket.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                        <CheckCheck className="w-3.5 h-3.5 text-amber-400" />
                      </div>
                    </div>
                    <div
                      className="w-8 h-8 rounded-full bg-gradient-to-tr from-amber-600 via-amber-500 to-yellow-400 text-neutral-950 font-black text-xs flex items-center justify-center shrink-0 shadow-md ring-1 ring-amber-400/40 mt-1"
                      title={user?.name || user?.username || currentTicket.userName || 'You'}
                    >
                      {getInitials(user?.name || user?.username || currentTicket.userName || 'You')}
                    </div>
                  </div>

                  {/* Reply Thread */}
                  {dedupeTicketReplies(currentTicket.replies, currentTicket.message, currentTicket.createdAt).map((rep) => {
                    const isAdmin = isStaffSender(rep);
                    const isShowingOriginal = showOriginals[rep.id];
                    const hasTranslation =
                      rep.isTranslated ||
                      (rep.translatedMessage &&
                        rep.translatedMessage.trim().toLowerCase() !== rep.message.trim().toLowerCase());
                    const displayText = isShowingOriginal ? rep.message : (rep.translatedMessage || rep.message);
                    const isAutoOffline =
                      rep.message.includes('Kindly hold on, our support is currently unavailable') ||
                      rep.id?.startsWith('rpl_auto_') ||
                      (rep as any).isAutoReply === true;

                    if (isAdmin) {
                      // Support Reply (Incoming - Left Aligned)
                      return (
                        <div key={rep.id} className="w-full flex justify-start items-start gap-2.5 my-2">
                          <div className="mt-1 shrink-0">
                            <SupportAvatar size="md" />
                          </div>

                          <div className="max-w-[78%] sm:max-w-[75%] flex flex-col items-start">
                            <div className="flex items-center space-x-1.5 mb-1 pl-1">
                              <span className="font-bold text-xs text-amber-400">Netbybit Support</span>
                              <span className="bg-amber-500/20 text-amber-300 border border-amber-500/30 px-1.5 py-0.2 text-[8px] rounded font-mono font-bold">
                                SUPPORT
                              </span>
                            </div>

                            <div className="bg-neutral-850 border border-neutral-700/80 text-neutral-100 px-4 py-3 rounded-2xl rounded-tl-xs space-y-2 shadow-md break-words">
                              <p className="text-xs text-neutral-200 whitespace-pre-wrap leading-relaxed">{displayText}</p>

                              {/* Structured Live Agent Card - Only for Automated Offline Responder */}
                              {isAutoOffline && (
                                <div className="pt-2 mt-1 border-t border-amber-500/20 flex flex-col space-y-2 bg-amber-500/10 -mx-1.5 p-2.5 rounded-xl border border-amber-500/30">
                                  <div className="text-[10px] text-neutral-300 font-mono font-medium">
                                    Email: <span className="text-amber-300 font-bold">help.netbybit@hotmail.com</span>
                                  </div>
                                  <div className="flex items-center space-x-2">
                                    <a
                                      href="mailto:help.netbybit@hotmail.com?subject=NETBYBIT%20Live%20Agent%20Inquiry"
                                      className="flex-1 inline-flex items-center justify-center space-x-1 bg-gradient-to-r from-amber-500 to-yellow-400 hover:from-amber-400 hover:to-yellow-300 text-neutral-950 font-bold px-2.5 py-1.5 rounded-lg text-[10px] shadow transition-all cursor-pointer"
                                    >
                                      <Mail className="w-3 h-3" />
                                      <span>Message Live Agent</span>
                                    </a>
                                    <button
                                      onClick={() => handleCopyEmail(rep.id)}
                                      className="px-2.5 py-1.5 rounded-lg bg-neutral-900 hover:bg-neutral-800 border border-neutral-700 text-neutral-200 hover:text-amber-300 text-[10px] font-medium flex items-center space-x-1 transition-colors cursor-pointer"
                                    >
                                      {copiedMap[rep.id] ? (
                                        <>
                                          <Check className="w-3 h-3 text-emerald-400" />
                                          <span className="text-emerald-400 font-bold">Copied</span>
                                        </>
                                      ) : (
                                        <>
                                          <Copy className="w-3 h-3" />
                                          <span>Copy</span>
                                        </>
                                      )}
                                    </button>
                                  </div>
                                </div>
                              )}

                              {/* Translation Badge & Toggle */}
                              {hasTranslation && (
                                <div className="pt-1.5 border-t border-neutral-750 flex flex-wrap items-center justify-between gap-1 text-[10px]">
                                  <span className="inline-flex items-center space-x-1 text-amber-400 font-medium bg-amber-500/10 px-2 py-0.5 rounded-md border border-amber-500/20">
                                    <Globe className="w-3 h-3 text-amber-400" />
                                    <span>
                                      {isShowingOriginal
                                        ? 'Original English Version'
                                        : `Translated automatically (${rep.targetLanguage || currentTicket.userLanguage || userPreferredLang})`}
                                    </span>
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => toggleShowOriginal(rep.id)}
                                    className="text-neutral-400 hover:text-amber-300 underline font-mono cursor-pointer transition-colors"
                                  >
                                    {isShowingOriginal ? 'Show Translation' : 'View Original (English)'}
                                  </button>
                                </div>
                              )}
                            </div>

                            <span className="text-[10px] text-neutral-500 font-mono mt-1 pl-1">
                              {new Date(rep.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                            </span>
                          </div>
                        </div>
                      );
                    }

                    // User Reply (Outgoing - Right Aligned)
                    return (
                      <div key={rep.id} className="w-full flex justify-end items-start gap-2.5 my-2">
                        <div className="max-w-[78%] sm:max-w-[75%] flex flex-col items-end">
                          <div className="flex items-center space-x-1.5 mb-1 pr-1">
                            <span className="font-bold text-xs text-amber-300">
                              {user ? 'You' : (currentTicket.userName || 'You')}
                            </span>
                          </div>

                          <div className="bg-gradient-to-r from-amber-600/35 via-amber-500/25 to-yellow-600/20 border border-amber-500/40 text-amber-50 px-4 py-3 rounded-2xl rounded-tr-xs space-y-1.5 shadow-md break-words">
                            <p className="text-xs text-neutral-200 whitespace-pre-wrap leading-relaxed">{displayText}</p>
                          </div>

                          <div className="flex items-center space-x-1.5 mt-1 pr-1 text-[10px] text-neutral-400 font-mono">
                            <span>{new Date(rep.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                            <CheckCheck className="w-3.5 h-3.5 text-amber-400" />
                          </div>
                        </div>

                        <div
                          className="w-8 h-8 rounded-full bg-gradient-to-tr from-amber-600 via-amber-500 to-yellow-400 text-neutral-950 font-black text-xs flex items-center justify-center shrink-0 shadow-md ring-1 ring-amber-400/40 mt-1"
                          title={user?.name || user?.username || currentTicket.userName || 'You'}
                        >
                          {getInitials(user?.name || user?.username || currentTicket.userName || 'You')}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Quick Suggestion Pills */}
                <div className="px-4 py-2 bg-neutral-950 border-t border-neutral-800 flex items-center space-x-2 overflow-x-auto text-[11px]">
                  <span className="text-neutral-500 font-medium shrink-0">Quick Topics:</span>
                  {quickPills.map((pill, i) => (
                    <button
                      key={i}
                      onClick={() => setReplyText(pill)}
                      className="px-2.5 py-1 bg-neutral-900 hover:bg-neutral-850 text-neutral-300 border border-neutral-800 rounded-lg shrink-0 transition-colors"
                    >
                      {pill}
                    </button>
                  ))}
                </div>

                {/* Chat Input */}
                <form
                  onSubmit={(e) => handleSendReply(e, currentTicket.id)}
                  className="p-3 bg-neutral-950 border-t border-neutral-800 flex items-center space-x-2"
                >
                  <input
                    type="text"
                    value={replyText}
                    onChange={(e) => setReplyText(e.target.value)}
                    placeholder="Write a message to Customer Support..."
                    className="flex-1 bg-neutral-900 border border-neutral-800 rounded-xl px-4 py-2.5 text-xs text-neutral-100 focus:outline-none focus:border-amber-500/50"
                  />
                  <button
                    type="submit"
                    disabled={replying || !replyText.trim()}
                    className="px-5 py-2.5 bg-gradient-to-r from-amber-500 to-yellow-400 hover:from-amber-400 hover:to-yellow-300 text-neutral-950 font-bold text-xs rounded-xl transition-all shadow-md shadow-amber-500/20 flex items-center space-x-1.5 disabled:opacity-50"
                  >
                    <Send className="w-4 h-4" />
                    <span>{replying ? 'Sending...' : 'Send'}</span>
                  </button>
                </form>
              </>
            ) : (
              <div className="flex-1 flex flex-col items-center justify-center p-8 text-center space-y-4 text-neutral-400">
                <LifeBuoy className="w-12 h-12 text-neutral-700" />
                <div>
                  <h3 className="text-base font-bold text-neutral-200">No Support Thread Selected</h3>
                  <p className="text-xs text-neutral-500 max-w-sm mt-1">
                    Select an existing conversation from the left or start a new support chat to connect with our team.
                  </p>
                </div>
                <button
                  onClick={() => setNewChatModalOpen(true)}
                  className="px-4 py-2 bg-amber-500 text-neutral-950 font-bold text-xs rounded-xl shadow-lg shadow-amber-500/20"
                >
                  Start New Support Chat
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* --- MODE 2: DEDICATED SUPPORT DASHBOARD FOR STAFF / ADMIN --- */}
      {viewMode === 'staff_console' && user?.role === 'admin' && (
        <div className="space-y-6">
          {notification && (
            <div
              className={`flex items-center justify-between gap-2 px-4 py-2.5 rounded-xl border text-xs ${
                notification.type === 'success'
                  ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                  : 'bg-red-500/10 border-red-500/30 text-red-300'
              }`}
            >
              <span>{notification.text}</span>
              <button
                type="button"
                onClick={() => setNotification(null)}
                className="p-0.5 hover:opacity-80"
                title="Dismiss"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
          )}

          <PushNotificationToggle label="Phone Support Alerts (Lock Screen)" />

          {/* Staff Metrics Bar */}
          <div className="grid grid-cols-2 sm:grid-cols-4 gap-4">
            <div className="bg-neutral-900 border border-neutral-800 p-4 rounded-xl text-neutral-100 space-y-1">
              <span className="text-neutral-500 text-xs">Total Conversations</span>
              <p className="text-2xl font-extrabold font-mono text-amber-400">{adminTickets.length}</p>
            </div>
            <div className="bg-neutral-900 border border-amber-500/30 p-4 rounded-xl text-neutral-100 space-y-1">
              <span className="text-neutral-500 text-xs">Open / Active</span>
              <p className="text-2xl font-extrabold font-mono text-amber-300">
                {adminTickets.filter((t) => t.status === 'Open').length}
              </p>
            </div>
            <div className="bg-neutral-900 border border-blue-500/30 p-4 rounded-xl text-neutral-100 space-y-1">
              <span className="text-neutral-500 text-xs">In Progress</span>
              <p className="text-2xl font-extrabold font-mono text-blue-400">
                {adminTickets.filter((t) => t.status === 'In Progress').length}
              </p>
            </div>
            <div className="bg-neutral-900 border border-emerald-500/30 p-4 rounded-xl text-neutral-100 space-y-1">
              <span className="text-neutral-500 text-xs">Closed / Resolved</span>
              <p className="text-2xl font-extrabold font-mono text-emerald-400">
                {adminTickets.filter((t) => t.status === 'Closed').length}
              </p>
            </div>
          </div>

          {/* Search & Filter Bar */}
          <div className="bg-neutral-900 border border-neutral-800 p-4 rounded-xl flex flex-col sm:flex-row gap-3 items-center justify-between">
            {/* Search by User Email */}
            <div className="relative w-full sm:w-80">
              <Search className="w-4 h-4 text-neutral-500 absolute left-3 top-2.5" />
              <input
                type="text"
                value={staffEmailSearch}
                onChange={(e) => setStaffEmailSearch(e.target.value)}
                placeholder="Search conversations by User Email..."
                className="w-full bg-neutral-950 border border-neutral-800 rounded-xl pl-9 pr-3 py-2 text-xs text-neutral-100 focus:outline-none focus:border-amber-500/50"
              />
            </div>

            {/* Status Filters */}
            <div className="flex items-center space-x-2 text-xs">
              <Filter className="w-3.5 h-3.5 text-neutral-500" />
              <span className="text-neutral-400">Status:</span>
              {(['all', 'Open', 'In Progress', 'Closed'] as const).map((st) => (
                <button
                  key={st}
                  onClick={() => setStaffStatusFilter(st)}
                  className={`px-3 py-1 rounded-lg font-semibold capitalize transition-all ${
                    staffStatusFilter === st
                      ? 'bg-amber-500 text-neutral-950 shadow'
                      : 'bg-neutral-950 border border-neutral-800 text-neutral-400 hover:text-neutral-200'
                  }`}
                >
                  {st}
                </button>
              ))}
            </div>
          </div>

          {/* Staff Console Split View */}
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
            {/* Left Column: All User Conversations */}
            <div className="lg:col-span-5 bg-neutral-900 border border-neutral-800 rounded-2xl p-4 shadow-xl space-y-3">
              <h3 className="font-bold text-xs text-neutral-400 uppercase tracking-wider border-b border-neutral-800 pb-2">
                User Support Queue ({filteredStaffTickets.length})
              </h3>

              {filteredStaffTickets.length === 0 ? (
                <p className="text-xs text-neutral-500 py-8 text-center">No user support chats matching query.</p>
              ) : (
                <div className="space-y-2 max-h-[550px] overflow-y-auto pr-1">
                  {filteredStaffTickets.map((t) => {
                    const isSelected = staffSelectedTicketId === t.id;
                    return (
                      <div
                        key={t.id}
                        onClick={() => setStaffSelectedTicketId(t.id)}
                        className={`p-3.5 rounded-xl border cursor-pointer transition-all space-y-2 ${
                          isSelected
                            ? 'bg-amber-500/15 border-amber-500/50 shadow-md'
                            : 'bg-neutral-950 border-neutral-800 hover:border-neutral-700'
                        }`}
                      >
                        <div className="flex justify-between items-start">
                          <div>
                            <span className="font-bold text-xs text-neutral-100 block">{t.subject}</span>
                            <span className="text-[11px] text-amber-400 font-mono font-bold block">{t.userEmail}</span>
                          </div>
                          <span
                            className={`text-[9px] font-bold uppercase px-2 py-0.5 rounded ${
                              t.status === 'Closed'
                                ? 'bg-neutral-800 text-neutral-400'
                                : t.status === 'In Progress'
                                ? 'bg-blue-500/20 text-blue-300'
                                : 'bg-amber-500/20 text-amber-300'
                            }`}
                          >
                            {t.status}
                          </span>
                        </div>

                        <p className="text-[11px] text-neutral-400 line-clamp-1">{t.message}</p>

                        <div className="flex justify-between items-center text-[10px] text-neutral-500 font-mono pt-1 border-t border-neutral-900">
                          <span>User: {t.userName}</span>
                          <span>{new Date(t.createdAt).toLocaleDateString()}</span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Right Column: Staff Real-time Reply Console */}
            <div className="lg:col-span-7 bg-neutral-900 border border-neutral-800 rounded-2xl shadow-2xl flex flex-col h-[650px] overflow-hidden">
              {currentStaffTicket ? (
                <>
                  {/* Staff Chat Room Header */}
                  <div className="p-4 bg-neutral-950 border-b border-neutral-800 flex justify-between items-center">
                    <div>
                      <div className="flex items-center space-x-2">
                        <h3 className="font-bold text-sm text-neutral-100">{currentStaffTicket.subject}</h3>
                        <span className="text-[10px] font-mono bg-amber-500/20 text-amber-300 px-2 py-0.5 rounded border border-amber-500/30">
                          #{currentStaffTicket.id}
                        </span>
                      </div>
                      <div className="flex items-center space-x-3 text-xs text-neutral-400 mt-1 font-mono">
                        <span>User: <strong className="text-amber-400">{currentStaffTicket.userEmail}</strong></span>
                        <span>•</span>
                        {/* Admin Language Target Controls */}
                        <div className="flex items-center space-x-1.5 bg-neutral-900 px-2 py-0.5 rounded-lg border border-neutral-800">
                          <Globe className="w-3 h-3 text-amber-400 shrink-0" />
                          <span className="text-[10px] text-neutral-400">Target Lang:</span>
                          <select
                            value={currentStaffTicket.userLanguage || 'English'}
                            onChange={(e) => handleUpdateLanguage(currentStaffTicket.id, e.target.value)}
                            className="bg-transparent text-amber-300 font-bold text-[11px] focus:outline-none cursor-pointer"
                          >
                            {SUPPORT_LANGUAGES.map((lang) => (
                              <option key={lang.code} value={lang.code} className="bg-neutral-900 text-white">
                                {lang.name}
                              </option>
                            ))}
                          </select>
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center space-x-2">
                      {currentStaffTicket.status !== 'Closed' ? (
                        <button
                          onClick={() => handleUpdateStatus(currentStaffTicket.id, 'Closed')}
                          className="px-3 py-1.5 bg-neutral-900 hover:bg-neutral-800 text-neutral-200 border border-neutral-700 rounded-xl text-xs font-semibold flex items-center space-x-1"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                          <span>Close Conversation</span>
                        </button>
                      ) : (
                        <button
                          onClick={() => handleUpdateStatus(currentStaffTicket.id, 'In Progress')}
                          className="px-3 py-1.5 bg-amber-500/10 text-amber-300 border border-amber-500/30 rounded-xl text-xs font-semibold flex items-center space-x-1"
                        >
                          <RefreshCw className="w-3.5 h-3.5" />
                          <span>Reopen Ticket</span>
                        </button>
                      )}
                      {confirmDeleteChatId === currentStaffTicket.id ? (
                        <div className="flex items-center space-x-1">
                          <button
                            type="button"
                            disabled={deletingChatId === currentStaffTicket.id}
                            onClick={() => handleDeleteChat(currentStaffTicket.id)}
                            className="px-2.5 py-1.5 bg-red-600 hover:bg-red-500 text-white rounded-xl text-xs font-bold disabled:opacity-50"
                          >
                            {deletingChatId === currentStaffTicket.id ? 'Deleting...' : 'Confirm'}
                          </button>
                          <button
                            type="button"
                            disabled={deletingChatId === currentStaffTicket.id}
                            onClick={() => setConfirmDeleteChatId(null)}
                            className="px-2.5 py-1.5 bg-neutral-800 hover:bg-neutral-700 text-neutral-300 rounded-xl text-xs font-semibold"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteChatId(currentStaffTicket.id)}
                          className="p-1.5 bg-red-500/10 hover:bg-red-500/20 text-red-400 border border-red-500/30 rounded-xl transition-colors"
                          title="Delete Chat"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Staff Thread Body */}
                  <div className="flex-1 overflow-y-auto p-4 space-y-3 bg-neutral-950/60">
                    {/* Opening Customer Ticket Message (Incoming User - Left Aligned in Staff Console) */}
                    {(() => {
                      const msgId = `ticket-opening-${currentStaffTicket.id}`;
                      const isShowingOriginal = showOriginals[msgId];
                      const hasTranslation =
                        currentStaffTicket.isTranslated ||
                        (currentStaffTicket.translatedMessage &&
                          currentStaffTicket.translatedMessage.trim().toLowerCase() !==
                            currentStaffTicket.message.trim().toLowerCase());
                      const displayText = isShowingOriginal
                        ? currentStaffTicket.message
                        : currentStaffTicket.translatedMessage || currentStaffTicket.message;

                      return (
                        <div className="w-full flex justify-start items-end gap-2 my-1">
                          <div
                            className="w-8 h-8 rounded-full bg-gradient-to-tr from-amber-600 via-amber-500 to-yellow-400 text-neutral-950 font-black text-xs flex items-center justify-center shrink-0 shadow-md ring-1 ring-amber-400/40"
                            title={currentStaffTicket.userName}
                          >
                            {getInitials(currentStaffTicket.userName)}
                          </div>

                          <div className="max-w-[80%] flex flex-col items-start">
                            <div className="flex items-center space-x-1.5 mb-1 px-1">
                              <span className="font-bold text-xs text-amber-300">
                                {currentStaffTicket.userName} ({currentStaffTicket.userEmail})
                              </span>
                            </div>

                            <div className="bg-neutral-900 border border-neutral-800 text-neutral-100 p-3.5 rounded-2xl rounded-bl-xs space-y-1.5 shadow-md break-words">
                              <p className="text-xs text-neutral-200 leading-relaxed whitespace-pre-wrap">{displayText}</p>

                              {hasTranslation && (
                                <div className="pt-2 border-t border-neutral-800 flex flex-wrap items-center justify-between gap-1 text-[10px]">
                                  <span className="inline-flex items-center space-x-1 text-emerald-400 font-medium bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/20">
                                    <Globe className="w-3 h-3 text-emerald-400" />
                                    <span>
                                      {isShowingOriginal
                                        ? `Original (${currentStaffTicket.originalLanguage || currentStaffTicket.userLanguage || 'Customer Language'})`
                                        : `Translated automatically to English from ${currentStaffTicket.originalLanguage || currentStaffTicket.userLanguage || 'Customer Language'}`}
                                    </span>
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => toggleShowOriginal(msgId)}
                                    className="text-neutral-400 hover:text-amber-300 underline font-mono cursor-pointer transition-colors"
                                  >
                                    {isShowingOriginal ? 'Show English Translation' : 'View Original User Message'}
                                  </button>
                                </div>
                              )}
                            </div>

                            <span className="text-[10px] text-neutral-500 font-mono mt-1 px-1">
                              {new Date(currentStaffTicket.createdAt).toLocaleString()}
                            </span>
                          </div>
                        </div>
                      );
                    })()}

                    {/* Staff & User Replies */}
                    {dedupeTicketReplies(currentStaffTicket.replies, currentStaffTicket.message, currentStaffTicket.createdAt).map((rep) => {
                      const isAdmin = isStaffSender(rep);
                      const isShowingOriginal = showOriginals[rep.id];
                      const hasTranslation =
                        !isAdmin &&
                        (rep.isTranslated ||
                          (rep.translatedMessage &&
                            rep.translatedMessage.trim().toLowerCase() !== rep.message.trim().toLowerCase()));
                      const displayText = isShowingOriginal
                        ? rep.message
                        : isAdmin
                        ? rep.message
                        : rep.translatedMessage || rep.message;
                      const userSenderName = isAdmin
                        ? 'Netbybit Support'
                        : rep.senderName &&
                          !rep.senderName.toLowerCase().includes('admin') &&
                          !rep.senderName.toLowerCase().includes('support') &&
                          rep.senderName !== 'User'
                        ? rep.senderName
                        : currentStaffTicket.userName || 'User';

                      if (isAdmin) {
                        // Staff Outgoing Reply in Staff Console (Right Aligned)
                        return (
                          <div key={rep.id} className="w-full flex justify-end items-end gap-2 my-1">
                            <div className="max-w-[80%] flex flex-col items-end">
                              <div className="flex items-center space-x-1.5 mb-1 px-1">
                                <span className="font-bold text-xs text-amber-400">Netbybit Support</span>
                                <span className="bg-amber-500/20 text-amber-300 border border-amber-500/30 px-1.5 py-0.2 text-[8px] rounded font-mono font-bold">
                                  SUPPORT
                                </span>
                              </div>

                              <div className="bg-neutral-900 border border-amber-500/40 text-neutral-100 p-3.5 rounded-2xl rounded-br-xs space-y-1.5 shadow-md break-words">
                                <p className="text-xs text-neutral-200 whitespace-pre-wrap leading-relaxed">{displayText}</p>

                                <div className="pt-1.5 border-t border-amber-500/20 text-[9px] text-amber-300/80 font-mono flex items-center space-x-1">
                                  <Globe className="w-3 h-3 text-amber-400" />
                                  <span>Auto-translates to {currentStaffTicket.userLanguage || 'Customer Language'} for customer</span>
                                </div>
                              </div>

                              <div className="flex items-center space-x-1.5 mt-1 px-1 text-[10px] text-neutral-400 font-mono">
                                <span>{new Date(rep.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                                <CheckCheck className="w-3.5 h-3.5 text-amber-400" />
                                {confirmDeleteReplyKey === `${currentStaffTicket.id}:${rep.id}` ? (
                                  <span className="inline-flex items-center gap-1 ml-1">
                                    <button
                                      type="button"
                                      disabled={deletingReplyKey === `${currentStaffTicket.id}:${rep.id}`}
                                      onClick={() => handleDeleteReply(currentStaffTicket.id, rep.id)}
                                      className="px-1.5 py-0.5 rounded bg-red-600 hover:bg-red-500 text-white text-[9px] font-bold font-sans disabled:opacity-50"
                                    >
                                      {deletingReplyKey === `${currentStaffTicket.id}:${rep.id}` ? '...' : 'Delete'}
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => setConfirmDeleteReplyKey(null)}
                                      className="px-1 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-300 text-[9px] font-sans"
                                    >
                                      Cancel
                                    </button>
                                  </span>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteReplyKey(`${currentStaffTicket.id}:${rep.id}`)}
                                    className="text-neutral-500 hover:text-red-400 p-0.5 transition-colors"
                                    title="Delete message"
                                  >
                                    <Trash2 className="w-3 h-3" />
                                  </button>
                                )}
                              </div>
                            </div>

                            <SupportAvatar size="md" />
                          </div>
                        );
                      }

                      // Incoming User Reply in Staff Console (Left Aligned)
                      return (
                        <div key={rep.id} className="w-full flex justify-start items-end gap-2 my-1">
                          <div
                            className="w-8 h-8 rounded-full bg-gradient-to-tr from-amber-600 via-amber-500 to-yellow-400 text-neutral-950 font-black text-xs flex items-center justify-center shrink-0 shadow-md ring-1 ring-amber-400/40"
                            title={userSenderName}
                          >
                            {getInitials(userSenderName)}
                          </div>

                          <div className="max-w-[80%] flex flex-col items-start">
                            <div className="flex items-center space-x-1.5 mb-1 px-1">
                              <span className="font-bold text-xs text-amber-300">{userSenderName}</span>
                            </div>

                            <div className="bg-neutral-900 border border-neutral-800 text-neutral-100 p-3.5 rounded-2xl rounded-bl-xs space-y-1.5 shadow-md break-words">
                              <p className="text-xs text-neutral-200 whitespace-pre-wrap leading-relaxed">{displayText}</p>

                              {/* Translation Badge & Toggle for User Messages in Admin View */}
                              {hasTranslation && (
                                <div className="pt-1.5 border-t border-neutral-800 flex flex-wrap items-center justify-between gap-1 text-[10px]">
                                  <span className="inline-flex items-center space-x-1 text-emerald-400 font-medium bg-emerald-500/10 px-2 py-0.5 rounded border border-emerald-500/20">
                                    <Globe className="w-3 h-3 text-emerald-400" />
                                    <span>
                                      {isShowingOriginal
                                        ? `Original (${rep.originalLanguage || currentStaffTicket.userLanguage || 'Customer Language'})`
                                        : `Translated automatically to English from ${rep.originalLanguage || currentStaffTicket.userLanguage || 'Customer Language'}`}
                                    </span>
                                  </span>
                                  <button
                                    type="button"
                                    onClick={() => toggleShowOriginal(rep.id)}
                                    className="text-neutral-400 hover:text-amber-300 underline font-mono cursor-pointer transition-colors"
                                  >
                                    {isShowingOriginal ? 'Show English Translation' : 'View Original User Message'}
                                  </button>
                                </div>
                              )}
                            </div>

                            <div className="flex items-center gap-1.5 mt-1 px-1 text-[10px] text-neutral-500 font-mono">
                              <span>{new Date(rep.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span>
                              {confirmDeleteReplyKey === `${currentStaffTicket.id}:${rep.id}` ? (
                                <span className="inline-flex items-center gap-1">
                                  <button
                                    type="button"
                                    disabled={deletingReplyKey === `${currentStaffTicket.id}:${rep.id}`}
                                    onClick={() => handleDeleteReply(currentStaffTicket.id, rep.id)}
                                    className="px-1.5 py-0.5 rounded bg-red-600 hover:bg-red-500 text-white text-[9px] font-bold font-sans disabled:opacity-50"
                                  >
                                    {deletingReplyKey === `${currentStaffTicket.id}:${rep.id}` ? '...' : 'Delete'}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => setConfirmDeleteReplyKey(null)}
                                    className="px-1 py-0.5 rounded bg-neutral-800 hover:bg-neutral-700 text-neutral-300 text-[9px] font-sans"
                                  >
                                    Cancel
                                  </button>
                                </span>
                              ) : (
                                <button
                                  type="button"
                                  onClick={() => setConfirmDeleteReplyKey(`${currentStaffTicket.id}:${rep.id}`)}
                                  className="text-neutral-500 hover:text-red-400 p-0.5 transition-colors"
                                  title="Delete message"
                                >
                                  <Trash2 className="w-3 h-3" />
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Staff Reply Form */}
                  <form
                    onSubmit={(e) => handleSendReply(e, currentStaffTicket.id)}
                    className="p-3 bg-neutral-950 border-t border-neutral-800 flex items-center space-x-2"
                  >
                    <input
                      type="text"
                      value={replyText}
                      onChange={(e) => setReplyText(e.target.value)}
                      placeholder={`Reply to ${currentStaffTicket.userEmail} (Sends email & in-app notification)...`}
                      className="flex-1 bg-neutral-900 border border-neutral-800 rounded-xl px-4 py-2.5 text-xs text-neutral-100 focus:outline-none focus:border-amber-500/50"
                    />
                    <button
                      type="submit"
                      disabled={replying || !replyText.trim()}
                      className="px-5 py-2.5 bg-amber-500 hover:bg-amber-400 text-neutral-950 font-bold text-xs rounded-xl transition-all shadow-md shadow-amber-500/20 flex items-center space-x-1.5 disabled:opacity-50"
                    >
                      <Send className="w-4 h-4" />
                      <span>{replying ? 'Sending...' : 'Reply User'}</span>
                    </button>
                  </form>
                </>
              ) : (
                <div className="flex-1 flex items-center justify-center p-8 text-neutral-500 text-xs">
                  Select a user conversation from the queue to view and reply.
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* --- NEW CHAT ROOM MODAL --- */}
      {newChatModalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 backdrop-blur-sm p-4">
          <div className="bg-neutral-900 border border-amber-500/30 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden text-neutral-100">
            <div className="flex justify-between items-center p-5 border-b border-neutral-800 bg-neutral-950">
              <div className="flex items-center space-x-2">
                <LifeBuoy className="w-5 h-5 text-amber-400" />
                <h3 className="font-bold text-amber-400 text-sm">Open Private Support Chat Room</h3>
              </div>
              <button onClick={() => setNewChatModalOpen(false)} className="text-neutral-400 hover:text-white">
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleCreateSupportChat} className="p-6 space-y-4 text-xs">
              {notification && (
                <div
                  className={`p-3 rounded-xl flex items-center space-x-2 ${
                    notification.type === 'success'
                      ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/30'
                      : 'bg-red-500/10 text-red-400 border border-red-500/30'
                  }`}
                >
                  <AlertCircle className="w-4 h-4 shrink-0" />
                  <span>{notification.text}</span>
                </div>
              )}

              {!user && (
                <div className="grid grid-cols-2 gap-3 bg-amber-500/10 border border-amber-500/30 p-3 rounded-xl">
                  <div>
                    <label className="block text-amber-300 font-bold text-[10px] uppercase mb-1">Your Name</label>
                    <input
                      type="text"
                      placeholder="e.g. Alex"
                      value={guestNameInput}
                      onChange={(e) => setGuestNameInput(e.target.value)}
                      className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3 py-2 text-xs text-neutral-100 focus:outline-none focus:border-amber-500/50"
                    />
                  </div>
                  <div>
                    <label className="block text-amber-300 font-bold text-[10px] uppercase mb-1">Your Email *</label>
                    <input
                      type="email"
                      required
                      placeholder="name@example.com"
                      value={guestEmailInput}
                      onChange={(e) => setGuestEmailInput(e.target.value)}
                      className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3 py-2 text-xs text-neutral-100 focus:outline-none focus:border-amber-500/50"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-neutral-300 font-medium mb-1">Subject / Issue Summary</label>
                <input
                  type="text"
                  required
                  value={subject}
                  onChange={(e) => setSubject(e.target.value)}
                  placeholder="e.g. Deposit confirmation or wallet connection inquiry"
                  className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-3 py-2 text-xs text-neutral-100 focus:outline-none focus:border-amber-500/50"
                />
              </div>

              <div className="grid grid-cols-3 gap-3">
                <div>
                  <label className="block text-neutral-300 font-medium mb-1">Category</label>
                  <select
                    value={category}
                    onChange={(e) => setCategory(e.target.value)}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-2.5 py-2 text-xs text-neutral-200 focus:outline-none focus:border-amber-500/50"
                  >
                    <option value="General Inquiry">General Inquiry</option>
                    <option value="Deposit / Withdrawal">Deposit / Withdrawal</option>
                    <option value="Wallet Connection">Wallet Connection</option>
                    <option value="Security & Verification">Security & Verification</option>
                  </select>
                </div>

                <div>
                  <label className="block text-neutral-300 font-medium mb-1">Priority</label>
                  <select
                    value={priority}
                    onChange={(e) => setPriority(e.target.value as any)}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-2.5 py-2 text-xs text-neutral-200 focus:outline-none focus:border-amber-500/50 capitalize"
                  >
                    <option value="low">Low Priority</option>
                    <option value="medium">Medium Priority</option>
                    <option value="high">High / Urgent</option>
                  </select>
                </div>

                <div>
                  <label className="block text-neutral-300 font-medium mb-1 flex items-center space-x-1">
                    <Globe className="w-3 h-3 text-amber-400" />
                    <span>Language</span>
                  </label>
                  <select
                    value={userPreferredLang}
                    onChange={(e) => {
                      setUserPreferredLang(e.target.value);
                      localStorage.setItem('netbybit_user_lang', e.target.value);
                    }}
                    className="w-full bg-neutral-950 border border-neutral-800 rounded-xl px-2.5 py-2 text-xs text-amber-300 font-bold focus:outline-none focus:border-amber-500/50"
                  >
                    {SUPPORT_LANGUAGES.map((lang) => (
                      <option key={lang.code} value={lang.code}>
                        {lang.name}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div>
                <label className="block text-neutral-300 font-medium mb-1">Detailed Message</label>
                <textarea
                  rows={4}
                  required
                  value={initialMessage}
                  onChange={(e) => setInitialMessage(e.target.value)}
                  placeholder="Describe your issue or question in detail. Customer support will be notified instantly..."
                  className="w-full bg-neutral-950 border border-neutral-800 rounded-xl p-3 text-xs text-neutral-100 focus:outline-none focus:border-amber-500/50"
                />
              </div>

              <div className="pt-2 flex justify-end space-x-2">
                <button
                  type="button"
                  onClick={() => setNewChatModalOpen(false)}
                  className="px-4 py-2 bg-neutral-800 hover:bg-neutral-700 text-neutral-300 rounded-xl font-semibold"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-5 py-2 bg-gradient-to-r from-amber-500 to-yellow-400 text-neutral-950 font-bold rounded-xl shadow-md shadow-amber-500/20 hover:from-amber-400 hover:to-yellow-300"
                >
                  {submitting ? 'Creating Chat...' : 'Start Support Chat'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
