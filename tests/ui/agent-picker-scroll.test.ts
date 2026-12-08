import { chromium, expect as ui, type Browser, type Locator, type Page } from '@playwright/test';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { buildAgentPickerFixture, loadAgentPickerFixture } from '../fixtures/agent-picker-browser.js';

let browser: Browser;
let fixture: Awaited<ReturnType<typeof buildAgentPickerFixture>>;

beforeAll(async () => {
  fixture = await buildAgentPickerFixture();
  browser = await chromium.launch();
});

afterAll(async () => { await browser?.close(); });

function dividers(scroll: Locator) {
  return scroll.evaluate(node => {
    const edges = node.closest('.agent-picker-edges');
    if (!edges) return null;
    return {
      above: getComputedStyle(edges, '::before').opacity === '1',
      below: getComputedStyle(edges, '::after').opacity === '1',
    };
  });
}

const loadPickerFixture = (page: Page, scenario?: string) => loadAgentPickerFixture(page, fixture, scenario);

test.each(['.ide-status-wrap > button', '#comment button', '#grouped button'])(
  'omits the footer for %s when the provider has no binding action', async trigger => {
    const page = await browser.newPage();
    try {
      await loadPickerFixture(page, 'orca');
      await page.locator(trigger).click();
      const popup = page.getByRole('dialog');
      const list = popup.getByRole('radiogroup');
      await ui(list.getByRole('radio')).toHaveCount(20);
      await ui(popup.getByText('Choose a live agent to send comments')).toHaveCount(0);
      await ui(popup.getByRole('button', { name: 'Link using a thread ID' })).toHaveCount(0);
      await ui(popup.locator('footer, .agent-picker-status, [data-picker-status-details]')).toHaveCount(0);
      await list.evaluate(node => { node.scrollTop = (node.scrollHeight - node.clientHeight) / 2; });
      await ui(list).toHaveAttribute('data-content-above', '');
      await ui(list).toHaveAttribute('data-content-below', '');
      await ui.poll(() => dividers(list)).toEqual({ above: true, below: false });
      const { gap, mask } = await list.evaluate(node => {
        const card = node.closest('[role="dialog"]');
        if (!card) throw new Error('Missing agent picker card');
        const style = getComputedStyle(node);
        return {
          gap: card.getBoundingClientRect().bottom - node.getBoundingClientRect().bottom - parseFloat(getComputedStyle(card).paddingBottom),
          mask: ['--helpra-fade-top', '--helpra-fade-bottom'].map(name => style.getPropertyValue(name).trim()),
        };
      });
      expect(gap).toBeCloseTo(0);
      expect(mask).toEqual(['1', '1']);
    } finally {
      await page.close();
    }
  },
);

test.each([
  { name: 'ConnectionPicker', trigger: '.ide-status-wrap > button', header: '.connection-picker-label' },
  { name: 'AgentTargetPicker in a comment', trigger: '#comment button', header: '.connection-picker-label' },
  { name: 'AgentTargetPicker with provider actions', trigger: '#grouped button', header: '.agent-picker-refresh' },
])('$name keeps its chrome outside the list and updates the fades', async ({ trigger, header }) => {
  const page = await browser.newPage({ viewport: { width: 800, height: 760 }, reducedMotion: 'reduce' });
  page.setDefaultTimeout(5000);
  try {
    await loadPickerFixture(page);
    await page.locator(trigger).click();
    const popup = page.getByRole('dialog');
    const scroll = popup.getByRole('radiogroup');
    const search = popup.getByRole('searchbox');
    const heading = popup.locator(header);
    const footer = popup.getByRole('button', { name: 'Link using a thread ID' });
    await ui(search).toBeVisible();
    await ui(heading).toBeVisible();
    await ui(footer).toBeVisible();
    await ui(scroll.getByRole('radio')).toHaveCount(20);
    await ui(scroll).toHaveCSS('overflow-y', 'auto');
    await ui(scroll.locator('input, .connection-picker-label, .agent-picker-refresh')).toHaveCount(0);
    const [inputBounds, headerBounds, footerBounds] = await Promise.all([search.boundingBox(), heading.boundingBox(), footer.boundingBox()]);

    await ui.poll(() => dividers(scroll)).toEqual({ above: false, below: true });
    await scroll.evaluate(node => { node.scrollTop = (node.scrollHeight - node.clientHeight) / 2; });
    await ui.poll(() => dividers(scroll)).toEqual({ above: true, below: true });
    expect(await search.boundingBox()).toEqual(inputBounds);
    expect(await heading.boundingBox()).toEqual(headerBounds);
    expect(await footer.boundingBox()).toEqual(footerBounds);

    await scroll.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await ui.poll(() => dividers(scroll)).toEqual({ above: true, below: false });
    await search.fill('review 19');
    await ui(scroll.getByRole('radio')).toHaveCount(1);
    await ui.poll(() => dividers(scroll)).toEqual({ above: false, below: false });
    await search.clear();
    await ui.poll(() => dividers(scroll)).toEqual({ above: false, below: true });

    await page.evaluate(() => window.dispatchEvent(new Event('fixture-shorten-agents')));
    await ui(scroll.getByRole('radio')).toHaveCount(1);
    await ui.poll(() => dividers(scroll)).toEqual({ above: false, below: false });
    await page.evaluate(() => window.dispatchEvent(new Event('fixture-restore-agents')));
    await ui(scroll.getByRole('radio')).toHaveCount(20);
    await ui.poll(() => dividers(scroll)).toEqual({ above: false, below: true });

    await scroll.evaluate(node => { node.scrollTop = node.scrollHeight; });
    await ui.poll(() => dividers(scroll)).toEqual({ above: true, below: false });
    await page.setViewportSize({ width: 800, height: 420 });
    await ui.poll(() => dividers(scroll)).toEqual({ above: true, below: true });
    await ui(footer).toBeInViewport();
  } finally {
    await page.close();
  }
});

test('moves a constrained open card when live targets increase the natural height', async () => {
  const page = await browser.newPage({ viewport: { width: 800, height: 760 } });
  try {
    await loadPickerFixture(page, 'grow');
    await page.addStyleTag({ content: '.ide-status-wrap { position: fixed; top: 576.25px; left: 380px; }' });
    const trigger = page.getByTestId('ide-status-indicator');
    await trigger.click();
    const popup = page.getByTestId('ide-picker-popover');
    const list = popup.getByRole('radiogroup');
    await ui(list.getByRole('radio')).toHaveCount(1);
    const anchor = await trigger.boundingBox();
    const picker = await popup.boundingBox();
    if (!anchor || !picker) throw new Error('Missing picker placement');
    expect(picker.y).toBeGreaterThan(anchor.y + anchor.height);

    await page.evaluate(() => window.dispatchEvent(new Event('fixture-restore-agents')));
    await ui(list.getByRole('radio')).toHaveCount(20);
    await ui.poll(async () => {
      const bounds = await popup.boundingBox();
      return bounds ? bounds.y + bounds.height : Infinity;
    }).toBeLessThan(anchor.y);
    await ui.poll(() => list.evaluate(node => node.clientHeight)).toBeGreaterThan(250);
  } finally {
    await page.close();
  }
});

test.each(['.ide-status-wrap > button', '#comment button', '#grouped button'])(
  'opens %s at the top with visible keyboard focus when the last row is checked', async trigger => {
    const page = await browser.newPage();
    try {
      await loadPickerFixture(page, 'last-checked');
      await page.locator(trigger).press('Enter');
      const popup = page.getByRole('dialog');
      const list = popup.getByRole('radiogroup');
      await ui(list.getByRole('radio').nth(19)).toBeChecked();
      await ui(popup.getByRole('searchbox')).toBeFocused();
      expect(await list.evaluate(node => node.scrollTop)).toBe(0);
    } finally {
      await page.close();
    }
  },
);

test('reserves the full mask lane when the scrollbar consumes no layout width', async () => {
  const page = await browser.newPage();
  try {
    await loadPickerFixture(page);
    // Model the zero-width native gutter used by overlay scrollbars.
    await page.addStyleTag({ content: '.agent-picker-scroll { scrollbar-width: none !important; }' });
    await page.getByTestId('ide-status-indicator').click();
    const popup = page.getByTestId('ide-picker-popover');
    const list = popup.getByRole('radiogroup');
    const radio = list.getByRole('radio', { checked: true });
    await ui(list).toHaveAttribute('data-overlay-scrollbar', '');
    await list.evaluate(node => { node.scrollTop = 6; });
    await ui(list).toHaveAttribute('data-content-above', '');
    await ui(list).toHaveCSS('mask-size', '100% 100%, 12px 100%');
    const [port, row] = await Promise.all([list.boundingBox(), radio.boundingBox()]);
    if (!port || !row) throw new Error('Missing agent row bounds');
    expect(port.x + port.width - (row.x + row.width)).toBe(16);
    await popup.getByRole('searchbox').fill('review-0');
    await ui(list.getByRole('radio')).toHaveCount(1);
    expect((await radio.boundingBox())?.width).toBe(row.width);
  } finally {
    await page.close();
  }
});
