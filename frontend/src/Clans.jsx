import { useCallback, useEffect, useRef, useState } from 'react';
import {
  cancelClanRequest, createClan, createClanEvent, decideClanRequest, getClanMessages, getClans, getMyClan,
  inviteToClan, joinClan, kickFromClan, transferClan, leaveClan, searchClanCandidates, sendClanMessage,
} from './api.js';
import Avatar, { displayName } from './Avatar.jsx';
import Predictions from './Predictions.jsx';
import { burst } from './Fx.jsx';

const fmt = (n) => Number(n).toLocaleString('ru-RU');
const fmtTime = (iso) => new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

const ERRORS = {
  bad_name: 'Название — от 3 до 32 символов',
  bad_description: 'Описание слишком длинное',
  level_too_low: 'Не хватает уровня удара',
  already_member: 'Игрок уже состоит в клане',
  name_taken: 'Такое название уже занято',
  insufficient_funds: 'Недостаточно монет',
  community_not_found: 'Клан не найден или распущен',
  community_full: 'В клане нет мест',
  not_member: 'Ты не состоишь в этом клане',
  has_open_events: 'Сначала подведи итог или отмени открытые прогнозы клана',
  not_owner: 'Это может только глава клана',
  cannot_transfer_self: 'Ты и так глава клана',
  request_not_found: 'Заявка уже обработана',
  user_not_found: 'Игрок не найден',
  bad_text: 'Пустое сообщение',
  too_many_events: 'Слишком много открытых прогнозов: сначала подведи итог по старым',
  bad_title: 'Вопрос — от 3 до 200 символов',
  bad_options: 'Нужно 2–6 разных вариантов',
  bad_deadline: 'Время приёма ставок должно быть в будущем',
  db_error: 'Ошибка сервера, попробуй ещё раз',
};
const errText = (e) => ERRORS[e.message] || 'Не получилось, попробуй ещё раз';

const card = 'rounded-2xl bg-slate-800/70 p-4';
const input = 'w-full rounded-lg bg-slate-950 px-3 py-2.5 text-white outline-none ring-1 ring-slate-700 focus:ring-yellow-400/70';
const btnMain = 'rounded-xl bg-yellow-400 py-2.5 font-semibold text-slate-950 active:bg-yellow-300 disabled:opacity-50';
const btnSoft = 'rounded-lg bg-slate-700/60 px-3 py-1.5 text-sm text-slate-200 active:bg-slate-600 disabled:opacity-50';

function Badge({ isPrivate }) {
  return (
    <span className={`shrink-0 rounded-md px-2 py-0.5 text-xs ${isPrivate ? 'bg-amber-500/20 text-amber-300' : 'bg-emerald-500/20 text-emerald-300'}`}>
      {isPrivate ? 'закрытый' : 'открытый'}
    </span>
  );
}

function PlayerRow({ user, children, note }) {
  return (
    <div className="flex items-center gap-3 rounded-xl bg-slate-900/70 px-3 py-2">
      <Avatar user={user} className="h-8 w-8" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-sm">{displayName(user)}</p>
        {note && <p className="text-xs text-slate-400">{note}</p>}
      </div>
      {children}
    </div>
  );
}

// ---------- без клана: приглашения, поиск, создание ----------
function Browse({ onJoined }) {
  const [data, setData] = useState(null);
  const [q, setQ] = useState('');
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [form, setForm] = useState({ name: '', description: '', isPrivate: false });
  const [creating, setCreating] = useState(false);

  const load = useCallback(async (term = '') => {
    try {
      setData(await getClans(term));
    } catch {
      setMsg({ ok: false, text: 'Не удалось загрузить кланы' });
    }
  }, []);

  useEffect(() => {
    const t = setTimeout(() => load(q.trim()), q ? 400 : 0);
    return () => clearTimeout(t);
  }, [q, load]);

  const act = async (fn, okText) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fn();
      if (r?.status === 'joined' || r?.id) {
        burst(null);
        onJoined();
        return;
      }
      setMsg({ ok: true, text: okText });
      await load(q.trim());
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
    }
  };

  if (!data) return <p className="mt-6 text-center text-sm text-slate-500">{msg?.text ?? 'Загрузка…'}</p>;
  const canCreate = data.myLevel >= data.minLevel;

  return (
    <div className="mt-4 space-y-4 pb-4">
      {msg && <p className={`text-center text-sm ${msg.ok ? 'text-emerald-300' : 'text-red-400'}`}>{msg.text}</p>}

      {data.invites.length > 0 && (
        <div className={card}>
          <p className="font-semibold text-yellow-300">Тебя пригласили</p>
          <div className="mt-2 space-y-2">
            {data.invites.map((c) => (
              <div key={c.id} className="rounded-xl bg-slate-900/70 p-3">
                <p className="font-semibold">{c.name} <span className="text-xs text-slate-400">· {fmt(c.membersCount)} уч.</span></p>
                <div className="mt-2 flex gap-2">
                  <button type="button" disabled={busy} className={`${btnMain} flex-1 py-2 text-sm`}
                    onClick={() => act(() => joinClan(c.id))}>Вступить</button>
                  <button type="button" disabled={busy} className={btnSoft}
                    onClick={() => act(() => cancelClanRequest(c.id), 'Приглашение отклонено')}>Отказаться</button>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      <div className={card}>
        {creating ? (
          <>
            <p className="font-semibold">Новый клан</p>
            <input className={`${input} mt-3`} placeholder="Название (3–32 символа)" maxLength={32}
              value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} />
            <textarea className={`${input} mt-2 h-20 resize-none`} placeholder="Описание (необязательно)" maxLength={300}
              value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            <div className="mt-2 grid grid-cols-2 gap-2 text-sm">
              {[[false, 'Открытый', 'вступает любой'], [true, 'Закрытый', 'по заявке или приглашению']].map(([v, label, hint]) => (
                <button key={label} type="button" onClick={() => setForm({ ...form, isPrivate: v })}
                  className={`rounded-xl px-3 py-2 text-left ${form.isPrivate === v ? 'bg-yellow-400/20 ring-1 ring-yellow-400' : 'bg-slate-900/70'}`}>
                  <span className="block font-semibold">{label}</span>
                  <span className="text-xs text-slate-400">{hint}</span>
                </button>
              ))}
            </div>
            {data.price > 0 && <p className="mt-2 text-xs text-slate-400">Создание стоит {fmt(data.price)} монет.</p>}
            <div className="mt-3 flex gap-2">
              <button type="button" disabled={busy || form.name.trim().length < 3} className={`${btnMain} flex-1`}
                onClick={() => act(() => createClan(form.name.trim(), form.description.trim(), form.isPrivate))}>
                Создать
              </button>
              <button type="button" className={btnSoft} onClick={() => setCreating(false)}>Отмена</button>
            </div>
          </>
        ) : canCreate ? (
          <button type="button" className={`${btnMain} fx-shine w-full`} onClick={() => setCreating(true)}>Создать свой клан</button>
        ) : (
          <p className="text-center text-sm text-slate-400">
            Создать свой клан можно с <b className="text-yellow-300">{data.minLevel} уровня удара</b> (у тебя {data.myLevel}).
            Прокачай удар на главном экране — или вступи в клан ниже.
          </p>
        )}
      </div>

      <input className={input} placeholder="Поиск клана по названию" value={q} maxLength={32}
        onChange={(e) => setQ(e.target.value)} />

      {data.clans.length === 0 && (
        <p className="text-center text-sm text-slate-500">{q ? 'Ничего не нашлось' : 'Кланов пока нет — создай первый!'}</p>
      )}
      <div className="space-y-2">
        {data.clans.map((c) => {
          const requested = data.requested.includes(c.id);
          return (
            <div key={c.id} className={card}>
              <div className="flex items-start justify-between gap-3">
                <p className="font-semibold leading-snug">{c.name}</p>
                <Badge isPrivate={c.isPrivate} />
              </div>
              {c.description && <p className="mt-1 break-words text-sm text-slate-400">{c.description}</p>}
              <div className="mt-3 flex items-center justify-between gap-3">
                <span className="text-xs text-slate-400">Участников: {fmt(c.membersCount)}</span>
                {requested ? (
                  <button type="button" disabled={busy} className={btnSoft}
                    onClick={() => act(() => cancelClanRequest(c.id), 'Заявка отозвана')}>Заявка отправлена · отозвать</button>
                ) : (
                  <button type="button" disabled={busy} className="rounded-lg bg-yellow-400 px-4 py-1.5 text-sm font-semibold text-slate-950 active:bg-yellow-300 disabled:opacity-50"
                    onClick={() => act(() => joinClan(c.id), 'Заявка отправлена главе клана')}>
                    {c.isPrivate ? 'Подать заявку' : 'Вступить'}
                  </button>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
}

// ---------- чат ----------
function Chat({ active }) {
  const [messages, setMessages] = useState([]);
  const [text, setText] = useState('');
  const [error, setError] = useState(null);
  const [sending, setSending] = useState(false);
  const lastId = useRef(0);
  const box = useRef(null);

  const poll = useCallback(async () => {
    try {
      const r = await getClanMessages(lastId.current);
      if (r.messages.length) {
        lastId.current = r.messages[r.messages.length - 1].id;
        setMessages((m) => [...m, ...r.messages].slice(-200));
      }
      setError(null);
    } catch {
      setError('Нет связи с чатом');
    }
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    poll();
    const t = setInterval(poll, 4000);
    return () => clearInterval(t);
  }, [active, poll]);

  useEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [messages.length]);

  const send = async () => {
    const value = text.trim();
    if (!value) return;
    setSending(true);
    try {
      await sendClanMessage(value);
      setText('');
      await poll();
    } catch (e) {
      setError(e.status === 429 ? 'Слишком часто, подожди немного' : errText(e));
    } finally {
      setSending(false);
    }
  };

  return (
    <div className="mt-3">
      <div ref={box} className="h-[50vh] space-y-2 overflow-y-auto rounded-2xl bg-slate-900/60 p-3">
        {messages.length === 0 && <p className="mt-6 text-center text-sm text-slate-500">Сообщений пока нет. Напиши первым!</p>}
        {messages.map((m) => (
          <div key={m.id} className={`fx-pop flex gap-2 ${m.isMe ? 'flex-row-reverse' : ''}`}>
            <Avatar user={m.user} className="h-7 w-7 shrink-0" />
            <div className={`max-w-[75%] rounded-2xl px-3 py-2 text-sm ${m.isMe ? 'bg-yellow-400/20' : 'bg-slate-800'}`}>
              {!m.isMe && <p className="text-xs font-semibold text-yellow-300">{displayName(m.user)}</p>}
              <p className="whitespace-pre-wrap break-words">{m.text}</p>
              <p className="mt-0.5 text-right text-[10px] text-slate-500">{fmtTime(m.createdAt)}</p>
            </div>
          </div>
        ))}
      </div>
      {error && <p className="mt-2 text-center text-xs text-red-400">{error}</p>}
      <div className="mt-2 flex gap-2">
        <input className={input} placeholder="Сообщение клану" maxLength={500} value={text}
          onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && send()} />
        <button type="button" disabled={sending || !text.trim()} className={`${btnMain} px-4`} onClick={send}>➤</button>
      </div>
    </div>
  );
}

// ---------- прогнозы клана ----------
const HOURS = [1, 3, 6, 12, 24, 48, 72];

function ClanBets({ active, balance, onBalance, isOwner }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState({ title: '', options: ['', ''], hours: 24 });
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const create = async () => {
    const options = form.options.map((o) => o.trim()).filter(Boolean);
    setBusy(true);
    setMsg(null);
    try {
      await createClanEvent({
        title: form.title.trim(),
        options,
        deadline: new Date(Date.now() + form.hours * 3600_000).toISOString(),
      });
      setForm({ title: '', options: ['', ''], hours: 24 });
      setOpen(false);
      setMsg({ ok: true, text: 'Прогноз создан' });
      burst(null);
      setReloadKey((k) => k + 1);
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-3 space-y-3 pb-4">
      {isOwner && (
        <div className={card}>
          {open ? (
            <>
              <p className="font-semibold">Новый прогноз клана</p>
              <input className={`${input} mt-3`} placeholder="Вопрос, например: кто выиграет матч?" maxLength={200}
                value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
              <p className="mt-3 text-xs text-slate-400">Варианты ответа (2–6)</p>
              <div className="mt-1 space-y-2">
                {form.options.map((o, i) => (
                  <input key={i} className={input} placeholder={`Вариант ${i + 1}`} maxLength={100} value={o}
                    onChange={(e) => setForm({ ...form, options: form.options.map((x, j) => (j === i ? e.target.value : x)) })} />
                ))}
              </div>
              <div className="mt-2 flex gap-2">
                {form.options.length < 6 && (
                  <button type="button" className={btnSoft} onClick={() => setForm({ ...form, options: [...form.options, ''] })}>+ вариант</button>
                )}
                {form.options.length > 2 && (
                  <button type="button" className={btnSoft} onClick={() => setForm({ ...form, options: form.options.slice(0, -1) })}>− вариант</button>
                )}
              </div>
              <p className="mt-3 text-xs text-slate-400">Приём ставок, часов</p>
              <div className="mt-1 flex flex-wrap gap-2">
                {HOURS.map((h) => (
                  <button key={h} type="button" onClick={() => setForm({ ...form, hours: h })}
                    className={`rounded-lg px-3 py-1.5 text-sm ${form.hours === h ? 'bg-yellow-400 font-semibold text-slate-950' : 'bg-slate-900/70 text-slate-300'}`}>
                    {h}
                  </button>
                ))}
              </div>
              <p className="mt-3 text-xs text-slate-500">
                Ставки участников складываются в общий банк, угадавшие делят его пропорционально ставкам.
                Итог подводишь ты после окончания приёма ставок, а участники оценивают его честность.
                Если на победивший вариант никто не ставил — всем возврат.
              </p>
              <div className="mt-3 flex gap-2">
                <button type="button" disabled={busy || form.title.trim().length < 3} className={`${btnMain} flex-1`} onClick={create}>
                  Создать прогноз
                </button>
                <button type="button" className={btnSoft} onClick={() => setOpen(false)}>Отмена</button>
              </div>
            </>
          ) : (
            <button type="button" className={`${btnMain} fx-shine w-full`} onClick={() => setOpen(true)}>+ Новый прогноз</button>
          )}
        </div>
      )}
      {msg && <p className={`text-center text-sm ${msg.ok ? 'text-emerald-300' : 'text-red-400'}`}>{msg.text}</p>}
      <Predictions scope="clan" active={active} balance={balance} onBalance={onBalance} reloadKey={reloadKey} />
    </div>
  );
}

// ---------- участники ----------
function Members({ data, reload, onLeft }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null);
  const [q, setQ] = useState('');
  const [found, setFound] = useState([]);
  const [confirm, setConfirm] = useState(null); // { kind: 'kick' | 'transfer' | 'leave', user? }
  const isOwner = data.role === 'owner';

  useEffect(() => {
    if (!isOwner || q.trim().length < 2) {
      setFound([]);
      return undefined;
    }
    const t = setTimeout(() => searchClanCandidates(q.trim()).then((r) => setFound(r.users)).catch(() => setFound([])), 400);
    return () => clearTimeout(t);
  }, [q, isOwner]);

  const act = async (fn, okText, after) => {
    setBusy(true);
    setMsg(null);
    try {
      const r = await fn();
      setMsg({ ok: true, text: typeof okText === 'function' ? okText(r) : okText });
      setConfirm(null);
      if (after) after();
      else await reload();
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
    }
  };

  const memberIds = new Set(data.members.map((m) => m.user?.id));
  const invitedIds = new Set(data.invited.map((u) => u.id));

  return (
    <div className="mt-3 space-y-3 pb-4">
      {msg && <p className={`text-center text-sm ${msg.ok ? 'text-emerald-300' : 'text-red-400'}`}>{msg.text}</p>}

      {isOwner && data.requests.length > 0 && (
        <div className={card}>
          <p className="font-semibold text-yellow-300">Заявки на вступление · {data.requests.length}</p>
          <div className="mt-2 space-y-2">
            {data.requests.map((u) => (
              <PlayerRow key={u.id} user={u}>
                <button type="button" disabled={busy} className="rounded-lg bg-emerald-500/20 px-3 py-1.5 text-sm font-semibold text-emerald-300 ring-1 ring-emerald-500/40"
                  onClick={() => act(() => decideClanRequest(u.id, true), `${displayName(u)} теперь в клане`)}>Принять</button>
                <button type="button" disabled={busy} className={btnSoft}
                  onClick={() => act(() => decideClanRequest(u.id, false), 'Заявка отклонена')}>✕</button>
              </PlayerRow>
            ))}
          </div>
        </div>
      )}

      {isOwner && (
        <div className={card}>
          <p className="font-semibold">Пригласить игрока</p>
          <input className={`${input} mt-2`} placeholder="Имя или @ник" maxLength={32} value={q} onChange={(e) => setQ(e.target.value)} />
          <div className="mt-2 space-y-2">
            {found.filter((u) => !memberIds.has(u.id)).map((u) => (
              <PlayerRow key={u.id} user={u}>
                {invitedIds.has(u.id) ? (
                  <span className="text-xs text-slate-400">приглашён</span>
                ) : (
                  <button type="button" disabled={busy} className="rounded-lg bg-yellow-400 px-3 py-1.5 text-sm font-semibold text-slate-950"
                    onClick={() => act(() => inviteToClan(u.id), (r) => (r.status === 'joined' ? `${displayName(u)} вступил в клан` : 'Приглашение отправлено'))}>
                    Пригласить
                  </button>
                )}
              </PlayerRow>
            ))}
          </div>
          {data.invited.length > 0 && (
            <p className="mt-2 text-xs text-slate-400">Ждут ответа: {data.invited.map(displayName).join(', ')}</p>
          )}
        </div>
      )}

      <div className={card}>
        <p className="font-semibold">Участники · {data.members.length}</p>
        {isOwner && (
          <p className="mt-1 text-xs text-slate-400">
            {confirm?.kind === 'transfer'
              ? `Передать главенство: ${displayName(confirm.user)}? Ты останешься в клане обычным участником, а открытые прогнозы клана перейдут новому главе.`
              : '👑 — передать главенство участнику'}
          </p>
        )}
        <div className="mt-2 space-y-2">
          {data.members.map((m) => (
            <PlayerRow key={m.user?.id} user={m.user} note={m.role === 'owner' ? '👑 глава клана' : m.isMe ? 'это ты' : null}>
              {isOwner && !m.isMe && (
                confirm?.user?.id === m.user.id && confirm.kind === 'kick' ? (
                  <button type="button" disabled={busy} className="rounded-lg bg-red-500/80 px-3 py-1.5 text-sm font-semibold text-white"
                    onClick={() => act(() => kickFromClan(m.user.id), `${displayName(m.user)} исключён`)}>Точно?</button>
                ) : confirm?.user?.id === m.user.id && confirm.kind === 'transfer' ? (
                  <>
                    <button type="button" disabled={busy} className="rounded-lg bg-yellow-400 px-3 py-1.5 text-sm font-semibold text-slate-950"
                      onClick={() => act(() => transferClan(m.user.id), `👑 ${displayName(m.user)} теперь глава клана`)}>Да, передать</button>
                    <button type="button" className={btnSoft} onClick={() => setConfirm(null)}>✕</button>
                  </>
                ) : (
                  <>
                    <button type="button" className={btnSoft} title="Сделать главой" onClick={() => setConfirm({ kind: 'transfer', user: m.user })}>👑</button>
                    <button type="button" className={btnSoft} onClick={() => setConfirm({ kind: 'kick', user: m.user })}>Исключить</button>
                  </>
                )
              )}
            </PlayerRow>
          ))}
        </div>
      </div>

      {confirm?.kind === 'leave' ? (
        <div className={card}>
          <p className="text-sm text-slate-300">
            {isOwner && data.members.length > 1
              ? 'Выйти из клана? Главой станет самый давний участник.'
              : isOwner ? 'Ты последний участник — клан будет распущен.' : 'Выйти из клана?'}
          </p>
          <div className="mt-3 flex gap-2">
            <button type="button" disabled={busy} className="flex-1 rounded-xl bg-red-500/80 py-2.5 font-semibold text-white disabled:opacity-50"
              onClick={() => act(leaveClan, 'Ты вышел из клана', onLeft)}>Выйти</button>
            <button type="button" className={btnSoft} onClick={() => setConfirm(null)}>Остаться</button>
          </div>
        </div>
      ) : (
        <button type="button" className="w-full rounded-xl bg-slate-800/70 py-2.5 text-sm text-red-300 active:bg-slate-700"
          onClick={() => setConfirm({ kind: 'leave' })}>Выйти из клана</button>
      )}
    </div>
  );
}

// ---------- вкладка ----------
export default function Clans({ active, balance, onBalance }) {
  const [mine, setMine] = useState(undefined); // undefined — загрузка, null — без клана
  const [view, setView] = useState('chat');
  const [loadError, setLoadError] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await getMyClan();
      setMine(r.clan ? r : null);
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, []);

  useEffect(() => {
    if (!active) return undefined;
    load();
    const t = setInterval(load, 30000); // заявки, новые участники, исключение
    return () => clearInterval(t);
  }, [active, load]);

  return (
    <div className="h-full overflow-y-auto px-4 py-6 text-white">
      <h1 className="text-center text-xl font-bold">{mine?.clan ? mine.clan.name : 'Кланы'}</h1>
      {mine === undefined && (
        <p className="mt-6 text-center text-sm text-slate-500">{loadError ? 'Не удалось загрузить' : 'Загрузка…'}</p>
      )}

      {mine === null && (
        <>
          <p className="mt-2 text-center text-sm text-slate-400">
            Объединяйся с друзьями: общий чат и свои прогнозы внутри клана.
          </p>
          <Browse onJoined={load} />
        </>
      )}

      {mine?.clan && (
        <>
          <p className="mt-2 flex items-center justify-center gap-2 text-sm text-slate-400">
            <Badge isPrivate={mine.clan.isPrivate} />
            <span>{fmt(mine.clan.membersCount)} уч.</span>
            {mine.role === 'owner' && <span className="text-yellow-300">· ты глава</span>}
          </p>
          {mine.clan.description && <p className="mt-2 break-words text-center text-sm text-slate-400">{mine.clan.description}</p>}

          <div className="sub-tabs mt-4" role="tablist">
            {[
              ['chat', 'Чат'],
              ['bets', 'Прогнозы'],
              ['members', <>Участники{mine.requests.length > 0 && <> · {mine.requests.length} <span className="fx-badge-pulse">🔔</span></>}</>],
            ].map(([id, label]) => (
              <button key={id} type="button" role="tab" aria-selected={view === id}
                onClick={() => setView(id)} className={`sub-tab ${view === id ? 'is-active' : ''}`}>
                {label}
              </button>
            ))}
          </div>

          {view === 'chat' && <Chat active={active} />}
          {view === 'bets' && (
            <ClanBets active={active} balance={balance} onBalance={onBalance} isOwner={mine.role === 'owner'} />
          )}
          {view === 'members' && <Members data={mine} reload={load} onLeft={() => { setView('chat'); load(); }} />}
        </>
      )}
    </div>
  );
}
