import { useCallback, useEffect, useRef, useState } from 'react';
import {
  assetUrl, getConfig, getUnseenNotices, getUnseenSteals, getUnseenTransfers, login, markNoticesSeen, markStealsSeen, markTransfersSeen,
} from './api.js';
import NoticesModal from './Notices.jsx';
import { AssetsContext } from './assets.js';
import Game from './Game.jsx';
import Bank from './Bank.jsx';
import Transfer, { userLabel } from './Transfer.jsx';
import Predictions from './Predictions.jsx';
import Clans from './Clans.jsx';
import Wheel from './Wheel.jsx';
import Locations from './Locations.jsx';
import Admin from './Admin.jsx';
import Eco from './Eco.jsx';
import EcoReview from './EcoReview.jsx';
import { FEATURES } from './features.js';

// Какие вкладки показывать, решают флаги в features.js (сейчас «Экология» выключена).
const BASE_TABS = [
  { id: 'game', label: 'Играть', icon: 'game' },
  ...(FEATURES.transfers ? [{ id: 'gift', label: 'Подарить', icon: 'gift' }] : []),
  ...(FEATURES.bets ? [{ id: 'bets', label: 'Прогнозы', icon: 'bets' }] : []),
  ...(FEATURES.clans ? [{ id: 'clans', label: 'Кланы', icon: 'clans' }] : []),
  ...(FEATURES.eco ? [{ id: 'eco', label: 'Экология', icon: 'eco' }] : []),
  { id: 'wheel', label: 'Колесо', icon: 'wheel' },
  { id: 'locations', label: 'Локации', icon: 'locations' },
  { id: 'bank', label: 'Банк', icon: 'bank' },
];

const ICONS = {
  game: (
    <>
      <circle cx="12" cy="12" r="8.6" />
      <path d="M12 6.9v10.2M9.7 9.7h3.5a1.75 1.75 0 010 3.5H9.7" />
    </>
  ),
  bets: <path d="M4 20V10M10 20V4M16 20v-7M22 20H2" />,
  clans: (
    <>
      <circle cx="9" cy="8" r="3.2" />
      <path d="M2.5 20c0-3.6 2.9-6.3 6.5-6.3s6.5 2.7 6.5 6.3" />
      <circle cx="17" cy="9" r="2.6" />
      <path d="M16.5 13.8c2.9.2 5 2.6 5 5.7" />
    </>
  ),
  wheel: (
    <>
      <circle cx="12" cy="12" r="9" />
      <circle cx="12" cy="12" r="3" />
      <path d="M12 3v6M12 15v6M3 12h6M15 12h6" />
    </>
  ),
  locations: (
    <>
      <path d="M3 21h18M4 21V10l4-3 4 3v11M12 21V7l4-3 4 3v14" />
      <path d="M7 14h2M7 17h2M15 11h2M15 14h2M15 17h2" />
    </>
  ),
  gift: (
    <>
      <rect x="3" y="8" width="18" height="4" rx="1" />
      <path d="M12 8v13M5 12v9h14v-9M7.5 8a2.5 2.5 0 010-5C11 3 12 8 12 8s1-5 4.5-5a2.5 2.5 0 010 5" />
    </>
  ),
  eco: (
    <>
      <path d="M5 19c0-8 5-13 15-14-1 10-6 15-14 15" />
      <path d="M5 19c3-4 6-7 10-9" />
    </>
  ),
  review: (
    <>
      <rect x="4" y="3" width="16" height="18" rx="2" />
      <path d="M8 8h8M8 12h4M9 16.5l2 2 4-4" />
    </>
  ),
  bank: <path d="M3 9.5 12 4l9 5.5M4 9.5V20M20 9.5V20M2 20h20M8 20v-7M16 20v-7M12 20v-7" />,
  admin: (
    <>
      <circle cx="12" cy="12" r="3.2" />
      <path d="M19.4 15a1.7 1.7 0 00.3 1.9l.1.1a2 2 0 11-2.8 2.8l-.1-.1a1.7 1.7 0 00-1.9-.3 1.7 1.7 0 00-1 1.5V21a2 2 0 11-4 0v-.1a1.7 1.7 0 00-1.1-1.5 1.7 1.7 0 00-1.9.3l-.1.1a2 2 0 11-2.8-2.8l.1-.1a1.7 1.7 0 00.3-1.9 1.7 1.7 0 00-1.5-1H3a2 2 0 110-4h.1a1.7 1.7 0 001.5-1.1 1.7 1.7 0 00-.3-1.9l-.1-.1a2 2 0 112.8-2.8l.1.1a1.7 1.7 0 001.9.3H9a1.7 1.7 0 001-1.5V3a2 2 0 114 0v.1a1.7 1.7 0 001 1.5 1.7 1.7 0 001.9-.3l.1-.1a2 2 0 112.8 2.8l-.1.1a1.7 1.7 0 00-.3 1.9V9a1.7 1.7 0 001.5 1H21a2 2 0 110 4h-.1a1.7 1.7 0 00-1.5 1Z" />
    </>
  ),
};

function TabIcon({ id, url }) {
  // Иконку вкладки может заменить админ (своя картинка)
  if (url) return <img src={assetUrl(url)} alt="" className="nav-img" draggable="false" />;
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {ICONS[id]}
    </svg>
  );
}

// Тема хранится только в этом браузере (localStorage может быть недоступен — тогда просто тёмная).
function readTheme() {
  try {
    return localStorage.getItem('theme') === 'light' ? 'light' : 'dark';
  } catch {
    return 'dark';
  }
}

function useTheme() {
  const [theme, setTheme] = useState(readTheme);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem('theme', theme);
    } catch {
      /* без сохранения: тема продержится до перезапуска */
    }
  }, [theme]);
  return [theme, () => setTheme((t) => (t === 'light' ? 'dark' : 'light'))];
}

function Main({ user }) {
  const [tab, setTab] = useState('game');
  const [theme, toggleTheme] = useTheme();
  const [assets, setAssets] = useState({ logoUrl: null, coinUrl: null, navIcons: {} });
  const [balance, setBalance] = useState(user.balance); // баланс всегда приходит с сервера
  const gameRef = useRef(null);
  const [theft, setTheft] = useState(null); // { count, total, upToId }: показываем жертве, что у неё украли
  const [gift, setGift] = useState(null); // { list, upToId }: входящие переводы от других игроков
  const [notices, setNotices] = useState(null); // { list, upToId }: результаты ставок и другие новости
  const [giftPreset, setGiftPreset] = useState(null); // { user, nonce }: получатель из лидерборда
  // Вкладка админа только для админов. Настоящая защита на сервере (403), это лишь интерфейс.
  // «Проверка» — для админов и модераторов экологии (сервер тоже проверяет права).
  const tabs = [
    ...BASE_TABS,
    ...(FEATURES.eco && user.isEcoReviewer ? [{ id: 'review', label: 'Проверка', icon: 'review' }] : []),
    ...(user.isAdmin ? [{ id: 'admin', label: 'Админ', icon: 'admin' }] : []),
  ];

  const checkThefts = useCallback(async () => {
    try {
      const r = await getUnseenSteals();
      if (r.steals.length) {
        setBalance(r.balance); // монеты уже списаны на сервере: обновляем баланс
        setTheft({
          count: r.steals.length,
          total: r.steals.reduce((sum, x) => sum + Number(x.amount), 0),
          upToId: Math.max(...r.steals.map((x) => x.id)),
        });
      }
    } catch {
      /* уведомление не критично: попробуем в следующий раз */
    }
  }, []);

  const checkTransfers = useCallback(async () => {
    try {
      const r = await getUnseenTransfers();
      if (r.transfers.length) {
        setBalance(r.balance); // монеты уже зачислены на сервере
        setGift({ list: r.transfers, upToId: Math.max(...r.transfers.map((x) => x.id)) });
      }
    } catch {
      /* уведомление не критично: попробуем в следующий раз */
    }
  }, []);

  const checkNotices = useCallback(async () => {
    try {
      const r = await getUnseenNotices();
      if (r.notices.length) {
        setBalance(r.balance); // выплаты уже прошли на сервере
        setNotices({ list: r.notices, upToId: Math.max(...r.notices.map((x) => x.id)) });
      }
    } catch {
      /* уведомление не критично: попробуем в следующий раз */
    }
  }, []);

  useEffect(() => {
    getConfig().then(setAssets).catch(() => {}); // без своего оформления работают рисунки по умолчанию
  }, []);

  useEffect(() => {
    const check = () => {
      checkThefts();
      if (FEATURES.transfers) checkTransfers();
      checkNotices();
    };
    check();
    const t = setInterval(check, 45000);
    const onVisible = () => document.visibilityState === 'visible' && check();
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(t);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [checkThefts, checkTransfers, checkNotices]);

  const dismissTheft = async () => {
    const { upToId } = theft;
    setTheft(null);
    try {
      await markStealsSeen(upToId);
    } catch {
      /* если не получилось, покажем снова: лучше повтор, чем потерянное уведомление */
    }
  };

  const dismissGift = async () => {
    const { upToId } = gift;
    setGift(null);
    try {
      await markTransfersSeen(upToId);
    } catch {
      /* если не получилось, покажем снова */
    }
  };

  const dismissNotices = async () => {
    const { upToId } = notices;
    setNotices(null);
    try {
      await markNoticesSeen(upToId);
    } catch {
      /* если не получилось, покажем снова */
    }
  };

  const go = async (id) => {
    if (id === tab) return;
    // Перед банком отправляем накопленные тапы, чтобы на сервере был актуальный баланс.
    if (id !== 'game') await gameRef.current?.flush();
    setTab(id);
  };

  // Кнопка 🎁 в лидерборде: открываем вкладку подарков с уже выбранным получателем.
  const giftTo = async (p) => {
    setGiftPreset({
      user: { id: p.id, username: p.username, first_name: p.firstName, photo_url: p.photoUrl },
      nonce: Date.now(),
    });
    await go('gift');
  };

  return (
    <AssetsContext.Provider value={assets}>
    <div className="app-shell">
      <main className="app-main flex-1 min-h-0">
        {/* Кликер не размонтируем: его таймер отправки тапов должен работать всегда */}
        <div className={tab === 'game' ? 'h-full' : 'hidden'}>
          <Game ref={gameRef} user={user} active={tab === 'game'} balance={balance} onBalance={setBalance} onGift={FEATURES.transfers ? giftTo : undefined}
            theme={theme} onToggleTheme={toggleTheme} />
        </div>
        {FEATURES.bets && (
          <div className={tab === 'bets' ? 'h-full' : 'hidden'}>
            <Predictions active={tab === 'bets'} balance={balance} onBalance={setBalance} />
          </div>
        )}
        {FEATURES.clans && (
          <div className={tab === 'clans' ? 'h-full' : 'hidden'}>
            <Clans active={tab === 'clans'} balance={balance} onBalance={setBalance} />
          </div>
        )}
        {FEATURES.eco && (
          <div className={tab === 'eco' ? 'h-full' : 'hidden'}>
            <Eco active={tab === 'eco'} />
          </div>
        )}
        <div className={tab === 'wheel' ? 'h-full' : 'hidden'}>
          <Wheel active={tab === 'wheel'} balance={balance} onBalance={setBalance} />
        </div>
        <div className={tab === 'locations' ? 'h-full' : 'hidden'}>
          <Locations active={tab === 'locations'} onBalance={setBalance} />
        </div>
        <div className={tab === 'bank' ? 'h-full' : 'hidden'}>
          <Bank active={tab === 'bank'} onBalance={setBalance} />
        </div>
        {FEATURES.transfers && (
          <div className={tab === 'gift' ? 'h-full' : 'hidden'}>
            <Transfer active={tab === 'gift'} wallet={balance} onDone={setBalance} preset={giftPreset} />
          </div>
        )}
        {FEATURES.eco && user.isEcoReviewer && (
          <div className={tab === 'review' ? 'h-full' : 'hidden'}>
            <EcoReview active={tab === 'review'} />
          </div>
        )}
        {user.isAdmin && (
          <div className={tab === 'admin' ? 'h-full' : 'hidden'}>
            <Admin active={tab === 'admin'} />
          </div>
        )}
      </main>

      {theft && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 px-6 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-2xl bg-slate-800 p-6 text-center text-white shadow-2xl ring-1 ring-red-500/40">
            <p className="text-xl font-bold text-red-400">Тебя обокрали!</p>
            <p className="mt-3 text-slate-200">
              {theft.count === 1
                ? `Случайный игрок украл у тебя ${theft.total.toLocaleString('ru-RU')} монет.`
                : `Тебя обокрали ${theft.count} раз(а) на общую сумму ${theft.total.toLocaleString('ru-RU')} монет.`}
            </p>
            <p className="mt-2 text-sm text-slate-400">Монеты на сберегательном счёте в безопасности.</p>
            <button type="button" onClick={dismissTheft}
              className="mt-5 w-full rounded-xl bg-yellow-400 py-3 font-semibold text-slate-950 active:bg-yellow-300">
              Понятно
            </button>
          </div>
        </div>
      )}

      {gift && !theft && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/25 px-6 backdrop-blur-sm">
          <div className="w-full max-w-sm rounded-2xl bg-slate-800 p-6 text-center text-white shadow-2xl ring-1 ring-emerald-500/40">
            <p className="text-xl font-bold text-emerald-400">Тебе подарили монеты!</p>
            <div className="mt-3 max-h-60 space-y-2 overflow-y-auto">
              {gift.list.map((t) => (
                <div key={t.id} className="rounded-xl bg-slate-900/70 px-3 py-2 text-sm">
                  <p>
                    <b className="text-yellow-300">{userLabel(t.from)}</b>
                    <span className="text-slate-300"> → </span>
                    <b className="tabular-nums text-emerald-300">+{t.amount.toLocaleString('ru-RU')}</b>
                  </p>
                  {t.comment && <p className="mt-0.5 break-words text-xs text-slate-400">«{t.comment}»</p>}
                </div>
              ))}
            </div>
            <button type="button" onClick={dismissGift}
              className="mt-5 w-full rounded-xl bg-yellow-400 py-3 font-semibold text-slate-950 active:bg-yellow-300">
              Отлично
            </button>
          </div>
        </div>
      )}

      {notices && !theft && !gift && <NoticesModal list={notices.list} onClose={dismissNotices} />}

      <nav
        className={`app-nav ${tabs.length > 5 ? 'is-dense' : ''}`}
        aria-label="Разделы приложения"
        style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}
      >
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => go(t.id)}
            aria-current={tab === t.id ? 'page' : undefined}
            className={`app-nav-item ${tab === t.id ? 'is-active' : ''}`}
          >
            <span className="nav-icon"><TabIcon id={t.icon} url={assets.navIcons?.[t.id]} /></span>
            <span>{t.label}</span>
          </button>
        ))}
      </nav>
    </div>
    </AssetsContext.Provider>
  );
}

export default function App() {
  const [state, setState] = useState({ status: 'loading' });

  useEffect(() => {
    login()
      .then((user) => setState({ status: 'ok', user }))
      .catch((err) => setState({ status: 'error', message: err.message }));
  }, []);

  if (state.status === 'ok') return <Main user={state.user} />;

  let content;
  if (state.status === 'loading') {
    content = <p className="text-slate-300">Загрузка…</p>;
  } else if (state.message === 'not_in_telegram') {
    content = <p className="text-amber-300">Открой приложение внутри Telegram 📱</p>;
  } else {
    content = <p className="text-red-400">Ошибка входа: {state.message}</p>;
  }

  return (
    <div className="app-loading h-full flex items-center justify-center bg-slate-900 text-white p-6">
      <div className="text-center">{content}</div>
    </div>
  );
}
