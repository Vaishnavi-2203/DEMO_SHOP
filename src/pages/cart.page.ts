import type { Locator, Page } from '@playwright/test';

export class CartPage {
  readonly total: Locator;
  readonly emptyMessage: Locator;
  readonly checkoutButton: Locator;

  constructor(private readonly page: Page) {
    this.total = page.locator('[data-testid="cart-total"]');
    this.emptyMessage = page.locator('[data-testid="cart-empty"]');
    this.checkoutButton = page.locator('#checkout-btn');
  }

  async removeItem(productId: number): Promise<void> {
    await this.page.locator(`[data-testid="remove-${productId}"]`).click();
  }

  async proceedToCheckout(): Promise<void> {
    await this.checkoutButton.click();
  }
}
