import { useEffect, useRef, useState } from 'react';

// Анимации «для настроения»: конфетти и монетки при выигрыше, бегущие цифры, вспышка коэффициента,
// таймер до закрытия ставок. Если в системе включено «уменьшить движение» — всё тихо и статично.
export const reducedMotion = () => {
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  } catch {
    return false;
  }
};

const CONFETTI = ['#f5b83d', '#ffd987', '#34d399', '#f472b6', '#60a5fa', '#fb923c'];

// Точка, откуда летят частицы: элемент (из его центра) или центр экрана.
function origin(from) {
  const r = from?.getBoundingClientRect?.();
  if (r && r.width) return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  return { x: window.innerWidth / 2, y: window.innerHeight * 0.4 };
}

// kind: 'confetti' — разноцветные ленточки; 'coins' — золотые монетки (для ставок и наград).
export function burst(from, { kind = 'confetti', count = kind === 'coins' ? 14 : 36 } = {}) {
  if (reducedMotion() || typeof document === 'undefined') return;
  const { x, y } = origin(from);
  const layer = document.createElement('div');
  layer.className = 'fx-layer';
  document.body.appendChild(layer);
  let left = count;
  for (let i = 0; i < count; i++) {
    const p = document.createElement('span');
    p.className = kind === 'coins' ? 'fx-coin' : 'fx-confetti';
    if (kind !== 'coins') p.style.background = CONFETTI[i % CONFETTI.length];
    p.style.left = `${x}px`;
    p.style.top = `${y}px`;
    layer.appendChild(p);
    const angle = (Math.PI * 2 * i) / count + Math.random() * 0.6;
    const power = (kind === 'coins' ? 70 : 110) + Math.random() * 120;
    const dx = Math.cos(angle) * power;
    const dy = Math.sin(angle) * power - 90;
    const spin = (Math.random() - 0.5) * 900;
    const anim = p.animate(
      [
        { transform: 'translate(-50%, -50%) scale(.6) rotate(0deg)', opacity: 1 },
        { transform: `translate(calc(-50% + ${dx}px), calc(-50% + ${dy}px)) scale(1) rotate(${spin / 2}deg)`, opacity: 1, offset: 0.45 },
        { transform: `translate(calc(-50% + ${dx * 1.2}px), calc(-50% + ${dy + 260}px)) scale(.9) rotate(${spin}deg)`, opacity: 0 },
      ],
      { duration: 1100 + Math.random() * 600, easing: 'cubic-bezier(.2,.7,.3,1)' },
    );
    anim.onfinish = () => {
      p.remove();
      if (--left === 0) layer.remove();
    };
  }
}

// Число, которое «добегает» до нового значения.
// from — с какого числа начать при первом показе (например, 0 для суммы выигрыша).
export function CountUp({ value, from: initial, duration = 700, className = '' }) {
  const [shown, setShown] = useState(initial ?? value);
  const from = useRef(initial ?? value);
  useEffect(() => {
    const start = from.current;
    if (start === value || reducedMotion()) {
      from.current = value;
      setShown(value);
      return undefined;
    }
    let raf;
    const t0 = performance.now();
    const step = (t) => {
      const k = Math.min((t - t0) / duration, 1);
      const eased = 1 - (1 - k) ** 3;
      setShown(Math.round(start + (value - start) * eased));
      if (k < 1) raf = requestAnimationFrame(step);
      else from.current = value;
    };
    raf = requestAnimationFrame(step);
    return () => {
      cancelAnimationFrame(raf);
      from.current = value;
    };
  }, [value, duration]);
  return <span className={className}>{Number(shown).toLocaleString('ru-RU')}</span>;
}

// Коэффициент варианта: при изменении вспыхивает зелёным (вырос) или красным (упал) со стрелкой.
export function LiveValue({ value, children }) {
  const prev = useRef(value);
  const [trend, setTrend] = useState(null);
  useEffect(() => {
    if (prev.current !== null && value !== null && prev.current !== value) {
      setTrend(value > prev.current ? 'up' : 'down');
      const t = setTimeout(() => setTrend(null), 1600);
      prev.current = value;
      return () => clearTimeout(t);
    }
    prev.current = value;
    return undefined;
  }, [value]);
  return (
    <span className={`fx-live ${trend ? `is-${trend}` : ''}`}>
      {children}
      {trend && <span className="fx-trend">{trend === 'up' ? '▲' : '▼'}</span>}
    </span>
  );
}

const pad = (n) => String(n).padStart(2, '0');

// «⏳ 2 ч 14 мин» до закрытия ставок; последний час — красный и пульсирует, последние 10 минут — с секундами.
export function Countdown({ deadline }) {
  const end = new Date(deadline).getTime();
  const [now, setNow] = useState(Date.now());
  const left = end - now;
  const soon = left < 3600_000;
  useEffect(() => {
    if (left <= 0) return undefined;
    const t = setInterval(() => setNow(Date.now()), left < 600_000 ? 1000 : 30_000);
    return () => clearInterval(t);
  }, [left < 600_000, left <= 0]); // eslint-disable-line react-hooks/exhaustive-deps
  if (left <= 0) return null;
  const s = Math.floor(left / 1000);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const text = d > 0 ? `${d} д ${h} ч` : h > 0 ? `${h} ч ${m} мин` : left < 600_000 ? `${m}:${pad(s % 60)}` : `${m} мин`;
  return <span className={`fx-countdown ${soon ? 'is-soon' : ''}`}>⏳ {text}</span>;
}
