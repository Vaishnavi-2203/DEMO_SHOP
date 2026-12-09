# Demo Shop Requirements

## REQ-1 Login
- REQ-1.1 User logs in with valid credentials (username and password) and lands on the Products page.
- REQ-1.2 Invalid credentials show "Invalid username or password" and stay on the login page.
- REQ-1.3 Unauthenticated access to Products, Cart or Checkout redirects to Login.
- REQ-1.4 Logout returns the user to Login.

## REQ-2 Products
- REQ-2.1 Products page lists Laptop ($800), Headphones ($100), Keyboard ($50), Mouse ($25).
- REQ-2.2 Search filters products by name (case-insensitive); no match shows "No products found".
- REQ-2.3 "Add to cart" increments the cart count in the nav; adding the same item again increases quantity.

## REQ-3 Cart
- REQ-3.1 Cart lists items with price and quantity, and shows the correct total.
- REQ-3.2 Changing quantity updates the total; quantity 0 removes the item.
- REQ-3.3 Remove deletes the item.
- REQ-3.4 Empty cart shows "Your cart is empty" and Checkout is disabled.

## REQ-4 Checkout
- REQ-4.1 Name is required.
- REQ-4.2 Email must be a valid format.
- REQ-4.3 Address must be at least 10 characters.
- REQ-4.4 Valid submission shows "Order placed!" with an order ID (ORD-####) and empties the cart.
