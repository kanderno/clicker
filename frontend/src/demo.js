// Мок API для превью дизайна (VITE_DEMO=1). Данные живут в памяти вкладки и не трогают сервер.
const s = {
  balance: 184250,
  peak: 184250,
  tapLevel: 4,
  streakDays: 3,
  claimed: false,
  steals: 2,
  bonusSpins: 1,
  free: true,
  savings: 50000,
};

const leagues = [
  { id: 1, name: 'Сырое тесто', minPeak: 0, rewards: [5000, 3000, 1000] },
  { id: 2, name: 'Лепщик', minPeak: 50000, rewards: [20000, 10000, 5000] },
  { id: 3, name: 'Варщик', minPeak: 150000, rewards: [60000, 30000, 15000] },
  { id: 4, name: 'Шеф-пельменщик', minPeak: 500000, rewards: [200000, 100000, 50000] },
  { id: 5, name: 'Пельменный барон', minPeak: 2000000, rewards: [1e6, 5e5, 25e4] },
];

const names = ['Даша', 'Артём', 'Олег', 'Мила', 'Тимур', 'Соня', 'Ваня'];
const players = () => {
  const list = names.map((n, i) => ({ id: i + 10, username: `u${i}`, firstName: n, photoUrl: null, balance: 420000 - i * 47000, vip: i === 0 }));
  list.push({ id: 1, username: 'me', firstName: 'Ты', photoUrl: null, balance: s.balance, vip: false });
  return list.sort((a, b) => b.balance - a.balance).map((p, i) => ({ ...p, place: i + 1, isMe: p.id === 1 }));
};

const locs = [
  { id: 1, code: 'stall', name: 'Ларёк', level: 3, maxLevel: 10, incomePerHour: 1200, nextIncome: 1800, upgradeCost: 15000, pending: 2400, pendingMax: 3600 },
  { id: 2, code: 'shop', name: 'Магазин', level: 1, maxLevel: 10, incomePerHour: 2500, nextIncome: 4000, upgradeCost: 40000, pending: 1800, pendingMax: 7500 },
  { id: 3, code: 'canteen', name: 'Столовая', level: 0, maxLevel: 10, incomePerHour: 0, nextIncome: 6000, upgradeCost: 90000, pending: 0, pendingMax: 0 },
  { id: 4, code: 'restaurant', name: 'Ресторан', level: 0, maxLevel: 10, incomePerHour: 0, nextIncome: 15000, upgradeCost: 250000, pending: 0, pendingMax: 0 },
];

const prizes = [
  { id: 1, label: '500', kind: 'coins', value: 500 },
  { id: 2, label: 'Кража', kind: 'steal', value: 1 },
  { id: 3, label: '2 000', kind: 'coins', value: 2000 },
  { id: 4, label: 'Фрибет 100', kind: 'free_bet', value: 100 },
  { id: 5, label: '10 000', kind: 'coins', value: 10000 },
  { id: 6, label: '1 000', kind: 'coins', value: 1000 },
];

const rewards = [
  { coins: 1000 }, { coins: 2500 }, { coins: 5000, spins: 1 }, { coins: 10000 },
  { coins: 15000, steals: 1 }, { coins: 25000, boost: 60 }, { coins: 50000, vip: 24 },
];

const power = () => s.tapLevel;
const tapCost = () => 2000 * 2 ** (s.tapLevel - 1);
const fail = (code) => { const e = new Error(code); e.status = 400; throw e; };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// Пропуск: те же правила, что в backend/sql/027_pass.sql, только в памяти.
const PASS_REWARDS = [
  [{ coins: 500 }, { coins: 1500 }], [{ spins: 1 }, { spins: 2 }], [{ coins: 700 }, { steals: 1 }],
  [{ boost: 15 }, { coins: 2000 }], [{ lucky: 1 }, { boost: 60 }], [{ coins: 800 }, { spins: 2 }],
  [{ steals: 1 }, { coins: 2500 }], [{ coins: 1000 }, { vip: 24 }], [{ spins: 1 }, { steals: 2 }],
  [{ lucky: 2 }, { coins: 3000 }], [{ coins: 1200 }, { boost: 60 }], [{ lucky: 6 }, { coins: 15000, vip: 168 }],
].map(([free, premium], i) => ({ level: i + 1, free, premium }));
const pass = {
  season: { id: 1, name: 'Зимняя варка', endsAt: new Date(Date.now() + 12.3 * 864e5).toISOString() },
  xp: 660, levelXp: 120, maxLevel: PASS_REWARDS.length, premium: false, price: 25000, bonusXp: 20, rewards: PASS_REWARDS,
  claims: [1, 2, 3].map((level) => ({ level, lane: 'free', reward: PASS_REWARDS[level - 1].free })),
  orders: [
    { kind: 'tap', target: 2400, progress: 2400, xp: 60, done: false },
    { kind: 'bank', target: 1200, progress: 500, xp: 40, done: false },
    { kind: 'spin', target: 1, progress: 1, xp: 40, done: true },
  ],
  ordersResetAt: new Date(Date.now() + 5.4 * 36e5).toISOString(),
};
function mockPass(route, body) {
  const level = () => Math.min(Math.floor(pass.xp / pass.levelXp), pass.maxLevel);
  const has = (l, lane) => pass.claims.some((c) => c.level === l && c.lane === lane);
  const take = (l, lane, reward) => {
    pass.claims = [...pass.claims, { level: l, lane, reward }];
    s.balance += reward.coins ?? 0;
  };
  if (route === '/pass') return { pass: { ...pass, level: level() } };
  if (route === '/pass/buy') {
    if (s.balance < pass.price) fail('insufficient_funds');
    s.balance -= pass.price;
    pass.premium = true;
    return { balance: s.balance };
  }
  if (route === '/pass/claim') {
    const { lucky, ...plain } = pass.rewards[body.level - 1][body.lane];
    const plate = lucky && [
      { filling: 'coin', coins: 1500 * lucky }, { filling: 'bay', spins: 1 + lucky }, { filling: 'pepper', boost: 30 + 15 * lucky },
    ].sort(() => Math.random() - 0.5);
    const reward = plate ? plate[body.pick - 1] : plain;
    take(body.level, body.lane, reward);
    return { reward, plate: plate ?? null, balance: s.balance };
  }
  if (route === '/pass/claim-all') {
    const sum = {};
    let count = 0;
    for (const r of pass.rewards.slice(0, level())) {
      for (const lane of pass.premium ? ['free', 'premium'] : ['free']) {
        if (r[lane].lucky || has(r.level, lane)) continue;
        take(r.level, lane, r[lane]);
        count += 1;
        for (const [k, v] of Object.entries(r[lane])) sum[k] = (sum[k] ?? 0) + v;
      }
    }
    return { reward: sum, count, balance: s.balance };
  }
  const o = pass.orders.find((x) => route === `/pass/orders/${x.kind}/done`);
  pass.orders = pass.orders.map((x) => (x === o ? { ...x, done: true } : x));
  pass.xp += o.xp;
  return { xp: o.xp, allDone: pass.orders.every((x) => x.done) };
}

export async function mockRequest(path, options = {}) {
  await wait(120);
  const body = options.body && typeof options.body === 'string' ? JSON.parse(options.body) : {};
  const route = path.split('?')[0];

  if (route.startsWith('/pass')) return mockPass(route, body);
  switch (route) {
    case '/auth':
      return { token: 'demo', user: { id: 1, firstName: 'Пельменщик', username: 'demo', balance: s.balance }, isAdmin: false };
    case '/config':
      return { logoUrl: null, coinUrl: null, navIcons: {} };
    case '/tap': {
      // как на сервере: темп пачки >= 8/сек — +2 за тап, >= 5/сек — +1
      const tps = body.active ? body.count / Math.max(body.active, body.count / 15) : 0;
      s.balance += body.count * (power() + (tps >= 8 ? 2 : tps >= 5 ? 1 : 0));
      s.peak = Math.max(s.peak, s.balance);
      return { balance: s.balance };
    }
    case '/game/state':
      return {
        balance: s.balance,
        tap: { level: s.tapLevel, power: power(), upgradeCost: s.tapLevel >= 20 ? null : tapCost(), maxLevel: 20 },
        streak: { days: s.streakDays, claimedToday: s.claimed, next: rewards[s.streakDays % 7], rewards },
        steals: { charges: s.steals, price: 25000, max: 5 },
        bonusSpins: s.bonusSpins,
        boost: { until: null, mult: 2 },
        vip: { until: null, wheelDiscount: 20 },
      };
    case '/tap/upgrade':
      if (s.balance < tapCost()) fail('insufficient_funds');
      s.balance -= tapCost();
      s.tapLevel += 1;
      return { balance: s.balance, level: s.tapLevel, nextCost: tapCost() };
    case '/streak/claim': {
      if (s.claimed) fail('already_claimed');
      const r = rewards[s.streakDays % 7];
      s.streakDays += 1;
      s.claimed = true;
      s.balance += r.coins ?? 0;
      return { ...r, day: s.streakDays, balance: s.balance };
    }
    case '/leaderboard': {
      const cur = leagues.filter((l) => l.minPeak <= s.peak).at(-1);
      const next = leagues.find((l) => l.minPeak > s.peak) ?? null;
      const all = players();
      return { league: cur, nextLeague: next, coinsToNext: next ? next.minPeak - s.peak : null, leagues, local: all.slice(0, 6), global: all };
    }
    case '/steal':
      if (!s.steals) fail('no_steal_charges');
      s.steals -= 1;
      s.balance += 3150;
      return { stolen: 3150, balance: s.balance };
    case '/steals/buy':
      if (s.balance < 25000) fail('insufficient_funds');
      s.balance -= 25000;
      s.steals += 1;
      return { balance: s.balance, charges: s.steals };
    case '/referrals':
      return { link: 'https://t.me/pelmen_bot?start=ref1', bonus: 5000, welcome: 2500, invited: 2, earned: 10000, friends: [] };
    case '/locations':
      return {
        balance: s.balance,
        tapPower: power(),
        coinsToNext: (leagues.find((l) => l.minPeak > s.peak)?.minPeak ?? s.peak) - s.peak || null,
        profitPerHour: locs.reduce((a, l) => a + l.incomePerHour, 0),
        pendingTotal: locs.reduce((a, l) => a + l.pending, 0),
        capHours: 3,
        locations: locs,
      };
    case '/locations/collect': {
      const c = locs.reduce((a, l) => a + l.pending, 0);
      locs.forEach((l) => { l.pending = 0; });
      s.balance += c;
      return { collected: c, balance: s.balance };
    }
    case '/wheel':
      return { prizes, freeAvailable: s.free, paidToday: 0, paidMax: 5, price: 5000, basePrice: 5000, bonusSpins: s.bonusSpins, secondsToReset: 36000, vipUntil: null };
    case '/wheel/spin': {
      if (body.mode === 'free') s.free = false;
      if (body.mode === 'bonus') s.bonusSpins -= 1;
      if (body.mode === 'paid') s.balance -= 5000;
      const prize = prizes[Math.floor(Math.random() * prizes.length)];
      if (prize.kind === 'coins') s.balance += prize.value;
      return { prize, balance: s.balance };
    }
    case '/bank/state':
      return { wallet: s.balance, savings: s.savings, hourlyGain: Math.round(s.savings * 0.005), ratePerHour: 0.005, maxHours: 72 };
    case '/bank/deposit':
      if (body.amount > s.balance) fail('insufficient_funds');
      s.balance -= body.amount; s.savings += body.amount;
      return { wallet: s.balance };
    case '/bank/withdraw':
      if (body.amount > s.savings) fail('insufficient_funds');
      s.savings -= body.amount; s.balance += body.amount;
      return { wallet: s.balance };
    case '/events':
      return {
        events: [{
          id: 1, title: 'Кто победит в пельменном баттле?', description: 'Финал недели', status: 'open', bettingOpen: true,
          deadline: new Date(Date.now() + 864e5).toISOString(), totalPool: 120000, payoutMode: 'pool', winningOptionId: null, myBet: null,
          options: [{ id: 1, title: 'Сибирские', pool: 70000 }, { id: 2, title: 'Уральские', pool: 50000 }],
        }],
      };
    case '/bets/mine':
      return { bets: [], balance: s.balance };
    case '/free-bets':
      return { freeBets: [] };
    case '/transfers':
      return { transfers: [] };
    case '/users/search':
      return { users: players().filter((p) => !p.isMe).map((p) => ({ id: p.id, username: p.username, first_name: p.firstName })) };
    case '/steals/unseen':
      return { steals: [], balance: s.balance };
    case '/transfers/unseen':
      return { transfers: [], balance: s.balance };
    case '/clans/1/join':
    case '/clans':
      if (options.method === 'POST') {
        s.clan = { id: 1, name: body.name ?? 'Сибирские пельмени', description: body.description || 'Лепим и угадываем вместе', isPrivate: !!body.isPrivate, membersCount: 3 };
        return { id: 1, status: 'joined' };
      }
      return {
        myClanId: null, invites: [], requested: [], minLevel: 3, price: 0, myLevel: s.tapLevel,
        clans: [
          { id: 1, name: 'Сибирские пельмени', description: 'Лепим и угадываем вместе', isPrivate: false, membersCount: 12 },
          { id: 2, name: 'Уральский цех', description: null, isPrivate: true, membersCount: 5 },
        ],
      };
    case '/bet':
      if (body.amount > s.balance) fail('insufficient_funds');
      s.balance -= body.amount;
      return { balance: s.balance, myStake: body.amount, optionPool: body.amount };
    case '/friend-bets':
      if (options.method === 'POST') return { id: 9 };
      return {
        balance: s.balance, myTruth: { settled: 12, votes: 100, fairPct: 99 },
        events: [{
          id: 8, title: 'Bet X: кто первым дойдёт до лиги «Варщик»?', description: null, status: 'open', bettingOpen: true,
          deadline: new Date(Date.now() + 36e5).toISOString(), totalPool: 1200, payoutMode: 'pool', winningOptionId: null, myBet: null,
          creator: { id: 10, firstName: 'Даша', truth: { settled: 12, votes: 100, fairPct: 99 } }, isCreator: false, myVote: null, canVote: false,
          options: [{ id: 81, title: 'Option 1', pool: 1000, multiplier: 1.2 }, { id: 82, title: 'Option 2', pool: 200, multiplier: 6 }],
        }],
      };
    case '/clan':
      if (!s.clan) return { clan: null };
      return {
        clan: s.clan, role: 'owner', invited: [],
        requests: [{ id: 12, username: 'u2', firstName: 'Олег' }],
        members: [
          { user: { id: 1, firstName: 'Ты' }, role: 'owner', isMe: true },
          { user: { id: 10, firstName: 'Даша' }, role: 'member' },
          { user: { id: 11, firstName: 'Артём' }, role: 'member' },
        ],
      };
    case '/clan/messages':
      return path.includes('after=') ? { messages: [] } : {
        messages: [
          { id: 1, text: 'Всем привет! Кто сегодня ставит на уральские?', createdAt: new Date(Date.now() - 6e5).toISOString(), user: { id: 10, firstName: 'Даша' } },
          { id: 2, text: 'Я за сибирские 💪', createdAt: new Date(Date.now() - 3e5).toISOString(), user: { id: 1, firstName: 'Ты' }, isMe: true },
        ],
      };
    case '/clan/events':
      return {
        balance: s.balance, isOwner: true,
        events: [{
          id: 7, title: 'Кто больше налепит за вечер: Даша или Артём?', description: null, status: 'open', bettingOpen: false,
          deadline: new Date(Date.now() - 6e4).toISOString(), totalPool: 8000, payoutMode: 'pool', winningOptionId: null,
          myBet: { optionId: 71, amount: 3000, freeAmount: 0, payout: null },
          options: [{ id: 71, title: 'Даша', pool: 5000, multiplier: 1.6 }, { id: 72, title: 'Артём', pool: 3000, multiplier: 2.67 }],
        }],
      };
    case '/notices/unseen':
      return { notices: [], balance: s.balance };
    default:
      return { ok: true, balance: s.balance };
  }
}
