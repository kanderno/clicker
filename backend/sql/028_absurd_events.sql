-- Этап 24: абсурдные автособытия. Выполнить целиком в Supabase -> SQL Editor. Можно запускать повторно.
-- auto_kind = 'absurd' — шуточный вопрос («Проснётся ли Трамп?») с честным проверяемым условием в описании:
-- сколько раз слово попадёт в заголовки новостей или какая будет погода (backend/src/absurdEvents.js).

alter table events drop constraint if exists events_auto_kind_check;
alter table events add constraint events_auto_kind_check
  check (auto_kind is null or auto_kind in ('price', 'news', 'absurd'));

notify pgrst, 'reload schema';
