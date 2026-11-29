# Иконки

Иконки lucide (v0.555, лицензия ISC), которые использует `@helpra/ui`: 24 × 24, линия `currentColor`, скруглённые концы. В `<img>` они чёрные; в интерфейсе наследуют цвет текста (`muted`, `ink`, `logo-copper`).

- Навигация (`ShellNavIcon` → файл): home → `home`, inbox → `inbox`, chats → `messages-square`, messages → `message-square`, tickets → `centered-ticket`, knowledge → `book-open`, agent → `bot`, analytics → `bar-chart-3`, organization → `building-2`, integrations → `cable`, launch → `rocket`, history → `history`, dashboard → `layout-dashboard`, billing → `receipt-text`, security и settings → `shield-check`, account → `user-round`, team → `users-round`. Размер 18px, толщина 1.9.
- `centered-ticket` — свой вариант lucide `ticket`: линия отрыва стоит ровно по центру (x = 12), а не на x = 13.
- Контролы: `chevron-down` (Select, 16px), `x` (закрыть модальное окно и мобильное меню, 16px), `arrow-left` (назад в боковой панели), `menu` (мобильное меню), `panel-left` / `panel-left-open` (свернуть/вернуть боковую панель), `sun-moon` (переключить тему).
- Меню по правой кнопке (общие действия): `copy` — «Копировать», `link-2` — ссылка, `external-link` — открыть ссылку, `image` — адрес картинки, `mail` и `phone` — почта и телефон, `refresh-cw` — «Обновить». Пункт раздела навигации берёт иконку самого раздела.
- Состояния `AppState` (20px, 1.9): `loader-circle` — загрузка, `inbox` — пусто, `alert-triangle` — ошибка, `lock-keyhole` — нет доступа.
- Каналы клиента (`ChannelIcon`, плитка 30px, медь логотипа): `panels-top-left` — виджет на сайте (22px, 1.8); `max-mark` и `telegram-mark` — формы знаков MAX и Telegram из кода (заливка `currentColor`, 17 и 18px), всегда одним медным цветом, не цветами брендов. Канал в разработке — тот же знак в `muted`.
- Сервисы «Интеграций» на той же плитке (20px, 1.9): `handshake` — CRM (Битрикс24, amoCRM), `webhook` — вебхуки, `calendar-check` — онлайн-запись (YClients, Altegio), `server` — MCP-серверы, `plug-zap` — сервис без своей иконки. Linear и Slack пока сохраняют свои знаки.
