-- Skema database backend toko online (Subbab 3.2.4, Gambar 3.3).
-- Kolom, PK, FK, dan UNIQUE mengikuti Gambar 3.3. CHECK constraint ditambahkan
-- untuk menjaga integritas (mis. stok tidak boleh negatif, Subbab 3.2.5).

CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE IF NOT EXISTS users (
  user_id     BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  full_name   TEXT        NOT NULL,
  email       TEXT        NOT NULL UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS categories (
  category_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name        TEXT        NOT NULL,
  slug        TEXT        NOT NULL UNIQUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS products (
  product_id  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  category_id BIGINT        NOT NULL REFERENCES categories (category_id),
  sku         TEXT          NOT NULL UNIQUE,
  name        TEXT          NOT NULL,
  description TEXT,
  price       NUMERIC(12,2) NOT NULL CHECK (price >= 0),
  is_active   BOOLEAN       NOT NULL DEFAULT true,
  created_at  TIMESTAMPTZ   NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS inventory (
  inventory_id   BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  product_id     BIGINT      NOT NULL UNIQUE REFERENCES products (product_id),
  stock_quantity INTEGER     NOT NULL CHECK (stock_quantity >= 0),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS carts (
  cart_id    BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    BIGINT      NOT NULL REFERENCES users (user_id),
  status     TEXT        NOT NULL CHECK (status IN ('active', 'checked_out')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS cart_items (
  cart_item_id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  cart_id      BIGINT      NOT NULL REFERENCES carts (cart_id),
  product_id   BIGINT      NOT NULL REFERENCES products (product_id),
  quantity     INTEGER     NOT NULL CHECK (quantity > 0),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS orders (
  order_id     BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id      BIGINT        NOT NULL REFERENCES users (user_id),
  cart_id      BIGINT        NOT NULL REFERENCES carts (cart_id),
  status       TEXT          NOT NULL,
  total_amount NUMERIC(14,2) NOT NULL CHECK (total_amount >= 0),
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS order_items (
  order_item_id         BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  order_id              BIGINT        NOT NULL REFERENCES orders (order_id),
  product_id            BIGINT        NOT NULL REFERENCES products (product_id),
  sku_snapshot          TEXT          NOT NULL,
  product_name_snapshot TEXT          NOT NULL,
  quantity              INTEGER       NOT NULL CHECK (quantity > 0),
  unit_price            NUMERIC(12,2) NOT NULL CHECK (unit_price >= 0),
  subtotal              NUMERIC(14,2) NOT NULL CHECK (subtotal >= 0)
);

-- Indeks untuk FK dan pola query endpoint
CREATE INDEX IF NOT EXISTS idx_products_category   ON products (category_id);
CREATE INDEX IF NOT EXISTS idx_products_name_trgm  ON products USING gin (name gin_trgm_ops);
CREATE INDEX IF NOT EXISTS idx_carts_user          ON carts (user_id);
CREATE INDEX IF NOT EXISTS idx_cart_items_cart     ON cart_items (cart_id, product_id);
CREATE INDEX IF NOT EXISTS idx_cart_items_product  ON cart_items (product_id);
CREATE INDEX IF NOT EXISTS idx_orders_user         ON orders (user_id);
CREATE INDEX IF NOT EXISTS idx_orders_cart         ON orders (cart_id);
CREATE INDEX IF NOT EXISTS idx_order_items_order   ON order_items (order_id);
CREATE INDEX IF NOT EXISTS idx_order_items_product ON order_items (product_id);
