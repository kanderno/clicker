import { useState } from 'react';
import { createFriendBet } from './api.js';
import Predictions from './Predictions.jsx';
import { burst } from './Fx.jsx';

const ERRORS = {
  too_many_events: 'Слишком много открытых прогнозов: сначала подведи итог по старым',
  bad_deadline: 'Время закрытия — от 5 минут до 30 дней',
  bad_title: 'Название — от 3 до 200 символов',
  bad_options: 'Нужно минимум 2 разных варианта',
  db_error: 'Ошибка сервера, попробуй ещё раз',
};
const errText = (e) => ERRORS[e.message] || 'Не получилось, попробуй ещё раз';

const input = 'w-full rounded-lg bg-slate-950 px-3 py-2.5 text-white outline-none ring-1 ring-slate-700 focus:ring-yellow-400/70';
const btnSoft = 'rounded-lg bg-slate-700/60 px-3 py-1.5 text-sm text-slate-200 active:bg-slate-600';
const LOCK = [[1, '1 ч'], [3, '3 ч'], [6, '6 ч'], [12, '12 ч'], [24, '1 д'], [72, '3 д'], [168, '7 д']];
const EMPTY = { title: '', description: '', options: ['', ''], hours: 24 };

// «С друзьями»: создать свой прогноз (без коэффициентов — открытый банк) и список прогнозов,
// куда меня позвали или которые создал я.
export default function FriendBets({ active, balance, onBalance }) {
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState(EMPTY);
  const [msg, setMsg] = useState(null);
  const [busy, setBusy] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  const options = form.options.map((o) => o.trim()).filter(Boolean);
  const ready = form.title.trim().length >= 3 && options.length >= 2;

  const create = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await createFriendBet({
        title: form.title.trim(),
        ...(form.description.trim() ? { description: form.description.trim() } : {}),
        options,
        deadline: new Date(Date.now() + form.hours * 3600_000).toISOString(),
      });
      setForm(EMPTY);
      setOpen(false);
      setMsg({ ok: true, text: 'Прогноз создан. Позови друзей кнопкой «Пригласить друзей» на карточке.' });
      burst(null);
      setReloadKey((k) => k + 1);
    } catch (e) {
      setMsg({ ok: false, text: errText(e) });
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-4">
      <div className="rounded-2xl bg-slate-800/70 p-4">
        {open ? (
          <>
            <p className="font-semibold">Новый прогноз с друзьями</p>
            <input className={`${input} mt-3`} placeholder="Название, например: кто победит в споре?" maxLength={200}
              value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
            <textarea className={`${input} mt-2 h-16 resize-none`} placeholder="Описание (необязательно)" maxLength={1000}
              value={form.description} onChange={(e) => setForm({ ...form, description: e.target.value })} />
            <p className="mt-3 text-xs text-slate-400">Варианты ответа (2 и больше)</p>
            <div className="mt-1 space-y-2">
              {form.options.map((o, i) => (
                <input key={i} className={input} placeholder={`Вариант ${i + 1}`} maxLength={100} value={o}
                  onChange={(e) => setForm({ ...form, options: form.options.map((x, j) => (j === i ? e.target.value : x)) })} />
              ))}
            </div>
            <div className="mt-2 flex gap-2">
              {form.options.length < 10 && (
                <button type="button" className={btnSoft} onClick={() => setForm({ ...form, options: [...form.options, ''] })}>+ вариант</button>
              )}
              {form.options.length > 2 && (
                <button type="button" className={btnSoft} onClick={() => setForm({ ...form, options: form.options.slice(0, -1) })}>− вариант</button>
              )}
            </div>
            <p className="mt-3 text-xs text-slate-400">Ставки принимаются</p>
            <div className="mt-1 flex flex-wrap gap-2">
              {LOCK.map(([h, label]) => (
                <button key={h} type="button" onClick={() => setForm({ ...form, hours: h })}
                  className={`rounded-lg px-3 py-1.5 text-sm ${form.hours === h ? 'bg-yellow-400 font-semibold text-slate-950' : 'bg-slate-900/70 text-slate-300'}`}>
                  {label}
                </button>
              ))}
            </div>
            <p className="mt-3 text-xs text-slate-500">
              Коэффициенты считать не нужно: все ставки идут в общий банк, у каждого варианта виден живой
              множитель (банк ÷ ставки на вариант). Угадавшие делят весь банк пропорционально ставкам.
              Если на победивший вариант никто не ставил — всем возврат. Итог выбираешь ты, а участники
              оценивают честность — рейтинг видят все.
            </p>
            <div className="mt-3 flex gap-2">
              <button type="button" disabled={busy || !ready} onClick={create}
                className="flex-1 rounded-xl bg-yellow-400 py-2.5 font-semibold text-slate-950 active:bg-yellow-300 disabled:opacity-50">
                Создать
              </button>
              <button type="button" className={btnSoft} onClick={() => setOpen(false)}>Отмена</button>
            </div>
          </>
        ) : (
          <button type="button" onClick={() => setOpen(true)}
            className="fx-shine w-full rounded-xl bg-yellow-400 py-2.5 font-semibold text-slate-950 active:bg-yellow-300">
            + Создать прогноз и позвать друзей
          </button>
        )}
      </div>
      {msg && <p className={`mt-3 text-center text-sm ${msg.ok ? 'text-emerald-300' : 'text-red-400'}`}>{msg.text}</p>}
      <Predictions scope="friends" active={active} balance={balance} onBalance={onBalance} reloadKey={reloadKey} />
    </div>
  );
}
