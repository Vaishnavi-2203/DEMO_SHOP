import type { Locator, Page } from '@playwright/test';

export class CheckoutPage {
  readonly errors: Locator;
  readonly confirmation: Locator;
  readonly orderId: Locator;
  private readonly fullName: Locator;
  private readonly email: Locator;
  private readonly address: Locator;
  private readonly placeOrderButton: Locator;

  constructor(page: Page) {
    this.fullName = page.locator('#name');
    this.email = page.locator('#email');
    this.address = page.locator('#address');
    this.placeOrderButton = page.locator('[data-testid="place-order"]');
    this.errors = page.locator('[data-testid="checkout-errors"]');
    this.confirmation = page.locator('[data-testid="confirmation"]');
    this.orderId = page.locator('[data-testid="order-id"]');
  }

  async fillDetails(name: string, email: string, address: string): Promise<void> {
    await this.fullName.fill(name);
    await this.email.fill(email);
    await this.address.fill(address);
  }

  async placeOrder(): Promise<void> {
    await this.placeOrderButton.click();
  }
}
