# Select

`<select>` в оформлении поля: подпись, пояснение, ошибка, медный шеврон и список выбора Helpra.

- **Пропсы:** как у `Input` (`label`, `description`, `error`, `containerClassName`) + атрибуты `<select>`; `children` — элементы `<option>`.
- Поле — как `Input`: заливка `field-bg` (в карточке `card-in`), без линии, радиус `radius-control` (12), ошибка — красноватой заливкой.
- На компьютере в Chromium список открывается свой (`select-lists.css`, `appearance: base-select`): заливка `panel`, `shadow-overlay`, радиус `radius-card` (18), без рамки; строки 36px, 13px/720, радиус `radius-control` (12), медная заливка при наведении, выбранная строка — с медной галочкой. Шеврон `logo-copper` 16px переворачивается, пока список открыт (у disabled — `disabled-ink`).
- Сенсорный экран и браузеры без `base-select` (Firefox, Safari на компьютере) показывают системный список и шеврон lucide `ChevronDown`.
- `reserveMessage` и `ref` — как у `Input`: строка сообщения держит высоту, фокус после отказа в отправке приходит на сам `<select>`.
- Для 2–4 коротких взаимоисключающих вариантов — дорожка выбора (`Tabs` или своя группа на тех же токенах), для фильтра rail — popover; Select — для длинных списков значений формы.
