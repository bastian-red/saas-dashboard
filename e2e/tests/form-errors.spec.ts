import { createWorkspace, expect, formError, MAIN_SLUG, signUpFresh, test } from '../fixtures';

/**
 * A form that comes back with an error keeps what was typed. React 19 clears a form's
 * fields after its action runs, error or not; `lib/submit-form.ts` prevents it.
 */
test('a failed sign-in keeps the email', async ({ page }) => {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill('someone@saas.test');
  await page.getByLabel('Password').fill('not-the-password');
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(formError(page)).toBeVisible();
  await expect(page.getByLabel('Email')).toHaveValue('someone@saas.test');
});

test('a workspace address already taken keeps the name and the address', async ({ page }) => {
  await signUpFresh(page, 'keep');
  await page.getByLabel('Name').fill('Typed once');
  await page.getByLabel('Address').fill(MAIN_SLUG);
  await page.getByRole('button', { name: 'Create workspace' }).click();
  await expect(formError(page)).toContainText(MAIN_SLUG);
  await expect(page.getByLabel('Name')).toHaveValue('Typed once');
  await expect(page.getByLabel('Address')).toHaveValue(MAIN_SLUG);
});

test('a refused invite keeps the email and the role, and a created one clears them', async ({
  page,
}) => {
  await signUpFresh(page, 'keep-invite');
  const slug = await createWorkspace(page, 'Keep invite');
  await page.goto(`/w/${slug}/settings/members`);
  const form = page.getByRole('form', { name: 'Invite someone' });
  // An address the browser accepts and the API does not.
  await form.getByLabel('Email').fill('someone@nowhere');
  await form.getByLabel('Role').selectOption('admin');
  await form.getByRole('button', { name: 'Create invite' }).click();
  await expect(formError(page)).toBeVisible();
  await expect(form.getByLabel('Email')).toHaveValue('someone@nowhere');
  await expect(form.getByLabel('Role')).toHaveValue('admin');

  await form.getByLabel('Email').fill('someone@saas.test');
  await form.getByRole('button', { name: 'Create invite' }).click();
  await expect(page.getByTestId('secret')).toHaveValue(/\/invite\//u);
  await expect(form.getByLabel('Email')).toHaveValue('');
  await expect(form.getByLabel('Role')).toHaveValue('viewer');
});
