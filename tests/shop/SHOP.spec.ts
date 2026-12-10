import { test, expect } from '../../src/fixtures/test';
import { credentials } from '../../src/support/credentials';

test.describe('Demo shop', () => {
  test('TC001 Valid login', async ({ page, loginPage }) => {
    // 1. Enter the valid username and password, click Login
    await loginPage.open();
    await loginPage.signIn(credentials.user(), credentials.password());
    await expect(page).toHaveTitle(/- Products$/);
  });

  test('TC002 Invalid login', async ({ loginPage }) => {
    // 1. Enter the valid username and a wrong password, click Login
    await loginPage.open();
    await loginPage.signIn(credentials.user(), `${credentials.password()}-wrong`);
    await expect(loginPage.error).toBeVisible();
  });
});
