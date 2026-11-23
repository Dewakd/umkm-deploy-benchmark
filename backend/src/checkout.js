import { randomUUID } from 'node:crypto';
import { pool } from './db.js';
import { log } from './log.js';

const TRANSIENT = new Set(['40001', '40P01']);
const MAX_RETRY = 1;

class BusinessError extends Error {
  constructor(reason, status) {
    super(reason);
    this.reason = reason;
    this.status = status;
  }
}

const toCents = (n) => Math.round(Number(n) * 100);

async function rollbackQuietly(client) {
  try {
    await client.query('ROLLBACK');
  } catch {
  }
}

async function verifyStored(cartId) {
  try {
    const r = await pool.query('SELECT order_id FROM orders WHERE cart_id = $1 LIMIT 1', [cartId]);
    return { known: true, orderId: r.rowCount ? r.rows[0].order_id : null };
  } catch {
    return { known: false, orderId: null };
  }
}

async function runOnce(cartId) {
  let client;
  try {
    client = await pool.connect();
  } catch (err) {
    return { ok: false, reason: 'db_unavailable', transient: false, status: 503, code: err.code ?? null };
  }

  let inCommit = false;
  let destroy = false;
  try {
    await client.query('BEGIN');

    const cart = await client.query('SELECT cart_id, user_id, status FROM carts WHERE cart_id = $1 FOR UPDATE', [cartId]);
    if (cart.rowCount === 0 || cart.rows[0].status !== 'active') throw new BusinessError('cart_invalid', 409);
    const userId = cart.rows[0].user_id;

    const itemsRes = await client.query(
      `SELECT ci.product_id, SUM(ci.quantity)::int AS quantity, p.sku, p.name, p.price, p.is_active
         FROM cart_items ci JOIN products p ON p.product_id = ci.product_id
        WHERE ci.cart_id = $1
        GROUP BY ci.product_id, p.sku, p.name, p.price, p.is_active
        ORDER BY ci.product_id`,
      [cartId],
    );
    const items = itemsRes.rows;
    if (items.length === 0 || items.some((it) => !it.is_active || it.quantity <= 0)) throw new BusinessError('cart_invalid', 409);

    const productIds = items.map((it) => it.product_id);

    const stockRes = await client.query('SELECT product_id, stock_quantity FROM inventory WHERE product_id = ANY($1::bigint[])', [productIds]);
    const stock = new Map(stockRes.rows.map((r) => [r.product_id, r.stock_quantity]));
    if (items.some((it) => (stock.get(it.product_id) ?? -1) < it.quantity)) throw new BusinessError('insufficient_stock', 409);

    const subtotalsCents = items.map((it) => toCents(it.price) * it.quantity);
    const totalCents = subtotalsCents.reduce((a, b) => a + b, 0);
    const orderRes = await client.query(
      `INSERT INTO orders (user_id, cart_id, status, total_amount) VALUES ($1, $2, 'created', $3) RETURNING order_id`,
      [userId, cartId, (totalCents / 100).toFixed(2)],
    );
    if (orderRes.rowCount !== 1) throw new BusinessError('order_not_created', 500);
    const orderId = orderRes.rows[0].order_id;

    const oiRes = await client.query(
      `INSERT INTO order_items (order_id, product_id, sku_snapshot, product_name_snapshot, quantity, unit_price, subtotal)
       SELECT $1, u.product_id, u.sku, u.name, u.quantity, u.unit_price, u.subtotal
         FROM unnest($2::bigint[], $3::text[], $4::text[], $5::int[], $6::numeric[], $7::numeric[])
              AS u(product_id, sku, name, quantity, unit_price, subtotal)`,
      [
        orderId,
        productIds,
        items.map((it) => it.sku),
        items.map((it) => it.name),
        items.map((it) => it.quantity),
        items.map((it) => (toCents(it.price) / 100).toFixed(2)),
        subtotalsCents.map((c) => (c / 100).toFixed(2)),
      ],
    );
    if (oiRes.rowCount !== items.length) throw new BusinessError('order_not_created', 500);

    for (const it of items) {
      const u = await client.query(
        'UPDATE inventory SET stock_quantity = stock_quantity - $2, updated_at = now() WHERE product_id = $1 AND stock_quantity >= $2',
        [it.product_id, it.quantity],
      );
      if (u.rowCount !== 1) throw new BusinessError('stock_update_failed', 409);
    }

    await client.query(`UPDATE carts SET status = 'checked_out', updated_at = now() WHERE cart_id = $1`, [cartId]);

    inCommit = true;
    await client.query('COMMIT');
    return { ok: true, orderId };
  } catch (err) {
    if (!err.code && !(err instanceof BusinessError)) destroy = true;

    if (inCommit) {
      if (err.code) {
        await rollbackQuietly(client);
        const transient = TRANSIENT.has(err.code);
        return { ok: false, reason: transient ? 'transient_db_error' : 'commit_failed', transient, status: transient ? 503 : 500, code: err.code };
      }

      const v = await verifyStored(cartId);
      if (v.orderId) return { ok: true, orderId: v.orderId, verifiedAfterCommitError: true };
      return { ok: false, reason: v.known ? 'commit_not_stored' : 'commit_status_unknown', transient: false, status: 500 };
    }

    await rollbackQuietly(client);
    if (err instanceof BusinessError) return { ok: false, reason: err.reason, transient: false, status: err.status };
    if (TRANSIENT.has(err.code)) return { ok: false, reason: 'transient_db_error', transient: true, status: 503, code: err.code };
    return { ok: false, reason: 'db_error', transient: false, status: 500, code: err.code ?? null };
  } finally {
    client.release(destroy);
  }
}

export async function checkout({ cartId, attemptId, runId }) {
  const checkoutAttemptId = attemptId || randomUUID();
  const t0 = performance.now();
  let retries = 0;
  let result;

  for (;;) {
    result = await runOnce(cartId);
    if (!result.ok && result.transient && retries < MAX_RETRY) {
      retries += 1;
      continue;
    }
    break;
  }

  log({
    type: 'checkout',
    run_id: runId ?? null,
    checkout_attempt_id: checkoutAttemptId,
    cart_id: cartId,
    result: result.ok ? 'success' : 'failed',
    reason: result.ok ? null : result.reason,
    sqlstate: result.code ?? null,
    retries,
    order_id: result.orderId ?? null,
    verified_after_commit_error: result.verifiedAfterCommitError ?? false,
    dur_ms: Number((performance.now() - t0).toFixed(2)),
  });

  return { ...result, retries, checkoutAttemptId };
}
