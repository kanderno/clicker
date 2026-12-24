import { useCallback, useEffect, useState } from 'react';
import {
  getClanEvents, getEvents, getFreeBets, getFriendBets, getMyBets, inviteToFriendBet, placeBet, placeFreeBet,
  resolveClanEvent, resolveFriendBet, searchFriends, voteEvent,
} from './api.js';
import Avatar, { displayName } from './Avatar.jsx';
import Coin from './Coin.jsx';
import FriendBets from './FriendBets.jsx';
import { CountUp, Countdown, LiveValue, burst } from './Fx.jsx';

const fmt = (n) => Number(n).toLocaleString('ru-RU');
const fmtDate = (iso) =>
  new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

const ERRORS = {
  event_closed: 'Ставки на это событие уже закрыты',
  event_not_found: 'Событие не найдено',
  free_bet_unavailable: 'Эта бесплатная ставка уже недоступна',
  bad_option: 'Такого варианта нет',
  insufficient_funds: 'Недостаточно монет',
  other_option: 'Ты уже поставил на другой вариант этого события',
  bad_amount: 'Введи целое число больше нуля',
  not_member: 'Ставить могут только участники клана',
  not_invited: 'Ставить могут только приглашённые',
  clan_free_bet: 'Здесь бесплатные ставки не используются',
  event_not_finished: 'Итог можно подвести только после окончания приёма ставок',
  not_owner: 'Это может только глава клана',
  not_creator: 'Это может только создатель прогноза',
  already_voted: 'Ты уже оценил этот итог',
  cannot_vote: 'Оценить итог могут только участники',
  too_many_invites: 'Слишком много приглашений',
  db_error: 'Ошибка сервера, попробуй ещё раз',
};
const errText = (e) => ERRORS[e.message] || 'Не получилось, проверь сумму и попробуй ещё раз';

// Открытый банк: после моей ставки x на вариант i банк T + x, на варианте S_i + x.
// Выплата при победе = (моя ставка) × (T + x) / (S_i + x), округление вверх, как на сервере.
export function poolPreview(ev, optionId, x) {
  const opt = ev.options.find((o) => o.id === optionId);
  if (!opt || !(x > 0)) return null;
  const mine = ev.myBet?.optionId === optionId ? ev.myBet.amount : 0;
  const total = ev.totalPool + x;
  const onOption = opt.pool + x;
  const stake = mine + x;
  const payout = Math.ceil((stake * total) / onOption);
  return { coef: Math.round((total / onOption) * 100) / 100, payout, profit: payout - stake };
}

// «99% честно · 12 итогов»: рейтинг создателя прогноза.
function TruthBadge({ creator }) {
  if (!creator) return null;
  const t = creator.truth;
  const pct = t.fairPct;
  const cls = pct === null ? 'text-slate-400' : pct >= 80 ? 'text-emerald-300' : pct >= 50 ? 'text-amber-300' : 'text-red-300';
  return (
    <div className="mt-2 flex items-center gap-2 text-xs">
      <Avatar user={creator} className="h-5 w-5" />
      <span className="truncate text-slate-300">{displayName(creator)}</span>
      <span className={`shrink-0 rounded-md bg-slate-900/70 px-2 py-0.5 ${cls}`}>
        {pct === null ? 'нет оценок' : `${pct}% честно`} · {fmt(t.settled)} итогов
      </span>
    </div>
  );
}

// Создатель зовёт друзей в свой прогноз.
function InvitePanel({ eventId }) {
  const [q, setQ] = useState('');
  const [found, setFound] = useState([]);
  const [done, setDone] = useState({}); // userId -> 'invited' | 'already'
  const [error, setError] = useState(null);

  useEffect(() => {
    if (q.trim().length < 2) {
      setFound([]);
      return undefined;
    }
    const t = setTimeout(() => searchFriends(q.trim()).then((r) => setFound(r.users)).catch(() => setFound([])), 400);
    return () => clearTimeout(t);
  }, [q]);

  const invite = async (u) => {
    setError(null);
    try {
      const r = await inviteToFriendBet(eventId, u.id);
      setDone((d) => ({ ...d, [u.id]: r.status }));
    } catch (e) {
      setError(errText(e));
    }
  };

  return (
    <div className="mt-2">
      <input value={q} onChange={(e) => setQ(e.target.value)} maxLength={32} placeholder="Имя или @ник друга"
        className="w-full rounded-lg bg-slate-950 px-3 py-2 text-sm text-white outline-none ring-1 ring-slate-700 focus:ring-yellow-400/70" />
      <div className="mt-2 space-y-1.5">
        {found.map((u) => (
          <div key={u.id} className="flex items-center gap-2 rounded-lg bg-slate-950/60 px-2 py-1.5">
            <Avatar user={u} className="h-6 w-6" />
            <span className="min-w-0 flex-1 truncate text-sm">{displayName(u)}</span>
            {done[u.id] ? (
              <span className="text-xs text-emerald-300">{done[u.id] === 'already' ? 'уже приглашён' : 'приглашён ✓'}</span>
            ) : (
              <button type="button" onClick={() => invite(u)}
                className="rounded-md bg-yellow-400 px-2.5 py-1 text-xs font-semibold text-slate-950 active:bg-yellow-300">
                Пригласить
              </button>
            )}
          </div>
        ))}
      </div>
      {error && <p className="mt-1 text-xs text-red-400">{error}</p>}
    </div>
  );
}

// scope: 'global' — вкладка «Прогнозы» целиком (общие / с друзьями / мои ставки);
// 'friends' и 'clan' — встроенный список прогнозов игроков (без фрибетов; итог подводит создатель).
// reloadKey — перезагрузить список (после создания прогноза).
export default function Predictions({ active, balance, onBalance, scope = 'global', reloadKey = 0 }) {
  const embedded = scope !== 'global';
  const [events, setEvents] = useState(null);
  const [sel, setSel] = useState(null); // { eventId, optionId }
  const [amount, setAmount] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState(null); // { eventId, ok, text }
  const [loadError, setLoadError] = useState(false);
  const [history, setHistory] = useState([]);
  const [freeBets, setFreeBets] = useState([]);
  const [view, setView] = useState('events'); // 'events' | 'friends' | 'mine'
  const [settle, setSettle] = useState(null); // { eventId, optionId } — создатель подтверждает итог (optionId null = отмена)
  const [inviteFor, setInviteFor] = useState(null); // id прогноза, куда создатель зовёт друзей

  const load = useCallback(async () => {
    try {
      if (embedded) {
        const r = await (scope === 'clan' ? getClanEvents() : getFriendBets());
        setEvents(r.events);
        onBalance(r.balance);
      } else {
        const [ev, mine, fb] = await Promise.all([getEvents(), getMyBets(), getFreeBets()]);
        setEvents(ev.events);
        setHistory(mine.bets);
        setFreeBets(fb.freeBets);
        onBalance(mine.balance); // выплаты по закрытым событиям приходят на сервере: обновляем кошелёк
      }
      setLoadError(false);
    } catch {
      setLoadError(true);
    }
  }, [onBalance, embedded, scope]);

  // Обновляем при открытии вкладки и каждые 20 секунд, пока она открыта.
  useEffect(() => {
    if (!active) return undefined;
    load();
    const t = setInterval(load, 20000);
    return () => clearInterval(t);
  }, [active, load, reloadKey]);

  const run = async (eventId, fn, okText) => {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      setMsg({ eventId, ok: true, text: okText });
      await load();
      return true;
    } catch (e) {
      setMsg({ eventId, ok: false, text: errText(e) });
      return false;
    } finally {
      setBusy(false);
    }
  };

  const confirmSettle = async () => {
    const { eventId, optionId } = settle;
    const resolve = scope === 'clan' ? resolveClanEvent : resolveFriendBet;
    const okText = optionId
      ? 'Итог подведён. Если на победивший вариант никто не ставил — всем вернули ставки.'
      : 'Прогноз отменён, ставки возвращены';
    if (await run(eventId, () => resolve(eventId, optionId), okText)) setSettle(null);
  };

  const vote = async (eventId, fair, el) => {
    if (await run(eventId, () => voteEvent(eventId, fair), 'Спасибо, оценка учтена')) burst(el, { count: 18 });
  };

  const submit = async (e) => {
    const btn = e?.currentTarget;
    const value = Number(amount);
    if (!sel || !Number.isInteger(value) || value <= 0) {
      setMsg({ eventId: sel?.eventId, ok: false, text: ERRORS.bad_amount });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const r = await placeBet(sel.eventId, sel.optionId, value);
      onBalance(r.balance);
      setMsg({ eventId: sel.eventId, ok: true, text: `Ставка принята: всего ${fmt(r.myStake)}` });
      burst(btn, { kind: 'coins' });
      setSel(null);
      setAmount('');
      await load();
    } catch (e) {
      setMsg({ eventId: sel.eventId, ok: false, text: errText(e) });
      if (e.message === 'event_closed') load();
    } finally {
      setBusy(false);
    }
  };

  const submitFree = async (freeBetId) => {
    if (!sel) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await placeFreeBet(sel.eventId, sel.optionId, freeBetId);
      setMsg({ eventId: sel.eventId, ok: true, text: `Бесплатная ставка принята: всего ${fmt(r.myStake)}` });
      setSel(null);
      setAmount('');
      await load();
    } catch (e) {
      setMsg({ eventId: sel.eventId, ok: false, text: errText(e) });
      if (e.message === 'event_closed' || e.message === 'free_bet_unavailable') load();
    } finally {
      setBusy(false);
    }
  };

  const emptyText = scope === 'clan'
    ? 'В клане пока нет прогнозов.'
    : scope === 'friends'
      ? 'Пока пусто. Создай прогноз и позови друзей — или дождись приглашения.'
      : 'Пока нет событий. Загляни позже.';

  const list = (
    <>
      {view === 'events' && freeBets.length > 0 && (
        <p className="mt-2 text-center text-xs text-emerald-300">
          Бесплатных ставок: {freeBets.length} (выбери вариант и используй их)
        </p>
      )}

      {events === null && !loadError && <p className="mt-6 text-center text-sm text-slate-500">Загрузка…</p>}
      {loadError && <p className="mt-6 text-center text-sm text-red-400">Не удалось загрузить события</p>}
      {events?.length === 0 && <p className="mt-6 text-center text-sm text-slate-500">{emptyText}</p>}

      <div className="mt-4 space-y-4 pb-4">
        {events?.map((ev, idx) => {
          const closed = ev.status !== 'open';
          const mine = ev.myBet;
          const panelOpen = sel?.eventId === ev.id && ev.bettingOpen;
          const stake = Number(amount);
          const validStake = Number.isInteger(stake) && stake > 0;
          // Кэф: фиксированный — выплата известна сразу; открытый банк — прикидка с учётом моей ставки.
          const fixedOdds = panelOpen && ev.payoutMode === 'odds'
            ? ev.options.find((o) => o.id === sel.optionId)?.multiplier ?? null
            : null;
          const preview = panelOpen && ev.payoutMode === 'pool' && validStake ? poolPreview(ev, sel.optionId, stake) : null;
          return (
            <div key={ev.id} style={{ '--i': idx }} className={`fx-rise rounded-2xl bg-slate-800/70 p-4 ${closed ? 'opacity-80' : ''}`}>
              <div className="flex items-start justify-between gap-3">
                <p className="font-semibold leading-snug">{ev.title}</p>
                {closed && (
                  <span className={`shrink-0 rounded-md px-2 py-0.5 text-xs ${
                    ev.status === 'cancelled' || ev.refunded ? 'bg-red-500/20 text-red-300' : 'bg-slate-600/40 text-slate-300'}`}>
                    {ev.status === 'cancelled' ? 'отменено' : ev.refunded ? 'возврат' : 'завершено'}
                  </span>
                )}
              </div>
              <TruthBadge creator={ev.creator} />
              {ev.description && <p className="mt-1 text-sm text-slate-400">{ev.description}</p>}
              <p className={`mt-2 text-xs ${ev.bettingOpen || closed ? 'text-slate-500' : 'text-amber-400'}`}>
                {ev.bettingOpen && <><Countdown deadline={ev.deadline} />{' '}</>}
                {ev.bettingOpen
                  ? `до ${fmtDate(ev.deadline)}`
                  : closed
                    ? (ev.refunded || ev.status === 'cancelled' ? 'Ставки возвращены' : 'Событие закрыто')
                    : 'Ставки закрыты, ждём результат'}
                {' · '}банк: {fmt(ev.totalPool)}
                {ev.payoutMode === 'odds' && <span className="text-yellow-300"> · фикс. коэффициент</span>}
              </p>

              <div className="mt-3 space-y-2">
                {ev.options.map((o) => {
                  const isMine = mine?.optionId === o.id;
                  const isWinner = ev.winningOptionId === o.id;
                  const locked = !ev.bettingOpen || (mine && !isMine);
                  const selected = sel?.eventId === ev.id && sel.optionId === o.id;
                  return (
                    <button
                      key={o.id}
                      type="button"
                      disabled={locked}
                      onClick={() => {
                        setSel(selected ? null : { eventId: ev.id, optionId: o.id });
                        setMsg(null);
                      }}
                      className={`flex w-full items-center justify-between rounded-xl px-3 py-2.5 text-left text-sm
                        ${selected ? 'bg-yellow-400/20 ring-1 ring-yellow-400' : isMine || isWinner ? 'bg-emerald-500/15 ring-1 ring-emerald-500/50' : 'bg-slate-900/70'} ${isWinner ? 'fx-winner' : ''}
                        ${locked && !isWinner && !isMine ? 'opacity-50' : locked ? '' : 'active:bg-slate-700'}`}
                    >
                      <span>
                        {isWinner ? '✓ ' : ''}{o.title}
                        {isMine && (
                          <span className="ml-2 text-xs text-emerald-300">
                            твоя ставка {fmt(mine.amount)}
                            {mine.freeAmount > 0 ? ` (бесплатно ${fmt(mine.freeAmount)})` : ''}
                          </span>
                        )}
                      </span>
                      <span className="shrink-0 pl-3 text-right text-xs tabular-nums text-slate-400">
                        {fmt(o.pool)}
                        <span className="ml-2 text-yellow-300">
                          <LiveValue value={o.multiplier ?? null}>
                            {o.multiplier ? `x${o.multiplier}` : ev.payoutMode === 'pool' ? 'x—' : ''}
                          </LiveValue>
                        </span>
                      </span>
                    </button>
                  );
                })}
              </div>

              {mine && ev.bettingOpen && (
                <p className="mt-2 text-xs text-slate-500">Можно докинуть монет только на свой вариант.</p>
              )}
              {mine && closed && mine.payout !== null && (
                <p className={`mt-2 text-xs ${
                  ev.refunded || ev.status === 'cancelled' ? 'text-amber-300' : mine.payout > 0 ? 'text-emerald-300' : 'text-red-300'}`}>
                  {ev.refunded || ev.status === 'cancelled'
                    ? 'Твоя ставка вернулась'
                    : mine.payout > 0
                      ? `Ты выиграл: +${fmt(mine.payout)}`
                      : `Ставка не сыграла: −${fmt(mine.amount - mine.freeAmount)}`}
                </p>
              )}

              {panelOpen && (
                <div className="mt-3 rounded-xl bg-slate-900/70 p-3">
                  <input
                    type="text"
                    inputMode="numeric"
                    value={amount}
                    onChange={(e) => setAmount(e.target.value.replace(/\D/g, '').slice(0, 12))}
                    placeholder="Сумма ставки"
                    className="w-full rounded-lg bg-slate-950 px-3 py-2.5 text-white outline-none ring-1 ring-slate-700 focus:ring-yellow-400/70"
                  />
                  <div className="mt-2 flex gap-2 text-xs">
                    {[10, 100, 1000].map((v) => (
                      <button key={v} type="button" onClick={() => setAmount(String(v))}
                        className="rounded-lg bg-slate-700/60 px-3 py-1.5 text-slate-300 active:bg-slate-600">
                        {fmt(v)}
                      </button>
                    ))}
                    <button type="button" onClick={() => setAmount(String(balance))}
                      className="rounded-lg bg-slate-700/60 px-3 py-1.5 text-slate-300 active:bg-slate-600">
                      всё
                    </button>
                  </div>
                  {fixedOdds && (
                    <p className="mt-2 text-xs text-slate-400">
                      Коэффициент <span className="text-yellow-300">x{fixedOdds}</span>
                      {validStake && <> · выплата при победе: <span className="text-yellow-300">{fmt(Math.floor(stake * fixedOdds))}</span></>}
                    </p>
                  )}
                  {preview && (
                    <p className="mt-2 text-xs text-slate-400">
                      С твоей ставкой коэффициент <span className="text-yellow-300">x{preview.coef}</span>
                      {' · '}при победе: <span className="text-yellow-300">{fmt(preview.payout)}</span>
                      {preview.profit > 0 && <span className="text-emerald-300"> (+{fmt(preview.profit)})</span>}
                      <span className="block text-slate-500">Пока предварительно: коэффициент меняется, пока другие ставят.</span>
                    </p>
                  )}

                  <button type="button" disabled={busy} onClick={submit}
                    className="fx-shine mt-3 w-full rounded-xl bg-yellow-400 py-2.5 font-semibold text-slate-950 active:bg-yellow-300 disabled:opacity-50">
                    Поставить
                  </button>

                  {freeBets.length > 0 && (
                    <div className="mt-3 border-t border-slate-700/60 pt-3">
                      <p className="text-xs text-slate-400">Или бесплатная ставка (монеты не списываются):</p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {freeBets.map((f) => (
                          <button key={f.id} type="button" disabled={busy} onClick={() => submitFree(f.id)}
                            className="rounded-lg bg-emerald-500/20 px-3 py-2 text-sm font-semibold text-emerald-300 ring-1 ring-emerald-500/40 active:bg-emerald-500/30 disabled:opacity-50">
                            Бесплатно {fmt(f.amount)}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              )}

              {scope === 'friends' && ev.isCreator && ev.bettingOpen && (
                <div className="mt-3 rounded-xl bg-slate-900/70 p-3 text-xs">
                  <button type="button" onClick={() => setInviteFor(inviteFor === ev.id ? null : ev.id)}
                    className="font-semibold text-yellow-300">
                    {inviteFor === ev.id ? '▾ Пригласить друзей' : '▸ Пригласить друзей'}
                  </button>
                  {inviteFor === ev.id && <InvitePanel eventId={ev.id} />}
                </div>
              )}

              {embedded && ev.isCreator && ev.status === 'open' && (
                <div className="mt-3 rounded-xl bg-slate-900/70 p-3 text-xs">
                  {settle?.eventId === ev.id ? (
                    <>
                      <p className="text-slate-300">
                        {settle.optionId
                          ? <>Победил вариант <b className="text-yellow-300">«{ev.options.find((o) => o.id === settle.optionId)?.title}»</b>? Банк разделят угадавшие, отменить будет нельзя.</>
                          : 'Отменить прогноз? Все ставки вернутся игрокам.'}
                      </p>
                      <div className="mt-2 flex gap-2">
                        <button type="button" disabled={busy} onClick={confirmSettle}
                          className="flex-1 rounded-lg bg-yellow-400 py-2 font-semibold text-slate-950 active:bg-yellow-300 disabled:opacity-50">
                          Да, подтвердить
                        </button>
                        <button type="button" onClick={() => setSettle(null)}
                          className="flex-1 rounded-lg bg-slate-700/60 py-2 text-slate-300 active:bg-slate-600">
                          Назад
                        </button>
                      </div>
                    </>
                  ) : (
                    <>
                      <p className="text-slate-400">
                        {ev.bettingOpen ? 'Ты создатель: итог подведёшь после окончания приёма ставок.' : 'Приём ставок закончен. Кто победил?'}
                      </p>
                      <div className="mt-2 flex flex-wrap gap-2">
                        {!ev.bettingOpen && ev.options.map((o) => (
                          <button key={o.id} type="button" onClick={() => setSettle({ eventId: ev.id, optionId: o.id })}
                            className="rounded-lg bg-emerald-500/20 px-3 py-1.5 font-semibold text-emerald-300 ring-1 ring-emerald-500/40 active:bg-emerald-500/30">
                            {o.title}
                          </button>
                        ))}
                        <button type="button" onClick={() => setSettle({ eventId: ev.id, optionId: null })}
                          className="rounded-lg bg-red-500/15 px-3 py-1.5 text-red-300 ring-1 ring-red-500/30 active:bg-red-500/25">
                          Отменить и вернуть ставки
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}

              {ev.canVote && (
                <div className="mt-3 rounded-xl bg-slate-900/70 p-3 text-xs">
                  <p className="text-slate-300">Создатель подвёл итог честно?</p>
                  <div className="mt-2 flex gap-2">
                    <button type="button" disabled={busy} onClick={(e) => vote(ev.id, true, e.currentTarget)}
                      className="flex-1 rounded-lg bg-emerald-500/20 py-2 font-semibold text-emerald-300 ring-1 ring-emerald-500/40 disabled:opacity-50">
                      👍 Честно
                    </button>
                    <button type="button" disabled={busy} onClick={(e) => vote(ev.id, false, e.currentTarget)}
                      className="flex-1 rounded-lg bg-red-500/15 py-2 font-semibold text-red-300 ring-1 ring-red-500/30 disabled:opacity-50">
                      👎 Нечестно
                    </button>
                  </div>
                </div>
              )}
              {ev.myVote !== null && ev.myVote !== undefined && (
                <p className="mt-2 text-xs text-slate-500">Твоя оценка итога: {ev.myVote ? '👍 честно' : '👎 нечестно'}</p>
              )}

              {msg?.eventId === ev.id && (
                <p className={`mt-2 text-sm ${msg.ok ? 'text-emerald-300' : 'text-red-400'}`}>{msg.text}</p>
              )}
            </div>
          );
        })}
      </div>
    </>
  );

  if (embedded) return <div className="text-white">{list}</div>;

  return (
    <div className="h-full overflow-y-auto px-4 py-6 text-white">
      <h1 className="text-center text-xl font-bold">Прогнозы</h1>
      <p className="mt-2 flex items-center justify-center gap-1.5 text-sm text-slate-400">
        Кошелёк: <Coin className="w-4 h-4" /> <CountUp value={Number(balance)} className="font-semibold text-yellow-400" />
      </p>

      <div className="sub-tabs mt-4" role="tablist">
        {[
          ['events', 'Общие'],
          ['friends', 'С друзьями'],
          ['mine', `Мои ставки${history.length ? ` · ${history.length}` : ''}`],
        ].map(([id, label]) => (
          <button key={id} type="button" role="tab" aria-selected={view === id}
            onClick={() => setView(id)} className={`sub-tab ${view === id ? 'is-active' : ''}`}>
            {label}
          </button>
        ))}
      </div>

      {view === 'events' && list}
      {view === 'friends' && <FriendBets active={active} balance={balance} onBalance={onBalance} />}

      {view === 'mine' && (
        <div className="mt-4 pb-4">
          {history.length === 0 && (
            <p className="mt-2 text-center text-sm text-slate-500">Ты ещё не делал ставок. Выбери событие во вкладке «Общие» или «С друзьями».</p>
          )}
          <div className="space-y-2">
            {history.map((b) => {
              const chip = {
                pending: { text: 'ждём результат', cls: 'bg-slate-600/40 text-slate-300' },
                won: { text: `выиграл +${fmt(b.profit)}`, cls: 'bg-emerald-500/20 text-emerald-300' },
                lost: b.cashAmount > 0
                  ? { text: `проиграл −${fmt(b.cashAmount)}`, cls: 'bg-red-500/20 text-red-300' }
                  : { text: 'бесплатная ставка не сыграла', cls: 'bg-slate-600/40 text-slate-300' },
                refunded: {
                  text: b.freeAmount > 0 ? 'возврат: бесплатная ставка вернулась тебе' : 'ставка возвращена',
                  cls: 'bg-amber-500/20 text-amber-300',
                },
              }[b.result];
              return (
                <div key={b.id} className="rounded-xl bg-slate-800/70 px-3 py-2.5">
                  <p className="text-sm leading-snug">{b.eventTitle}</p>
                  <p className="mt-0.5 text-xs text-slate-400">
                    Твоя ставка: {fmt(b.amount)}{b.freeAmount > 0 ? ` (бесплатно ${fmt(b.freeAmount)})` : ''} на «{b.optionTitle}»
                    {b.winningOptionTitle ? ` · победило «${b.winningOptionTitle}»` : ''}
                  </p>
                  <span className={`mt-1.5 inline-block rounded-md px-2 py-0.5 text-xs ${chip.cls}`}>{chip.text}</span>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {view === 'events' && (
        <p className="pb-2 text-center text-xs text-slate-500">
          «Фикс. коэффициент» — выплата известна заранее: ставка × коэффициент. У остальных событий множитель
          ориентировочный: он меняется, пока другие делают ставки, итог считается при закрытии события.
        </p>
      )}
    </div>
  );
}
