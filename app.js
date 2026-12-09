const PRODUCTS = [
  { id: 1, name: "Laptop", price: 800 },
  { id: 2, name: "Headphones", price: 100 },
  { id: 3, name: "Keyboard", price: 50 },
  { id: 4, name: "Mouse", price: 25 },
];
const get = (k, d) => JSON.parse(localStorage.getItem(k) || JSON.stringify(d));
const set = (k, v) => localStorage.setItem(k, JSON.stringify(v));
const $ = (id) => document.getElementById(id);

function requireLogin() {
  if (!get("user", null)) location.href = "index.html";
}
function logout() { localStorage.removeItem("user"); location.href = "index.html"; }
function cartCount() { return get("cart", []).reduce((n, i) => n + i.qty, 0); }
function updateBadge() { const b = $("cart-count"); if (b) b.textContent = cartCount(); }

// ---- login ----
function login(e) {
  e.preventDefault();
  const u = $("username").value.trim(), p = $("password").value;
  if (u === "qa_tester01" && p === "Passw0rd!") { set("user", u); location.href = "products.html"; }
  else $("login-error").textContent = "Invalid username or password";
}

// ---- products ----
function renderProducts() {
  const q = ($("search").value || "").toLowerCase();
  const list = PRODUCTS.filter(p => p.name.toLowerCase().includes(q));
  $("product-list").innerHTML = list.length ? list.map(p =>
    `<div class="card" data-testid="product-${p.id}"><span>${p.name} - $${p.price}</span>
     <button data-testid="add-${p.id}" onclick="addToCart(${p.id})">Add to cart</button></div>`).join("")
    : `<p data-testid="no-results">No products found</p>`;
}
function addToCart(id) {
  const cart = get("cart", []);
  const item = cart.find(i => i.id === id);
  item ? item.qty++ : cart.push({ id, qty: 1 });
  set("cart", cart); updateBadge();
}

// ---- cart ----
function renderCart() {
  const cart = get("cart", []);
  if (!cart.length) {
    $("cart-body").innerHTML = ""; $("cart-empty").hidden = false;
    $("checkout-btn").disabled = true; $("cart-total").textContent = "0"; return;
  }
  $("cart-empty").hidden = true; $("checkout-btn").disabled = false;
  let total = 0;
  $("cart-body").innerHTML = cart.map(i => {
    const p = PRODUCTS.find(x => x.id === i.id); total += p.price * i.qty;
    return `<tr data-testid="cart-row-${i.id}"><td>${p.name}</td><td>$${p.price}</td>
      <td><input type="number" min="1" value="${i.qty}" data-testid="qty-${i.id}" onchange="setQty(${i.id},this.value)"></td>
      <td><button data-testid="remove-${i.id}" onclick="removeItem(${i.id})">Remove</button></td></tr>`;
  }).join("");
  $("cart-total").textContent = total;
}
function setQty(id, v) {
  const q = parseInt(v, 10); let cart = get("cart", []);
  cart = q > 0 ? cart.map(i => i.id === id ? { ...i, qty: q } : i) : cart.filter(i => i.id !== id);
  set("cart", cart); renderCart(); updateBadge();
}
function removeItem(id) { set("cart", get("cart", []).filter(i => i.id !== id)); renderCart(); updateBadge(); }

// ---- checkout ----
function placeOrder(e) {
  e.preventDefault();
  const name = $("name").value.trim(), email = $("email").value.trim(), addr = $("address").value.trim();
  const errs = [];
  if (!name) errs.push("Name is required");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) errs.push("Valid email is required");
  if (addr.length < 10) errs.push("Address must be at least 10 characters");
  $("checkout-errors").innerHTML = errs.map(m => `<div class="error">${m}</div>`).join("");
  if (errs.length) return;
  const id = "ORD-" + Math.floor(1000 + Math.random() * 9000);
  set("cart", []); updateBadge();
  $("checkout-form").hidden = true;
  $("confirmation").hidden = false;
  $("order-id").textContent = id;
}
