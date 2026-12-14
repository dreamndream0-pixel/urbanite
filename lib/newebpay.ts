// 藍新金流(NewebPay)MPG 幕前支付 — AES-256-CBC 加解密、TradeSha、參數組裝
// 依官方技術串接手冊 NDNF-1.2.5。
import crypto from 'crypto';
import { getConfiguredSiteUrl } from '@/lib/site-url';
import { getIntegrations } from '@/lib/integrations';

// 金鑰由後台「串接設定」管理(未設定時沿用環境變數)
export async function getNewebpayConfig() {
  const cfg = await getIntegrations(['NEWEBPAY_ENV', 'NEWEBPAY_MERCHANT_ID', 'NEWEBPAY_HASH_KEY', 'NEWEBPAY_HASH_IV'] as const);
  const env = (cfg.NEWEBPAY_ENV || 'stage').toLowerCase();
  const isProd = env === 'production' || env === 'prod';
  return {
    isProd,
    merchantId: cfg.NEWEBPAY_MERCHANT_ID,
    hashKey: cfg.NEWEBPAY_HASH_KEY,
    hashIv: cfg.NEWEBPAY_HASH_IV,
    mpgUrl: isProd
      ? 'https://core.newebpay.com/MPG/mpg_gateway'
      : 'https://ccore.newebpay.com/MPG/mpg_gateway',
    siteUrl: getConfiguredSiteUrl(), // 一律使用正式網域(www.urbanite.com.tw),確保藍新 Notify/Return 打得到
  };
}

// AES-256-CBC 加密(PKCS7)→ 十六進位字串。用於產生 TradeInfo。
export function aesEncrypt(plain: string, key: string, iv: string): string {
  const cipher = crypto.createCipheriv('aes-256-cbc', Buffer.from(key), Buffer.from(iv));
  return cipher.update(plain, 'utf8', 'hex') + cipher.final('hex');
}

// AES-256-CBC 解密(十六進位 → 明文)。用於解 NotifyURL 回傳的 TradeInfo。
// 藍新回傳的補位不一定是標準 PKCS7(官方範例也是關掉自動補位再自己去掉),所以這裡自己處理:
// 先照 PKCS7 去掉;不像 PKCS7 時,去掉尾端的 \0 與空白。
export function aesDecrypt(hex: string, key: string, iv: string): string {
  const decipher = crypto.createDecipheriv('aes-256-cbc', Buffer.from(key), Buffer.from(iv));
  decipher.setAutoPadding(false);
  let out = Buffer.concat([decipher.update(String(hex).trim(), 'hex'), decipher.final()]);
  const pad = out.length ? out[out.length - 1] : 0;
  if (pad >= 1 && pad <= 32 && pad <= out.length && out.subarray(out.length - pad).every((b) => b === pad)) out = out.subarray(0, out.length - pad);
  let end = out.length;
  while (end > 0 && (out[end - 1] === 0 || out[end - 1] === 0x20 || out[end - 1] === 0x0a || out[end - 1] === 0x0d)) end--;
  return out.subarray(0, end).toString('utf8');
}

// 解密並解析 TradeInfo。字串值裡若有換行、Tab 等控制字元(例如銀行回覆訊息),JSON.parse 會失敗,
// 所以先換成空白;不是 JSON 時(RespondType=String)改用 key=value&... 解析。
export function decryptTradeInfo(hex: string, key: string, iv: string): { Status?: string; Message?: string; Result?: Record<string, unknown> } {
  const text = aesDecrypt(hex, key, iv);
  const start = text.indexOf('{'), stop = text.lastIndexOf('}');
  if (start >= 0 && stop > start) {
    return JSON.parse(text.slice(start, stop + 1).replace(/[\u0000-\u001f]/g, ' '));
  }
  const params = Object.fromEntries(new URLSearchParams(text));
  if (!params.Status) throw new Error('TRADE_INFO_FORMAT');
  const { Status, Message, ...rest } = params;
  return { Status, Message, Result: rest };
}

// TradeSha = SHA256("HashKey=<key>&<TradeInfo>&HashIV=<iv>") 轉大寫
export function tradeSha(tradeInfo: string, key: string, iv: string): string {
  const raw = `HashKey=${key}&${tradeInfo}&HashIV=${iv}`;
  return crypto.createHash('sha256').update(raw, 'utf8').digest('hex').toUpperCase();
}

// 驗證回傳的 TradeSha(timing-safe)
export function verifyTradeSha(tradeInfo: string, receivedSha: string, key: string, iv: string): boolean {
  const calc = tradeSha(tradeInfo, key, iv);
  const a = Buffer.from(String(receivedSha || ''));
  const b = Buffer.from(calc);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// 商品描述:藍新 ItemDesc 建議 50 字元內,超過截斷
export function buildItemDesc(items: { name: string; variant?: string; quantity: number }[]): string {
  const parts = items.map((it) => {
    const spec = it.variant && it.variant !== '標準款' ? ` ${it.variant}` : '';
    return `${it.name}${spec} x${it.quantity}`;
  });
  let desc = parts.join('、') || '商品一批';
  desc = desc.replace(/[&=]/g, ' ');
  if (desc.length > 50) desc = desc.slice(0, 47) + '...';
  return desc;
}

// 組出送往藍新 MPG 的表單參數(MerchantID / TradeInfo / TradeSha / Version)
export async function buildMPGParams(order: {
  order_no: string;
  total: number;
  email?: string;
  items: { name: string; variant?: string; quantity: number }[];
  // 名片方案等非商店訂單:自訂回傳網址與商品描述
  returnUrl?: string;
  clientBackUrl?: string;
  itemDesc?: string;
}): Promise<{ params: Record<string, string>; action: string }> {
  const cfg = await getNewebpayConfig();
  const trade: Record<string, string> = {
    MerchantID: cfg.merchantId,
    RespondType: 'JSON',
    TimeStamp: String(Math.floor(Date.now() / 1000)),
    Version: '2.0',
    MerchantOrderNo: order.order_no,
    Amt: String(Math.max(1, Math.round(order.total))),
    ItemDesc: order.itemDesc ?? buildItemDesc(order.items),
    Email: order.email || '',
    NotifyURL: `${cfg.siteUrl}/api/payment/newebpay/notify`,
    ReturnURL: order.returnUrl ?? `${cfg.siteUrl}/api/payment/newebpay/return`,
    ClientBackURL: order.clientBackUrl ?? `${cfg.siteUrl}/checkout/complete?order_no=${encodeURIComponent(order.order_no)}`,
    // 不在 API 指定支付方式 → 依藍新後台【商店設定】已開通的方式顯示
    // (信用卡 / WebATM / ATM 轉帳 / 超商代碼 / 超商條碼 / LINE Pay 等)
    // 超商取貨物流由本站自行串接(自家選門市),關閉藍新金流頁的「超商取貨」區塊,
    // 避免客人在付款頁重複選一次門市。
    CVSCOM: '0',
  };
  const query = new URLSearchParams(trade).toString();
  const tradeInfo = aesEncrypt(query, cfg.hashKey, cfg.hashIv);
  const sha = tradeSha(tradeInfo, cfg.hashKey, cfg.hashIv);
  return {
    params: {
      MerchantID: cfg.merchantId,
      TradeInfo: tradeInfo,
      TradeSha: sha,
      Version: '2.0',
    },
    action: cfg.mpgUrl,
  };
}
