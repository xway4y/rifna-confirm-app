require('dotenv').config();
const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');
const { Pool } = require('pg');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const USE_POSTGRES = Boolean(process.env.DATABASE_URL);
const VALID_STATUSES = new Set(['pending', 'confirmed', 'cancelled', 'delivered']);
let writeQueue = Promise.resolve();
const pool = USE_POSTGRES
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      // Managed PostgreSQL providers generally require TLS. Set PGSSLMODE=disable only for a local DB.
      ssl: process.env.PGSSLMODE === 'disable' ? false : { rejectUnauthorized: false },
      max: 5,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000
    })
  : null;

app.use('/webhooks/shopify/orders-create', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: '1mb' }));

function safeCompare(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

// Only public health checks and the two intended integration endpoints bypass dashboard login.
app.use((req, res, next) => {
  if (
    req.path === '/health' ||
    req.path === '/webhooks/shopify/orders-create' ||
    req.path === '/webhooks/whatsapp'
  ) return next();

  const username = process.env.ADMIN_USERNAME;
  const password = process.env.ADMIN_PASSWORD;
  if (!username || !password) {
    return res.status(503).send('Dashboard authentication is not configured.');
  }

  const header = req.get('authorization') || '';
  if (!header.startsWith('Basic ')) {
    res.set('WWW-Authenticate', 'Basic realm="RIFNA Confirm"');
    return res.status(401).send('Login required');
  }

  let credentials;
  try {
    credentials = Buffer.from(header.slice(6), 'base64').toString('utf8');
  } catch {
    return res.sendStatus(401);
  }

  const separator = credentials.indexOf(':');
  if (separator < 0) return res.sendStatus(401);
  const suppliedUser = credentials.slice(0, separator);
  const suppliedPassword = credentials.slice(separator + 1);

  if (!safeCompare(suppliedUser, username) || !safeCompare(suppliedPassword, password)) {
    res.set('WWW-Authenticate', 'Basic realm="RIFNA Confirm"');
    return res.sendStatus(401);
  }
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

const demoOrders = [
  { id: '#RF-1048', name: 'سارة العلوي', phone: '06•••••321', amount: 249, status: 'pending', date: '27/10/2026', source: 'demo' },
  { id: '#RF-1047', name: 'محمد أمين', phone: '06•••••872', amount: 179, status: 'confirmed', date: '27/10/2026', source: 'demo' },
  { id: '#RF-1046', name: 'فاطمة الزهراء', phone: '06•••••144', amount: 329, status: 'cancelled', date: '26/10/2026', source: 'demo' },
  { id: '#RF-1045', name: 'يوسف الإدريسي', phone: '06•••••590', amount: 199, status: 'pending', date: '26/10/2026', source: 'demo' }
];

async function ensureDataFile() {
  await fs.mkdir(DATA_DIR, { recursive: true });
  try { await fs.access(ORDERS_FILE); }
  catch { await fs.writeFile(ORDERS_FILE, JSON.stringify(demoOrders, null, 2), 'utf8'); }
}

async function initializeStorage() {
  if (!USE_POSTGRES) {
    await ensureDataFile();
    return;
  }
  await pool.query(`
    CREATE TABLE IF NOT EXISTS rifna_orders (
      id TEXT PRIMARY KEY,
      order_data JSONB NOT NULL,
      position INTEGER NOT NULL
    )
  `);
  // Shopify may retry webhook deliveries; enforce one stored row per Shopify order.
  await pool.query(`
    CREATE UNIQUE INDEX IF NOT EXISTS rifna_orders_shopify_order_id_unique
    ON rifna_orders ((order_data->>'shopifyOrderId'))
    WHERE order_data ? 'shopifyOrderId'
  `);
  const result = await pool.query('SELECT COUNT(*)::int AS count FROM rifna_orders');
  if (result.rows[0].count === 0) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      for (let i = 0; i < demoOrders.length; i++) {
        await client.query(
          'INSERT INTO rifna_orders (id, order_data, position) VALUES ($1, $2::jsonb, $3)',
          [demoOrders[i].id, JSON.stringify(demoOrders[i]), i]
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }
}

async function readOrders() {
  if (!USE_POSTGRES) {
    await ensureDataFile();
    return JSON.parse(await fs.readFile(ORDERS_FILE, 'utf8'));
  }
  const result = await pool.query('SELECT order_data FROM rifna_orders ORDER BY position ASC');
  return result.rows.map(row => row.order_data);
}

function saveOrders(orders) {
  writeQueue = writeQueue.then(async () => {
    if (!USE_POSTGRES) {
      await ensureDataFile();
      const temp = ORDERS_FILE + '.tmp';
      await fs.writeFile(temp, JSON.stringify(orders, null, 2), 'utf8');
      await fs.rename(temp, ORDERS_FILE);
      return;
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      await client.query('DELETE FROM rifna_orders');
      for (let i = 0; i < orders.length; i++) {
        await client.query(
          'INSERT INTO rifna_orders (id, order_data, position) VALUES ($1, $2::jsonb, $3)',
          [orders[i].id, JSON.stringify(orders[i]), i]
        );
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });
  return writeQueue;
}

app.get('/health', async (_req, res) => {
  try {
    if (USE_POSTGRES) await pool.query('SELECT 1');
    res.json({
      ok: true,
      service: 'RIFNA Confirm',
      mode: USE_POSTGRES ? 'postgresql' : 'local-json',
      database: USE_POSTGRES ? 'connected' : 'not configured',
      integrations: 'Shopify and WhatsApp not connected yet'
    });
  } catch (error) {
    console.error('Health check database error:', error.message);
    res.status(503).json({ ok: false, service: 'RIFNA Confirm', database: 'disconnected' });
  }
});

function maskPhone(phone) {
  const value = String(phone || '');
  if (value.length <= 5) return value;
  return value.slice(0, 2) + '•••••' + value.slice(-3);
}

function publicOrder(order) {
  // Keep the full number in PostgreSQL for server-side WhatsApp delivery only.
  return { ...order, phone: maskPhone(order.phone) };
}

app.get('/api/orders', async (_req, res) => {
  try { res.json({ orders: (await readOrders()).map(publicOrder) }); }
  catch (e) { console.error(e); res.status(500).json({ error: 'تعذر تحميل الطلبات.' }); }
});

app.post('/api/orders', async (req, res) => {
  try {
    const { name, phone, amount } = req.body || {};
    const cleanName = String(name || '').trim();
    const cleanPhone = String(phone || '').trim();
    const numericAmount = Number(amount);
    if (!cleanName || !cleanPhone || !Number.isFinite(numericAmount) || numericAmount <= 0) {
      return res.status(400).json({ error: 'أدخل اسم الزبون ورقم الهاتف ومبلغاً صحيحاً.' });
    }
    const orders = await readOrders();
    const numericIds = orders.map(o => Number(String(o.id).replace(/\D/g, ''))).filter(Number.isFinite);
    const nextId = Math.max(1044, ...numericIds) + 1;
    const order = {
      id: `#RF-${nextId}`,
      name: cleanName,
      phone: cleanPhone,
      amount: numericAmount,
      status: 'pending',
      date: new Date().toLocaleDateString('en-GB'),
      source: 'manual'
    };
    orders.unshift(order);
    await saveOrders(orders);
    res.status(201).json({ order: publicOrder(order) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'تعذر حفظ الطلب.' }); }
});

async function syncShopifyOrderTag(order, status) {
  // Manual/demo orders have no Shopify record to update.
  if (order.source !== 'shopify' || !order.shopifyOrderId) return { skipped: true };

  const shopDomain = String(process.env.SHOPIFY_STORE_DOMAIN || '').trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/$/, '');
  const accessToken = process.env.SHOPIFY_ADMIN_ACCESS_TOKEN;
  if (!shopDomain || !accessToken) {
    throw new Error('Shopify sync is not configured: set SHOPIFY_STORE_DOMAIN and SHOPIFY_ADMIN_ACCESS_TOKEN.');
  }

  const tag = status === 'confirmed'
    ? 'RIFNA_CONFIRMED'
    : status === 'cancelled'
      ? 'RIFNA_CANCELLED'
      : null;
  if (!tag) return { skipped: true };

  const endpoint = `https://${shopDomain}/admin/api/2026-10/graphql.json`;
  const mutation = `
    mutation AddOrderTag($id: ID!, $tags: [String!]!) {
      tagsAdd(id: $id, tags: $tags) {
        node { id }
        userErrors { field message }
      }
    }
  `;
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Shopify-Access-Token': accessToken
    },
    body: JSON.stringify({
      query: mutation,
      variables: {
        id: `gid://shopify/Order/${order.shopifyOrderId}`,
        tags: [tag]
      }
    })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.errors?.length || result.data?.tagsAdd?.userErrors?.length) {
    const details = result.data?.tagsAdd?.userErrors?.map(e => e.message).join('; ')
      || result.errors?.map(e => e.message).join('; ')
      || `HTTP ${response.status}`;
    throw new Error(`Shopify tag update failed: ${details}`);
  }
  return { synced: true, tag };
}

app.patch('/api/orders/:id/status', async (req, res) => {
  try {
    const id = decodeURIComponent(req.params.id);
    const status = req.body?.status;
    if (!VALID_STATUSES.has(status)) return res.status(400).json({ error: 'حالة الطلب غير صالحة.' });
    const orders = await readOrders();
    const order = orders.find(o => o.id === id);
    if (!order) return res.status(404).json({ error: 'لم يتم العثور على الطلب.' });

    // Update Shopify first. If that fails, keep the local status unchanged.
    const shopifySync = await syncShopifyOrderTag(order, status);
    order.status = status;
    order.updatedAt = new Date().toISOString();
    await saveOrders(orders);
    res.json({ order: publicOrder(order), shopifySync });
  } catch (e) {
    console.error('Order status update error:', e);
    res.status(502).json({ error: 'تعذر تحديث الحالة في Shopify. لم يتم حفظ التغيير. تحقق من إعدادات Shopify وصلاحيات التطبيق.' });
  }
});

// Shopify orders/create webhook. Register this URL in Shopify only after the app version
// has the required scopes and SHOPIFY_CLIENT_SECRET is configured in Hostless.
app.post('/webhooks/shopify/orders-create', async (req, res) => {
  try {
    const secret = process.env.SHOPIFY_WEBHOOK_SECRET;
    const hmacHeader = req.get('X-Shopify-Hmac-Sha256');
    if (!secret || !hmacHeader || !Buffer.isBuffer(req.body)) {
      return res.status(503).json({ error: 'Webhook verification is not configured yet.' });
    }
    const digest = crypto.createHmac('sha256', secret).update(req.body).digest('base64');
    const a = Buffer.from(digest);
    const b = Buffer.from(hmacHeader);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return res.status(401).json({ error: 'Invalid Shopify webhook signature.' });
    }

    const payload = JSON.parse(req.body.toString('utf8'));
    if (!payload || payload.id == null) {
      return res.status(400).json({ error: 'Shopify order payload is missing its ID.' });
    }

    const shopifyOrderId = String(payload.id);
    const client = USE_POSTGRES ? await pool.connect() : null;
    try {
      if (USE_POSTGRES) {
        const existing = await client.query(
          "SELECT id FROM rifna_orders WHERE order_data->>'shopifyOrderId' = $1 LIMIT 1",
          [shopifyOrderId]
        );
        if (existing.rowCount) return res.status(200).json({ received: true, duplicate: true });
      }

      const customer = payload.customer || {};
      const shipping = payload.shipping_address || {};
      const billing = payload.billing_address || {};
      const customerName = [
        customer.first_name || shipping.first_name || billing.first_name,
        customer.last_name || shipping.last_name || billing.last_name
      ].filter(Boolean).join(' ').trim() || payload.name || 'زبون Shopify';
      const phone = String(payload.phone || customer.phone || shipping.phone || billing.phone || '').trim();
      const amount = Number(payload.current_total_price ?? payload.total_price ?? 0);
      const orderNumber = payload.name || (payload.order_number != null ? `#${payload.order_number}` : `#${shopifyOrderId}`);
      const parsedCreated = payload.created_at ? new Date(payload.created_at) : new Date();
      const created = Number.isNaN(parsedCreated.getTime()) ? new Date() : parsedCreated;
      const order = {
        id: String(orderNumber).startsWith('#') ? String(orderNumber) : `#${orderNumber}`,
        shopifyOrderId,
        name: customerName,
        phone,
        amount: Number.isFinite(amount) ? amount : 0,
        status: payload.cancelled_at ? 'cancelled' : 'pending',
        date: created.toLocaleDateString('en-GB'),
        source: 'shopify',
        createdAt: created.toISOString()
      };

      if (USE_POSTGRES) {
        const positionResult = await client.query('SELECT COALESCE(MAX(position), -1) + 1 AS next_position FROM rifna_orders');
        await client.query(
          'INSERT INTO rifna_orders (id, order_data, position) VALUES ($1, $2::jsonb, $3) ON CONFLICT DO NOTHING',
          [order.id, JSON.stringify(order), positionResult.rows[0].next_position]
        );
      } else {
        const orders = await readOrders();
        if (orders.some(o => String(o.shopifyOrderId || '') === shopifyOrderId)) {
          return res.status(200).json({ received: true, duplicate: true });
        }
        orders.unshift(order);
        await saveOrders(orders);
      }
      console.log(`Shopify order imported: ${order.id}`);
      return res.status(200).json({ received: true, imported: true });
    } finally {
      if (client) client.release();
    }
  } catch (error) {
    console.error('Shopify webhook import error:', error);
    return res.status(500).json({ error: 'Could not import Shopify order.' });
  }
});

app.get('/webhooks/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token && token === process.env.WHATSAPP_VERIFY_TOKEN && challenge) {
    return res.status(200).send(String(challenge));
  }
  return res.sendStatus(403);
});

initializeStorage().then(() => {
  app.listen(PORT, () => {
    console.log(`RIFNA Confirm listening on port ${PORT}`);
    console.log(`Storage mode: ${USE_POSTGRES ? 'PostgreSQL' : 'local JSON fallback'}`);
    if (!process.env.ADMIN_USERNAME || !process.env.ADMIN_PASSWORD) {
      console.warn('WARNING: ADMIN_USERNAME and ADMIN_PASSWORD must be set before exposing the dashboard.');
    }
  });
}).catch(err => {
  console.error('Failed to initialize storage:', err);
  process.exit(1);
});

process.on('SIGTERM', async () => {
  try { if (pool) await pool.end(); } finally { process.exit(0); }
});
