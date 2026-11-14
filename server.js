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
const VALID_STATUSES = new Set(['pending', 'confirmed', 'shipped', 'out_for_delivery', 'delivered', 'returned', 'cancelled']);
const SHOPIFY_API_VERSION = process.env.SHOPIFY_API_VERSION || '2026-10';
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
// AMEEX signs the exact raw request body. Capture it regardless of Content-Type
// so JSON and application/x-www-form-urlencoded callbacks can both be verified.
app.use('/webhooks/ameex', express.raw({ type: () => true, limit: '1mb' }));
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
    req.path === '/auth/shopify/callback' ||
    req.path === '/webhooks/whatsapp' ||
    req.path === '/webhooks/ameex'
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
    CREATE TABLE IF NOT EXISTS shopify_installations (
      shop_domain TEXT PRIMARY KEY,
      encrypted_access_token TEXT NOT NULL,
      scopes TEXT NOT NULL DEFAULT '',
      installed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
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
      integrations: USE_POSTGRES ? `Shopify available; WhatsApp ${process.env.WHATSAPP_ACCESS_TOKEN && process.env.WHATSAPP_PHONE_NUMBER_ID ? 'configured' : 'not configured'}` : 'PostgreSQL required for Shopify connection'
    });
  } catch (error) {
    console.error('Health check database error:', error.message);
    res.status(503).json({ ok: false, service: 'RIFNA Confirm', database: 'disconnected' });
  }
});

// Safe integration status for the dashboard: expose readiness flags only, never secrets.
app.get('/api/integrations/status', (_req, res) => {
  const hasToken = Boolean(String(process.env.WHATSAPP_ACCESS_TOKEN || '').trim());
  const hasPhoneNumberId = Boolean(String(process.env.WHATSAPP_PHONE_NUMBER_ID || '').trim());
  const hasVerifyToken = Boolean(String(process.env.WHATSAPP_VERIFY_TOKEN || '').trim());
  const hasTemplateName = Boolean(String(process.env.WHATSAPP_ORDER_TEMPLATE || 'rifna_order_confirmation').trim());
  const hasAmeexSecret = Boolean(String(process.env.AMEEX_WEBHOOK_SECRET || '').trim());
  res.set('Cache-Control', 'no-store');
  res.json({
    shopify: Boolean(process.env.SHOPIFY_CLIENT_ID && process.env.SHOPIFY_CLIENT_SECRET),
    ameex: { webhookSecretConfigured: hasAmeexSecret },
    whatsapp: {
      configured: hasToken && hasPhoneNumberId,
      token: hasToken,
      phoneNumberId: hasPhoneNumberId,
      webhookVerifyToken: hasVerifyToken,
      templateName: hasTemplateName,
      readyToSend: hasToken && hasPhoneNumberId && hasTemplateName
    }
  });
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
  try {
    const allOrders = await readOrders();
    res.json({ orders: allOrders.filter(order => !order.archivedAt).map(publicOrder) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'تعذر تحميل الطلبات.' }); }
});

// Archived delivered orders remain stored permanently and are searchable in Reports.
app.get('/api/reports/orders', async (_req, res) => {
  try {
    const archived = (await readOrders()).filter(order => Boolean(order.archivedAt));
    archived.sort((a, b) => new Date(b.archivedAt) - new Date(a.archivedAt));
    res.set('Cache-Control', 'no-store');
    res.json({ orders: archived.map(publicOrder) });
  } catch (e) {
    console.error('Archived reports load error:', e);
    res.status(500).json({ error: 'تعذر تحميل الطلبات المؤرشفة.' });
  }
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
      createdAt: new Date().toISOString(),
      source: 'manual'
    };
    orders.unshift(order);
    await saveOrders(orders);
    res.status(201).json({ order: publicOrder(order) });
  } catch (e) { console.error(e); res.status(500).json({ error: 'تعذر حفظ الطلب.' }); }
});

// Send the approved WhatsApp order-confirmation template on demand from the dashboard.
// This is useful for testing manual orders and retrying a failed delivery.
// Attach an AMEEX parcel code to an existing order. The dashboard can call this
// after the parcel is created in AMEEX; never expose or accept API credentials here.
app.patch('/api/orders/:id/tracking', async (req, res) => {
  try {
    const id = decodeURIComponent(req.params.id);
    const trackingCode = String(req.body?.trackingCode || '').trim();
    if (!trackingCode || trackingCode.length > 100) {
      return res.status(400).json({ error: 'أدخل رقم تتبع AMEEX صالحاً.' });
    }
    const orders = await readOrders();
    const order = orders.find(item => item.id === id);
    if (!order) return res.status(404).json({ error: 'لم يتم العثور على الطلب.' });
    const duplicate = orders.find(item => item.id !== id && String(item.trackingCode || '') === trackingCode);
    if (duplicate) return res.status(409).json({ error: 'رقم التتبع مرتبط بطلب آخر.' });
    order.trackingCode = trackingCode;
    order.ameexTracking = order.ameexTracking || {
      status: null, statusName: null, comment: null, updatedAt: null,
      notifications: { shipped: false, cityArrival: false, delivered: false }
    };
    order.updatedAt = new Date().toISOString();
    await saveOrders(orders);
    return res.json({ order: publicOrder(order), trackingLinked: true });
  } catch (error) {
    console.error('AMEEX tracking link error:', error);
    return res.status(500).json({ error: 'تعذر ربط رقم تتبع AMEEX بالطلب.' });
  }
});

app.post('/api/orders/:id/send-whatsapp', async (req, res) => {
  try {
    const id = decodeURIComponent(req.params.id);
    const orders = await readOrders();
    const order = orders.find(item => item.id === id);
    if (!order) return res.status(404).json({ error: 'لم يتم العثور على الطلب.' });
    if (!normalizeWhatsAppPhone(order.phone)) {
      return res.status(400).json({ error: 'رقم هاتف الزبون غير صالح. أدخل رقماً مغربياً بصيغة 06 أو 07.' });
    }
    const result = await sendOrderConfirmation(order);
    const messageId = result.messages?.[0]?.id || null;
    console.log(`WhatsApp confirmation manually sent for ${order.id}: ${messageId || 'accepted'}`);
    return res.json({ sent: true, messageId, orderId: order.id });
  } catch (error) {
    console.error('Manual WhatsApp send failed:', error.message);
    return res.status(502).json({ error: `فشل إرسال WhatsApp: ${error.message}` });
  }
});

// Delete one order from RIFNA dashboard storage only. This route never calls Shopify.
app.delete('/api/orders/:id', async (req, res) => {
  try {
    const id = decodeURIComponent(req.params.id);
    if (!id) return res.status(400).json({ error: 'رقم الطلب غير صالح.' });
    if (USE_POSTGRES) {
      const result = await pool.query('DELETE FROM rifna_orders WHERE id = $1 RETURNING id', [id]);
      if (!result.rowCount) return res.status(404).json({ error: 'لم يتم العثور على الطلب.' });
    } else {
      const orders = await readOrders();
      const remaining = orders.filter(order => order.id !== id);
      if (remaining.length === orders.length) return res.status(404).json({ error: 'لم يتم العثور على الطلب.' });
      await saveOrders(remaining);
    }
    return res.json({ deleted: true, id, scope: 'dashboard_only' });
  } catch (error) {
    console.error('Dashboard-only order delete error:', error);
    return res.status(500).json({ error: 'تعذر حذف الطلب من لوحة RIFNA.' });
  }
});

function getShopifyConfig() {
  const apiKey = String(process.env.SHOPIFY_API_KEY || '').trim();
  const apiSecret = String(process.env.SHOPIFY_API_SECRET || '').trim();
  const appUrl = String(process.env.APP_URL || '').trim().replace(/\/$/, '');
  const defaultShop = String(process.env.SHOPIFY_STORE_DOMAIN || '').trim()
    .replace(/^https?:\/\//i, '').replace(/\/$/, '').toLowerCase();
  return { apiKey, apiSecret, appUrl, defaultShop };
}

function validShopDomain(shop) {
  return typeof shop === 'string' && /^[a-z0-9][a-z0-9-]*\.myshopify\.com$/i.test(shop);
}

function encryptShopifyToken(token) {
  const { apiSecret } = getShopifyConfig();
  if (!apiSecret) throw new Error('SHOPIFY_API_SECRET is not configured.');
  const key = crypto.createHash('sha256').update(apiSecret).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()]);
  return [iv.toString('base64'), cipher.getAuthTag().toString('base64'), encrypted.toString('base64')].join('.');
}

function decryptShopifyToken(value) {
  const { apiSecret } = getShopifyConfig();
  if (!apiSecret) throw new Error('SHOPIFY_API_SECRET is not configured.');
  const [ivPart, tagPart, dataPart] = String(value || '').split('.');
  if (!ivPart || !tagPart || !dataPart) throw new Error('Stored Shopify token has an invalid format.');
  const key = crypto.createHash('sha256').update(apiSecret).digest();
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivPart, 'base64'));
  decipher.setAuthTag(Buffer.from(tagPart, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(dataPart, 'base64')), decipher.final()]).toString('utf8');
}

function createOAuthState(shop) {
  const { apiSecret } = getShopifyConfig();
  const payload = Buffer.from(JSON.stringify({ shop, issuedAt: Date.now(), nonce: crypto.randomBytes(16).toString('hex') })).toString('base64url');
  const signature = crypto.createHmac('sha256', apiSecret).update(payload).digest('base64url');
  return `${payload}.${signature}`;
}

function verifyOAuthState(state, shop) {
  const { apiSecret } = getShopifyConfig();
  const [payload, signature] = String(state || '').split('.');
  if (!payload || !signature || !apiSecret) return false;
  const expected = crypto.createHmac('sha256', apiSecret).update(payload).digest('base64url');
  if (!safeCompare(signature, expected)) return false;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data.shop === shop && Number.isFinite(data.issuedAt) && Date.now() - data.issuedAt < 10 * 60 * 1000 && Date.now() >= data.issuedAt;
  } catch { return false; }
}

function verifyShopifyQueryHmac(query) {
  const { apiSecret } = getShopifyConfig();
  if (!apiSecret || !query.hmac) return false;
  const message = Object.keys(query).filter(key => key !== 'hmac' && key !== 'signature')
    .sort().map(key => `${key}=${Array.isArray(query[key]) ? query[key].join(',') : query[key]}`).join('&');
  const digest = crypto.createHmac('sha256', apiSecret).update(message).digest('hex');
  return safeCompare(digest, String(query.hmac));
}

app.get('/auth/shopify', (req, res) => {
  const { apiKey, apiSecret, appUrl, defaultShop } = getShopifyConfig();
  const shop = String(req.query.shop || defaultShop || '').trim().toLowerCase();
  if (!apiKey || !apiSecret || !appUrl) return res.status(503).send('Shopify OAuth is not configured. Set SHOPIFY_API_KEY, SHOPIFY_API_SECRET and APP_URL in Hostless.');
  if (!validShopDomain(shop)) return res.status(400).send('Invalid shop domain. Use your-store.myshopify.com');
  const scopes = String(process.env.SHOPIFY_SCOPES || 'read_orders,write_orders').replace(/\s/g, '');
  const redirectUri = `${appUrl}/auth/shopify/callback`;
  const state = createOAuthState(shop);
  const authorizeUrl = new URL(`https://${shop}/admin/oauth/authorize`);
  authorizeUrl.searchParams.set('client_id', apiKey);
  authorizeUrl.searchParams.set('scope', scopes);
  authorizeUrl.searchParams.set('redirect_uri', redirectUri);
  authorizeUrl.searchParams.set('state', state);
  res.redirect(authorizeUrl.toString());
});

app.get('/auth/shopify/callback', async (req, res) => {
  try {
    const { apiKey, apiSecret, appUrl } = getShopifyConfig();
    const shop = String(req.query.shop || '').toLowerCase();
    const code = String(req.query.code || '');
    if (!apiKey || !apiSecret || !appUrl || !validShopDomain(shop) || !code) return res.status(400).send('Missing or invalid Shopify OAuth parameters.');
    if (!verifyShopifyQueryHmac(req.query)) return res.status(401).send('Shopify callback signature is invalid.');
    if (!verifyOAuthState(req.query.state, shop)) return res.status(401).send('Shopify OAuth state is invalid or expired. Please connect again.');
    if (!USE_POSTGRES) return res.status(503).send('PostgreSQL is required to store the Shopify access token securely.');

    const tokenResponse = await fetch(`https://${shop}/admin/oauth/access_token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: apiKey, client_secret: apiSecret, code })
    });
    const tokenData = await tokenResponse.json().catch(() => ({}));
    if (!tokenResponse.ok || !tokenData.access_token) {
      console.error('Shopify OAuth token exchange failed:', tokenData.error || tokenResponse.status);
      return res.status(502).send('Shopify could not issue an access token. Check app configuration and try again.');
    }
    await pool.query(
      `INSERT INTO shopify_installations (shop_domain, encrypted_access_token, scopes, installed_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (shop_domain) DO UPDATE SET encrypted_access_token = EXCLUDED.encrypted_access_token, scopes = EXCLUDED.scopes, installed_at = NOW()`,
      [shop, encryptShopifyToken(tokenData.access_token), String(tokenData.scope || '')]
    );
    res.status(200).send('<!doctype html><html lang="en"><meta charset="utf-8"><title>RIFNA Confirm connected</title><body style="font-family:Arial;padding:40px"><h2>RIFNA Confirm connected to Shopify</h2><p>You can close this tab and return to your dashboard.</p></body></html>');
  } catch (error) {
    console.error('Shopify OAuth callback error:', error);
    res.status(500).send('Could not complete Shopify connection. Please check Hostless logs.');
  }
});

async function getShopifyInstallation() {
  if (!USE_POSTGRES) return null;
  const configuredShop = getShopifyConfig().defaultShop;
  const result = configuredShop
    ? await pool.query('SELECT shop_domain, encrypted_access_token FROM shopify_installations WHERE shop_domain = $1 LIMIT 1', [configuredShop])
    : await pool.query('SELECT shop_domain, encrypted_access_token FROM shopify_installations ORDER BY installed_at DESC LIMIT 1');
  if (!result.rowCount) return null;
  return { shopDomain: result.rows[0].shop_domain, accessToken: decryptShopifyToken(result.rows[0].encrypted_access_token) };
}

async function syncShopifyOrderTag(order, status) {
  // Manual/demo orders have no Shopify record to update.
  if (order.source !== 'shopify' || !order.shopifyOrderId) return { skipped: true };

  const installation = await getShopifyInstallation();
  if (!installation) throw new Error('Shopify is not connected. Open /auth/shopify to connect the store.');
  const { shopDomain, accessToken } = installation;

  const statusTags = {
    confirmed: 'RIFNA_CONFIRMED',
    shipped: 'RIFNA_SHIPPED',
    out_for_delivery: 'RIFNA_OUT_FOR_DELIVERY',
    delivered: 'RIFNA_DELIVERED',
    returned: 'RIFNA_RETURNED',
    cancelled: 'RIFNA_CANCELLED'
  };
  const tag = statusTags[status] || null;
  if (!tag) return { skipped: true };

  const endpoint = `https://${shopDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`;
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
    const now = new Date().toISOString();
    const previousStatus = order.status;
    order.status = status;
    order.updatedAt = now;
    if (status === 'delivered' && previousStatus !== 'delivered') {
      order.deliveredAt = now;
      delete order.archivedAt;
    } else if (status !== 'delivered') {
      delete order.deliveredAt;
      delete order.archivedAt;
    }
    await saveOrders(orders);
    res.json({ order: publicOrder(order), shopifySync });
  } catch (e) {
    console.error('Order status update error:', e);
    res.status(502).json({ error: 'تعذر تحديث الحالة في Shopify. لم يتم حفظ التغيير. تحقق من إعدادات Shopify وصلاحيات التطبيق.' });
  }
});

// WhatsApp Cloud API helpers. Secrets and IDs are configured only in Hostless environment variables.
function normalizeWhatsAppPhone(value) {
  let digits = String(value || '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  if (digits.startsWith('0') && digits.length === 10) digits = `212${digits.slice(1)}`;
  if (digits.length === 9 && digits.startsWith('6')) digits = `212${digits}`;
  return digits;
}

function whatsappConfig() {
  return {
    token: process.env.WHATSAPP_ACCESS_TOKEN,
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID,
    apiVersion: process.env.WHATSAPP_API_VERSION || 'v27.0',
    templateName: process.env.WHATSAPP_ORDER_TEMPLATE || 'rifna_order_confirmation'
  };
}

async function sendWhatsApp(payload) {
  const config = whatsappConfig();
  if (!config.token || !config.phoneNumberId) throw new Error('WhatsApp is not configured: set WHATSAPP_ACCESS_TOKEN and WHATSAPP_PHONE_NUMBER_ID.');
  const response = await fetch(`https://graph.facebook.com/${config.apiVersion}/${config.phoneNumberId}/messages`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ messaging_product: 'whatsapp', ...payload })
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(`WhatsApp API ${response.status}: ${result.error?.message || JSON.stringify(result)}`);
  return result;
}

async function sendOrderConfirmation(order) {
  const to = normalizeWhatsAppPhone(order.phone);
  if (!to) throw new Error('Customer phone number is missing or invalid.');
  const amount = Number(order.amount || 0).toLocaleString('en-US');
  return sendWhatsApp({
    to,
    type: 'template',
    template: {
      name: whatsappConfig().templateName,
      language: { code: 'ar' },
      components: [
        { type: 'body', parameters: [
          { type: 'text', text: String(order.name || 'زبون ريفنا') },
          { type: 'text', text: String(order.id || '') },
          { type: 'text', text: amount }
        ] },
        { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [{ type: 'payload', payload: `RIFNA_CONFIRM:${order.shopifyOrderId || order.id}` }] },
        { type: 'button', sub_type: 'quick_reply', index: '1', parameters: [{ type: 'payload', payload: `RIFNA_CANCEL:${order.shopifyOrderId || order.id}` }] }
      ]
    }
  });
}

async function sendConfirmationThanks(order) {
  const to = normalizeWhatsAppPhone(order.phone);
  if (!to) throw new Error('Customer phone number is missing or invalid.');
  return sendWhatsApp({
    to,
    type: 'text',
    text: { body: `شكراً لك ${order.name || ''} 💚 تم تأكيد طلبك ${order.id} بنجاح. شكراً لثقتك في RIFNA 🍓` }
  });
}

async function processWhatsAppReply(payload) {
  const entries = payload?.entry || [];
  for (const entry of entries) for (const change of (entry.changes || [])) {
    const messages = change.value?.messages || [];
    for (const message of messages) {
      const buttonPayload = message.button?.payload || message.interactive?.button_reply?.id || '';
      const match = /^(RIFNA_CONFIRM|RIFNA_CANCEL):(.+)$/.exec(buttonPayload);
      if (!match) continue;
      const [, action, reference] = match;
      const orders = await readOrders();
      const order = orders.find(item => String(item.shopifyOrderId || '') === reference || String(item.id) === reference);
      if (!order) {
        console.warn('WhatsApp reply references an unknown RIFNA order:', reference);
        continue;
      }
      if (order.status === 'confirmed' && action === 'RIFNA_CONFIRM') continue;
      if (order.status === 'cancelled' && action === 'RIFNA_CANCEL') continue;
      const nextStatus = action === 'RIFNA_CONFIRM' ? 'confirmed' : 'cancelled';
      // Keep Shopify and local status consistent: do not acknowledge a reply if Shopify update fails.
      await syncShopifyOrderTag(order, nextStatus);
      order.status = nextStatus;
      order.updatedAt = new Date().toISOString();
      await saveOrders(orders);
      if (nextStatus === 'confirmed') {
        try { await sendConfirmationThanks(order); }
        catch (error) { console.error('WhatsApp thank-you message failed:', error.message); }
      }
    }
  }
}

// Shopify orders/create webhook. Register this URL in Shopify only after the app version
// has the required scopes and SHOPIFY_CLIENT_SECRET is configured in Hostless.
app.post('/webhooks/shopify/orders-create', async (req, res) => {
  try {
    const secret = process.env.SHOPIFY_WEBHOOK_SECRET || process.env.SHOPIFY_API_SECRET;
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
    let order;
    let inserted = false;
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
      order = {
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
        const insertResult = await client.query(
          'INSERT INTO rifna_orders (id, order_data, position) VALUES ($1, $2::jsonb, $3) ON CONFLICT DO NOTHING',
          [order.id, JSON.stringify(order), positionResult.rows[0].next_position]
        );
        // Only the webhook delivery that actually inserted the row may send the WhatsApp message.
        inserted = insertResult.rowCount === 1;
      } else {
        const orders = await readOrders();
        if (orders.some(o => String(o.shopifyOrderId || '') === shopifyOrderId)) {
          return res.status(200).json({ received: true, duplicate: true });
        }
        orders.unshift(order);
        await saveOrders(orders);
        inserted = true;
      }
    } finally {
      // Release the database connection before making the external WhatsApp API request.
      if (client) client.release();
    }

    if (!inserted) return res.status(200).json({ received: true, duplicate: true });

    console.log(`Shopify order imported: ${order.id}`);
    if (order.status !== 'cancelled' && order.phone) {
      try {
        const sent = await sendOrderConfirmation(order);
        console.log(`WhatsApp confirmation template sent for ${order.id}: ${sent.messages?.[0]?.id || 'accepted'}`);
      } catch (whatsappError) {
        // Do not make Shopify retry and duplicate the imported order because WhatsApp is temporarily unavailable.
        console.error(`WhatsApp confirmation send failed for ${order.id}:`, whatsappError.message);
      }
    } else if (!order.phone) {
      console.warn(`WhatsApp confirmation skipped for ${order.id}: no customer phone number.`);
    }
    return res.status(200).json({ received: true, imported: true });
  } catch (error) {
    console.error('Shopify webhook import error:', error);
    return res.status(500).json({ error: 'Could not import Shopify order.' });
  }
});

// AMEEX sends signed POST notifications whenever a parcel status changes.
// Signature format documented by AMEEX: X-Ameex-Signature: t=<unix>,v1=<hex>
// HMAC input: "<timestamp>.<exact raw request body>".
function verifyAmeexSignature(header, rawBody, secret) {
  if (!header || !Buffer.isBuffer(rawBody) || !secret) return false;
  const match = /^t=(\d+),v1=([a-f0-9]{64})$/i.exec(String(header).trim());
  if (!match) return false;
  const timestamp = Number(match[1]);
  if (!Number.isSafeInteger(timestamp)) return false;
  const toleranceSeconds = Number(process.env.AMEEX_WEBHOOK_TOLERANCE_SECONDS || 300);
  if (Math.abs(Math.floor(Date.now() / 1000) - timestamp) > toleranceSeconds) return false;
  const expected = crypto.createHmac('sha256', secret)
    .update(`${match[1]}.`)
    .update(rawBody)
    .digest();
  const supplied = Buffer.from(match[2], 'hex');
  return supplied.length === expected.length && crypto.timingSafeEqual(supplied, expected);
}

function isAmeexSandboxEvent(value) {
  return value === true || value === 1 || String(value || '').toLowerCase() === 'true';
}

app.post('/webhooks/ameex', async (req, res) => {
  const secret = String(process.env.AMEEX_WEBHOOK_SECRET || '').trim();
  if (!secret) return res.status(503).json({ error: 'AMEEX webhook secret is not configured.' });
  if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
    console.warn('AMEEX webhook rejected: empty or unreadable raw body', {
      contentType: req.get('content-type') || 'missing',
      contentLength: req.get('content-length') || 'unknown'
    });
    return res.status(400).json({ error: 'AMEEX webhook body is empty or unreadable.' });
  }
  if (!verifyAmeexSignature(req.get('X-Ameex-Signature'), req.body, secret)) {
    console.warn('AMEEX webhook rejected: signature validation failed', {
      signatureHeaderPresent: Boolean(req.get('X-Ameex-Signature')),
      contentType: req.get('content-type') || 'missing',
      bodyBytes: req.body.length
    });
    return res.status(401).json({ error: 'Invalid AMEEX webhook signature.' });
  }

  let payload;
  const rawText = req.body.toString('utf8');
  const contentType = String(req.get('content-type') || '').toLowerCase();
  try {
    if (contentType.includes('application/x-www-form-urlencoded')) {
      payload = Object.fromEntries(new URLSearchParams(rawText));
    } else {
      // AMEEX documentation describes named POST fields; accept JSON and form posts.
      // If the Content-Type is missing or incorrect, detect JSON by its first character.
      const trimmed = rawText.trim();
      if (trimmed.startsWith('{')) {
        payload = JSON.parse(trimmed);
      } else {
        payload = Object.fromEntries(new URLSearchParams(rawText));
      }
    }
  } catch (error) {
    console.warn('AMEEX webhook rejected: payload parsing failed', {
      contentType: contentType || 'missing',
      bodyBytes: req.body.length,
      parseError: error.message
    });
    return res.status(400).json({ error: 'Invalid AMEEX payload format.' });
  }

  const trackingCode = String(payload?.CODE || '').trim();
  const status = String(payload?.STATUT || '').trim();
  if (!trackingCode || !status) {
    console.warn('AMEEX webhook rejected: required fields missing', {
      hasCode: Boolean(trackingCode),
      hasStatus: Boolean(status),
      contentType: contentType || 'missing',
      receivedFields: payload && typeof payload === 'object' ? Object.keys(payload).slice(0, 20) : []
    });
    return res.status(400).json({ error: 'AMEEX payload must include CODE and STATUT.' });
  }

  // Sandbox events validate delivery/signature only and must never alter real orders.
  if (isAmeexSandboxEvent(payload.SANDBOX)) {
    console.log(`AMEEX sandbox webhook received for ${trackingCode}: ${status}`);
    return res.status(200).json({ received: true, sandbox: true });
  }

  try {
    const orders = await readOrders();
    const order = orders.find(item => String(item.trackingCode || '') === trackingCode);
    if (!order) {
      console.warn(`AMEEX webhook received for an unlinked tracking code: ${trackingCode}`);
      return res.status(200).json({ received: true, matched: false });
    }

    const previous = order.ameexTracking || {};
    order.ameexTracking = {
      ...previous,
      status,
      statusName: String(payload.STATUT_NAME || ''),
      statusColor: String(payload.STATUT_COLOR || ''),
      subStatus: String(payload.STATUT_S || ''),
      subStatusName: String(payload.STATUT_S_NAME || ''),
      comment: String(payload.COMMENT || ''),
      updatedAt: new Date().toISOString(),
      notifications: previous.notifications || { shipped: false, cityArrival: false, delivered: false }
    };
    const now = new Date().toISOString();
    order.updatedAt = now;
    const normalizedStatus = status.toUpperCase();
    const deliveredStatus = ['DELIVERED', 'DELIVERED_TO_CUSTOMER', 'RECEIVED_BY_CUSTOMER'].includes(normalizedStatus);
    if (deliveredStatus && order.status !== 'delivered') {
      order.status = 'delivered';
      order.deliveredAt = now;
      delete order.archivedAt;
    } else if (!deliveredStatus && order.status === 'delivered') {
      // If AMEEX corrects/reverses a delivery event, return the order to the active board.
      order.status = 'shipped';
      delete order.deliveredAt;
      delete order.archivedAt;
    }
    await saveOrders(orders);

    console.log(`AMEEX tracking updated for ${order.id} (${trackingCode}): ${status}`);
    return res.status(200).json({ received: true, matched: true, orderId: order.id, status });
  } catch (error) {
    console.error('AMEEX webhook processing error:', error);
    return res.status(500).json({ error: 'Could not process AMEEX webhook.' });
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

// Receive customer quick-reply button clicks from WhatsApp Cloud API.
app.post('/webhooks/whatsapp', async (req, res) => {
  // Acknowledge quickly; Meta retries webhook deliveries if the endpoint times out.
  res.sendStatus(200);
  try {
    await processWhatsAppReply(req.body);
  } catch (error) {
    console.error('WhatsApp webhook processing error:', error.message);
  }
});

// Automatically archive delivered orders 48 hours after their delivery timestamp.
// The order remains in PostgreSQL/JSON storage and is available from Reports.
const ARCHIVE_AFTER_MS = 48 * 60 * 60 * 1000;
let archiveRunInProgress = false;

async function archiveDeliveredOrders() {
  if (archiveRunInProgress) return;
  archiveRunInProgress = true;
  try {
    const orders = await readOrders();
    const now = Date.now();
    let changed = false;
    for (const order of orders) {
      if (order.status !== 'delivered' || order.archivedAt) continue;
      // Legacy delivered orders without deliveredAt use updatedAt, then createdAt.
      const deliveredTimestamp = Date.parse(order.deliveredAt || order.updatedAt || order.createdAt || '');
      if (!Number.isFinite(deliveredTimestamp)) continue;
      if (now - deliveredTimestamp >= ARCHIVE_AFTER_MS) {
        order.archivedAt = new Date().toISOString();
        changed = true;
        console.log(`Order automatically archived after 48 hours: ${order.id}`);
      }
    }
    if (changed) await saveOrders(orders);
  } catch (error) {
    console.error('Automatic order archive failed:', error.message);
  } finally {
    archiveRunInProgress = false;
  }
}

initializeStorage().then(() => {
  app.listen(PORT, () => {
    archiveDeliveredOrders();
    setInterval(archiveDeliveredOrders, 60 * 1000);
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
