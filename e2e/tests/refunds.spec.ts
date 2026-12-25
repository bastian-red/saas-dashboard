/**
 * Sums below zero: a workspace that sends refunds as negative amounts. Every way
 * a lane can be shown must load, print the sign, and draw below the zero line.
 */
import type { Page } from '@playwright/test';

import { createKey, createWorkspace, expect, sendEvents, signUpFresh, test } from '../fixtures';

const DAY = 86_400_000;

async function addLane(page: Page, dashboard: string, title: string, viz: string) {
  await page.goto(`${dashboard}?edit=new`);
  await page.getByLabel('Metric').selectOption('sum');
  await page.getByLabel('Numeric property to sum').selectOption('amount');
  if (viz === 'stacked' || viz === 'table') {
    await page.getByLabel('Break down by').selectOption('plan');
    await page.getByRole('button', { name: '+ Filter' }).click();
    await page.getByLabel('Filter comparison').selectOption('neq');
    await page.getByLabel('Filter value').fill('free');
  }
  await page.getByLabel('Show as').selectOption(viz);
  await page.getByLabel('Title (optional)').fill(title);
  await page.getByRole('button', { name: 'Add lane' }).click();
  await page.waitForURL(dashboard);
}

test('a lane whose sum is below zero loads and draws under its zero line', async ({
  page,
  request,
}) => {
  await signUpFresh(page, 'refunds');
  const slug = await createWorkspace(page, 'Refunds');
  const key = await createKey(page, slug);
  const now = Date.now();
  const settled = (daysAgo: number, plan: string, amount: number) => ({
    event: 'settled',
    userId: `user-${plan}`,
    timestamp: new Date(now - daysAgo * DAY).toISOString(),
    properties: { plan, amount },
  });
  const response = await sendEvents(request, key, [
    settled(5, 'team', 900),
    settled(4, 'team', 400),
    settled(4, 'business', -700),
    settled(3, 'business', -1800),
    settled(2, 'team', 300),
    settled(1, 'business', -600),
  ]);
  expect(response.status()).toBe(202);

  await page.goto(`/w/${slug}`);
  await page.getByLabel('Name').fill('Money');
  await page.getByRole('button', { name: 'Create' }).click();
  await page.waitForURL(new RegExp(`/w/${slug}/d/[a-z0-9]+$`, 'u'));
  const dashboard = page.url();
  await expect(async () => {
    await page.goto(`${dashboard}?edit=new`);
    await expect(page.getByLabel('Event')).toHaveValue('settled', { timeout: 1000 });
  }).toPass({ timeout: 30_000 });

  await addLane(page, dashboard, 'Net line', 'line');
  await addLane(page, dashboard, 'Net figure', 'number');
  await addLane(page, dashboard, 'Net stack', 'stacked');
  await addLane(page, dashboard, 'Net table', 'table');

  const lane = (title: string) =>
    page.getByTestId('lane').filter({ has: page.getByRole('heading', { name: title }) });
  await expect(page.getByTestId('lane')).toHaveCount(4);

  for (const width of [1100, 390]) {
    await page.setViewportSize({ width, height: 900 });
    await expect(lane('Net line').getByTestId('readout-value')).toHaveText('-1.5K');
    await expect(lane('Net figure').getByTestId('lane-figure').locator('strong')).toHaveText(
      '-$1,500',
    );
    await expect(lane('Net table').getByRole('cell', { name: '-3,100' })).toBeVisible();

    // The axis says where it ends in both directions, and where zero is.
    for (const title of ['Net line', 'Net stack'])
      await expect(lane(title).getByTestId('plot-scale')).toHaveText(['1K', '0', '-2K']);

    // Columns stand on the zero line or hang from it, and none leaves its plot.
    const stack = lane('Net stack');
    const plot = (await stack.locator('.plot-surface').boundingBox())!;
    const zero = (await stack.getByTestId('plot-zero').boundingBox())!.y;
    const columns = await stack
      .locator('rect')
      .evaluateAll((all) => all.map((r) => r.getBoundingClientRect().toJSON() as DOMRect));
    expect(columns).toHaveLength(6);
    expect(columns.filter((c) => c.bottom <= zero + 1.5)).toHaveLength(3);
    expect(columns.filter((c) => c.top >= zero - 1.5)).toHaveLength(3);
    for (const c of columns) {
      expect(c.top).toBeGreaterThanOrEqual(plot.y - 1);
      expect(c.bottom).toBeLessThanOrEqual(plot.y + plot.height + 1);
    }

    // No sideways scroll.
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);
  }
});
