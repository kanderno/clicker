// Автособытия: сервер сам выставляет события для прогнозов и сам подводит итог.
//  * 'price' — «будет ли монета дороже X в такое-то время». Порог = текущий курс, поэтому шансы ~50/50.
//    Приём прогнозов закрывается за auto_events_wait_hours до замера, итог — цена с биржи в момент замера.
//  * 'news'  — реальное событие (спорт, новости) с поиском свежей информации. Если поиск недоступен,
//    вместо него выставляется событие по курсу. Итог проверяется так же, через поиск; если за
//    AUTO_GIVE_UP_HOURS понять итог не удалось — событие отменяется и ставки возвращаются.
//  * 'absurd' — шуточный вопрос с честным условием по заголовкам новостей или погоде (absurdEvents.js).
//    Их доля среди новых событий — auto_events_absurd, %.
// Выплаты делает та же admin_resolve_event, что и у админа (ledger, уведомления).
import { SETTINGS } from './adminGame.js';
import { createAbsurd } from './absurdEvents.js';

export const AUTO_KEYS = [
  'auto_events_on', 'auto_events_open', 'auto_events_every_hours',
  'auto_events_bet_hours', 'auto_events_wait_hours', 'auto_events_odds', 'auto_events_news', 'auto_events_absurd',
];
const AUTO_GIVE_UP_HOURS = 48;
const HOUR = 3600_000;

export const COINS = [
  { symbol: 'BTCUSDT', name: 'Bitcoin' },
  { symbol: 'ETHUSDT', name: 'Ethereum' },
  { symbol: 'TONUSDT', name: 'Toncoin' },
  { symbol: 'SOLUSDT', name: 'Solana' },
  { symbol: 'BNBUSDT', name: 'BNB' },
  { symbol: 'XRPUSDT', name: 'XRP' },
  { symbol: 'DOGEUSDT', name: 'Dogecoin' },
];

// Порог в «человеческом» виде: дорогие монеты — целые доллары, дешёвые — 2–4 знака.
export function roundPrice(p) {
  const digits = p >= 1000 ? 0 : p >= 10 ? 2 : p >= 1 ? 3 : 4;
  return Number(p.toFixed(digits));
}

export function formatUsd(p) {
  return `${p.toLocaleString('ru-RU', { maximumFractionDigits: 4 })} $`;
}

export function formatTime(ms, timeZone) {
  const text = new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit', timeZone, timeZoneName: 'short',
  }).format(new Date(ms));
  return timeZone === 'Europe/Moscow' ? text.replace('GMT+3', 'МСК') : text;
}

// Первый JSON-объект или массив из текста ответа (ответ иногда приходит в ```json … ```).
export function extractJson(text) {
  const start = text.search(/[[{]/);
  if (start < 0) return null;
  const open = text[start];
  const end = text.lastIndexOf(open === '{' ? '}' : ']');
  if (end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
}

const clamp = (x, lo, hi) => Math.min(Math.max(x, lo), hi);
const cleanText = (s, max) => (typeof s === 'string' ? s.replace(/\s+/g, ' ').trim().slice(0, max) : '');

// Проверка события из новостей: даты в разумных пределах, 2–4 разных варианта, кэфы зажаты.
export function validateNewsEvent(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const title = cleanText(raw.title, 200);
  const description = cleanText(raw.description, 600);
  const startsAt = Date.parse(raw.starts_at);
  const resolveAfter = Date.parse(raw.result_known_at);
  if (title.length < 10 || !Number.isFinite(startsAt) || !Number.isFinite(resolveAfter)) return null;
  if (startsAt < now + 2 * HOUR || startsAt > now + 7 * 24 * HOUR) return null;
  if (resolveAfter < startsAt || resolveAfter > startsAt + 3 * 24 * HOUR) return null;
  if (!Array.isArray(raw.options) || raw.options.length < 2 || raw.options.length > 4) return null;
  const options = raw.options.map((o) => cleanText(o, 100));
  if (options.some((o) => !o) || new Set(options.map((o) => o.toLowerCase())).size !== options.length) return null;
  const odds = options.map((_, i) => {
    const k = Number(raw.odds?.[i]);
    return Math.round(clamp(Number.isFinite(k) ? k : 2, 1.15, 8) * 100) / 100;
  });
  return { title, description, options, odds, deadline: startsAt - 10 * 60_000, resolveAfter };
}

export function createAutoEvents({
  supabase,
  log,
  apiKey = '',
  model = 'gemini-flash-lite-latest',
  timeZone = 'Europe/Moscow',
  fetchImpl = fetch,
  now = () => Date.now(),
}) {
  let busy = false;
  let timer = null;

  async function settings() {
    const { data, error } = await supabase.from('settings').select('key, value').in('key', AUTO_KEYS);
    if (error) throw error;
    const byKey = new Map(data.map((r) => [r.key, Number(r.value)]));
    return Object.fromEntries(AUTO_KEYS.map((k) => [k, byKey.get(k) ?? SETTINGS[k].def]));
  }

  async function getJson(url, init) {
    const res = await fetchImpl(url, { ...init, signal: AbortSignal.timeout(60_000) });
    const body = await res.json().catch(() => null);
    if (!res.ok) throw new Error(`http_${res.status}: ${body?.error?.message ?? ''}`.slice(0, 200));
    return body;
  }

  // Запрос к генератору текста. search = искать свежую информацию в интернете.
  async function ask(prompt, { search = false } = {}) {
    if (!apiKey) throw new Error('no_key');
    const body = {
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      ...(search ? { tools: [{ google_search: {} }] } : { generationConfig: { responseMimeType: 'application/json' } }),
    };
    const j = await getJson(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify(body),
    });
    const text = (j?.candidates?.[0]?.content?.parts ?? []).filter((p) => !p.thought).map((p) => p.text ?? '').join('');
    return extractJson(text);
  }

  async function getText(url) {
    const res = await fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0 (pelmen-market)' }, signal: AbortSignal.timeout(20_000) });
    if (!res.ok) throw new Error(`http_${res.status}`);
    return res.text();
  }

  const absurd = createAbsurd({ getText, getJson, ask, formatTime: (ms) => formatTime(ms, timeZone) });

  async function price(symbol, atMs = null) {
    const base = 'https://data-api.binance.vision/api/v3';
    if (atMs === null) {
      const j = await getJson(`${base}/ticker/price?symbol=${symbol}`);
      return Number(j.price);
    }
    // Цена открытия минутной свечи, начавшейся в момент замера.
    const j = await getJson(`${base}/klines?symbol=${symbol}&interval=1m&limit=1&startTime=${atMs}`);
    const candle = j?.[0];
    if (!candle || candle[0] > atMs + 5 * 60_000) return null;
    return Number(candle[1]);
  }

  async function insertEvent({ title, description, deadline, options, odds, kind, data }) {
    const { data: id, error } = await supabase.rpc('admin_create_event', {
      p_title: title,
      p_description: description || null,
      p_deadline: new Date(deadline).toISOString(),
      p_options: options,
      p_mode: 'odds',
      p_odds: odds,
    });
    if (error) throw error;
    const { error: upErr } = await supabase.from('events').update({ auto_kind: kind, auto_data: data }).eq('id', id);
    if (upErr) {
      // Без пометки событие никто не закроет автоматически — убираем его, ставок на нём ещё нет.
      await supabase.from('events').delete().eq('id', id);
      throw upErr;
    }
    log.info({ id, kind, title }, 'auto event created');
    return id;
  }

  async function createPriceEvent(s, busySymbols) {
    const free = COINS.filter((c) => !busySymbols.has(c.symbol));
    const coin = free[Math.floor(Math.random() * free.length)] ?? COINS[0];
    const current = await price(coin.symbol);
    if (!(current > 0)) throw new Error('bad_price');
    const threshold = roundPrice(current);
    const t = now();
    const deadline = t + s.auto_events_bet_hours * HOUR;
    const measureAt = Math.ceil((deadline + s.auto_events_wait_hours * HOUR) / HOUR) * HOUR; // ровный час
    const when = formatTime(measureAt, timeZone);
    const title = `${coin.name} будет дороже ${formatUsd(threshold)} — ${when}?`;
    let description = `Сейчас ${coin.name} стоит ${formatUsd(threshold)}. Итог — по курсу биржи ${when}: выше порога — «Да», ровно столько же или ниже — «Нет».`;
    try {
      const extra = await ask(
        `Ты ведущий игры с прогнозами. Напиши одно-два живых интригующих предложения на русском (до 200 символов) ` +
          `к вопросу «${title}». Сейчас курс ${formatUsd(threshold)}. Не придумывай новости и цифры, не давай советов. ` +
          `Ответ — JSON {"hook": "..."}`,
      );
      const hook = cleanText(extra?.hook, 220);
      if (hook) description = `${hook} ${description}`;
    } catch (err) {
      log.warn({ err: err.message }, 'auto event text failed, using template');
    }
    const k = s.auto_events_odds;
    return insertEvent({
      title, description, deadline, options: ['Да', 'Нет'], odds: [k, k], kind: 'price',
      data: { symbol: coin.symbol, threshold, measure_at: new Date(measureAt).toISOString() },
    });
  }

  async function createAbsurdEvent(s, recent) {
    const deadline = now() + s.auto_events_bet_hours * HOUR;
    const measureAt = Math.ceil((deadline + s.auto_events_wait_hours * HOUR) / HOUR) * HOUR;
    const { chance, ...ev } = await absurd.make({ deadline, measureAt, recent });
    // Коэффициент из настройки — для шансов 50/50, иначе пересчитываем с той же маржой.
    const odds = [chance, 1 - chance].map((p) => Math.round(clamp(s.auto_events_odds / 2 / p, 1.01, 10) * 100) / 100);
    return insertEvent({ ...ev, deadline, options: ['Да', 'Нет'], odds, kind: 'absurd' });
  }

  async function createNewsEvent(openTitles) {
    const t = now();
    const raw = await ask(
      `Сегодня ${new Date(t).toISOString()}. Найди в свежих новостях одно реальное событие, итог которого станет ` +
        `известен в ближайшие 1–3 дня и будет интересен игрокам: топовый футбольный или хоккейный матч, UFC, ` +
        `киберспорт, громкая премьера, решение известной компании. Не повторяй: ${openTitles.join('; ') || '—'}. ` +
        `Итог должен быть однозначным и проверяемым по новостям. Коэффициенты — честные букмекерские с маржой ~5%. ` +
        `Ответь ТОЛЬКО JSON: {"title":"вопрос на русском до 150 символов","description":"контекст до 400 символов",` +
        `"options":["2–4 варианта"],"odds":[по числу на вариант],"starts_at":"ISO UTC начала события",` +
        `"result_known_at":"ISO UTC, когда итог точно известен"}`,
      { search: true },
    );
    const ev = validateNewsEvent(raw, t);
    if (!ev) throw new Error('bad_news_event');
    return insertEvent({
      ...ev, kind: 'news', data: { resolve_after: new Date(ev.resolveAfter).toISOString() },
    });
  }

  async function maybeCreate(s) {
    const { data: open, error } = await supabase
      .from('events').select('id, title, auto_kind, auto_data, created_at')
      .not('auto_kind', 'is', null).eq('status', 'open').gt('deadline', new Date(now()).toISOString());
    if (error) throw error;
    if (open.length >= s.auto_events_open) return null;
    const { data: last, error: lastErr } = await supabase
      .from('events').select('title, created_at').not('auto_kind', 'is', null)
      .order('created_at', { ascending: false }).limit(12); // последние вопросы не повторяем
    if (lastErr) throw lastErr;
    if (last.length && now() - Date.parse(last[0].created_at) < s.auto_events_every_hours * HOUR) return null;

    if (Math.random() * 100 < s.auto_events_absurd) {
      try {
        return await createAbsurdEvent(s, last.map((e) => e.title));
      } catch (err) {
        log.warn({ err: err.message }, 'auto absurd event failed, falling back');
      }
    }
    if (s.auto_events_news && apiKey) {
      try {
        return await createNewsEvent(open.map((e) => e.title));
      } catch (err) {
        log.warn({ err: err.message }, 'auto news event failed, falling back to price');
      }
    }
    const usedSymbols = new Set(open.filter((e) => e.auto_kind === 'price').map((e) => e.auto_data?.symbol));
    return createPriceEvent(s, usedSymbols);
  }

  async function settle(ev, optionId) {
    const { error } = await supabase.rpc('admin_resolve_event', { p_event: ev.id, p_option: optionId });
    if (error) throw error;
    log.info({ id: ev.id, optionId }, optionId ? 'auto event resolved' : 'auto event cancelled');
  }

  async function resolveOne(ev, options) {
    const t = now();
    const d = ev.auto_data ?? {};
    const dueAt = Date.parse(ev.auto_kind === 'news' ? d.resolve_after : d.measure_at);
    if (!Number.isFinite(dueAt)) return settle(ev, null);
    if (t < dueAt) return;

    let winner = null;
    try {
      if (ev.auto_kind === 'price') {
        const p = await price(d.symbol, dueAt);
        if (p !== null) winner = options[p > Number(d.threshold) ? 0 : 1];
      } else if (ev.auto_kind === 'absurd') {
        const yes = await absurd.check(d);
        if (yes !== null) winner = options[yes ? 0 : 1];
      } else {
        const r = await ask(
          `Сегодня ${new Date(t).toISOString()}. Событие: «${ev.title}». ${ev.description ?? ''} ` +
            `Варианты: ${options.map((o, i) => `${i}) ${o.title}`).join('; ')}. Найди в новостях, чем всё закончилось. ` +
            `Ответь ТОЛЬКО JSON {"winner": номер варианта или null, если итог ещё неизвестен или не совпадает ни с одним}`,
          { search: true },
        );
        const i = r?.winner;
        if (Number.isInteger(i) && i >= 0 && i < options.length) winner = options[i];
      }
    } catch (err) {
      log.warn({ id: ev.id, err: err.message }, 'auto event check failed');
    }

    if (winner) return settle(ev, winner.id);
    if (t > dueAt + AUTO_GIVE_UP_HOURS * HOUR) return settle(ev, null);
    await supabase.from('events').update({ auto_tries: (ev.auto_tries ?? 0) + 1 }).eq('id', ev.id);
  }

  async function resolveDue() {
    const { data: due, error } = await supabase
      .from('events').select('id, title, description, auto_kind, auto_data, auto_tries')
      .not('auto_kind', 'is', null).eq('status', 'open').lte('deadline', new Date(now()).toISOString());
    if (error) throw error;
    if (!due.length) return;
    const { data: opts, error: optErr } = await supabase
      .from('event_options').select('id, event_id, title, position')
      .in('event_id', due.map((e) => e.id)).order('position');
    if (optErr) throw optErr;
    for (const ev of due) {
      try {
        await resolveOne(ev, opts.filter((o) => o.event_id === ev.id));
      } catch (err) {
        log.error({ id: ev.id, err: err.message }, 'auto event resolve failed');
      }
    }
  }

  // Итоги подводятся всегда (даже если админ выключил автособытия), новые события — только когда включено.
  async function tick() {
    if (busy) return;
    busy = true;
    try {
      await resolveDue();
      const s = await settings();
      if (s.auto_events_on) await maybeCreate(s);
    } catch (err) {
      log.error({ err: err.message }, 'auto events tick failed');
    } finally {
      busy = false;
    }
  }

  return {
    tick,
    start(everyMs = 5 * 60_000) {
      setTimeout(tick, 15_000).unref?.();
      timer = setInterval(tick, everyMs);
      timer.unref?.();
    },
    stop: () => clearInterval(timer),
  };
}
