import { getNewebpayConfig, decryptTradeInfo, verifyTradeSha } from '@/lib/newebpay';
import { settleNewebpayPayment } from '@/lib/newebpay-settle';
import { kickOrderNotifications } from '@/lib/order-notification-kick';

// POST /api/payment/newebpay/notify — 藍新 NotifyURL 背景付款通知
// 驗證 TradeSha → AES 解密 TradeInfo → 確認成功與金額 → 更新訂單(冪等)。
export async function POST(request: Request) {
  kickOrderNotifications();
  let form: FormData;
  try { form = await request.formData(); }
  catch { return new Response('INVALID FORM', { status: 400 }); }
  const tradeInfo = String(form.get('TradeInfo') ?? '');
  const receivedSha = String(form.get('TradeSha') ?? '');
  const cfg = await getNewebpayConfig();

  if (!tradeInfo || !verifyTradeSha(tradeInfo, receivedSha, cfg.hashKey, cfg.hashIv)) {
    console.error('[NewebPay notify] TradeSha 驗證失敗');
    return new Response('SHA ERROR', { status: 400 });
  }

  let payload: { Status?: string; Message?: string; Result?: Record<string, unknown> };
  try {
    payload = decryptTradeInfo(tradeInfo, cfg.hashKey, cfg.hashIv);
  } catch (error) {
    console.error('[NewebPay notify] 解密失敗', error instanceof Error ? `${error.name}: ${error.message.slice(0, 80)}` : '', tradeInfo.length);
    return new Response('DECRYPT ERROR', { status: 400 });
  }

  const settled = await settleNewebpayPayment(payload);
  if (!settled.ok) {
    console.warn('[NewebPay notify] 未完成入帳', settled.orderNo, settled.reason);
    if (settled.reason?.startsWith('金額不符')) return new Response('AMOUNT MISMATCH', { status: 400 });
    if (payload.Status === 'SUCCESS') return new Response('SETTLEMENT PENDING', { status: 503 });
  }

  return new Response('OK');
}
