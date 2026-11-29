import { screenComponentIds, type ScreenNode } from './screen-recipe.js';

export const workspaceScreenId = 'helpra.workspace-screen';
export const workspaceScreenName = 'Рабочий экран Helpra';
export const navItemId = 'helpra.nav-item';
export const activeNavItemId = 'helpra.nav-item-active';

type Component = Exclude<ScreenNode, string>;

function component(use: string, ...slots: ScreenNode[][]): Component {
 return slots.length ? { use, slots } : { use };
}

const navigation = [
 ['home', 'Главная'],
 ['inbox', 'Обращения'],
 ['notes', 'Заметки'],
 ['chat', 'Чаты'],
 ['book', 'База знаний'],
 ['analytics', 'Аналитика'],
] as const;

function starter(): Component {
 return component(workspaceScreenId, [
  component('helpra.workspace-sidebar',
   [component('helpra.workspace-brand')],
   [component('helpra.workspace-selector', [
    component('helpra.workspace-option', ['Основное пространство']),
    component('helpra.workspace-option', ['Интернет-магазин']),
   ])],
   navigation.map(([icon, name], index) => component(index === 0 ? activeNavItemId : navItemId, [component(`helpra.icon-${icon}`)], [name])),
   [component('helpra.workspace-profile', ['МК'], ['Мария К.'], ['Владелец · Северный пилот'])],
  ),
 ], [
  component('helpra.workspace-area',
   [component('helpra.icon-home')],
   ['Главная'],
   [component('helpra.button-secondary', ['Задачи'])],
   [component('helpra.workspace-home',
    [
     component('helpra.workspace-brand'),
     component('helpra.text', ['Здравствуйте, Мария! Я Helpra — помогу с обращениями, базой знаний, заметками и настройками.']),
     component('helpra.chat-composer', []),
    ],
    [component('helpra.card', [
     component('helpra.subheading', ['Ожидают вас']),
     component('helpra.list', [
      component('helpra.list-row', ['Обновить цены доставки'], [component('helpra.status-warning', ['Ждёт подтверждения'])]),
      component('helpra.list-row', ['Проверить возвраты без чека'], [component('helpra.status-neutral', ['Нужно уточнение'])]),
      component('helpra.list-row', ['Синхронизация остатков 1С'], [component('helpra.status-warning', ['Подтверждение в форме'])]),
     ]),
    ])],
   )],
  ),
 ]);
}

const template = starter();
const dependencies = screenComponentIds({ schemaVersion: 1, body: [template] });

export function workspaceScreen(availableIds: Iterable<string>): Component | undefined {
 const available = new Set(availableIds);
 if ([...dependencies].some(id => !available.has(id))) return undefined;
 return structuredClone(template);
}
