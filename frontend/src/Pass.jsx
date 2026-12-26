import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import WebApp from '@twa-dev/sdk';
import { buyPass, claimPass, claimPassAll, finishPassOrder, getPass } from './api.js';
import { burst, Countdown, reducedMotion } from './Fx.jsx';
import { canClaim, isClaimed, isFinished, readyOrders, readyRewards } from './passView.js';
import { MaskIcon, plural } from './Leaderboard.jsx';
import Coin from './Coin.jsx';
import Sheet from './Sheet.jsx';
import pelmenImg from './media/pelmen-small.webp';

const fmt = (n) => Number(n).toLocaleString('ru-RU');

const ERRORS = {
  pass_off: 'Сезон сейчас на паузе',
  order_not_found: 'Этот заказ уже сняли, обнови экран',
  order_not_ready: 'Заказ ещё не готов',
  already_claimed: 'Уже получено',
  level_locked: 'Этот уровень ещё не открыт',
  premium_required: 'Нужна сметана',
  nothing_to_claim: 'Пока нечего забирать',
  already_owned: 'Сметана уже куплена',
  insufficient_funds: 'Не хватает монет',
};
const errText = (e) => ERRORS[e.message] || 'Не получилось, попробуй ещё раз';

// Заказы дня: кто пришёл и чего хочет.
const ORDERS = {
  tap: { who: 'Баба Зоя', what: (n) => `Натапай ${fmt(n)}` },
  bank: { who: 'Бухгалтер Нина', what: (n) => `Положи в банк ${fmt(n)}` },
  spin: { who: 'Студент Паша', what: () => 'Крутани колесо' },
  streak: { who: 'Сосед Толик', what: () => 'Забери награду за стрик' },
  bet: { who: 'Болельщик Гена', what: () => 'Поставь на прогноз' },
  location: { who: 'Повар Рустам', what: () => 'Собери доход с локации' },
};

const FILLINGS = {
  coin: { icon: <Coin className="lucky-coin" />, name: 'Монета — к богатству' },
  bay: { icon: '🌿', name: 'Лаврушка — к удаче' },
  pepper: { icon: '🌶️', name: 'Перец — будет жарко' },
};

const time = (min) => (min >= 60 && min % 60 === 0 ? `${min / 60} ч` : `${min} мин`);
// Награда частями: [иконка, подпись]
function parts(r) {
  const out = [];
  if (r.coins > 0) out.push([<Coin key="c" className="pass-coin" />, fmt(r.coins)]);
  if (r.spins > 0) out.push(['🎡', `${r.spins} ${plural(r.spins, ['спин', 'спина', 'спинов'])}`]);
  if (r.steals > 0) out.push([<MaskIcon key="m" />, `${r.steals} ${plural(r.steals, ['кража', 'кражи', 'краж'])}`]);
  if (r.boost > 0) out.push(['⚡', `буст ${time(r.boost)}`]);
  if (r.vip > 0) out.push(['👑', `VIP ${r.vip >= 48 ? `${r.vip / 24} дн.` : `${r.vip} ч`}`]);
  return out;
}
const rewardText = (r) => parts(r).map(([icon, t]) => (r.coins && icon?.key === 'c' ? `${t} монет` : t)).join(', ');

function haptic(kind) {
  try {
    WebApp.HapticFeedback.notificationOccurred(kind);
  } catch {
    /* вне Telegram вибрации нет */
  }
}

const Pelmen = ({ className = '' }) => <img src={pelmenImg} alt="" className={className} draggable="false" />;

// Кастрюля: уровень воды — прогресс до следующего уровня.
function Pot({ level, fill }) {
  return (
    <span className="pass-pot" style={{ '--fill': fill }} aria-hidden="true">
      <i /><i /><i />
      <span className="pass-pot-body"><span className="pass-pot-water" /><b>{level}</b></span>
    </span>
  );
}

function Reward({ pass, level, lane, reward, busy, onClaim }) {
  const got = isClaimed(pass, level, lane);
  const ready = canClaim(pass, level, lane);
  // У счастливого пельменя после выбора показываем то, что попалось.
  const shown = got ? pass.claims.find((c) => c.level === level && c.lane === lane).reward : reward;
  const state = got ? 'is-got' : ready ? 'is-ready' : '';
  const body = shown.lucky
    ? <span className="pass-reward-part">{ready ? 'Выбрать пельмень' : 'Сюрприз внутри'}</span>
    : parts(shown).map(([icon, t]) => <span key={t} className="pass-reward-part"><i>{icon}</i>{t}</span>);
  const cls = `pass-reward is-${lane} ${state}`;
  if (!ready) return <div className={cls}>{body}{got && <small>Получено</small>}</div>;
  return (
    <button type="button" className={cls} disabled={busy} onClick={(e) => onClaim(level, lane, shown, e.currentTarget)}>
      {body}<small>{shown.lucky ? 'Открыть' : 'Забрать'}</small>
    </button>
  );
}

// Счастливый пельмень: три на тарелке, в каждом своя начинка.
function LuckySheet({ level, lane, onPick, onClose }) {
  const [picked, setPicked] = useState(null);
  const [plate, setPlate] = useState(null);
  const [error, setError] = useState(null);

  const pick = async (n, el) => {
    if (picked) return;
    setPicked(n);
    setError(null);
    try {
      const r = await onPick(level, lane, n);
      setPlate(r.plate);
      haptic('success');
      burst(el, { kind: r.reward.coins ? 'coins' : 'confetti', count: 26 });
    } catch (e) {
      setPicked(null);
      setError(errText(e));
      haptic('error');
    }
  };
  const mine = plate?.[picked - 1];

  return (
    <Sheet onClose={picked && !plate ? () => {} : onClose} className="text-center">
      <p className="text-lg font-bold">{mine ? FILLINGS[mine.filling].name : 'Счастливый пельмень'}</p>
      <p className="mt-1 text-sm pass-muted" role="status">
        {mine ? `Тебе досталось: ${rewardText(mine)}` : 'В одном монета, в другом лаврушка, в третьем перец. Какой твой?'}
      </p>
      <div className="lucky-plate">
        {[1, 2, 3].map((n) => (
          <button key={n} type="button" disabled={!!picked} onClick={(e) => pick(n, e.currentTarget)}
            className={`lucky ${plate ? 'is-open' : ''} ${picked === n ? 'is-mine' : ''}`} aria-label={`Пельмень ${n}`}>
            <Pelmen />
            {plate && (
              <span className="lucky-filling">
                <b>{FILLINGS[plate[n - 1].filling].icon}</b>
                <small>{rewardText(plate[n - 1])}</small>
              </span>
            )}
          </button>
        ))}
      </div>
      {error && <p className="mt-3 text-sm text-red-400">{error}</p>}
      {(plate || !picked) && (
        <button type="button" className={plate ? 'pass-main' : 'pass-quiet'} onClick={onClose}>
          {plate ? 'Вкусно' : 'Выберу позже'}
        </button>
      )}
    </Sheet>
  );
}

function Screen({ pass, balance, reload, onBalance, onReward, onClose }) {
  const [busy, setBusy] = useState(false);
  const [toast, setToast] = useState(null);
  const [lucky, setLucky] = useState(null);     // { level, lane }
  const [buying, setBuying] = useState(false);
  const [showDone, setShowDone] = useState(false);
  const timer = useRef(null);

  useEffect(() => () => clearTimeout(timer.current), []);
  const say = (ok, text) => {
    clearTimeout(timer.current);
    setToast({ ok, text });
    timer.current = setTimeout(() => setToast(null), 3500);
  };

  // Кнопка «Назад» в шапке Telegram закрывает экран сезона.
  useEffect(() => {
    try {
      WebApp.BackButton.show();
      WebApp.BackButton.onClick(onClose);
    } catch { /* вне Telegram */ }
    return () => {
      try {
        WebApp.BackButton.offClick(onClose);
        WebApp.BackButton.hide();
      } catch { /* вне Telegram */ }
    };
  }, [onClose]);

  const act = async (fn, okText, el, kind = 'coins') => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await fn();
      if (r.balance !== undefined) onBalance(r.balance);
      haptic('success');
      if (el) burst(el, { kind, count: 20 });
      say(true, okText(r));
      await reload();
      onReward();
    } catch (e) {
      haptic('error');
      say(false, errText(e));
      reload();
    } finally {
      setBusy(false);
    }
  };

  const claim = (level, lane, reward, el) => {
    if (reward.lucky) setLucky({ level, lane });
    else act(() => claimPass(level, lane), (r) => `Получено: ${rewardText(r.reward)}`, el);
  };
  const pickLucky = async (level, lane, n) => {
    const r = await claimPass(level, lane, n);
    onBalance(r.balance);
    onReward();
    return r;
  };

  const top = pass.level >= pass.maxLevel;
  const into = pass.xp - pass.level * pass.levelXp;
  const ready = readyRewards(pass);
  const finished = pass.rewards.filter((r) => isFinished(pass, r.level)).length;
  const rows = showDone ? pass.rewards : pass.rewards.filter((r) => !isFinished(pass, r.level));

  return createPortal(
    <div className="pass-screen" role="dialog" aria-modal="true" aria-label="Пельменный сезон">
      <div className="pass-scroll">
        <header className="pass-head">
          <button type="button" className="pass-close" onClick={onClose} aria-label="Закрыть">✕</button>
          <Pot level={pass.level} fill={top ? 1 : into / pass.levelXp} />
          <div>
            <h1>{pass.season.name}</h1>
            <p>{top ? 'Все уровни пройдены!' : `Ещё ${fmt(pass.levelXp - into)} пара до ${pass.level + 1} уровня`}</p>
            <p className="pass-muted">Конец сезона: <Countdown deadline={pass.season.endsAt} /></p>
          </div>
        </header>

        <section className="pass-orders" aria-label="Заказы на сегодня">
          <h2>Заказы на сегодня</h2>
          <div className="pass-rail">
            {pass.orders.map((o) => {
              const ok = o.progress >= o.target;
              return (
                <article key={o.kind} className={`ticket ${o.done ? 'is-done' : ok ? 'is-ready' : ''}`}>
                  <p className="ticket-who">{ORDERS[o.kind].who}</p>
                  <p className="ticket-what">{ORDERS[o.kind].what(o.target)}</p>
                  <p className="ticket-xp">+{o.xp} пара</p>
                  {o.done ? (
                    <span className="ticket-stamp">Отдано</span>
                  ) : ok ? (
                    <button type="button" disabled={busy}
                      onClick={(e) => act(() => finishPassOrder(o.kind),
                        (r) => (r.allDone ? `Все заказы отданы! +${r.xp} пара` : `Заказ отдан: +${r.xp} пара`), e.currentTarget, 'confetti')}>
                      Отдать
                    </button>
                  ) : (
                    <span className="ticket-bar" style={{ '--p': o.progress / o.target }}>{fmt(o.progress)} / {fmt(o.target)}</span>
                  )}
                </article>
              );
            })}
          </div>
          <p className="pass-muted">За все три — ещё {pass.bonusXp} пара. Новые заказы через <Countdown deadline={pass.ordersResetAt} /></p>
        </section>

        {!pass.premium && (
          <button type="button" className="pass-cream" onClick={() => setBuying(true)}>
            <span><b>Добавить сметану</b><small>Вторая награда на каждом уровне до конца сезона</small></span>
            <span className="pass-cream-price"><Coin className="pass-coin" />{fmt(pass.price)}</span>
          </button>
        )}

        <section aria-label="Награды">
          <div className="pass-lanes"><h2>Без сметаны</h2><h2>Со сметаной {!pass.premium && '🔒'}</h2></div>
          {finished > 0 && (
            <button type="button" className="pass-quiet" onClick={() => setShowDone((v) => !v)}>
              {showDone ? 'Скрыть пройденные' : `Показать пройденные (${finished})`}
            </button>
          )}
          <ol className="pass-path">
            {rows.map((r) => (
              <li key={r.level} className={`pass-step ${r.level <= pass.level ? 'is-cooked' : ''} ${r.level === pass.level + 1 ? 'is-next' : ''} ${r.free.lucky ? 'is-lucky' : ''}`}>
                <Reward pass={pass} level={r.level} lane="free" reward={r.free} busy={busy} onClaim={claim} />
                <span className="pass-node" aria-label={`Уровень ${r.level}`}>
                  {r.free.lucky && <><Pelmen className="side l" /><Pelmen className="side r" /></>}
                  <Pelmen /><b>{r.level}</b>
                </span>
                <Reward pass={pass} level={r.level} lane="premium" reward={r.premium} busy={busy} onClaim={claim} />
              </li>
            ))}
          </ol>
          <p className="pass-muted pass-foot">Забери награды до конца сезона: потом кастрюлю вымоют и всё начнётся заново.</p>
        </section>
      </div>

      {ready.plain > 1 && (
        <div className="pass-bottom">
          <button type="button" className="pass-all" disabled={busy}
            onClick={(e) => act(claimPassAll, (r) => `Получено: ${rewardText(r.reward)}`, e.currentTarget)}>
            Забрать всё ({ready.plain})
          </button>
        </div>
      )}
      {toast && <p className={`game-toast pass-toast ${toast.ok ? 'is-ok' : 'is-error'}`} role="status">{toast.text}</p>}

      {lucky && <LuckySheet {...lucky} onPick={pickLucky} onClose={() => { setLucky(null); reload(); }} />}
      {buying && (
        <Sheet onClose={() => setBuying(false)} className="text-center">
          <p className="text-lg font-bold">Добавить сметану?</p>
          <p className="mt-2 text-sm pass-muted">
            Откроется правая дорожка наград до конца сезона.
            {pass.level > 0 && ` Награды за ${pass.level} ${plural(pass.level, ['пройденный уровень', 'пройденных уровня', 'пройденных уровней'])} можно будет забрать сразу.`}
          </p>
          <button type="button" className="pass-main" disabled={busy || balance < pass.price}
            onClick={async (e) => { await act(buyPass, () => 'Сметана добавлена!', e.currentTarget, 'confetti'); setBuying(false); }}>
            {balance < pass.price ? `Не хватает ${fmt(pass.price - balance)}` : `Купить за ${fmt(pass.price)}`}
          </button>
          <button type="button" className="pass-quiet" onClick={() => setBuying(false)}>Не сейчас</button>
        </Sheet>
      )}
    </div>,
    document.body,
  );
}

// Карточка сезона на главном экране; по нажатию открывает экран пропуска.
export default function Pass({ active, balance, refreshKey, flush, onBalance, onReward }) {
  const [pass, setPass] = useState(null);
  const [open, setOpen] = useState(false);

  const load = useCallback(async () => {
    try {
      setPass((await getPass()).pass);
    } catch {
      /* карточка просто не обновится, кликер работает и без неё */
    }
  }, []);
  useEffect(() => {
    if (active) load();
  }, [active, refreshKey, load]);
  const close = useCallback(() => setOpen(false), []);

  if (!pass) return null;
  const ready = readyRewards(pass);
  const waiting = ready.plain + ready.lucky + readyOrders(pass);
  const show = async () => {
    setOpen(true);
    await flush();   // свежие тапы должны попасть в заказ
    load();
  };

  return (
    <>
      <button type="button" className={`pass-card ${waiting && !reducedMotion() ? 'fx-shine' : ''}`} onClick={show}>
        <Pot level={pass.level} fill={pass.level >= pass.maxLevel ? 1 : (pass.xp % pass.levelXp) / pass.levelXp} />
        <span className="pass-card-text">
          <b>{pass.season.name}</b>
          <small>
            {waiting
              ? `Можно забрать: ${waiting}`
              : `Заказы: ${pass.orders.filter((o) => o.done).length} из ${pass.orders.length}, награды за каждый уровень`}
          </small>
        </span>
        {waiting > 0 && <span className="pass-card-dot" aria-hidden="true">{waiting}</span>}
      </button>
      {open && <Screen pass={pass} balance={balance} reload={load} onBalance={onBalance} onReward={onReward} onClose={close} />}
    </>
  );
}
