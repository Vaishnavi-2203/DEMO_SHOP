import { test as base } from '@playwright/test';
import { LoginPage } from '../pages/login.page';
import { CartPage } from '../pages/cart.page';
import { ProductsPage } from '../pages/products.page';
import { credentials } from '../support/credentials';

type Pages = {
  loginPage: LoginPage;
  productsPage: ProductsPage;
  cartPage: CartPage;
};

export const test = base.extend<Pages>({
  loginPage: async ({ page }, use) => {
    await use(new LoginPage(page));
  },
  productsPage: async ({ page, loginPage }, use) => {
    await loginPage.open();
    await loginPage.signIn(credentials.user(), credentials.password());
    await page.waitForURL(/products\.html$/);
    await use(new ProductsPage(page));
  },
  cartPage: async ({ page }, use) => {
    await use(new CartPage(page));
  },
});

export { expect } from '@playwright/test';
