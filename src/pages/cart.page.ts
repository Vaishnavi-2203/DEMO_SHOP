import type { Locator, Page } from '@playwright/test';

export class CartPage {
  readonly total: Locator;

  constructor(private readonly page: Page) {
    this.total = page.locator('[data-testid="cart-total"]');
  }
}
