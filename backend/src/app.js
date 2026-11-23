import { Hono } from 'hono';
import { pool } from './db.js';
import { logRequest, log } from './log.js';
import { checkout } from './checkout.js';

const MAX_LIMIT = 50;
const MAX_QTY = 10;

const intParam = (v) => {
  const n = Number(v);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
};
const limitParam = (v, def = 20) => Math.min(intParam(v) ?? def, MAX_LIMIT);
const offsetParam = (v) => {
  const n = Number(v ?? 0);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
};
async function readJson(c) {
  try {
    return await c.req.json();
  } catch {
    return null;
  }
}

async function inTransaction(fn) {
  const client = await pool.connect();
  let broken = false;
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query(result.status >= 400 ? 'ROLLBACK' : 'COMMIT');
    return result;
  } catch (err) {
    if (!err.code) broken = true;
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true;
    }
    throw err;
  } finally {
    client.release(broken);
  }
}

export function createApp() {
  const app = new Hono();

  app.use('*', async (c, next) => {
    const t0 = performance.now();
    await next();
    logRequest({
      run_id: c.req.header('x-run-id') ?? null,
      method: c.req.method,
      route: c.get('route') ?? c.req.path,
      status: c.res.status,
      dur_ms: Number((performance.now() - t0).toFixed(2)),
    });
  });

  app.onError((err, c) => {
    log({ type: 'error', route: c.get('route') ?? c.req.path, message: err.message, code: err.code ?? null });
    return c.json({ error: 'internal_error' }, 500);
  });

  app.get('/health', (c) => c.json({ status: 'ok' }));
  app.get('/health/db', async (c) => {
    await pool.query('SELECT 1');
    return c.json({ status: 'ok' });
  });

  app.get('/products', async (c) => {
    c.set('route', '/products');
    const limit = limitParam(c.req.query('limit'));
    const offset = offsetParam(c.req.query('offset'));
    const r = await pool.query(
      `SELECT product_id, category_id, sku, name, price
         FROM products WHERE is_active
        ORDER BY product_id LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    return c.json({ items: r.rows, limit, offset });
  });

  app.get('/products/search', async (c) => {
    c.set('route', '/products/search');
    const q = (c.req.query('q') ?? '').trim();
    if (q.length < 2 || q.length > 50) return c.json({ error: 'invalid_query' }, 400);
    const limit = limitParam(c.req.query('limit'));
    const r = await pool.query(
      `SELECT product_id, category_id, sku, name, price
         FROM products WHERE is_active AND name ILIKE $1
        ORDER BY product_id LIMIT $2`,
      [`%${q.replace(/[\\%_]/g, (m) => '\\' + m)}%`, limit],
    );
    return c.json({ items: r.rows, q, limit });
  });

  app.get('/products/:id', async (c) => {
    c.set('route', '/products/:id');
    const id = intParam(c.req.param('id'));
    if (!id) return c.json({ error: 'invalid_id' }, 400);
    const r = await pool.query(
      `SELECT p.product_id, p.sku, p.name, p.description, p.price, p.is_active,
              c.category_id, c.name AS category_name, i.stock_quantity
         FROM products p
         JOIN categories c ON c.category_id = p.category_id
         LEFT JOIN inventory i ON i.product_id = p.product_id
        WHERE p.product_id = $1`,
      [id],
    );
    if (r.rowCount === 0) return c.json({ error: 'not_found' }, 404);
    return c.json(r.rows[0]);
  });

  app.get('/orders/:id', async (c) => {
    c.set('route', '/orders/:id');
    const id = intParam(c.req.param('id'));
    if (!id) return c.json({ error: 'invalid_id' }, 400);
    const o = await pool.query(
      'SELECT order_id, user_id, cart_id, status, total_amount, created_at FROM orders WHERE order_id = $1',
      [id],
    );
    if (o.rowCount === 0) return c.json({ error: 'not_found' }, 404);
    const items = await pool.query(
      `SELECT order_item_id, product_id, sku_snapshot, product_name_snapshot, quantity, unit_price, subtotal
         FROM order_items WHERE order_id = $1 ORDER BY order_item_id`,
      [id],
    );
    return c.json({ ...o.rows[0], items: items.rows });
  });

  app.get('/carts/:id', async (c) => {
    c.set('route', '/carts/:id');
    const id = intParam(c.req.param('id'));
    if (!id) return c.json({ error: 'invalid_id' }, 400);
    const cart = await pool.query('SELECT cart_id, user_id, status, updated_at FROM carts WHERE cart_id = $1', [id]);
    if (cart.rowCount === 0) return c.json({ error: 'not_found' }, 404);
    const items = await pool.query(
      `SELECT ci.cart_item_id, ci.product_id, p.name, p.price, ci.quantity
         FROM cart_items ci JOIN products p ON p.product_id = ci.product_id
        WHERE ci.cart_id = $1 ORDER BY ci.cart_item_id`,
      [id],
    );
    return c.json({ ...cart.rows[0], items: items.rows });
  });

  app.post('/carts/:id/items', async (c) => {
    c.set('route', '/carts/:id/items');
    const cartId = intParam(c.req.param('id'));
    const body = await readJson(c);
    const productId = intParam(body?.product_id);
    const qty = intParam(body?.quantity);
    if (!cartId || !productId || !qty || qty > MAX_QTY) return c.json({ error: 'invalid_input' }, 400);

    const r = await inTransaction(async (client) => {
      const cart = await client.query('SELECT status FROM carts WHERE cart_id = $1 FOR UPDATE', [cartId]);
      if (cart.rowCount === 0) return { status: 404, body: { error: 'cart_not_found' } };
      if (cart.rows[0].status !== 'active') return { status: 409, body: { error: 'cart_not_active' } };
      const prod = await client.query('SELECT is_active FROM products WHERE product_id = $1', [productId]);
      if (prod.rowCount === 0 || !prod.rows[0].is_active) return { status: 422, body: { error: 'product_not_available' } };

      const upd = await client.query(
        `UPDATE cart_items SET quantity = quantity + $3, updated_at = now()
          WHERE cart_item_id = (SELECT cart_item_id FROM cart_items WHERE cart_id = $1 AND product_id = $2 ORDER BY cart_item_id LIMIT 1)
          RETURNING cart_item_id, product_id, quantity`,
        [cartId, productId, qty],
      );
      let item = upd.rows[0];
      let status = 200;
      if (!item) {
        const ins = await client.query(
          'INSERT INTO cart_items (cart_id, product_id, quantity) VALUES ($1, $2, $3) RETURNING cart_item_id, product_id, quantity',
          [cartId, productId, qty],
        );
        item = ins.rows[0];
        status = 201;
      }
      await client.query('UPDATE carts SET updated_at = now() WHERE cart_id = $1', [cartId]);
      return { status, body: { cart_id: cartId, item } };
    });
    return c.json(r.body, r.status);
  });

  app.patch('/carts/:id/items/:itemId', async (c) => {
    c.set('route', '/carts/:id/items/:itemId');
    const cartId = intParam(c.req.param('id'));
    const itemId = intParam(c.req.param('itemId'));
    const body = await readJson(c);
    const qty = intParam(body?.quantity);
    if (!cartId || !itemId || !qty || qty > MAX_QTY) return c.json({ error: 'invalid_input' }, 400);

    const r = await inTransaction(async (client) => {
      const cart = await client.query('SELECT status FROM carts WHERE cart_id = $1 FOR UPDATE', [cartId]);
      if (cart.rowCount === 0) return { status: 404, body: { error: 'cart_not_found' } };
      if (cart.rows[0].status !== 'active') return { status: 409, body: { error: 'cart_not_active' } };

      const upd = await client.query(
        `UPDATE cart_items SET quantity = $3, updated_at = now()
          WHERE cart_item_id = $2 AND cart_id = $1
          RETURNING cart_item_id, product_id, quantity`,
        [cartId, itemId, qty],
      );
      if (upd.rowCount === 0) return { status: 404, body: { error: 'item_not_found' } };
      await client.query('UPDATE carts SET updated_at = now() WHERE cart_id = $1', [cartId]);
      return { status: 200, body: { cart_id: cartId, item: upd.rows[0] } };
    });
    return c.json(r.body, r.status);
  });

  app.post('/checkout', async (c) => {
    c.set('route', '/checkout');
    const body = await readJson(c);
    const cartId = intParam(body?.cart_id);
    if (!cartId) return c.json({ error: 'invalid_input' }, 400);
    const r = await checkout({
      cartId,
      attemptId: c.req.header('x-checkout-attempt-id') ?? body?.checkout_attempt_id,
      runId: c.req.header('x-run-id'),
    });
    if (r.ok) {
      return c.json({ order_id: r.orderId, checkout_attempt_id: r.checkoutAttemptId, retries: r.retries }, 201);
    }
    return c.json({ error: r.reason, checkout_attempt_id: r.checkoutAttemptId, retries: r.retries }, r.status);
  });

  app.notFound((c) => c.json({ error: 'not_found' }, 404));

  return app;
}
