// A lease link from someone else: the page shows the lease and pays nothing for it until the reader says so.
import { test, expect } from '@playwright/test';

test('a lease this browser did not open is paid only after "Pay for this lease"', async ({ page, request }) => {
  const offers = (await (await request.get('/v1/offers')).json()) as { offerId: string }[];
  const opened = await request.post('/v1/leases', { data: { offerId: offers[0]!.offerId, python: { script: 'print("hi")' } } });
  const { leaseId } = (await opened.json()) as { leaseId: string };
  const ticks: string[] = [];
  page.on('request', (r) => { if (r.url().endsWith('/ticks')) ticks.push(r.url()); });

  await page.goto(`/#/lease/${leaseId}`);
  const pay = page.getByRole('button', { name: 'Pay for this lease' });
  await expect(pay).toBeVisible();
  // The lease is ready for its first payment after 2 s, which the page used to send by itself.
  await page.waitForTimeout(6_000);
  expect(ticks).toEqual([]);

  await pay.click();
  await expect.poll(() => ticks.length, { timeout: 15_000 }).toBeGreaterThan(0);
  await expect(pay).toBeHidden();
  // Said once: a reload does not ask again.
  await page.reload();
  await expect(page.getByText('What happened')).toBeVisible();
  await expect(pay).toBeHidden();
});
