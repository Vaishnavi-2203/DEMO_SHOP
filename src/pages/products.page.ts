import type { Locator, Page } from '@playwright/test';

export class ProductsPage {
  private readonly searchBox: Locator;
  private readonly cartLink: Locator;
  readonly cartCount: Locator;
  readonly noResults: Locator;

  constructor(private readonly page: Page) {
    this.searchBox = page.locator('#search');
    this.cartLink = page.getByRole('link', { name: /^Cart/ });
    this.cartCount = page.locator('[data-testid="cart-count"]');
    this.noResults = page.getByText('No products found');
  }

  addButton(productId: number): Locator {
    return this.page.locator(`[data-testid="add-${productId}"]`);
  }

  async search(term: string): Promise<void> {
    await this.searchBox.fill(term);
  }

  async addToCart(productId: number): Promise<void> {
    await this.addButton(productId).click();
  }

  async openCart(): Promise<void> {
    await this.cartLink.click();
  }
}
