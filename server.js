require('dotenv').config();
const express = require('express');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs/promises');

const app = express();
const PORT = Number(process.env.PORT || 3000);
const DATA_DIR = path.join(__dirname, 'data');
const ORDERS_FILE = path.join(DATA_DIR, 'orders.json');
const VALID_STATUSES = new Set(['pending', 'confirmed', 'cancelled', 'delivered']);
let writeQueue = Promise.resolve();

app.use('/webhooks/shopify/orders-create', express.raw({ type: 'application/json' }));
app.use(express.json({ limit: '1mb' }));

function safeCompare(a, b) {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

app.use((req, res, next) => {
  // Keep health checks and webhook endpoints available for integrations.
  if (req.path === '/health' || req.path.startsWith('/webhooks/')) {
    return next();
  }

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

  if (
    !safeCompare(suppliedUser, username) ||
    !safeCompare(suppliedPassword, password)
  ) {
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
async function readOrders() {
  await ensureDataFile();
  return JSON.parse(await fs.readFile(ORDERS_FILE, 'utf8'));
}
function saveOrders(orders) {
  writeQueue = writeQueue.then(async () => {
    await ensureDataFile();
    const temp = ORDERS_FILE + '.tmp';
    await fs.writeFile(temp, JSON.stringify(orders, null, 2), 'utf8');
    await fs.rename(temp, ORDERS_FILE);
  });
  return writeQueue;
}
app.get('/health', (_req, res) => {
  res.json({ ok: true, service: 'RIFNA Confirm', mode: 'local-persistent', integrations: 'not connected' });
});
app.get('/api/orders', async (_req, res) => {
  try { res.json({ orders: await readOrders() }); }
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
    const order = { id: `#RF-${nextId}`, name: cleanName, phone: cleanPhone.length > 5 ? cleanPhone.slice(0,2) + '•••••' + cleanPhone.slice(-3) : cleanPhone, amount: numericAmount, status: 'pending', date: new Date().toLocaleDateString('en-GB'), source: 'manual' };
    orders.unshift(order);
    await saveOrders(orders);
    res.status(201).json({ order });
  } catch (e) { console.error(e); res.status(500).json({ error: 'تعذر حفظ الطلب.' }); }
});
app.patch('/api/orders/:id/status', async (req, res) => {
  try {
    const id = decodeURIComponent(req.params.id);
    const status = req.body?.status;
    if (!VALID_STATUSES.has(status)) return res.status(400).json({ error: 'حالة الطلب غير صالحة.' });
    const orders = await readOrders();
    const order = orders.find(o => o.id === id);
    if (!order) return res.status(404).json({ error: 'لم يتم العثور على الطلب.' });
    order.status = status;
    order.updatedAt = new Date().toISOString();
    await saveOrders(orders);
    res.json({ order });
  } catch (e) { console.error(e); res.status(500).json({ error: 'تعذر تحديث حالة الطلب.' }); }
});

// Shopify webhook scaffold. Do not register until the app is deployed on HTTPS and verification is configured.
app.post('/webhooks/shopify/orders-create', (req, res) => {
  const secret = process.env.SHOPIFY_CLIENT_SECRET;
  const hmacHeader = req.get('X-Shopify-Hmac-Sha256');
  if (!secret || !hmacHeader) return res.status(503).json({ error: 'Webhook verification is not configured yet.' });
  const digest = crypto.createHmac('sha256', secret).update(req.body).digest('base64');
  const a = Buffer.from(digest); const b = Buffer.from(hmacHeader);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'Invalid Shopify webhook signature.' });
  console.log('Verified orders/create webhook received. Database import will be enabled in the Shopify integration phase.');
  return res.status(200).json({ received: true, next: 'Shopify import and WhatsApp integration not connected yet' });
});
app.get('/webhooks/whatsapp', (req, res) => {
  const mode = req.query['hub.mode']; const token = req.query['hub.verify_token']; const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token && token === process.env.WHATSAPP_VERIFY_TOKEN && challenge) return res.status(200).send(String(challenge));
  return res.sendStatus(403);
});
ensureDataFile().then(() => {
  app.listen(PORT, () => {
    console.log(`RIFNA Confirm running at http://localhost:${PORT}`);
    console.log(`Health check: http://localhost:${PORT}/health`);
    console.log('Local JSON persistence enabled. Shopify and WhatsApp are not connected yet.');
  });
}).catch(err => { console.error('Failed to initialize local data file:', err); process.exit(1); });
