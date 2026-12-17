-- Этап 19: автособытия. Выполнить целиком в Supabase -> SQL Editor. Можно запускать повторно.
--
-- Сервер сам выставляет события для прогнозов и сам их закрывает (backend/src/autoEvents.js):
--  * auto_kind = 'price' — «будет ли курс монеты выше X в такое-то время», итог берётся с биржи;
--  * auto_kind = 'news'  — реальное событие (спорт, новости), итог проверяется по свежим новостям;
--  * auto_kind = null    — событие, созданное админом вручную (как раньше).
-- В auto_data лежит то, что нужно для подведения итога (монета, порог, время замера и т.п.).
-- Выплаты идут через ту же admin_resolve_event, что и у админа: ledger, уведомления — всё как обычно.

alter table events add column if not exists auto_kind text;
alter table events drop constraint if exists events_auto_kind_check;
alter table events add constraint events_auto_kind_check check (auto_kind is null or auto_kind in ('price', 'news'));
alter table events add column if not exists auto_data jsonb;
alter table events add column if not exists auto_tries int not null default 0;

create index if not exists events_auto_open_idx on events (auto_kind, status) where auto_kind is not null;

notify pgrst, 'reload schema';
