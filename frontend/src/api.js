import WebApp from '@twa-dev/sdk';

// В разработке — прокси Vite (/api -> localhost:3001).
// В продакшене фронт и API на одном домене, поэтому запросы идут в корень.
// VITE_API_BASE нужен, только если фронт вынесен на отдельный домен (например, Vercel).
const BASE = import.meta.env.VITE_API_BASE ?? (import.meta.env.DEV ? '/api' : '');

let token = null; // храним только в памяти; при каждом запуске заново авторизуемся

// Демо-режим для превью дизайна вне Telegram: включается только явно (VITE_DEMO=1).
const DEMO = import.meta.env.VITE_DEMO === '1';

async function request(path, options = {}) {
  if (DEMO) {
    const { mockRequest } = await import('./demo.js');
    return mockRequest(path, options);
  }
  const res = await fetch(`${BASE}${path}`, {
    ...options,
    headers: {
      // Content-Type только если есть тело: Fastify отклоняет DELETE с JSON-заголовком и пустым телом
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `http_${res.status}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

export async function login() {
  const initData = WebApp.initData;
  if (!initData && !DEMO) {
    const err = new Error('not_in_telegram');
    throw err;
  }
  const data = await request('/auth', { method: 'POST', body: JSON.stringify({ initData }) });
  token = data.token;
  return { ...data.user, isAdmin: Boolean(data.isAdmin), isEcoReviewer: Boolean(data.isEcoReviewer) };
}

export const getMe = () => request('/me').then((d) => d.user);

// Отправка накопленных тапов. keepalive: запрос доживёт, даже если приложение закрывают.
// active: сколько секунд игрок тапал в этой пачке — по нему сервер считает темп для комбо.
export const sendTaps = (count, active) =>
  request('/tap', { method: 'POST', body: JSON.stringify({ count, active }), keepalive: true });

// ---------- Банк ----------
export const getBankState = () => request('/bank/state');
export const bankDeposit = (amount) => request('/bank/deposit', { method: 'POST', body: JSON.stringify({ amount }) });
export const bankWithdraw = (amount) => request('/bank/withdraw', { method: 'POST', body: JSON.stringify({ amount }) });

// ---------- Админка ----------
export const adminListEvents = () => request('/admin/events');
export const adminCreateEvent = (payload) =>
  request('/admin/events', { method: 'POST', body: JSON.stringify(payload) });
export const adminDeleteEvent = (id) => request(`/admin/events/${id}`, { method: 'DELETE' });

// Монеты игрокам (только админ)
export const adminSearchUsers = (q = '') =>
  request(`/admin/users${q ? `?q=${encodeURIComponent(q)}` : ''}`);
export const adminGrantCoins = (userId, amount, reason) =>
  request(`/admin/users/${userId}/coins`, {
    method: 'POST',
    body: JSON.stringify({ amount, ...(reason ? { reason } : {}) }),
  });
export const adminCoinsHistory = () => request('/admin/coins/history');

// ---------- Предсказания ----------
export const getEvents = () => request('/events');
export const placeBet = (eventId, optionId, amount) =>
  request('/bet', { method: 'POST', body: JSON.stringify({ eventId, optionId, amount }) });

// ---------- Закрытие событий и история ставок ----------
export const getMyBets = () => request('/bets/mine');
export const adminResolveEvent = (id, optionId) =>
  request(`/admin/events/${id}/resolve`, { method: 'POST', body: JSON.stringify({ optionId }) });
export const adminCancelEvent = (id) => request(`/admin/events/${id}/cancel`, { method: 'POST' });

// ---------- Колесо фортуны ----------
export const getWheel = () => request('/wheel');
export const spinWheel = (mode) => request('/wheel/spin', { method: 'POST', body: JSON.stringify({ mode }) });

// ---------- Бесплатные ставки ----------
export const getFreeBets = () => request('/free-bets');
export const placeFreeBet = (eventId, optionId, freeBetId) =>
  request('/bet/free', { method: 'POST', body: JSON.stringify({ eventId, optionId, freeBetId }) });

// ---------- Уведомления о кражах ----------
export const getUnseenSteals = () => request('/steals/unseen');
export const markStealsSeen = (upToId) =>
  request('/steals/seen', { method: 'POST', body: JSON.stringify({ upToId }) });

// ---------- Переводы между игроками ----------
export const searchUsers = (q) => request(`/users/search?q=${encodeURIComponent(q)}`);
export const sendTransfer = (toId, amount, comment) =>
  request('/transfer', {
    method: 'POST',
    body: JSON.stringify({ toId, amount, ...(comment ? { comment } : {}) }),
  });
export const getTransfers = () => request('/transfers');
export const getUnseenTransfers = () => request('/transfers/unseen');
export const markTransfersSeen = (upToId) =>
  request('/transfers/seen', { method: 'POST', body: JSON.stringify({ upToId }) });

// ---------- Уведомления (результаты ставок и др.) ----------
export const getUnseenNotices = () => request('/notices/unseen');
export const markNoticesSeen = (upToId) =>
  request('/notices/seen', { method: 'POST', body: JSON.stringify({ upToId }) });

// ---------- Главный экран: прокачка удара, стрик, кражи, лидерборды ----------
export const getGameState = () => request('/game/state');
export const upgradeTap = () => request('/tap/upgrade', { method: 'POST' });
export const claimStreak = () => request('/streak/claim', { method: 'POST' });
export const getLeaderboard = () => request('/leaderboard');
export const stealFrom = (victimId) => request('/steal', { method: 'POST', body: JSON.stringify({ victimId }) });
export const buySteal = () => request('/steals/buy', { method: 'POST' });
export const giftSteal = (toId) => request('/steals/gift', { method: 'POST', body: JSON.stringify({ toId }) });

// ---------- Экология ----------
export const getEco = () => request('/eco');
// Файл уходит «как есть»: тело запроса = байты, тип в Content-Type (сервер сам придумывает имя).
export const uploadEcoFile = (file, mime) =>
  request('/eco/upload', { method: 'POST', body: file, headers: { 'Content-Type': mime } });
export const sendEcoReport = (description, media) =>
  request('/eco/reports', { method: 'POST', body: JSON.stringify({ description, media }) });
export const getEcoReview = (status = 'pending') => request(`/eco/review?status=${status}`);
export const reviewEcoReport = (id, approve, reward, comment) =>
  request(`/eco/review/${id}`, {
    method: 'POST',
    body: JSON.stringify({ approve, ...(reward !== undefined ? { reward } : {}), ...(comment ? { comment } : {}) }),
  });

// ---------- Рефералы ----------
export const getReferrals = () => request('/referrals');

// ---------- Локации ----------
export const getLocations = () => request('/locations');
export const upgradeLocation = (id) => request(`/locations/${id}/upgrade`, { method: 'POST' });
export const collectLocations = () => request('/locations/collect', { method: 'POST' });

// Картинки, загруженные админом, лежат на нашем сервере (/img/…): в разработке нужен префикс прокси.
export const assetUrl = (url) => (url && url.startsWith('/img/') ? `${BASE}${url}` : url);

// ---------- Админка: призы колеса, цены, локации, лиги, картинки ----------
const json = (method, body) => ({ method, body: JSON.stringify(body) });
export const getConfig = () => request('/config');
export const adminGetGame = () => request('/admin/game');
export const adminSaveSettings = (values) => request('/admin/settings', json('PUT', values));
export const adminCreatePrize = (p) => request('/admin/prizes', json('POST', p));
export const adminUpdatePrize = (id, p) => request(`/admin/prizes/${id}`, json('PATCH', p));
export const adminCreateLocation = (p) => request('/admin/locations', json('POST', p));
export const adminUpdateLocation = (id, p) => request(`/admin/locations/${id}`, json('PATCH', p));
export const adminCreateLeague = (p) => request('/admin/leagues', json('POST', p));
export const adminUpdateLeague = (id, p) => request(`/admin/leagues/${id}`, json('PATCH', p));
export const adminDeleteLeague = (id) => request(`/admin/leagues/${id}`, { method: 'DELETE' });
export const adminUploadImage = (mime, data) => request('/admin/images', json('POST', { mime, data }));

// ---------- Кланы ----------
export const getClans = (q = '') => request(`/clans${q ? `?q=${encodeURIComponent(q)}` : ''}`);
export const createClan = (name, description, isPrivate) =>
  request('/clans', json('POST', { name, ...(description ? { description } : {}), isPrivate }));
export const joinClan = (id) => request(`/clans/${id}/join`, { method: 'POST' });
export const cancelClanRequest = (id) => request(`/clans/${id}/cancel`, { method: 'POST' });
export const getMyClan = () => request('/clan');
export const leaveClan = () => request('/clan/leave', { method: 'POST' });
export const decideClanRequest = (userId, accept) => request(`/clan/requests/${userId}`, json('POST', { accept }));
export const inviteToClan = (userId) => request('/clan/invite', json('POST', { userId }));
export const kickFromClan = (userId) => request('/clan/kick', json('POST', { userId }));
export const transferClan = (userId) => request('/clan/transfer', json('POST', { userId }));
export const searchClanCandidates = (q) => request(`/clan/search?q=${encodeURIComponent(q)}`);
export const getClanMessages = (after = 0) => request(`/clan/messages${after ? `?after=${after}` : ''}`);
export const sendClanMessage = (text) => request('/clan/messages', json('POST', { text }));
export const getClanEvents = () => request('/clan/events');
export const createClanEvent = (payload) => request('/clan/events', json('POST', payload));
export const resolveClanEvent = (id, optionId) => request(`/clan/events/${id}/resolve`, json('POST', { optionId }));

// ---------- Прогнозы с друзьями ----------
export const getFriendBets = () => request('/friend-bets');
export const createFriendBet = (payload) => request('/friend-bets', json('POST', payload));
export const searchFriends = (q) => request(`/friend-bets/search?q=${encodeURIComponent(q)}`);
export const inviteToFriendBet = (id, userId) => request(`/friend-bets/${id}/invite`, json('POST', { userId }));
export const resolveFriendBet = (id, optionId) => request(`/friend-bets/${id}/resolve`, json('POST', { optionId }));
export const voteEvent = (id, fair) => request(`/events/${id}/vote`, json('POST', { fair }));

// ---------- Пельменный сезон (пропуск) ----------
export const getPass = () => request('/pass');
export const finishPassOrder = (kind) => request(`/pass/orders/${kind}/done`, { method: 'POST' });
export const claimPass = (level, lane, pick) => request('/pass/claim', json('POST', { level, lane, ...(pick ? { pick } : {}) }));
export const claimPassAll = () => request('/pass/claim-all', { method: 'POST' });
export const buyPass = () => request('/pass/buy', { method: 'POST' });
