import type { ScreenPool } from './screen-recipe.js';
import { screenPaletteDomain } from './screen-palette-domain.js';
import { screenPaletteCss } from './screen-palette-styles.js';
import { screenWorkspacePalette } from './screen-workspace-palette.js';

export interface ScreenPaletteSlot {
  label: string;
  defaultText?: string;
}

export interface ScreenPaletteItem {
  id: string;
  label: string;
  parts: readonly string[];
  slots: readonly ScreenPaletteSlot[];
}

const contents = (label: string): ScreenPaletteSlot => ({ label });
const text = (label: string, defaultText: string): ScreenPaletteSlot => ({ label, defaultText });
const status = (tone: string, label: string, defaultText: string): ScreenPaletteItem => ({
  id: `helpra.status-${tone}`, label,
  parts: [`<span class="hd-screen-status hd-screen-status--${tone}">`, '</span>'],
  slots: [text('Статус', defaultText)],
});
const button = (kind: string, label: string, defaultText: string): ScreenPaletteItem => ({
  id: `helpra.button-${kind}`, label,
  parts: [`<button type="button" class="hd-screen-button hd-screen-button--${kind}">`, '</button>'],
  slots: [text('Подпись', defaultText)],
});

export const screenPalette: readonly ScreenPaletteItem[] = [
  ...screenWorkspacePalette,
  { id: 'helpra.layout', label: 'Рабочая область',
    parts: ['<main class="hd-screen-layout"><div class="hd-screen-stage">', '</div></main>'],
    slots: [contents('Содержимое области')] },
  { id: 'helpra.columns', label: 'Две колонки',
    parts: ['<div class="hd-screen-columns"><div>', '</div><div>', '</div></div>'],
    slots: [contents('Левая колонка'), contents('Правая колонка')] },
  { id: 'helpra.heading', label: 'Заголовок экрана',
    parts: ['<h1 class="hd-screen-heading">', '</h1>'], slots: [text('Заголовок', 'Заголовок экрана')] },
  { id: 'helpra.subheading', label: 'Заголовок раздела',
    parts: ['<h2 class="hd-screen-subheading">', '</h2>'], slots: [text('Заголовок', 'Заголовок раздела')] },
  { id: 'helpra.text', label: 'Текст',
    parts: ['<p class="hd-screen-text">', '</p>'], slots: [text('Текст', 'Описание раздела')] },
  { id: 'helpra.list', label: 'Список',
    parts: ['<ul class="hd-screen-list" role="list">', '</ul>'], slots: [contents('Строки')] },
  { id: 'helpra.list-row', label: 'Строка списка',
    parts: ['<li class="hd-screen-list-row"><span class="hd-screen-list-row__title">', '</span><div class="hd-screen-list-row__aside">', '</div></li>'],
    slots: [text('Название', 'Строка списка'), contents('Статус или действие')] },
  { id: 'helpra.card', label: 'Карточка',
    parts: ['<section class="hd-screen-card">', '</section>'], slots: [contents('Содержимое карточки')] },
  { id: 'helpra.panel', label: 'Панель',
    parts: ['<section class="hd-screen-panel">', '</section>'], slots: [contents('Содержимое панели')] },
  { id: 'helpra.input', label: 'Поле ввода',
    parts: ['<label class="hd-screen-field"><span>', '</span><input type="text"></label>'],
    slots: [text('Подпись поля', 'Название')] },
  { id: 'helpra.textarea', label: 'Многострочное поле',
    parts: ['<label class="hd-screen-field"><span>', '</span><textarea rows="3">\n', '</textarea></label>'],
    slots: [text('Подпись поля', 'Описание'), text('Значение', '')] },
  status('neutral', 'Нейтральный статус', 'Черновик'),
  status('success', 'Статус успеха', 'Готово'),
  status('warning', 'Статус ожидания', 'На проверке'),
  status('danger', 'Статус ошибки', 'Ошибка'),
  { id: 'helpra.actions', label: 'Группа действий',
    parts: ['<div class="hd-screen-actions">', '</div>'], slots: [contents('Кнопки')] },
  button('primary', 'Основная кнопка', 'Сохранить'),
  button('secondary', 'Вторичная кнопка', 'Отмена'),
  ...screenPaletteDomain,
];

export const screenDocumentId = 'helpra.document';
export const screenStylesId = 'helpra.styles';
export const screenFontStylesName = 'helpra-screen-fonts.css';

export function screenPalettePool(css: string): ScreenPool {
  const styles = `<style>${css}</style>`;
  return {
    ...Object.fromEntries(screenPalette.map(({ id, parts }) => [id, [...parts]])),
    [screenDocumentId]: [
      '<!doctype html>\n<html lang="ru" class="hd-screen-document"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
        + `<title>Макет Helpra</title><link rel="stylesheet" href="./${screenFontStylesName}">${styles}</head><body>`,
      '</body></html>\n',
    ],
    [screenStylesId]: [styles],
  };
}

export const publicScreenPool = screenPalettePool(screenPaletteCss);
