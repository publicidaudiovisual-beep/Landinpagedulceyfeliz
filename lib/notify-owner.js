function formatMoney(value) {
  return `$${Number(value || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function formatArgentinaDate(value) {
  const date = new Date(value || Date.now());
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('es-AR', {
    timeZone: 'America/Argentina/Buenos_Aires',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit'
  }).format(date);
}

function buildOwnerPaymentNotification(order, paymentId) {
  const orderNumber = `DF-${String(order.orderNumber || 0).padStart(6, '0')}`;
  const itemCount = (order.items || []).reduce((sum, item) => sum + Number(item.quantity || 0), 0);
  const lines = [
    `Pago aprobado por Nave - ${orderNumber}`,
    `Cliente: ${order.customerName || 'Cliente'}`,
    `Total abonado: ${formatMoney(order.total)} (${itemCount} ${itemCount === 1 ? 'galleta' : 'galletas'})`,
    `Entrega: ${order.shippingMethod || 'A coordinar'}`
  ];
  if (order.delivery?.companyName) {
    lines.push(`Envío: ${order.delivery.companyName}${order.delivery.zoneName ? ` (${order.delivery.zoneName})` : ''} · ${order.delivery.shippingPayment === 'together' ? 'incluido en el pago' : 'transferencia aparte'}`);
  }
  lines.push(`Fecha: ${formatArgentinaDate(order.confirmedAt || new Date().toISOString())}`);
  if (paymentId) lines.push(`Operación Nave: ${paymentId}`);
  return {
    title: `Pago Nave aprobado · ${orderNumber}`,
    body: lines.join('\n')
  };
}

async function postWithTimeout(url, options) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 4000);
  try {
    const response = await fetch(url, { ...options, signal: controller.signal });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
  } finally {
    clearTimeout(timeout);
  }
}

async function notifyOwnerOfApprovedNavePayment(order, paymentId) {
  const { title, body } = buildOwnerPaymentNotification(order, paymentId);
  const tasks = [];

  const ntfyUrl = (process.env.NTFY_TOPIC_URL || '').trim();
  if (ntfyUrl) {
    tasks.push(
      postWithTimeout(ntfyUrl, {
        method: 'POST',
        headers: {
          Title: title,
          Priority: 'urgent',
          Tags: 'moneybag,cookie,bell',
          Click: 'https://www.dulceyfeliz.online/admin.html'
        },
        body
      }).catch(error => {
        console.error('No se pudo enviar la notificación ntfy:', error.message || error);
      })
    );
  }

  const telegramToken = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const telegramChatId = (process.env.TELEGRAM_CHAT_ID || '').trim();
  if (telegramToken && telegramChatId) {
    tasks.push(
      postWithTimeout(`https://api.telegram.org/bot${encodeURIComponent(telegramToken)}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: telegramChatId,
          text: `${title}\n\n${body}\n\nPanel: https://www.dulceyfeliz.online/admin.html`
        })
      }).catch(error => {
        console.error('No se pudo enviar la notificación por Telegram:', error.message || error);
      })
    );
  }

  if (tasks.length) {
    await Promise.allSettled(tasks);
  }
}

module.exports = {
  buildOwnerPaymentNotification,
  notifyOwnerOfApprovedNavePayment
};
