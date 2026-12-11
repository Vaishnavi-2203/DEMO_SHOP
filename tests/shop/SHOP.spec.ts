import { test, expect } from '../../src/fixtures/test';
import { products, td } from '../../src/data/test-data';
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

  test('TC003 Search product', async ({ productsPage }) => {
    // 1. Type 'lap' in search
    await productsPage.search(td.TC003.search);
    await expect(productsPage.addButton(products.Laptop)).toBeVisible();
    await expect(productsPage.addButton(products.Headphones)).toHaveCount(0);
    await expect(productsPage.addButton(products.Keyboard)).toHaveCount(0);
    await expect(productsPage.addButton(products.Mouse)).toHaveCount(0);
  });

  test('TC004 Search no match', async ({ productsPage }) => {
    // 1. Type 'zzz' in search
    await productsPage.search(td.TC004.search);
    await expect(productsPage.noResults).toBeVisible();
  });

  test('TC005 Add to cart', async ({ productsPage }) => {
    // 1. Click Add to cart on Laptop, then again
    await productsPage.addToCart(products.Laptop);
    await productsPage.addToCart(products.Laptop);
    await expect(productsPage.cartCount).toHaveText('2');
  });

  test('TC006 Cart total', async ({ productsPage, cartPage }) => {
    // Precondition: empty cart with 1 Laptop and 1 Mouse added
    await productsPage.addToCart(products.Laptop);
    await productsPage.addToCart(products.Mouse);
    // 1. Open Cart
    await productsPage.openCart();
    await expect(cartPage.total).toHaveText('825');
  });

  test('TC007 Remove item', async ({ productsPage, cartPage }) => {
    // Precondition: cart has 1 Mouse
    await productsPage.addToCart(products.Mouse);
    // 1. Open Cart; 2. Click Remove
    await productsPage.openCart();
    await cartPage.removeItem(products.Mouse);
    await expect(cartPage.emptyMessage).toBeVisible();
    await expect(cartPage.emptyMessage).toHaveText('Your cart is empty');
    await expect(cartPage.checkoutButton).toBeDisabled();
  });

  test('TC008 Checkout validation', async ({ productsPage, cartPage, checkoutPage }) => {
    // Precondition: cart has 1 Keyboard
    await productsPage.addToCart(products.Keyboard);
    // 1. Open Checkout; 2. Click Place order with empty fields
    await productsPage.openCart();
    await cartPage.proceedToCheckout();
    await checkoutPage.placeOrder();
    await expect(checkoutPage.errors).toContainText('Name is required');
    await expect(checkoutPage.errors).toContainText('Valid email is required');
    await expect(checkoutPage.errors).toContainText('Address must be at least 10 characters');
  });

  test('TC009 Place order', async ({ productsPage, cartPage, checkoutPage }) => {
    // Precondition: cart has 1 Keyboard
    await productsPage.addToCart(products.Keyboard);
    // 1. Open Checkout; 2-4. Enter name, email, address; 5. Click Place order
    await productsPage.openCart();
    await cartPage.proceedToCheckout();
    await checkoutPage.fillDetails(td.TC009.name, td.TC009.email, td.TC009.address);
    await checkoutPage.placeOrder();
    await expect(checkoutPage.confirmation).toContainText('Order placed!');
    await expect(checkoutPage.orderId).toHaveText(/^ORD-\d{4}$/);
  });

  test('TC010 Auth guard', async ({ page, loginPage }) => {
    // Precondition: user is logged out
    // 1. Open cart.html directly
    await page.goto('cart.html');
    await expect(page).not.toHaveURL(/\/cart(\.html)?(?:[?#]|$)/);
    await expect(loginPage.loginButtonLocator).toBeVisible();
  });
});
