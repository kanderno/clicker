import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chanceAtLeast, cleanJoke, createAbsurd, expectedCount, hasStem, NEWS_JOKES, OMENS, parseFeed, pickThreshold, wordsWindow,
} from '../src/absurdEvents.js';

const HOUR = 3600_000;
const T0 = Date.parse('2026-12-17T09:00:00Z'); // 12:00 МСК
const item = (title, at) => `<item><title>${title}</title><pubDate>${new Date(at).toUTCString()}</pubDate></item>`;

test('лента: заголовки, CDATA и сущности; слово ищется с начала', () => {
  const feed = parseFeed(`<rss>${item('<![CDATA[Трамп &amp; «Ко»]]>', T0)}${item('Без даты', NaN)}</rss>`);
  assert.deepEqual(feed, [{ title: 'Трамп & «Ко»', at: T0 }]);
  assert.equal(hasStem('Соратник Трампа удивил', ['трамп']), true);
  assert.equal(hasStem('Эскот и компания', ['кот']), false);
});

test('порог даёт шансы около половины, редкие слова отбрасываются', () => {
  assert.ok(Math.abs(chanceAtLeast(1, 1) - 0.632) < 0.001);
  for (const mean of [0.8, 1.7, 5, 12]) {
    const { p } = pickThreshold(mean);
    assert.ok(p >= 0.3 && p <= 0.7, `${mean}: ${p}`);
  }
  assert.equal(pickThreshold(0.05), null);
  assert.equal(pickThreshold(0), null);
});

test('окно начинается после закрытия ставок и целиком днём по Москве', () => {
  for (let h = 0; h < 24; h++) {
    const deadline = T0 + h * HOUR + 1234;
    const { from, to } = wordsWindow(deadline);
    assert.ok(from >= deadline);
    const start = new Date(from + 3 * HOUR).getUTCHours();
    assert.ok(start >= 10 && start <= 16, String(start));
    assert.equal(to - from, 6 * HOUR);
  }
});

test('шутки: готовые проходят проверку, чёрный юмор и мусор — нет', () => {
  for (const t of [...OMENS, ...NEWS_JOKES.map((j) => j.title)]) assert.equal(cleanJoke(t), t);
  for (const t of ['Умрёт ли кто-нибудь?', 'Начнётся ли война котов?', 'Короткий?', 'Без вопроса в конце', 'Победит ли ИИ чайник?', 'Найдёт ли Путин носок?', null]) {
    assert.equal(cleanJoke(t), null, String(t));
  }
});

const feedXml = (from, count, stepMs, every) =>
  Array.from({ length: count }, (_, i) => item(i % every ? `Новость номер ${i}` : 'Трамп что-то сказал', from + i * stepMs)).join('');

test('вопрос по новостям: свежая шутка с условием в описании, итог считается по окну', async () => {
  const day = Date.parse('2026-12-17T07:00:00Z'); // 10:00 МСК
  let xml = feedXml(day, 100, 6 * 60_000, 10);
  assert.ok(expectedCount(parseFeed(xml), ['трамп']) > 4);
  const a = createAbsurd({
    getText: async () => xml,
    getJson: async () => { throw new Error('нет погоды'); },
    ask: async () => [
      { title: 'Погибнет ли Трамп?', stem: 'трамп' },
      { title: 'Найдёт ли Трамп свой тапок?', stem: 'трамп' },
      { title: 'Полетит ли бегемот в космос?', stem: 'бегемот' }, // такого слова в ленте нет
    ],
    formatTime: () => 'T',
    random: () => 0.9, // сначала свежие шутки по новостям
  });
  const ev = await a.make({ deadline: T0, measureAt: T0, recent: [] });
  assert.equal(ev.title, 'Найдёт ли Трамп свой тапок?');
  assert.match(ev.description, /Ленте\.ру выйдет хотя бы \d+ заголов.*«трамп»/);
  assert.ok(ev.chance >= 0.3 && ev.chance <= 0.7);

  const d = { type: 'words', stems: ['трамп'], need: 3, from: new Date(T0).toISOString(), measure_at: new Date(T0 + 6 * HOUR).toISOString() };
  const old = item('Старое', T0 - HOUR);
  const hits = (n) => Array.from({ length: n }, (_, i) => item('Трамп снова тут', T0 + 60_000 + i * HOUR)).join('');
  xml = old + hits(3);
  assert.equal(await a.check(d), true);
  xml = old + hits(2) + item('Трамп опоздал', T0 + 6 * HOUR); // за окном — не считается
  assert.equal(await a.check(d), false);
  xml = hits(2); // начало окна из ленты уже ушло
  assert.equal(await a.check(d), null);
});
