# ShellNavIconGraphic

Иконка раздела навигации по ключу `ShellNavIcon` — единый словарь иконок для меню всех приложений.

- **Пропсы:** `icon` — `home` | `inbox` | `chats` | `tickets` | `knowledge` | `messages` | `agent` | `analytics` | `billing` | `dashboard` | `history` | `integrations` | `launch` | `organization` | `security` | `settings` | `team` | `account`; `size` (18), `strokeWidth` (1.9).
- Цвет наследуется (`currentColor`): `muted` у неактивного пункта, `logo-copper` у активного.
- У каждого раздела своя картинка, чтобы телефонный rail из одних иконок их различал: «Обращения» — `inbox` (лоток), «Чаты» — `chats` (два пузыря), «Заметки» — `tickets` (билет с отрывной линией по центру), «Центр запуска» — `launch` (ракета).
- Новый раздел получает ключ в этом словаре, а не локальный импорт lucide. `security` и `settings` сейчас используют одну иконку.
