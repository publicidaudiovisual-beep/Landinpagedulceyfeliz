const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const checkoutPath = require.resolve('../api/nave-checkout');
const { notifyOwnerOfApprovedNavePayment, buildOwnerPaymentNotification } = require('../lib/notify-owner');
const nave = require('../lib/nave');
const orders = require('../api/orders');
const jobs = require('../lib/print-jobs');

function createMockRes() {
  return {
    setHeader() {},
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; }
  };
}

test('consulta de comprobante exige orderId y token válidos y oculta campos internos', async t => {
  const prevUrl = process.env.UPSTASH_REDIS_REST_URL;
  const prevToken = process.env.UPSTASH_REDIS_REST_TOKEN;
  const prevFetch = global.fetch;
  process.env.UPSTASH_REDIS_REST_URL = 'https://redis.invalid';
  process.env.UPSTASH_REDIS_REST_TOKEN = 'redis-token';

  const orderId = '12345678-1234-1234-1234-123456789abc';
  const validToken = 'a'.repeat(48);
  const wrongToken = 'b'.repeat(48);
  const storedOrder = {
    id: orderId,
    orderNumber: 42,
    createdAt: '2026-12-15T15:00:00.000Z',
    confirmedAt: '2026-12-15T15:02:00.000Z',
    customerName: 'Lucía Gómez',
    shippingMethod: 'Retiro Take Away en Villa Dominico',
    paymentMethod: 'Sistema Nave de Galicia / MODO',
    paymentStatus: 'APPROVED',
    paymentId: 'pay-nave-999',
    status: 'completed',
    total: 12000,
    productTotal: 12000,
    receiptToken: validToken,
    paymentRequest: { id: 'secret-req', checkoutUrl: 'https://checkout.ranty.io/secret' },
    boxes: [{ size: 4, customName: 'Lucía', items: [{ name: 'Chocotorta', quantity: 4, unitPrice: 3000 }] }],
    items: [{ productId: 'choco', name: 'Chocotorta', quantity: 4 }]
  };

  global.fetch = async () => ({
    ok: true,
    json: async () => ({ result: JSON.stringify([storedOrder]) })
  });

  t.after(() => {
    global.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.UPSTASH_REDIS_REST_URL;
    else process.env.UPSTASH_REDIS_REST_URL = prevUrl;
    if (prevToken === undefined) delete process.env.UPSTASH_REDIS_REST_TOKEN;
    else process.env.UPSTASH_REDIS_REST_TOKEN = prevToken;
    delete require.cache[checkoutPath];
  });

  delete require.cache[checkoutPath];
  const handler = require(checkoutPath);

  const badFormat = createMockRes();
  await handler({ method: 'GET', query: { orderId: 'invalido', token: '123' } }, badFormat);
  assert.equal(badFormat.statusCode, 400);

  const wrong = createMockRes();
  await handler({ method: 'GET', query: { orderId, token: wrongToken } }, wrong);
  assert.equal(wrong.statusCode, 404);

  const ok = createMockRes();
  await handler({ method: 'GET', query: { orderId, token: validToken } }, ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.receipt.paymentConfirmed, true);
  assert.equal(ok.body.receipt.orderNumber, 42);
  assert.equal(ok.body.receipt.paymentId, 'pay-nave-999');
  assert.equal(ok.body.receipt.receiptToken, undefined);
  assert.equal(ok.body.receipt.paymentRequest, undefined);
});

test('notificaciones móviles al dueño envían ntfy y Telegram cuando están configurados y no rompen si fallan', async t => {
  const prev = {
    fetch: global.fetch,
    ntfy: process.env.NTFY_TOPIC_URL,
    tgToken: process.env.TELEGRAM_BOT_TOKEN,
    tgChat: process.env.TELEGRAM_CHAT_ID
  };
  t.after(() => {
    global.fetch = prev.fetch;
    if (prev.ntfy === undefined) delete process.env.NTFY_TOPIC_URL;
    else process.env.NTFY_TOPIC_URL = prev.ntfy;
    if (prev.tgToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
    else process.env.TELEGRAM_BOT_TOKEN = prev.tgToken;
    if (prev.tgChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
    else process.env.TELEGRAM_CHAT_ID = prev.tgChat;
  });

  const order = {
    orderNumber: 77,
    customerName: 'Martín',
    total: 15500,
    shippingMethod: 'Envío por empresa privada',
    delivery: { companyName: 'Vima', zoneName: 'CABA', shippingPayment: 'together' },
    items: [{ name: 'Red Velvet', quantity: 4 }]
  };
  const msg = buildOwnerPaymentNotification(order, 'pay-123');
  assert.match(msg.title, /DF-000077/);
  assert.match(msg.body, /Martín/);
  assert.match(msg.body, /pay-123/);

  process.env.NTFY_TOPIC_URL = 'https://ntfy.example.invalid/dulce-feliz';
  process.env.TELEGRAM_BOT_TOKEN = '123:abc';
  process.env.TELEGRAM_CHAT_ID = '99999';

  const calls = [];
  global.fetch = async (url, options) => {
    calls.push({ url, options });
    if (url.includes('ntfy')) return { ok: false, status: 500 };
    return { ok: true, status: 200 };
  };

  await assert.doesNotReject(() => notifyOwnerOfApprovedNavePayment(order, 'pay-123'));
  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, 'https://ntfy.example.invalid/dulce-feliz');
  assert.match(calls[1].url, /api\.telegram\.org\/bot123%3Aabc\/sendMessage/);
});

test('webhook de Nave notifica al dueño solo la primera vez que se confirma un pago', async t => {
  const saved = {
    getPayment: nave.getPayment,
    readOrders: orders.readOrders,
    confirm: orders.confirmOrderForNave,
    enqueue: jobs.enqueuePaidOrder,
    fetch: global.fetch,
    ntfy: process.env.NTFY_TOPIC_URL
  };
  t.after(() => {
    nave.getPayment = saved.getPayment;
    orders.readOrders = saved.readOrders;
    orders.confirmOrderForNave = saved.confirm;
    jobs.enqueuePaidOrder = saved.enqueue;
    global.fetch = saved.fetch;
    if (saved.ntfy === undefined) delete process.env.NTFY_TOPIC_URL;
    else process.env.NTFY_TOPIC_URL = saved.ntfy;
    delete require.cache[require.resolve('../api/nave-notifications')];
  });

  process.env.NTFY_TOPIC_URL = 'https://ntfy.example.invalid/test';
  const id = '00000000-0000-4000-8000-000000000010';
  const paymentId = '00000000-0000-4000-8000-000000000011';
  const order = {
    id, orderNumber: 88, total: 5000, customerName: 'Ana',
    paymentMethod: 'Sistema Nave de Galicia / MODO', paymentRequest: { id: 'req' },
    items: [{ name: 'Cookie', quantity: 2 }]
  };
  let notifyCount = 0;
  global.fetch = async url => {
    if (url === process.env.NTFY_TOPIC_URL) notifyCount++;
    return { ok: true, status: 200 };
  };
  orders.readOrders = async () => [order];
  orders.confirmOrderForNave = async () => ({ status: 200, body: { order: { ...order, status: 'completed', paymentStatus: 'APPROVED' } } });
  jobs.enqueuePaidOrder = async () => {};
  nave.getPayment = async () => ({ id: paymentId, external_payment_id: id, status: { name: 'APPROVED' }, amount: { currency: 'ARS', value: '5000.00' } });

  delete require.cache[require.resolve('../api/nave-notifications')];
  const handler = require('../api/nave-notifications');

  const res1 = createMockRes();
  await handler({ method: 'POST', body: { payment_id: paymentId, external_payment_id: id } }, res1);
  assert.equal(res1.statusCode, 200);
  assert.equal(notifyCount, 1);

  order.paymentStatus = 'APPROVED';
  order.status = 'completed';
  const res2 = createMockRes();
  await handler({ method: 'POST', body: { payment_id: paymentId, external_payment_id: id } }, res2);
  assert.equal(res2.statusCode, 200);
  assert.equal(notifyCount, 1);
});

test('el mensaje de WhatsApp del comprobante incluye número, aprobación, operación y total', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(html, /id="nave-receipt-dialog"/);
  assert.match(html, /Enviar este comprobante al WhatsApp/);
  assert.match(html, /Descargar comprobante en PDF/);

  const fnMatch = html.match(/    function formatReceiptNumber[\s\S]*?    function buildWhatsAppReceiptText\(receipt\) \{[\s\S]*?\n    \}/);
  assert.ok(fnMatch);
  const context = vm.createContext({ Intl });
  vm.runInContext(fnMatch[0], context);
  const text = context.buildWhatsAppReceiptText({
    orderNumber: 125,
    confirmedAt: '2026-12-15T18:00:00.000Z',
    customerName: 'Sofía Pérez',
    shippingMethod: 'Retiro Take Away en Villa Dominico',
    paymentId: 'pay-xyz-789',
    productTotal: 14000,
    total: 14000,
    boxes: [{ size: 4, customName: 'Sofi', items: [{ name: 'Pistacho', quantity: 4, unitPrice: 3500 }] }]
  });
  assert.match(text, /DF-000125/);
  assert.match(text, /APROBADO Y RECIBIDO/);
  assert.match(text, /pay-xyz-789/);
  assert.match(text, /Pistacho/);
  assert.match(text, /14\.000,00/);
});
