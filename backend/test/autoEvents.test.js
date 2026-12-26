import test from 'node:test';
import assert from 'node:assert/strict';
import { createAutoEvents, extractJson, roundPrice, validateNewsEvent } from '../src/autoEvents.js';

const HOUR = 3600_000;
const T0 = Date.parse('2026-12-17T12:00:00Z');

// Подделка Supabase: таблицы в памяти, фильтры eq/in/not-null/gt/lte, update/delete и два RPC.
function fakeDb(custom = {}) {
  const settings = { auto_events_absurd: 0, ...custom }; // абсурдные события проверяются отдельно
  const db = {
    settings: Object.entries(settings).map(([key, value]) => ({ key, value })),
    events: [],
    event_options: [],
    rpcCalls: [],
  };
  let nextId = 1;
  const builder = (table) => {
    let rows = db[table];
    let op = 'select';
    let patch = null;
    const b = {
      select: () => b,
      update: (p) => ((op = 'update'), (patch = p), b),
      delete: () => ((op = 'delete'), b),
      eq: (c, v) => ((rows = rows.filter((r) => r[c] === v)), b),
      in: (c, vs) => ((rows = rows.filter((r) => vs.includes(r[c]))), b),
      not: (c) => ((rows = rows.filter((r) => r[c] !== null && r[c] !== undefined)), b),
      gt: (c, v) => ((rows = rows.filter((r) => r[c] > v)), b),
      lte: (c, v) => ((rows = rows.filter((r) => r[c] <= v)), b),
      order: (c, { ascending = true } = {}) => {
        rows = [...rows].sort((x, y) => (x[c] > y[c] ? 1 : -1) * (ascending ? 1 : -1));
        return b;
      },
      limit: (n) => ((rows = rows.slice(0, n)), b),
      then: (res) => {
        if (op === 'update') rows.forEach((r) => Object.assign(r, patch));
        if (op === 'delete') db[table] = db[table].filter((r) => !rows.includes(r));
        res({ data: rows, error: null });
      },
    };
    return b;
  };
  return {
    db,
    client: {
      from: builder,
      async rpc(name, args) {
        db.rpcCalls.push({ name, args });
        if (name === 'admin_create_event') {
          const id = nextId++;
          db.events.push({
            id, title: args.p_title, description: args.p_description, deadline: args.p_deadline,
            status: 'open', created_at: new Date(clock.t).toISOString(), auto_kind: null, auto_data: null, auto_tries: 0,
          });
          args.p_options.forEach((title, i) => db.event_options.push({ id: id * 10 + i, event_id: id, title, position: i + 1 }));
          return { data: id, error: null };
        }
        if (name === 'admin_resolve_event') {
          const ev = db.events.find((e) => e.id === args.p_event);
          ev.status = args.p_option ? 'resolved' : 'cancelled';
          ev.winning_option_id = args.p_option;
          return { data: [{ res_changed: true }], error: null };
        }
        throw new Error(`unexpected rpc ${name}`);
      },
    },
  };
}

const clock = { t: T0 };
const log = { info() {}, warn() {}, error() {} };
const json = (body, status = 200) => ({ ok: status < 400, status, json: async () => body });

// Биржа: текущая цена и цена свечи в момент замера; генератор текстов отвечает заданным JSON или ошибкой.
function fakeFetch({ now = 100000.4, at = 101000, text = null } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, body: init?.body ? JSON.parse(init.body) : null });
    if (url.includes('/ticker/price')) return json({ price: String(now) });
    if (url.includes('/klines')) {
      const start = Number(new URL(url).searchParams.get('startTime'));
      return json([[start, String(at)]]);
    }
    if (url.includes('generativelanguage')) {
      const body = JSON.parse(init.body);
      if (body.tools) return json({ error: { message: 'quota' } }, 429); // поиск недоступен
      return json({ candidates: [{ content: { parts: [{ text: text ?? '{"hook":"Интрига!"}' }] } }] });
    }
    throw new Error(`unexpected ${url}`);
  };
  fn.calls = calls;
  return fn;
}

test('helpers: округление порога, JSON из текста, проверка события из новостей', () => {
  assert.equal(roundPrice(100000.4), 100000);
  assert.equal(roundPrice(2.34567), 2.346);
  assert.equal(roundPrice(0.123456), 0.1235);
  assert.deepEqual(extractJson('```json\n{"a":1}\n```'), { a: 1 });
  assert.equal(extractJson('нет json'), null);

  const good = {
    title: 'Кто победит в матче А — Б?', description: 'x', options: ['А', 'Ничья', 'Б'], odds: [2, 3.5, 100],
    starts_at: new Date(T0 + 24 * HOUR).toISOString(), result_known_at: new Date(T0 + 27 * HOUR).toISOString(),
  };
  const ev = validateNewsEvent(good, T0);
  assert.deepEqual(ev.odds, [2, 3.5, 8]); // кэф зажат сверху
  assert.equal(ev.deadline, T0 + 24 * HOUR - 10 * 60_000);
  assert.equal(validateNewsEvent({ ...good, starts_at: new Date(T0 + HOUR).toISOString() }, T0), null);
  assert.equal(validateNewsEvent({ ...good, options: ['А', 'а'] }, T0), null);
  assert.equal(validateNewsEvent({ ...good, result_known_at: 'когда-нибудь' }, T0), null);
});

test('без поиска выставляется событие по курсу, итог по бирже: выше порога — «Да»', async () => {
  clock.t = T0;
  const { db, client } = fakeDb();
  const fetchImpl = fakeFetch({ at: 100500 });
  const auto = createAutoEvents({ supabase: client, log, apiKey: 'k', fetchImpl, now: () => clock.t });

  await auto.tick();
  assert.equal(db.events.length, 1);
  const ev = db.events[0];
  assert.equal(ev.auto_kind, 'price');
  assert.equal(ev.auto_data.threshold, 100000);
  assert.match(ev.title, /дороже 100\s000 \$/);
  assert.match(ev.description, /^Интрига!/);
  const create = db.rpcCalls[0].args;
  assert.deepEqual(create.p_options, ['Да', 'Нет']);
  assert.deepEqual(create.p_odds, [1.9, 1.9]);
  assert.equal(Date.parse(create.p_deadline), T0 + 6 * HOUR);
  assert.equal(Date.parse(ev.auto_data.measure_at), T0 + 18 * HOUR);

  // Следующее событие — не раньше чем через auto_events_every_hours.
  clock.t = T0 + HOUR;
  await auto.tick();
  assert.equal(db.events.length, 1);

  // Приём закрыт, но замер ещё не наступил — итог не подводим.
  clock.t = T0 + 7 * HOUR;
  await auto.tick();
  assert.equal(db.events[0].status, 'open');

  clock.t = T0 + 18 * HOUR + 60_000;
  await auto.tick();
  assert.equal(db.events[0].status, 'resolved');
  assert.equal(db.events[0].winning_option_id, db.event_options.find((o) => o.title === 'Да').id);
});

test('цена ровно на пороге — «Нет»; генератор текстов недоступен — текст по шаблону', async () => {
  clock.t = T0;
  const { db, client } = fakeDb({ auto_events_open: 1 });
  const fetchImpl = fakeFetch({ at: 100000 });
  const auto = createAutoEvents({ supabase: client, log, apiKey: '', fetchImpl, now: () => clock.t });

  await auto.tick();
  assert.match(db.events[0].description, /^Сейчас /);
  assert.ok(!fetchImpl.calls.some((c) => c.url.includes('generativelanguage')));

  clock.t = T0 + 30 * HOUR;
  await auto.tick();
  assert.equal(db.events[0].winning_option_id, db.event_options.find((o) => o.title === 'Нет').id);
  // Лимит открытых событий (1) соблюдается: новое выставлено только после закрытия старого.
  assert.equal(db.events.filter((e) => e.status === 'open').length, 1);
});

test('выключено в админке — новых событий нет, но итоги старых подводятся', async () => {
  clock.t = T0;
  const { db, client } = fakeDb({ auto_events_on: 0 });
  db.events.push({
    id: 50, title: 'old', deadline: new Date(T0 - 20 * HOUR).toISOString(), status: 'open',
    created_at: new Date(T0 - 30 * HOUR).toISOString(), auto_kind: 'price', auto_tries: 0,
    auto_data: { symbol: 'BTCUSDT', threshold: 99000, measure_at: new Date(T0 - 8 * HOUR).toISOString() },
  });
  db.event_options.push({ id: 500, event_id: 50, title: 'Да', position: 1 }, { id: 501, event_id: 50, title: 'Нет', position: 2 });
  const auto = createAutoEvents({ supabase: client, log, fetchImpl: fakeFetch({ at: 99500 }), now: () => clock.t });

  await auto.tick();
  assert.equal(db.events.length, 1);
  assert.equal(db.events[0].winning_option_id, 500);
});

test('событие из новостей без итога: попытки копятся, через 48 часов — отмена с возвратом', async () => {
  clock.t = T0;
  const { db, client } = fakeDb({ auto_events_on: 0 });
  db.events.push({
    id: 7, title: 'Кто победит?', description: '', deadline: new Date(T0 - HOUR).toISOString(), status: 'open',
    created_at: new Date(T0 - 30 * HOUR).toISOString(), auto_kind: 'news', auto_tries: 0,
    auto_data: { resolve_after: new Date(T0 - HOUR / 2).toISOString() },
  });
  db.event_options.push({ id: 70, event_id: 7, title: 'А', position: 1 }, { id: 71, event_id: 7, title: 'Б', position: 2 });
  const auto = createAutoEvents({ supabase: client, log, apiKey: 'k', fetchImpl: fakeFetch(), now: () => clock.t });

  await auto.tick();
  assert.equal(db.events[0].status, 'open');
  assert.equal(db.events[0].auto_tries, 1);

  clock.t = T0 + 49 * HOUR;
  await auto.tick();
  assert.equal(db.events[0].status, 'cancelled');
  assert.equal(db.rpcCalls.at(-1).args.p_option, null);
});

test('абсурдное событие: создаётся по погоде, итог подводится сам, при недоступных данных — курс', async () => {
  clock.t = T0;
  let temp = -20.2;
  const fetchImpl = async (url) => {
    if (url.includes('lenta.ru')) return { ok: false, status: 503 };
    if (url.includes('open-meteo')) return json({ hourly: { temperature_2m: [temp] } });
    throw new Error(`unexpected ${url}`);
  };
  const { db, client } = fakeDb({ auto_events_absurd: 100, auto_events_open: 1 });
  const auto = createAutoEvents({ supabase: client, log, fetchImpl, now: () => clock.t });
  await auto.tick();
  const ev = db.events[0];
  assert.equal(ev.auto_kind, 'absurd');
  assert.equal(ev.auto_data.below, -20);
  assert.match(ev.description, /холоднее −20°/);
  assert.deepEqual(db.rpcCalls[0].args.p_odds, [1.9, 1.9]);

  temp = -20; // ровно на пороге — «Нет»
  clock.t = Date.parse(ev.auto_data.measure_at) + 60_000;
  await auto.tick();
  assert.equal(ev.winning_option_id, db.event_options.find((o) => o.event_id === ev.id && o.title === 'Нет').id);

  const down = fakeDb({ auto_events_absurd: 100 });
  const priceOnly = async (url) => (url.includes('/ticker/price') ? json({ price: '100' }) : { ok: false, status: 503, json: async () => null });
  await createAutoEvents({ supabase: down.client, log, fetchImpl: priceOnly, now: () => clock.t }).tick();
  assert.equal(down.db.events[0].auto_kind, 'price');
});
