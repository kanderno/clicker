// Чистая логика экрана пропуска: что можно забрать прямо сейчас.
export const isClaimed = (pass, level, lane) => pass.claims.some((c) => c.level === level && c.lane === lane);

export const canClaim = (pass, level, lane) =>
  level <= pass.level && (lane === 'free' || pass.premium) && !isClaimed(pass, level, lane);

// Награды к выдаче: обычные (можно забрать одной кнопкой) и счастливые пельмени (игрок выбирает сам).
export function readyRewards(pass) {
  let plain = 0;
  let lucky = 0;
  for (const r of pass.rewards) {
    for (const lane of ['free', 'premium']) {
      if (!canClaim(pass, r.level, lane)) continue;
      if (r[lane].lucky) lucky += 1;
      else plain += 1;
    }
  }
  return { plain, lucky };
}

export const readyOrders = (pass) => pass.orders.filter((o) => !o.done && o.progress >= o.target).length;

// Уровни, где всё забрано, прячем, чтобы не листать до текущего.
export const isFinished = (pass, level) =>
  level <= pass.level && isClaimed(pass, level, 'free') && isClaimed(pass, level, 'premium');
