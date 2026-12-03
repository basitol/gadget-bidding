import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { MessagesSquare, Search } from 'lucide-react';
import { toast } from 'sonner';
import { adminApi } from '@/api';
import { useConfirmDialog } from '@/components/ConfirmDialogProvider';
import { Chip, Note, initialsOf } from '@/components/SellerApplicationPanel';
import { PageHeader, Pagination } from '@/components/shared';
import { TabBar } from '@/components/tabs';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { friendlyTime } from '@/lib/format';
import { connectAdminSocket, joinSupportThread, leaveSupportThread } from '@/lib/socket';
import { cn } from '@/lib/utils';
import { Card } from '@/pages/hub/shared';
import { Avatar, RowsError, TintChip, errorText, primary, rowSecondary } from '@/pages/people/shared';

/**
 * /support — chats buyers and sellers start from the app (Chat with support, Contact support).
 * Open · Closed · All tabs, the list on the left, the chat on the right (design guide › Layout: tabs then
 * section cards). Live: new messages arrive over the socket, with a 15-second check as a fallback.
 */

type Status = 'open' | 'closed' | 'all';
type Role = 'all' | 'buyer' | 'seller';

const ROLES: { key: Role; label: string }[] = [
  { key: 'all', label: 'Buyers and sellers' },
  { key: 'buyer', label: 'Buyers' },
  { key: 'seller', label: 'Sellers' },
];

const PAGE_SIZE = 20;
const MAX_LENGTH = 2000;

/** Sellers go by their business name when they have one. */
const ownerName = (t: any): string =>
  (t.owner_role === 'seller' && t.user?.business_name) || t.user?.full_name || (t.owner_role === 'buyer' ? 'Buyer' : 'Seller');

const ownerContact = (t: any) => [t.user?.phone_number, t.user?.email].filter(Boolean).join(' · ');

/** Buyer in blue, seller in violet (design guide › status colours: Seller identity). */
function RoleChip({ role }: { role?: string }) {
  return role === 'buyer' ? <Chip tone="info">Buyer</Chip> : <TintChip tone="violet">Seller</TintChip>;
}

function mergeMessages(current: any[], incoming: any[]) {
  const map = new Map<string, any>();
  [...current, ...incoming].forEach(m => {
    if (m?.id) map.set(m.id, m);
  });
  return Array.from(map.values()).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
}

export function SupportPage() {
  const { confirm } = useConfirmDialog();
  const searchId = useId();
  const [status, setStatus] = useState<Status>('open');
  const [role, setRole] = useState<Role>('all');
  const [query, setQuery] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [items, setItems] = useState<any[] | null>(null);
  const [paging, setPaging] = useState({ total: 0, totalPages: 1 });
  const [counts, setCounts] = useState<{ open: number; closed: number } | null>(null);
  const [listError, setListError] = useState<unknown>(null);
  const [selected, setSelected] = useState<any | null>(null);
  const [messages, setMessages] = useState<any[] | null>(null);
  const [msgError, setMsgError] = useState<unknown>(null);
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState<'send' | 'close' | null>(null);
  const selectedIdRef = useRef<string | null>(null);

  const filters = useMemo(() => ({ role, search }), [role, search]);

  const load = useCallback(
    async (silent = false) => {
      if (!silent) setListError(null);
      try {
        const [list, open, closed] = await Promise.all([
          adminApi.supportThreads({ ...filters, status, page, limit: PAGE_SIZE }),
          adminApi.supportThreads({ ...filters, status: 'open', page: 1, limit: 1 }),
          adminApi.supportThreads({ ...filters, status: 'closed', page: 1, limit: 1 }),
        ]);
        setItems(list.data || []);
        setPaging({
          total: list.pagination?.total || 0,
          totalPages: list.pagination?.totalPages || list.pagination?.total_pages || 1,
        });
        setCounts({ open: open.pagination?.total || 0, closed: closed.pagination?.total || 0 });
        setListError(null);
      } catch (err) {
        // A failed background check keeps what's on screen.
        if (!silent) setListError(err);
      }
    },
    [filters, status, page]
  );

  const refreshMessages = useCallback(async (threadId: string) => {
    try {
      const res = await adminApi.supportMessages(threadId);
      if (selectedIdRef.current === threadId) setMessages(prev => mergeMessages(prev ?? [], res.data || []));
    } catch {
      // The next check tries again.
    }
  }, []);

  useEffect(() => {
    load();
  }, [load]);

  // Live inbox: socket first, a check every 15 seconds in case it dropped.
  useEffect(() => {
    const socket = connectAdminSocket();
    const onMessage = (payload: { thread_id: string; message: any }) => {
      if (!payload?.message?.id) return;
      load(true);
      if (payload.thread_id === selectedIdRef.current) {
        setMessages(prev => mergeMessages(prev ?? [], [payload.message]));
      }
    };
    socket?.on('support:message', onMessage);
    const poll = setInterval(() => {
      load(true);
      if (selectedIdRef.current) refreshMessages(selectedIdRef.current);
    }, 15000);
    return () => {
      socket?.off('support:message', onMessage);
      clearInterval(poll);
    };
  }, [load, refreshMessages]);

  // Leave the chat's live room when the page closes.
  useEffect(
    () => () => {
      if (selectedIdRef.current) leaveSupportThread(selectedIdRef.current);
    },
    []
  );

  const openThread = async (thread: any) => {
    if (thread.id === selectedIdRef.current) return;
    if (selectedIdRef.current) leaveSupportThread(selectedIdRef.current);
    selectedIdRef.current = thread.id;
    setSelected(thread);
    setMessages(null);
    setMsgError(null);
    setReply('');
    joinSupportThread(thread.id);
    try {
      const res = await adminApi.supportMessages(thread.id);
      if (selectedIdRef.current !== thread.id) return;
      setMessages(res.data || []);
      // Reading it clears the new-message count on the server; match it here.
      setItems(prev => prev?.map(t => (t.id === thread.id ? { ...t, admin_unread_count: 0 } : t)) ?? prev);
    } catch (err) {
      if (selectedIdRef.current === thread.id) setMsgError(err);
    }
  };

  const sendReply = async () => {
    const text = reply.trim();
    if (!selected || !text || busy) return;
    setBusy('send');
    try {
      const res = await adminApi.replySupport(selected.id, text);
      const message = (res as any).data;
      if (message?.id) setMessages(prev => mergeMessages(prev ?? [], [message]));
      else await refreshMessages(selected.id);
      setReply('');
      load(true);
    } catch (err) {
      toast.error(`Your reply didn’t send. ${errorText(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const closeThread = async () => {
    if (!selected) return;
    const ok = await confirm({
      title: `Close the chat with ${ownerName(selected)}?`,
      description: 'It moves to Closed. If they write again, their chat shows up in Open.',
      confirmLabel: 'Close chat',
    });
    if (!ok) return;
    setBusy('close');
    try {
      await adminApi.closeSupport(selected.id);
      setSelected((s: any) => (s?.id === selected.id ? { ...s, status: 'closed' } : s));
      await load(true);
      toast.success('Chat closed. It’s in Closed now.');
    } catch (err) {
      toast.error(`The chat didn’t close. ${errorText(err)}`);
    } finally {
      setBusy(null);
    }
  };

  const applySearch = (value: string) => {
    setSearch(value.trim());
    setPage(1);
  };

  return (
    <div className="pb-16">
      <PageHeader
        title="Support chats"
        description="Buyers and sellers who message us from the app. Reply here: buyers get it in the app and by email, sellers in the app."
        path="/support"
      />

      <TabBar
        label="Chats by status"
        className="mb-6"
        active={status}
        onSelect={key => {
          setStatus(key);
          setPage(1);
        }}
        items={[
          { key: 'open', label: 'Open', count: counts?.open ?? null },
          { key: 'closed', label: 'Closed', count: counts?.closed ?? null },
          { key: 'all', label: 'All', count: counts ? counts.open + counts.closed : null },
        ]}
        right={
          <div className="flex flex-wrap items-center gap-2">
            <Select
              value={role}
              onValueChange={v => {
                setRole(v as Role);
                setPage(1);
              }}
            >
              <SelectTrigger aria-label="Who" className="h-10 w-[180px] rounded-[12px] border-line bg-white text-[14px]">
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" className="z-[100] bg-white">
                {ROLES.map(r => (
                  <SelectItem key={r.key} value={r.key}>
                    {r.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <div className="relative w-full sm:w-[260px]">
              <Label htmlFor={searchId} className="sr-only">
                Search chats
              </Label>
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-faint" aria-hidden />
              <Input
                id={searchId}
                type="search"
                value={query}
                maxLength={100}
                onChange={e => {
                  setQuery(e.target.value);
                  if (!e.target.value) applySearch('');
                }}
                onKeyDown={e => e.key === 'Enter' && applySearch(query)}
                placeholder="Name, phone, email or order"
                className="h-10 rounded-[12px] border-line bg-white pl-9 text-[14px] placeholder:text-faint"
              />
            </div>
          </div>
        }
      />

      <div className="grid items-start gap-6 lg:grid-cols-[minmax(320px,400px)_minmax(0,1fr)]">
        <Card
          icon={<MessagesSquare className="size-5 text-[#0E8B8A]" aria-hidden />}
          tint="bg-[#E6F7F7]"
          title="Chats"
          description="Newest message first."
        >
          {listError && !items ? (
            <RowsError error={listError} onRetry={() => load()} what="the chats" />
          ) : !items ? (
            <div className="flex flex-col gap-3 px-6 py-5" aria-busy aria-label="Loading chats">
              {Array.from({ length: 5 }, (_, i) => (
                <Skeleton key={i} className="h-[72px] rounded-[12px]" />
              ))}
            </div>
          ) : items.length === 0 ? (
            <p className="px-6 py-10 text-center text-[14px] text-slate">
              {search
                ? `Nothing found for “${search}”.`
                : status === 'open'
                  ? 'No open chats. When someone messages support, it shows up here.'
                  : status === 'closed'
                    ? 'No closed chats yet.'
                    : 'No chats yet.'}
            </p>
          ) : (
            <ul className="divide-y divide-line" aria-label="Chats">
              {items.map(t => (
                <ChatRow key={t.id} t={t} on={t.id === selected?.id} onOpen={() => openThread(t)} />
              ))}
            </ul>
          )}
          {items && paging.totalPages > 1 ? (
            <Pagination page={page} totalPages={paging.totalPages} total={paging.total} limit={PAGE_SIZE} onChange={setPage} />
          ) : null}
        </Card>

        {selected ? (
          <Conversation
            key={selected.id}
            thread={selected}
            messages={messages}
            error={msgError}
            onRetry={() => {
              const t = selected;
              selectedIdRef.current = null;
              openThread(t);
            }}
            reply={reply}
            onReply={setReply}
            busy={busy}
            onSend={sendReply}
            onClose={closeThread}
          />
        ) : (
          <section className="gb-elev flex flex-col items-center gap-3 rounded-[24px] border border-white/80 bg-white/90 px-6 py-16 text-center">
            <span className="grid size-10 place-items-center rounded-[12px] bg-[#E6F7F7]">
              <MessagesSquare className="size-5 text-[#0E8B8A]" aria-hidden />
            </span>
            <p className="text-[16px] text-ink">Pick a chat to read it and reply.</p>
          </section>
        )}
      </div>
    </div>
  );
}

/** One chat in the list: who, what they said last, when, and how many messages are new. */
function ChatRow({ t, on, onOpen }: { t: any; on: boolean; onOpen: () => void }) {
  const name = ownerName(t);
  const unread = Number(t.admin_unread_count) || 0;
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-current={on || undefined}
        className={cn(
          'flex w-full gap-3 px-6 py-4 text-left transition-colors duration-150 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-blue-brand',
          on ? 'bg-blue-tint' : 'hover:bg-fill'
        )}
      >
        {/* A white ring keeps a blue avatar visible on the selected (Blue 50) row. */}
        <span className={cn('h-fit rounded-full', on && 'ring-2 ring-white')}>
          <Avatar name={name} seed={t.user_id || t.id} />
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-1">
          <span className="flex items-center gap-2">
            <span className="min-w-0 flex-1 truncate text-[16px] font-medium text-ink">{name}</span>
            {unread > 0 ? <Chip tone="warn">{unread} new</Chip> : null}
          </span>
          {t.subject && t.subject !== 'Support' ? (
            <span className="truncate text-[14px] font-medium text-ink">{t.subject}</span>
          ) : null}
          <span className="line-clamp-2 text-[14px] text-slate">{t.last_message_preview || 'No messages yet.'}</span>
          <span className="text-[13px] text-slate">
            {[
              t.owner_role === 'buyer' ? 'Buyer' : 'Seller',
              t.order?.order_number,
              friendlyTime(t.last_message_at),
              t.status === 'closed' ? 'Closed' : null,
            ]
              .filter(Boolean)
              .join(' · ')}
          </span>
        </span>
      </button>
    </li>
  );
}

/** The open chat: who it is, the order it's about, the messages and the reply box. */
function Conversation({
  thread,
  messages,
  error,
  onRetry,
  reply,
  onReply,
  busy,
  onSend,
  onClose,
}: {
  thread: any;
  messages: any[] | null;
  error: unknown;
  onRetry: () => void;
  reply: string;
  onReply: (v: string) => void;
  busy: 'send' | 'close' | null;
  onSend: () => void;
  onClose: () => void;
}) {
  const name = ownerName(thread);
  const contact = ownerContact(thread);
  const isBuyer = thread.owner_role === 'buyer';
  const open = thread.status === 'open';
  const replyId = useId();
  const hintId = useId();
  const scroller = useRef<HTMLDivElement>(null);

  // Keep the newest message in view as messages arrive.
  useEffect(() => {
    const el = scroller.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages?.length]);

  return (
    <Card
      icon={<span className={cn('text-[14px] font-medium', isBuyer ? 'text-blue-press' : 'text-[#7C68E8]')}>{initialsOf(name)}</span>}
      tint={isBuyer ? 'bg-blue-tint' : 'bg-[#F5F2FF]'}
      title={name}
      description={contact || undefined}
      right={
        <>
          <RoleChip role={thread.owner_role} />
          {open ? (
            <Button variant="outline" className={rowSecondary} disabled={!!busy} onClick={onClose}>
              {busy === 'close' ? 'Closing…' : 'Close chat'}
            </Button>
          ) : (
            <Chip tone="neutral">Closed</Chip>
          )}
        </>
      }
    >
      {thread.order?.order_number ? (
        <div className="flex flex-wrap items-baseline gap-x-2 border-b border-line px-6 py-3 text-[14px]">
          <span className="text-slate">About</span>
          <Link
            to={`/orders?search=${encodeURIComponent(thread.order.order_number)}`}
            className="font-medium text-blue-press hover:underline focus-visible:outline-2 focus-visible:outline-blue-brand"
          >
            Order {thread.order.order_number}
          </Link>
          {thread.order.title ? <span className="min-w-0 truncate text-slate">· {thread.order.title}</span> : null}
        </div>
      ) : null}

      <div
        ref={scroller}
        role="log"
        aria-label={`Messages with ${name}`}
        className="flex h-[clamp(300px,calc(var(--gb-page-h,100svh)-520px),600px)] flex-col gap-4 overflow-y-auto overscroll-contain px-6 py-5"
      >
        {error ? (
          <Note tone="danger" title="The messages didn’t load.">
            <span className="text-slate">{errorText(error)}</span>{' '}
            <button type="button" onClick={onRetry} className="font-medium text-blue-press hover:underline">
              Try again
            </button>
          </Note>
        ) : !messages ? (
          Array.from({ length: 3 }, (_, i) => (
            <Skeleton key={i} className={cn('h-16 w-2/3 rounded-[14px]', i % 2 ? 'self-end' : 'self-start')} />
          ))
        ) : messages.length === 0 ? (
          <p className="m-auto text-[14px] text-slate">No messages in this chat yet.</p>
        ) : (
          messages.map(m => {
            const ours = m.sender?.role === 'admin';
            return (
              <div key={m.id} className={cn('flex max-w-[85%] flex-col gap-1', ours ? 'items-end self-end' : 'items-start self-start')}>
                <span className="text-[13px] text-slate">
                  {ours ? `Our team${m.sender?.full_name ? ` · ${m.sender.full_name}` : ''}` : m.sender?.full_name || name} ·{' '}
                  {friendlyTime(m.created_at)}
                </span>
                <p
                  className={cn(
                    'whitespace-pre-wrap break-words rounded-[14px] px-4 py-2.5 text-[16px] leading-6 text-ink',
                    ours ? 'bg-blue-tint' : 'bg-fill'
                  )}
                >
                  {m.body}
                </p>
              </div>
            );
          })
        )}
      </div>

      {open ? (
        <form
          className="flex flex-col gap-2 border-t border-line px-6 py-4"
          onSubmit={e => {
            e.preventDefault();
            onSend();
          }}
        >
          <Label htmlFor={replyId} className="text-[14px] font-medium text-ink">
            Reply
          </Label>
          <Textarea
            id={replyId}
            value={reply}
            maxLength={MAX_LENGTH}
            aria-describedby={hintId}
            onChange={e => onReply(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                onSend();
              }
            }}
            rows={3}
            className="min-h-[96px] rounded-[12px] border-line bg-white text-[16px] leading-6 focus-visible:border-blue-brand"
          />
          <div className="flex flex-wrap items-center gap-3">
            <p id={hintId} className="min-w-0 flex-1 text-[13px] text-slate">
              {isBuyer ? 'They get it in the app and by email.' : 'They get it in the app.'} Ctrl or ⌘ + Enter sends it.
              {reply.length > MAX_LENGTH - 200 ? ` ${(MAX_LENGTH - reply.length).toLocaleString('en-NG')} characters left.` : ''}
            </p>
            <Button type="submit" className={primary} disabled={!!busy || !reply.trim()}>
              {busy === 'send' ? 'Sending…' : 'Send reply'}
            </Button>
          </div>
        </form>
      ) : (
        <div className="border-t border-line px-6 py-4">
          <p className="rounded-[12px] bg-fill px-4 py-3 text-[14px] text-ink">
            This chat is closed. If they write again, their chat shows up in Open.
          </p>
        </div>
      )}
    </Card>
  );
}

