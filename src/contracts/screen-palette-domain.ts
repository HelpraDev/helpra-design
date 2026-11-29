import type { ScreenPaletteItem, ScreenPaletteSlot } from './screen-palette.js';
import { activeNavItemId, navItemId } from './screen-workspace-template.js';

const text = (label: string, defaultText: string): ScreenPaletteSlot => ({ label, defaultText });
const contents = (label: string): ScreenPaletteSlot => ({ label });

export function svg(paths: readonly string[], size: number): string {
  const body = paths.map(path => `<path d="${path}"></path>`).join('');
  return `<svg aria-hidden="true" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}

const book = ['M12 7v14', 'M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z'];
const send = svg(['M3.714 3.048a.498.498 0 0 0-.683.627l2.843 7.627a2 2 0 0 1 0 1.396l-2.842 7.627a.498.498 0 0 0 .682.627l18-8.5a.5.5 0 0 0 0-.904z', 'M6 12h16'], 18);

function icon(name: string, label: string, paths: readonly string[]): ScreenPaletteItem {
  return { id: `helpra.icon-${name}`, label: `Иконка «${label}»`, parts: [svg(paths, 18)], slots: [] };
}

function navItem(active: boolean): ScreenPaletteItem {
  return {
    id: active ? activeNavItemId : navItemId,
    label: active ? 'Активный пункт навигации' : 'Пункт навигации',
    parts: [
      `<button type="button" class="hd-screen-nav-item"${active ? ' aria-current="page"' : ''}><span class="hd-screen-nav-item__icon" aria-hidden="true">`,
      '</span><span>', '</span></button>',
    ],
    slots: [contents('Иконка'), text('Название', 'Раздел')],
  };
}

function settingSwitch(checked: boolean): ScreenPaletteItem {
  return {
    id: checked ? 'helpra.switch-on' : 'helpra.switch-off',
    label: checked ? 'Включённый переключатель' : 'Выключенный переключатель',
    parts: [
      `<label class="hd-screen-switch"><input type="checkbox" role="switch"${checked ? ' checked' : ''}><span class="hd-screen-sr-only">`,
      '</span></label>',
    ],
    slots: [text('Название настройки', 'Показывать клиентам')],
  };
}

// Navigation, settings and chat follow the compact Business KB record with its chat open.
// The data grid follows the catalogue's Business KB «Товары» table.
export const screenPaletteDomain: readonly ScreenPaletteItem[] = [
  {
    id: 'helpra.sidebar-layout', label: 'Экран с боковой навигацией',
    parts: ['<div class="hd-screen-sidebar-layout"><div>', '</div><div class="hd-screen-sidebar-layout__content">', '</div></div>'],
    slots: [contents('Боковая навигация'), contents('Содержимое экрана')],
  },
  {
    id: 'helpra.sidebar', label: 'Боковая навигация',
    parts: ['<nav class="hd-screen-sidebar" aria-label="Боковая навигация"><h2>', '</h2><div class="hd-screen-sidebar__items">', '</div></nav>'],
    slots: [text('Заголовок', 'Рабочее пространство'), contents('Пункты навигации')],
  },
  navItem(false),
  navItem(true),
  icon('home', 'Главная', ['M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8', 'M3 10a2 2 0 0 1 .709-1.528l7-6a2 2 0 0 1 2.582 0l7 6A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z']),
  icon('chat', 'Чаты', ['M16 10a2 2 0 0 1-2 2H6.828a2 2 0 0 0-1.414.586l-2.202 2.202A.71.71 0 0 1 2 14.286V4a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z', 'M20 9a2 2 0 0 1 2 2v10.286a.71.71 0 0 1-1.212.502l-2.202-2.202A2 2 0 0 0 17.172 19H10a2 2 0 0 1-2-2v-1']),
  icon('book', 'База знаний', book),
  icon('inbox', 'Обращения', ['M22 12h-6l-2 3h-4l-2-3H2', 'M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z']),
  icon('notes', 'Заметки', ['M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z', 'M12 5v2m0 4v2m0 4v2']),
  icon('analytics', 'Аналитика', ['M3 3v16a2 2 0 0 0 2 2h16', 'M18 17V9m-5 8V5M8 17v-3']),
  icon('settings', 'Настройки', ['M4 21v-7m0-4V3m8 18v-9m0-4V3m8 18v-5m0-4V3M2 14h4m4-6h4m4 8h4']),
  {
    id: 'helpra.settings-row', label: 'Строка настроек',
    parts: ['<div class="hd-screen-setting"><div><strong>', '</strong><small>', '</small></div><div class="hd-screen-setting__action">', '</div></div>'],
    slots: [text('Название', 'Показывать клиентам'), text('Описание', 'Доступно в чате и витрине'), contents('Переключатель или действие')],
  },
  settingSwitch(false),
  settingSwitch(true),
  {
    id: 'helpra.chat', label: 'Область чата',
    parts: ['<section class="hd-screen-chat"><h2>', '</h2><div class="hd-screen-chat__messages">', '</div>', '</section>'],
    slots: [text('Заголовок', 'Чат с Helpra'), contents('Сообщения'), contents('Композер')],
  },
  {
    id: 'helpra.chat-message-outgoing', label: 'Исходящее сообщение',
    parts: ['<p class="hd-screen-chat-message hd-screen-chat-message--outgoing">', '</p>'],
    slots: [text('Сообщение', 'Что есть в наличии?')],
  },
  {
    id: 'helpra.chat-message-incoming', label: 'Входящее сообщение',
    parts: ['<div class="hd-screen-chat-message hd-screen-chat-message--incoming"><p>', '</p><div class="hd-screen-chat-message__meta">', '</div></div>'],
    slots: [text('Сообщение', 'Товар в наличии.'), contents('Источник или действие')],
  },
  {
    id: 'helpra.chat-message-source', label: 'Источник сообщения',
    parts: [`<span class="hd-screen-chat-source">${svg(book, 13)}`, '</span>'],
    slots: [text('Источник', 'Товары')],
  },
  {
    id: 'helpra.chat-composer', label: 'Композер сообщения',
    parts: ['<div class="hd-screen-composer__shell"><textarea aria-label="Сообщение" placeholder="Напишите сообщение…" rows="1">\n', `</textarea><button type="button" aria-label="Отправить">${send}</button></div>`],
    slots: [text('Черновик сообщения', '')],
  },
  {
    id: 'helpra.table', label: 'Таблица',
    parts: ['<div class="hd-screen-table-scroll" tabindex="0" role="region" aria-label="Область таблицы"><table class="hd-screen-table"><caption class="hd-screen-sr-only">', '</caption><thead><tr>', '</tr></thead><tbody>', '</tbody></table></div>'],
    slots: [text('Название таблицы', 'Товары'), contents('Заголовки колонок'), contents('Строки')],
  },
  {
    id: 'helpra.table-row', label: 'Строка таблицы',
    parts: ['<tr>', '</tr>'], slots: [contents('Ячейки')],
  },
  {
    id: 'helpra.table-row-selected', label: 'Выбранная строка таблицы',
    parts: ['<tr aria-current="true">', '</tr>'], slots: [contents('Ячейки')],
  },
  {
    id: 'helpra.table-header', label: 'Заголовок колонки',
    parts: ['<th scope="col">', '</th>'], slots: [text('Заголовок', 'Название')],
  },
  {
    id: 'helpra.table-number-header', label: 'Заголовок числовой колонки',
    parts: ['<th scope="col" class="hd-screen-table__number">', '</th>'], slots: [text('Заголовок', 'Количество')],
  },
  {
    id: 'helpra.table-row-heading', label: 'Заголовок строки',
    parts: ['<th scope="row">', '</th>'], slots: [text('Название записи', 'Товар')],
  },
  {
    id: 'helpra.table-cell', label: 'Ячейка таблицы',
    parts: ['<td>', '</td>'], slots: [text('Значение', 'В наличии')],
  },
  {
    id: 'helpra.table-component-cell', label: 'Ячейка с компонентом',
    parts: ['<td>', '</td>'], slots: [contents('Вложенный компонент')],
  },
  {
    id: 'helpra.table-number-cell', label: 'Числовая ячейка',
    parts: ['<td class="hd-screen-table__number">', '</td>'], slots: [text('Число', '0')],
  },
];
