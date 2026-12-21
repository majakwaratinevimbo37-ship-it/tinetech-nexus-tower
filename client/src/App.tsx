import { FormEvent, KeyboardEvent, ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { io, Socket } from 'socket.io-client';

type Deliverable = { title: string; department: string; agent: string; status: string; output?: string; error?: string };
type Order = {
  id: string; title: string; department: string; priority: string; status: string; progress: number;
  owner: string; createdAt: string; result?: string; error?: string; deliverables?: Deliverable[];
};
type ChatMessage = { id: string; role: 'user' | 'assistant'; content: string; orderIds: string[]; at: string };
type Brain = { model: string; configured: boolean; state: string; activeTasks: number; queueDepth: number; completedTasks: number; failedTasks: number; workers: number; workersBusy?: number; database?: string; lastError: string | null };
type Dept = { id: string; name: string; headcount: number; working: number };
type ActiveWorker = { id: string; name: string; role: string; department: string; task?: string };
type Workforce = { total: number; working: number; completedAssignments: number; departments: Dept[]; active: ActiveWorker[] };

const API = (import.meta.env.VITE_API_URL || '').replace(/\/+$/, '');
const TOKEN_KEY = 'nexus_admin_token';

const deptColor: Record<string, string> = {
  exec: '#e8c170', engineering: '#4fd1c5', product: '#a78bfa', sales: '#f6ad55', marketing: '#f687b3', support: '#63b3ed',
  people: '#9ae6b4', finance: '#ecc94b', legal: '#cbd5e0', operations: '#81e6d9', data: '#7f9cf5', webops: '#fc8181', innovation: '#d6bcfa'
};

const starters = [
  'Write a proposal for a $500 photography website',
  'Plan a launch campaign for TineTech in Harare',
  'Draft 5 Instagram posts about our web design service',
  'Review my pricing: what should a 5-page business site cost?'
];

async function api<T>(path: string, token: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API}${path}`, {
    ...init,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}`, ...(init?.headers || {}) }
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok && !(body && (body as any).reply)) throw new Error((body as any).error || `Request failed (${res.status})`);
  return body as T;
}

function inline(text: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|_[^_]+_)/g);
  return parts.map((part, i) => {
    if (/^\*\*[^*]+\*\*$/.test(part)) return <strong key={i}>{part.slice(2, -2)}</strong>;
    if (/^`[^`]+`$/.test(part)) return <code key={i}>{part.slice(1, -1)}</code>;
    if (/^_[^_]+_$/.test(part)) return <em key={i}>{part.slice(1, -1)}</em>;
    return part;
  });
}

function Markdown({ text }: { text: string }) {
  const lines = text.split('\n');
  const out: ReactNode[] = [];
  let list: ReactNode[] = [];
  let code: string[] | null = null;
  const flush = () => { if (list.length) { out.push(<ul key={`u${out.length}`}>{list}</ul>); list = []; } };
  lines.forEach((raw, i) => {
    if (raw.trim().startsWith('```')) {
      if (code) { out.push(<pre key={`c${i}`}>{code.join('\n')}</pre>); code = null; } else { flush(); code = []; }
      return;
    }
    if (code) { code.push(raw); return; }
    const line = raw.trimEnd();
    const bullet = line.match(/^\s*(?:[-*]|\d+[.)])\s+(.*)$/);
    if (bullet) { list.push(<li key={i}>{inline(bullet[1])}</li>); return; }
    flush();
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) { out.push(<h4 key={i}>{inline(heading[2])}</h4>); return; }
    if (line.trim()) out.push(<p key={i}>{inline(line)}</p>);
  });
  flush();
  if (code) out.push(<pre key="cend">{(code as string[]).join('\n')}</pre>);
  return <div className="md">{out}</div>;
}

function statusLabel(status: string) {
  return ({ queued: 'Queued', assigned: 'Planning', in_progress: 'Working', review: 'Done (check)', done: 'Done', blocked: 'Blocked' } as Record<string, string>)[status] || status;
}

function TaskCard({ order }: { order: Order }) {
  const [open, setOpen] = useState(false);
  const finished = order.status === 'done' || order.status === 'review';
  const crew = (order.deliverables || []).filter(d => d.agent && !/specialist \d+$/.test(d.agent));
  return (
    <div className={`task ${order.status}`}>
      <div className="task-head">
        <span className="dot" style={{ background: deptColor[order.department] || '#4fd1c5' }} />
        <span className="task-title">{order.title}</span>
        <span className="task-status">{statusLabel(order.status)}</span>
      </div>
      {!finished && order.status !== 'blocked' && (
        <div className="bar"><div style={{ width: `${Math.max(4, order.progress)}%` }} /></div>
      )}
      <div className="task-owner">{order.owner}</div>
      {crew.length > 0 && (
        <div className="crew">
          {crew.map((d, i) => (
            <span key={i} className={`chip ${d.status}`} title={d.title}>{d.agent.split(' (')[0]}</span>
          ))}
        </div>
      )}
      {order.status === 'blocked' && order.error && <div className="task-error">{order.error}</div>}
      {finished && order.result && (
        <>
          <Markdown text={order.result} />
          {(order.deliverables || []).length > 0 && (
            <button className="link" onClick={() => setOpen(!open)}>{open ? 'Hide' : 'Show'} each worker's draft</button>
          )}
          {open && (order.deliverables || []).map((d, i) => (
            <details key={i} className="deliverable">
              <summary>{d.agent} — {d.title}</summary>
              {d.output ? <Markdown text={d.output} /> : <p className="muted">{d.error || 'No output'}</p>}
            </details>
          ))}
        </>
      )}
    </div>
  );
}

function Gate({ onToken }: { onToken: (t: string) => void }) {
  const [value, setValue] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true); setError('');
    try {
      await api('/api/brain/status', value.trim());
      localStorage.setItem(TOKEN_KEY, value.trim());
      onToken(value.trim());
    } catch {
      setError('That key did not work. Check it and try again.');
    } finally { setBusy(false); }
  }
  return (
    <div className="gate">
      <form onSubmit={submit}>
        <div className="logo">N</div>
        <h1>Nexus</h1>
        <p>TineTech's central brain. 1,000 workers, one mind.</p>
        <input type="password" placeholder="Command center key" value={value} onChange={e => setValue(e.target.value)} autoFocus />
        <button disabled={busy || value.trim().length < 32}>{busy ? 'Checking...' : 'Enter'}</button>
        {error && <div className="err">{error}</div>}
      </form>
    </div>
  );
}

export default function App() {
  const [token, setToken] = useState(() => localStorage.getItem(TOKEN_KEY) || sessionStorage.getItem(TOKEN_KEY) || '');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [orders, setOrders] = useState<Record<string, Order>>({});
  const [brain, setBrain] = useState<Brain | null>(null);
  const [workforce, setWorkforce] = useState<Workforce | null>(null);
  const [draft, setDraft] = useState('');
  const [thinking, setThinking] = useState(false);
  const [panel, setPanel] = useState(false);
  const [notice, setNotice] = useState('');
  const endRef = useRef<HTMLDivElement>(null);
  const socketRef = useRef<Socket | null>(null);

  const upsert = (o: Order) => setOrders(prev => ({ ...prev, [o.id]: o }));
  const addMessage = (m: ChatMessage) => setMessages(prev => prev.some(x => x.id === m.id) ? prev : [...prev, m]);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    Promise.all([
      api<ChatMessage[]>('/api/chat', token),
      api<Order[]>('/api/work-orders', token),
      api<Brain>('/api/brain/status', token),
      api<Workforce>('/api/workforce', token)
    ]).then(([chat, list, b, w]) => {
      if (cancelled) return;
      setMessages(chat);
      setOrders(Object.fromEntries(list.map(o => [o.id, o])));
      setBrain(b); setWorkforce(w);
    }).catch(err => {
      if (/auth/i.test(String(err.message))) { localStorage.removeItem(TOKEN_KEY); setToken(''); }
      else setNotice(String(err.message));
    });

    const socket = io(API || window.location.origin, { auth: { token }, transports: ['websocket', 'polling'] });
    socketRef.current = socket;
    socket.on('work-order:created', upsert);
    socket.on('work-order:update', upsert);
    socket.on('brain:status', (b: Brain) => setBrain(prev => ({ ...(prev || {} as Brain), ...b })));
    socket.on('workforce:update', setWorkforce);
    socket.on('chat:message', addMessage);
    socket.on('connect_error', () => setNotice('Reconnecting to Nexus...'));
    socket.on('connect', () => setNotice(''));
    return () => { cancelled = true; socket.disconnect(); };
  }, [token]);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages.length, thinking]);

  const thinkingRef = useRef(false);
  thinkingRef.current = thinking;

  useEffect(() => {
    const last = messages[messages.length - 1];
    if (thinking && last && last.role === 'assistant') setThinking(false);
  }, [messages, thinking]);

  useEffect(() => {
    if (!thinking || !token) return;
    // Fallback in case the live connection drops: poll for the reply.
    const timer = setInterval(async () => {
      try {
        const chat = await api<ChatMessage[]>('/api/chat', token);
        setMessages(prev => {
          const local = prev.filter(m => m.id.startsWith('local-'));
          const merged = [...chat];
          for (const m of local) if (!chat.some(c => c.role === 'user' && c.content === m.content)) merged.push(m);
          return merged;
        });
        const list = await api<Order[]>('/api/work-orders', token);
        setOrders(Object.fromEntries(list.map(o => [o.id, o])));
      } catch { /* keep waiting */ }
    }, 5000);
    const giveUp = setTimeout(() => { if (thinkingRef.current) { setThinking(false); setNotice('Nexus is taking a while. The reply will appear here when it is ready.'); } }, 240000);
    return () => { clearInterval(timer); clearTimeout(giveUp); };
  }, [thinking, token]);

  async function send(text: string) {
    const message = text.trim();
    if (!message || thinking) return;
    setDraft(''); setThinking(true); setNotice('');
    const temp: ChatMessage = { id: `local-${Date.now()}`, role: 'user', content: message, orderIds: [], at: new Date().toISOString() };
    setMessages(prev => [...prev, temp]);
    try {
      const res = await api<{ user: ChatMessage }>('/api/chat', token, { method: 'POST', body: JSON.stringify({ message }) });
      setMessages(prev => {
        const withoutTemp = prev.filter(m => m.id !== temp.id);
        return withoutTemp.some(m => m.id === res.user.id) ? withoutTemp : [...withoutTemp, res.user];
      });
    } catch (err) {
      setThinking(false);
      setNotice(err instanceof Error ? err.message : 'Something went wrong');
      setMessages(prev => prev.filter(m => m.id !== temp.id));
      setDraft(message);
    }
  }

  function onKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void send(draft); }
  }

  const busy = workforce?.working ?? brain?.workersBusy ?? 0;
  const runningOrders = useMemo(() => Object.values(orders).filter(o => ['queued', 'assigned', 'in_progress'].includes(o.status)), [orders]);

  if (!token) return <Gate onToken={setToken} />;

  return (
    <div className="shell">
      <header>
        <div className="brand"><div className="logo sm">N</div><div><b>Nexus</b><span>TineTech command center</span></div></div>
        <button className="pill" onClick={() => setPanel(!panel)}>
          <span className={`live ${busy > 0 ? 'on' : ''}`} />{busy > 0 ? `${busy} working` : 'Team ready'} · {workforce?.total ?? 1000}
        </button>
      </header>

      <div className="body">
        <main>
          <div className="thread">
            {messages.length === 0 && (
              <div className="empty">
                <div className="logo lg">N</div>
                <h2>What should the team work on?</h2>
                <p>Talk to Nexus like a person. Ask a question, or give it real work and it will hand it to the right workers, then bring the answer back here.</p>
                <div className="starters">{starters.map(s => <button key={s} onClick={() => send(s)}>{s}</button>)}</div>
              </div>
            )}
            {messages.map(m => (
              <div key={m.id} className={`msg ${m.role}`}>
                <div className="bubble"><Markdown text={m.content} /></div>
                {m.orderIds?.map(id => orders[id] && <TaskCard key={id} order={orders[id]} />)}
              </div>
            ))}
            {thinking && <div className="msg assistant"><div className="bubble typing"><i /><i /><i /></div></div>}
            <div ref={endRef} />
          </div>
          {notice && <div className="notice">{notice}</div>}
          <form className="composer" onSubmit={e => { e.preventDefault(); void send(draft); }}>
            <textarea value={draft} onChange={e => setDraft(e.target.value)} onKeyDown={onKey} placeholder="Message Nexus..." rows={1} />
            <button disabled={!draft.trim() || thinking} aria-label="Send">&#10148;</button>
          </form>
        </main>

        <aside className={panel ? 'open' : ''}>
          <h3>Workforce</h3>
          <div className="stats">
            <div><b>{workforce?.total ?? 1000}</b><span>workers</span></div>
            <div><b>{busy}</b><span>working now</span></div>
            <div><b>{workforce?.completedAssignments ?? 0}</b><span>jobs done</span></div>
          </div>
          <div className="grid">
            {(workforce?.departments || []).flatMap(d =>
              Array.from({ length: d.headcount }, (_, i) => (
                <span key={`${d.id}${i}`} style={{ background: i < d.working ? deptColor[d.id] : undefined }} className={i < d.working ? 'busy' : ''} />
              ))
            )}
          </div>
          <div className="depts">
            {(workforce?.departments || []).map(d => (
              <div key={d.id}><span className="dot" style={{ background: deptColor[d.id] }} />{d.name}<em>{d.working}/{d.headcount}</em></div>
            ))}
          </div>
          {(workforce?.active || []).length > 0 && (
            <>
              <h3>On the job</h3>
              <div className="active">
                {workforce!.active.map(w => <div key={w.id}><b>{w.name}</b><span>{w.role}</span><em>{w.task}</em></div>)}
              </div>
            </>
          )}
          {runningOrders.length > 0 && <p className="muted">{runningOrders.length} task{runningOrders.length > 1 ? 's' : ''} in progress</p>}
          <h3>Brain</h3>
          <div className="brain">
            <div>Model<em>{brain?.model || '...'}</em></div>
            <div>Status<em>{brain?.state || '...'}</em></div>
            <div>Database<em>{brain?.database || '...'}</em></div>
            <div>Finished<em>{brain?.completedTasks ?? 0}</em></div>
          </div>
          {brain?.lastError && <p className="task-error">{brain.lastError}</p>}
          <button className="link" onClick={() => { localStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(TOKEN_KEY); setToken(''); }}>Sign out</button>
        </aside>
      </div>
    </div>
  );
}
