'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, LoaderCircle } from 'lucide-react';
import Link from 'next/link';
import type { Product, Recipient, SiteSettings, UserCoupon } from '@/lib/types';
import { isOnlinePayment } from '@/lib/payment';
import { repriceCart } from '@/lib/product-price';
import { cartItemLimit } from '@/lib/cart-stock';
import { uiAlert } from '@/lib/ui-dialog';
import { TW_CITIES, TW_REGIONS } from '@/lib/tw-regions';
import { computeShipping, resolveFreeShippingThreshold, resolveMethodFee } from '@/lib/shipping';
import ShopHeader from '@/app/components/ShopHeader';
import { useShopHome } from '@/lib/shop-home';
import { fieldsForOrder, resolveCheckoutFields } from '@/lib/checkout-fields';
import { resolveOrderCompleteTexts } from '@/lib/order-complete-texts';
import TransferReport from './TransferReport';
import OrderSummaryView from '@/app/components/OrderSummaryView';
import { publicOrder, type PublicOrder } from '@/lib/order-public';
import LineContactCard from '@/app/components/LineContactCard';
import { useScrollLock } from '@/app/components/useScrollLock';

const CART_KEY = 'cart';

const formatter = new Intl.NumberFormat('zh-TW', {
  style: 'currency',
  currency: 'TWD',
  maximumFractionDigits: 0,
});

type CartItem = {
  id: string;
  productId: string;
  name: string;
  variant: string;
  price: number;
  quantity: number;
};

type CouponSelection = { code: string; userCouponId: string };
type CouponCheck = { selection: CouponSelection; context: string; amount: number };

type PickupStore = {
  store_id: string;
  store_name: string;
  store_phone: string;
  store_address: string;
  store_ship_type: string;
  store_lgs_type: string;
};

const SHIPPING_METHODS = ['全家取貨付款', '全家取貨不付款', '7-11取貨付款', '7-11取貨不付款', '宅配到府'];
const PAYMENT_METHODS = ['信用卡付款', 'Apple Pay', '轉帳匯款'];
const PICKUP_STORE_KEY = 'newebpay-pickup-store';
const CHECKOUT_DRAFT_KEY = 'checkout-draft';

function isStorePickupMethod(method = '') {
  return /超商|取貨|7-?11|7-ELEVEN|全家|family|萊爾富|hi-?life|ok/i.test(method);
}

// 「取貨付款」= 到店由藍新代收,結帳不需再選付款方式;「取貨不付款」「宅配」才需線上付款。
const COD_PAYMENT_LABEL = '取貨付款(門市付款)';
function isCodPickupMethod(method = '') {
  return /取貨付款/.test(method) && !/不付款/.test(method);
}

function shipTypeFromCheckout(method = '') {
  if (/全家|family/i.test(method)) return '2';
  if (/萊爾富|hi-?life/i.test(method)) return '3';
  if (/\bok\b|ok mart/i.test(method)) return '4';
  return '1';
}

function allowedForCart(
  allMethods: string[],
  products: Product[],
  cart: CartItem[],
  key: 'available_payment_methods' | 'available_shipping_methods',
) {
  if (cart.length === 0 || products.length === 0) return allMethods;
  const byId = new Map(products.map((product) => [product.id, product]));
  let allowed = new Set(allMethods);
  for (const item of cart) {
    const product = byId.get(item.productId);
    const productMethods = product?.[key] ?? [];
    const allowedForProduct = productMethods.length ? productMethods : allMethods;
    allowed = new Set([...allowed].filter((method) => allowedForProduct.includes(method)));
  }
  return [...allowed];
}

function readCart(): CartItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(CART_KEY);
    return raw ? (JSON.parse(raw) as CartItem[]) : [];
  } catch {
    return [];
  }
}

export default function CheckoutPage() {
  const shopHome = useShopHome();
  // 先以空購物車渲染,掛載後再從 localStorage 載入,避免 hydration 不匹配
  const [storedCart, setCart] = useState<CartItem[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [priceState, setPriceState] = useState<'pending' | 'ready' | 'error'>('pending');
  const cart = useMemo(() => repriceCart(storedCart, products), [storedCart, products]);
  const [settings, setSettings] = useState<SiteSettings | null>(null);
  const [settingsState, setSettingsState] = useState<'pending' | 'ready' | 'error'>('pending');
  const settingsRequest = useRef(0);
  const [loaded, setLoaded] = useState(false);
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [city, setCity] = useState('');
  const [district, setDistrict] = useState('');
  const [note, setNote] = useState('');
  // 結帳自訂欄位的答案(系統設定 → 結帳欄位)
  const [extra, setExtra] = useState<Record<string, string>>({});
  const [recipients, setRecipients] = useState<Recipient[]>([]);
  const [isMember, setIsMember] = useState(false);
  // 訪客進結帳頁:提示加入會員領取折扣優惠券(每個瀏覽階段只跳一次)
  const [guestPrompt, setGuestPrompt] = useState(false);
  useScrollLock(guestPrompt);
  const [savingRecipient, setSavingRecipient] = useState(false);
  const [toast, setToast] = useState('');
  const [shippingMethod, setShippingMethod] = useState(SHIPPING_METHODS[0]);
  const [paymentMethod, setPaymentMethod] = useState(PAYMENT_METHODS[0]);
  const [discountInput, setDiscountInput] = useState('');
  const [memberCoupons, setMemberCoupons] = useState<UserCoupon[]>([]);
  const [selectedCoupon, setSelectedCoupon] = useState<CouponSelection | null>(null);
  const [validatedCoupon, setValidatedCoupon] = useState<CouponCheck | null>(null);
  const [checkedCoupons, setCheckedCoupons] = useState<{ context: string; checks: Record<string, { ok: boolean; discount: number; error?: string; label?: string }> } | null>(null);
  const [discountMsg, setDiscountMsg] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);
  const [orderNo, setOrderNo] = useState('');
  const [orderId, setOrderId] = useState('');
  // 訂單成立頁「展開訂單」:用下單 API 回傳的訂單內容
  const [placedOrder, setPlacedOrder] = useState<PublicOrder | null>(null);
  const [showOrder, setShowOrder] = useState(false);
  const [transferOpen, setTransferOpen] = useState(true);
  const [pickupStore, setPickupStore] = useState<PickupStore | null>(null);
  // 會員回饋金(等同現金,可和優惠券併用)
  const [credit, setCredit] = useState<{ balance: number; maxPct: number; tierName: string; rate: number } | null>(null);
  const [useCredit, setUseCredit] = useState(false);

  const refreshSettings = useCallback(async () => {
    const request = ++settingsRequest.current;
    try {
      const res = await fetch('/api/settings', { cache: 'no-store' });
      if (!res.ok) throw new Error('Shipping settings unavailable');
      const data: SiteSettings | null = await res.json();
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Invalid shipping settings');
      if (request === settingsRequest.current) { setSettings(data); setSettingsState('ready'); }
    } catch { if (request === settingsRequest.current) setSettingsState('error'); }
  }, []);

  useEffect(() => {
    let active = true;
    let productRequest = 0;
    Promise.resolve().then(() => {
      setCart(readCart());
      try {
        const rawStore = localStorage.getItem(PICKUP_STORE_KEY);
        if (rawStore) setPickupStore(JSON.parse(rawStore) as PickupStore);
      } catch {
        /* 略過 */
      }
      // 從門市地圖回來:帶回換頁前填好的資料
      try {
        const draft = JSON.parse(sessionStorage.getItem(CHECKOUT_DRAFT_KEY) || 'null') as Record<string, string> | null;
        sessionStorage.removeItem(CHECKOUT_DRAFT_KEY);
        if (draft) {
          setName(draft.name ?? ''); setEmail(draft.email ?? ''); setPhone(draft.phone ?? '');
          setAddress(draft.address ?? ''); setCity(draft.city ?? ''); setDistrict(draft.district ?? ''); setNote(draft.note ?? '');
          if (draft.shippingMethod) setShippingMethod(draft.shippingMethod);
          if (draft.paymentMethod) setPaymentMethod(draft.paymentMethod);
        }
      } catch {
        /* 略過 */
      }
      setLoaded(true);
    });

    fetch('/api/me')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data?.email) {
          try {
            if (!sessionStorage.getItem('urbanite-guest-prompt')) { sessionStorage.setItem('urbanite-guest-prompt', '1'); setGuestPrompt(true); }
          } catch { /* 略過 */ }
        }
        // 只補空白欄位,不蓋掉買家已填(或從地圖回來帶回)的資料
        if (data?.email) { setEmail((v) => v || data.email); setIsMember(true); }
        if (data?.name) setName((v) => v || data.name);
        if (data?.phone) setPhone((v) => v || data.phone);
        if (data?.address) setAddress((v) => v || data.address);
        if (Array.isArray(data?.recipients)) setRecipients(data.recipients);
      })
      .catch(() => {});

    const refreshProducts = async () => {
      const request = ++productRequest;
      try {
        const res = await fetch('/api/products?cart=1', { cache: 'no-store' });
        if (!res.ok) throw new Error('Product prices unavailable');
        const data: Product[] = await res.json();
        if (active && request === productRequest) { setProducts(data); setPriceState('ready'); }
      } catch { if (active && request === productRequest) setPriceState('error'); }
    };
    void refreshProducts();
    const refreshCart = () => { setCart(readCart()); void refreshProducts(); void refreshSettings(); };
    const onStorage = (event: StorageEvent) => { if (event.key === CART_KEY || event.key === null) refreshCart(); };
    window.addEventListener('focus', refreshCart);
    window.addEventListener('pageshow', refreshCart);
    window.addEventListener('storage', onStorage);

    void refreshSettings();

    fetch('/api/me/credit', { cache: 'no-store' })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => { if (data?.enabled) setCredit({ balance: data.balance ?? 0, maxPct: data.rules?.maxRedeemPct ?? 20, tierName: data.tier?.name ?? '', rate: Number(data.tier?.rate ?? 0) }); })
      .catch(() => {});

    fetch('/api/user-coupons')
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => setMemberCoupons((data?.owned ?? []).filter((item: UserCoupon) => item.status === 'available')))
      .catch(() => setMemberCoupons([]));
    return () => {
      active = false;
      settingsRequest.current++;
      window.removeEventListener('focus', refreshCart);
      window.removeEventListener('pageshow', refreshCart);
      window.removeEventListener('storage', onStorage);
    };
  }, [refreshSettings]);

  const subtotal = cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
  const cartCount = cart.reduce((sum, item) => sum + item.quantity, 0);
  const siteShippingMethods = settings?.enabled_shipping_methods?.length
    ? settings.enabled_shipping_methods
    : settings?.shipping_methods?.length
      ? settings.shipping_methods
      : SHIPPING_METHODS;
  const sitePaymentMethods = settings?.enabled_payment_methods?.length
    ? settings.enabled_payment_methods
    : settings?.payment_methods?.length
      ? settings.payment_methods
      : PAYMENT_METHODS;
  const availableShippingMethods = useMemo(
    () => allowedForCart(siteShippingMethods, products, cart, 'available_shipping_methods'),
    [siteShippingMethods, products, cart],
  );
  const availablePaymentMethods = useMemo(
    () => allowedForCart(sitePaymentMethods, products, cart, 'available_payment_methods'),
    [sitePaymentMethods, products, cart],
  );
  const selectedShippingMethodForFields = availableShippingMethods.includes(shippingMethod) ? shippingMethod : availableShippingMethods[0] ?? '';
  const extraFields = useMemo(() => {
    const cartProducts = cart.map((item) => products.find((p) => p.id === item.productId)).filter((p): p is Product => Boolean(p));
    return fieldsForOrder(resolveCheckoutFields(settings?.checkout_fields), {
      categories: cartProducts.map((p) => p.category),
      campaignIds: cartProducts.map((p) => p.campaign_id).filter((x): x is string => Boolean(x)),
      shippingMethod: selectedShippingMethodForFields,
    });
  }, [cart, products, settings?.checkout_fields, selectedShippingMethodForFields]);
  const selectedShippingMethod = availableShippingMethods.includes(shippingMethod)
    ? shippingMethod
    : availableShippingMethods[0] ?? '';
  const shipping = computeShipping(subtotal, cart, products, selectedShippingMethod, resolveMethodFee(settings, selectedShippingMethod), resolveFreeShippingThreshold(settings));
  const couponContext = JSON.stringify({ subtotal, shipping, items: cart.map(({ productId, name, variant, price, quantity }) => ({ productId, name, variant, price, quantity })) });
  const couponChecks = checkedCoupons?.context === couponContext ? checkedCoupons.checks : {};
  // A response is only usable for the exact cart and selection that were checked.
  const applied = selectedCoupon && validatedCoupon?.selection === selectedCoupon && validatedCoupon.context === couponContext
    ? { ...selectedCoupon, amount: validatedCoupon.amount } : null;
  const checkingCoupon = Boolean(selectedCoupon && !applied);
  const itemLimit = (item: CartItem) => cartItemLimit(item, cart, products.find((product) => product.id === item.productId));
  const stockInvalid = cart.some((item) => item.quantity > itemLimit(item));
  // 回饋金上限:商品折扣後金額 × 店家設定 %(運費不可折抵),最終金額以伺服器計算為準
  const creditMax = credit ? Math.max(0, Math.min(credit.balance, Math.floor((Math.max(0, subtotal - (applied?.amount ?? 0)) * credit.maxPct) / 100))) : 0;
  const creditUsed = useCredit ? creditMax : 0;
  const creditEarn = credit ? Math.floor((Math.max(0, subtotal - (applied?.amount ?? 0) - creditUsed) * credit.rate) / 100) : 0;
  const total = Math.max(0, subtotal + shipping - (applied?.amount ?? 0) - creditUsed);
  const needsPickupStore = isStorePickupMethod(selectedShippingMethod);
  // 其他店家沒有串藍新物流:超商取貨不開地圖,改成買家自己填門市資料,店家自己寄
  const manualStore = settings?.platform === false;
  // 店家也是先用藍新地圖選門市(只選門市,不走藍新物流/金流);地圖不能用時才改手動填
  const [manualEntry, setManualEntry] = useState(false);
  function setManualStore(patch: Partial<PickupStore>) {
    setPickupStore((prev) => {
      const base: PickupStore = prev && prev.store_lgs_type === 'MANUAL' ? prev : { store_id: '', store_name: '', store_phone: '', store_address: '', store_ship_type: shipTypeFromCheckout(selectedShippingMethod), store_lgs_type: 'MANUAL' };
      return { ...base, ...patch, store_ship_type: shipTypeFromCheckout(selectedShippingMethod), store_lgs_type: 'MANUAL' };
    });
  }
  // 常用收件人依模式篩選:超商模式只顯示「常用取貨門市」且同一超商;宅配模式只顯示「宅配收件人」
  const visibleRecipients = recipients
    .map((r, i) => ({ r, i }))
    .filter(({ r }) =>
      needsPickupStore
        ? r.type === 'store' && (!r.store_ship_type || r.store_ship_type === shipTypeFromCheckout(selectedShippingMethod))
        : r.type !== 'store',
    );
  // 超商取貨:收件地址=門市;宅配:縣市+行政區+詳細地址
  const finalAddress = needsPickupStore
    ? (pickupStore ? `${pickupStore.store_name} ${pickupStore.store_address}`.trim() : '')
    : [city, district, address].filter(Boolean).join('');
  // 取貨付款(門市代收):不需線上付款、鎖定付款方式;其餘(宅配 / 取貨不付款)才選付款方式
  const codPickup = isCodPickupMethod(selectedShippingMethod);
  const selectedPaymentMethod = codPickup
    ? COD_PAYMENT_LABEL
    : availablePaymentMethods.includes(paymentMethod)
      ? paymentMethod
      : availablePaymentMethods[0] ?? '';
  // 非藍新付款方式(如銀行轉帳)的收款帳號資訊
  const paymentAccount = (settings?.payment_accounts ?? []).find(
    (a) => a.name === selectedPaymentMethod && (a.info ?? '').trim(),
  );
  const showAccountInfo = Boolean(paymentAccount) && !isOnlinePayment(selectedPaymentMethod);

  useEffect(() => {
    if (!pickupStore) return;
    const clearStore = () => {
      setPickupStore(null);
      try { localStorage.removeItem(PICKUP_STORE_KEY); } catch { /* 略過 */ }
    };
    // 改成非超商取貨,或改選不同超商(ship_type 不同)→ 已選門市失效,需重新選擇
    if (!needsPickupStore) { clearStore(); return; }
    const wantShipType = shipTypeFromCheckout(selectedShippingMethod);
    if (pickupStore.store_ship_type && pickupStore.store_ship_type !== wantShipType) clearStore();
  }, [needsPickupStore, pickupStore, selectedShippingMethod]);

  useEffect(() => {
    let alive = true;
    if (!loaded || priceState !== 'ready' || memberCoupons.length === 0 || subtotal <= 0) {
      return;
    }
    Promise.all(
      memberCoupons.map(async (item) => {
        const coupon = item.coupon;
        if (!coupon) return [item.id, { ok: false, discount: 0, error: '優惠券資料不完整' }] as const;
        try {
          const res = await fetch('/api/discounts/validate', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              code: coupon.code,
              subtotal,
              shipping,
              user_coupon_id: item.id,
              items: cart.map((entry) => ({
                productId: entry.productId,
                name: entry.name,
                variant: entry.variant,
                price: entry.price,
                quantity: entry.quantity,
              })),
            }),
          });
          const data = await res.json();
          return [item.id, res.ok ? { ok: true, discount: data.discount, label: data.label } : { ok: false, discount: 0, error: data.error ?? '不可使用' }] as const;
        } catch {
          return [item.id, { ok: false, discount: 0, error: '檢查失敗' }] as const;
        }
      }),
    ).then((entries) => {
      if (alive) setCheckedCoupons({ context: couponContext, checks: Object.fromEntries(entries) });
    });
    return () => {
      alive = false;
    };
  }, [cart, loaded, priceState, memberCoupons, shipping, subtotal, couponContext]);

  useEffect(() => {
    if (!selectedCoupon || !loaded || priceState !== 'ready') return;
    let alive = true;
    const invalidate = (text: string) => {
      setSelectedCoupon(null);
      setValidatedCoupon(null);
      setDiscountInput('');
      setDiscountMsg(text);
      void uiAlert(text, { title: '優惠券無法使用', confirmText: '重新選擇' });
    };
    const check = async () => {
      try {
        const context = JSON.parse(couponContext);
        if (!context.items.length) {
          invalidate('購物車已變更，不符合優惠券門檻，請重新選擇。');
          return;
        }
        const res = await fetch('/api/discounts/validate', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...context, code: selectedCoupon.code, user_coupon_id: selectedCoupon.userCouponId }),
        });
        const data = await res.json();
        if (!alive) return;
        if (!res.ok) {
          invalidate(res.status >= 500
            ? '暫時無法確認優惠券資格，已取消套用，請重新選擇或稍後再試。'
            : `不符合優惠券門檻或使用條件${data.error ? `（${data.error}）` : ''}，已取消套用，請重新選擇。`);
          return;
        }
        if (!Number.isFinite(data.discount) || data.discount < 0) throw new Error('Invalid discount');
        setValidatedCoupon({ selection: selectedCoupon, context: couponContext, amount: data.discount });
        setDiscountMsg(`已套用 ${selectedCoupon.code}，此訂單省 ${formatter.format(data.discount)}`);
      } catch {
        if (alive) invalidate('暫時無法確認優惠券資格，已取消套用，請重新選擇或稍後再試。');
      }
    };
    void check();
    return () => { alive = false; };
  }, [selectedCoupon, couponContext, loaded, priceState]);

  // 開超商門市地圖:電腦用彈出視窗(選完由回傳頁 postMessage 帶回);手機或彈窗被擋時同頁開,回來再帶回已填資料
  function openStoreMap(shipType: string) {
    // 店家自寄:7-11 直接開 7-11 官方地圖(不經過藍新);URBANITE 走藍新物流地圖
    const mobile = window.matchMedia('(max-width: 768px)').matches;
    const url = manualStore
      ? `/api/logistics/cvs-map?ship_type=${encodeURIComponent(shipType)}${mobile ? '&m=1' : ''}`
      : `/api/logistics/newebpay/store-map?ship_type=${encodeURIComponent(shipType)}&lgs_type=C2C`;
    // 超商電子地圖頁面較寬,彈窗需夠大並可捲動,否則按不到確認鈕
    const width = Math.min(1040, window.screen.availWidth || 1040);
    const height = Math.min(820, window.screen.availHeight || 820);
    const left = Math.max(0, ((window.screen.availWidth || width) - width) / 2);
    const top = Math.max(0, ((window.screen.availHeight || height) - height) / 2);
    // 同頁開地圖:先暫存已填資料,選完門市回到結帳頁會帶回
    const samePage = () => {
      try { sessionStorage.setItem(CHECKOUT_DRAFT_KEY, JSON.stringify({ name, email, phone, address, city, district, note, shippingMethod: selectedShippingMethod, paymentMethod })); } catch { /* 略過 */ }
      window.location.href = url;
    };
    // 手機(含 LINE / IG 內建瀏覽器)彈出視窗常被擋又不回報,一律同頁開
    if (mobile || window.matchMedia('(pointer: coarse)').matches) { samePage(); return; }
    const w = window.open(
      url,
      'newebpay-storemap',
      `width=${width},height=${height},left=${left},top=${top},scrollbars=yes,resizable=yes`,
    );
    if (!w || w.closed) { samePage(); return; } // 彈窗被擋 → 退回同頁流程
    setTimeout(() => { if (w.closed) samePage(); }, 800); // 有些瀏覽器擋了仍回傳視窗,稍後確認
  }

  useEffect(() => {
    function onMessage(e: MessageEvent) {
      if (e.origin !== window.location.origin) return;
      if (!e.data || e.data.type !== 'newebpay-pickup-store') return;
      try {
        const store = JSON.parse(e.data.store) as PickupStore;
        if (store?.store_id) {
          setPickupStore(store);
          try { localStorage.setItem(PICKUP_STORE_KEY, JSON.stringify(store)); } catch { /* 略過 */ }
        }
      } catch { /* 略過 */ }
    }
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);

  function fillRecipient(idx: number) {
    const r = recipients[idx];
    if (!r) return;
    setName(r.name || '');
    setPhone(r.phone || '');
    if (r.type === 'store' && r.store_id) {
      const store: PickupStore = {
        store_id: r.store_id, store_name: r.store_name ?? '', store_phone: r.store_phone ?? '',
        store_address: r.store_address ?? '', store_ship_type: r.store_ship_type ?? '', store_lgs_type: 'C2C',
      };
      setPickupStore(store);
      try { localStorage.setItem(PICKUP_STORE_KEY, JSON.stringify(store)); } catch { /* 略過 */ }
    } else {
      setCity(r.city || '');
      setDistrict(r.district || '');
      setAddress(r.address || '');
    }
  }

  async function saveRecipient() {
    if (savingRecipient) return;
    if (!name.trim() || !phone.trim()) { setMessage({ type: 'err', text: '請先填寫收件人姓名與電話' }); return; }
    if (needsPickupStore && manualStore && !pickupStore?.store_name?.trim()) {
      setMessage({ type: 'err', text: '請填寫取貨門市名稱' });
      return;
    }
    if (needsPickupStore && !manualStore && !pickupStore?.store_id) { setMessage({ type: 'err', text: '請先選擇取貨門市再加入常用取貨人' }); return; }
    setSavingRecipient(true);
    try {
      const next: Recipient = needsPickupStore
        ? {
            name: name.trim(), phone: phone.trim(), city: '', district: '', address: '', type: 'store',
            store_id: pickupStore?.store_id ?? '', store_name: pickupStore?.store_name ?? '',
            store_address: pickupStore?.store_address ?? '', store_phone: pickupStore?.store_phone ?? '',
            store_ship_type: pickupStore?.store_ship_type ?? '',
          }
        : { name: name.trim(), phone: phone.trim(), city, district, address: address.trim(), type: 'home' };
      const list = [...recipients, next];
      const res = await fetch('/api/customers', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recipients: list }),
      });
      if (!res.ok) { setMessage({ type: 'err', text: '加入常用收件人失敗' }); return; }
      setRecipients(list);
      setToast(needsPickupStore ? '已加入常用取貨人' : '已加入常用收件人');
      window.setTimeout(() => setToast(''), 3000);
    } catch {
      setMessage({ type: 'err', text: '加入常用收件人失敗，請稍後再試' });
    } finally {
      setSavingRecipient(false);
    }
  }

  // 明細縮圖:有該顏色專屬圖就用顏色圖,否則用商品封面
  function itemImage(item: CartItem) {
    const product = products.find((p) => p.id === item.productId);
    if (!product) return '';
    const colorImage = item.variant.split(' / ').map((option) => product.color_images?.[option]).find(Boolean);
    return colorImage || product.image || product.images?.[0] || '';
  }

  function updateQty(id: string, change: number) {
    setCart((items) => {
      const next = items
        .map((item) => {
          if (item.id !== id) return item;
          const limit = cartItemLimit(item, items, products.find((product) => product.id === item.productId));
          const next = change > 0 ? Math.min(item.quantity + change, limit) : item.quantity + change;
          // A disabled increment must never remove an existing cart line.
          return change > 0 && next <= item.quantity ? item : { ...item, quantity: Math.max(0, next) };
        })
        .filter((item) => item.quantity > 0);
      try {
        localStorage.setItem(CART_KEY, JSON.stringify(next));
      } catch {
        /* 略過 */
      }
      return next;
    });
  }

  function applyDiscount(code = discountInput, userCouponId = '') {
    setDiscountMsg('');
    const normalized = code.trim().toUpperCase();
    if (!normalized || priceState !== 'ready') return;
    setDiscountInput(normalized);
    setSelectedCoupon({ code: normalized, userCouponId });
  }

  function removeDiscount() {
    setSelectedCoupon(null);
    setValidatedCoupon(null);
    setDiscountInput('');
    setDiscountMsg('已移除優惠券，可重新選擇。');
  }

  async function submitOrder() {
    setMessage(null);
    if (priceState !== 'ready' || settingsState !== 'ready') return;
    if (checkingCoupon || stockInvalid) {
      setMessage({ type: 'err', text: checkingCoupon ? '正在確認優惠券資格，請稍候。' : '購物車數量超過目前庫存，請先調整或移除商品。' });
      return;
    }
    if (cart.length === 0) {
      setMessage({ type: 'err', text: '購物車是空的' });
      return;
    }
    if (!name.trim() || !email.trim() || !phone.trim()) {
      setMessage({ type: 'err', text: '請填寫收件人姓名、電話與 Email' });
      return;
    }
    if (!/^0\d{8,9}$/.test(phone.replace(/\D/g, ''))) {
      setMessage({ type: 'err', text: '電話格式不正確,請輸入正確的手機或市話(例:0912345678)' });
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) {
      setMessage({ type: 'err', text: 'Email 格式不正確' });
      return;
    }
    if (!needsPickupStore && (!city || !district || !address.trim())) {
      setMessage({ type: 'err', text: '請選擇縣市、行政區並填寫詳細地址' });
      return;
    }
    if (!selectedShippingMethod || !selectedPaymentMethod) {
      setMessage({ type: 'err', text: '購物車內商品沒有共同可用的付款或送貨方式' });
      return;
    }
    if (needsPickupStore && !pickupStore?.store_id) {
      setMessage({ type: 'err', text: '請先選擇超商取貨門市' });
      return;
    }
    const missing = extraFields.find((fld) => fld.required && !(extra[fld.id] ?? '').trim());
    if (missing) {
      setMessage({ type: 'err', text: `請填寫「${missing.label}」` });
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/orders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          customer_name: name,
          email,
          phone,
          address: finalAddress,
          note,
          custom_fields: Object.fromEntries(extraFields.map((fld) => [fld.id, extra[fld.id] ?? ''])),
          shipping_method: selectedShippingMethod,
          expected_shipping: shipping,
          payment_method: selectedPaymentMethod,
          store_id: needsPickupStore ? pickupStore?.store_id || (manualStore ? 'MANUAL' : '') : '',
          store_name: needsPickupStore ? pickupStore?.store_name ?? '' : '',
          store_phone: needsPickupStore ? pickupStore?.store_phone ?? '' : '',
          store_address: needsPickupStore ? pickupStore?.store_address ?? '' : '',
          store_ship_type: needsPickupStore ? pickupStore?.store_ship_type ?? shipTypeFromCheckout(selectedShippingMethod) : '',
          store_lgs_type: needsPickupStore ? pickupStore?.store_lgs_type ?? 'C2C' : '',
          discount_code: applied?.code ?? '',
          use_credit: creditUsed,
          user_coupon_id: applied?.userCouponId ?? '',
          items: cart.map((item) => ({
            productId: item.productId,
            variant: item.variant,
            quantity: item.quantity,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        if (data.code === 'SHIPPING_CHANGED') {
          setSettingsState('pending');
          await refreshSettings();
        }
        setMessage({ type: 'err', text: data.error ?? '下單失敗，請稍後再試' });
      } else {
        setCart([]);
        try {
          localStorage.removeItem(CART_KEY);
          localStorage.removeItem(PICKUP_STORE_KEY);
        } catch {
          /* 略過 */
        }
        // 藍新線上金流:建單後導向藍新付款頁(不在此顯示訂單成立)
        if (isOnlinePayment(selectedPaymentMethod)) {
          window.location.href = `/api/payment/newebpay/checkout?order=${encodeURIComponent(data.order_no)}`;
          return;
        }
        setOrderNo(data.order_no);
        setOrderId(String(data.id ?? ''));
        setPlacedOrder(publicOrder(data));
      }
    } catch {
      setMessage({ type: 'err', text: '連線發生問題，請稍後再試' });
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="min-h-screen bg-[var(--c-bg)] text-[var(--c-text)]">
      <ShopHeader logoUrl={settings?.logo_url ?? ''} leftLabel="← 回商店" cartCount={cartCount} />

      <div className="mx-auto max-w-3xl px-4 py-8 sm:px-6">
        <h1 className="mb-6 text-2xl font-semibold tracking-wide">訂單結帳</h1>

        {orderNo ? (() => { const doneText = resolveOrderCompleteTexts(settings?.order_complete_texts); return (
          <div className="rounded-2xl bg-[var(--c-surface)] p-8 text-center shadow-sm">
            <p className="text-lg font-semibold text-[var(--c-success)]">{doneText.title}</p>
            <p className="mt-2 text-[var(--c-text2)]">單號：{orderNo}</p>
            {placedOrder ? (
              <div className="mx-auto mt-2 max-w-md">
                <button type="button" aria-expanded={showOrder} onClick={() => setShowOrder(!showOrder)} className="inline-flex items-center gap-1 text-sm text-[var(--c-text2)] underline underline-offset-4">{showOrder ? '收合訂單' : '展開訂單'}<span aria-hidden="true" className={showOrder ? 'rotate-180' : ''}>▾</span></button>
                {showOrder ? <div className="mt-3 rounded-xl border border-[var(--c-border)] bg-[var(--c-surface)] p-4"><OrderSummaryView order={placedOrder} /></div> : null}
              </div>
            ) : null}
            <p className="mt-1 whitespace-pre-line text-sm text-[var(--c-muted)]">{doneText.message}</p>
            {!isMember && (
              <p className="mx-auto mt-3 max-w-sm whitespace-pre-line rounded-lg bg-[#fff6e5] px-3 py-2 text-sm font-medium text-[#9a6412]">{doneText.guestNote}</p>
            )}
            {showAccountInfo && paymentAccount ? (
              <div className="mx-auto mt-5 max-w-sm rounded-xl border border-[#d8c7a8] bg-[var(--c-header)] p-4 text-left">
                <p className="text-sm font-semibold text-[var(--c-gold)]">{paymentAccount.name} — 收款資訊</p>
                <p className="mt-1 whitespace-pre-wrap text-sm text-[var(--c-text2)]">{paymentAccount.info}</p>
                <p className="mt-2 whitespace-pre-line text-xs text-[var(--c-muted)]">{doneText.paymentNote}</p>
              </div>
            ) : null}
            {showAccountInfo && paymentAccount && orderId ? <TransferReport orderId={orderId} /> : null}
            <LineContactCard settings={settings ?? undefined} />
            <Link
              href={shopHome}
              className="mt-6 inline-block rounded-full bg-[var(--c-button)] px-6 py-3 font-semibold text-[var(--c-button-text)]"
            >
              {doneText.continueButton}
            </Link>
          </div>
        ); })() : priceState === 'error' || settingsState === 'error' ? (
          <div className="py-20 text-center">
            <p role="alert">{settingsState === 'error' ? '無法取得最新運費設定，請重新載入後再結帳。' : '無法取得最新商品售價，請重新載入後再結帳。'}</p>
            <button type="button" onClick={() => window.location.reload()} className="mt-4 rounded-lg border border-[var(--c-border)] px-4 py-2">重新載入</button>
          </div>
        ) : !loaded || priceState === 'pending' || settingsState === 'pending' ? (
          <p className="py-20 text-center text-[var(--c-muted)]">載入中…</p>
        ) : cart.length === 0 ? (
          <div className="rounded-2xl bg-[var(--c-surface)] p-8 text-center shadow-sm">
            <p className="text-[var(--c-text2)]">購物車是空的。</p>
            <Link
              href={shopHome}
              className="mt-6 inline-block rounded-full bg-[var(--c-button)] px-6 py-3 font-semibold text-[var(--c-button-text)]"
            >
              去逛逛
            </Link>
          </div>
        ) : (
          <div className="space-y-6">
            {/* 購買明細 */}
            <section data-checkout-items className="rounded-2xl bg-[var(--c-surface)] p-5 shadow-sm">
              <h2 className="mb-4 font-semibold">購買明細（{cart.length} 件）</h2>
              <div className="space-y-4">
                {cart.map((item) => {
                  const image = itemImage(item);
                  return (
                    <div key={item.id} data-cart-item={item.id} className="flex gap-3 border-b border-[#f0eae1] pb-4 last:border-0 last:pb-0">
                      <Link
                        href={`/products/${encodeURIComponent(item.productId)}`}
                        aria-label={`查看 ${item.name}`}
                        data-cart-thumbnail
                        className="aspect-square h-16 w-16 shrink-0 self-start overflow-hidden rounded-md bg-[var(--c-bg)]"
                      >
                        {image ? <img src={image} alt="" className="h-full w-full object-contain object-center" /> : null}
                      </Link>
                      <div className="min-w-0 flex-1">
                        <h3 className="font-medium">{item.name}</h3>
                        <p className="text-sm text-[var(--c-muted)]">{item.variant}</p>
                        <div className="mt-2 flex items-center justify-between gap-3">
                          <div className="inline-flex items-center rounded-full border border-[var(--c-border)]">
                            <button aria-label={`減少 ${item.name} ${item.variant} 數量`} className="px-3 py-1" onClick={() => updateQty(item.id, -1)}>
                              -
                            </button>
                            <span data-cart-quantity className="w-8 text-center text-sm">{item.quantity}</span>
                            <button aria-label={`增加 ${item.name} ${item.variant} 數量`} disabled={item.quantity >= itemLimit(item)} className="px-3 py-1 disabled:cursor-not-allowed disabled:opacity-30" onClick={() => updateQty(item.id, 1)}>
                              +
                            </button>
                          </div>
                          <span className="text-right font-semibold">
                            {formatter.format(item.price * item.quantity)}
                          </span>
                        </div>
                        {item.quantity >= itemLimit(item) ? (
                          <p role={item.quantity > itemLimit(item) ? 'alert' : 'status'} className="mt-2 text-xs text-[var(--c-danger)]">
                            {itemLimit(item) === 0 ? '此商品或規格目前無法購買，請移除。' : item.quantity > itemLimit(item) ? `目前最多可購 ${itemLimit(item)} 件，請調整數量。` : `已達庫存上限（${itemLimit(item)} 件）`}
                          </p>
                        ) : null}
                        <button type="button" aria-label={`移除 ${item.name} ${item.variant}`} onClick={() => updateQty(item.id, -item.quantity)} className="mt-2 text-xs text-[var(--c-muted)] underline">移除</button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </section>

            {/* 會員回饋金 */}
            {credit ? (
              <section className="rounded-2xl bg-[var(--c-surface)] p-5 shadow-sm">
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <h2 className="font-semibold">回饋金</h2>
                    <p className="mt-1 text-sm text-[var(--c-text2)]">可用 {formatter.format(credit.balance)}{credit.tierName ? `・${credit.tierName}` : ''}</p>
                    <p className="mt-0.5 text-xs text-[var(--c-muted)]">1 元折抵 NT$1,每筆最多折抵商品金額 {credit.maxPct}%,運費不可折抵</p>
                  </div>
                  <label className={`flex shrink-0 items-center gap-2 text-sm ${creditMax > 0 ? '' : 'opacity-40'}`}>
                    <input type="checkbox" checked={useCredit && creditMax > 0} disabled={creditMax <= 0} onChange={(e) => setUseCredit(e.target.checked)} className="h-5 w-5 accent-[var(--c-brand)]" />
                    折抵 {formatter.format(creditMax)}
                  </label>
                </div>
                {creditEarn > 0 ? <p className="mt-3 rounded-lg bg-[var(--c-soft)] px-3 py-2 text-xs text-[var(--c-text2)]">訂單完成後可獲得約 {formatter.format(creditEarn)} 回饋金</p> : null}
              </section>
            ) : null}

            {/* 優惠券 */}
            <section className="rounded-2xl bg-[var(--c-surface)] p-5 shadow-sm">
              <h2 className="mb-3 font-semibold">優惠券 / 優惠碼</h2>
              {memberCoupons.length > 0 && (
                <div className="mb-4 grid gap-2 sm:grid-cols-2">
                  {memberCoupons.map((item) => {
                    const coupon = item.coupon;
                    if (!coupon) return null;
                    const check = couponChecks[item.id];
                    const selected = selectedCoupon?.userCouponId === item.id;
                    return (
                      <button
                        key={item.id}
                        type="button"
                        data-selected-coupon={selected ? '' : undefined}
                        aria-pressed={selected}
                        aria-busy={selected && checkingCoupon}
                        title={selected ? '取消套用此優惠券' : '套用此優惠券'}
                        onClick={() => selected ? removeDiscount() : applyDiscount(coupon.code, item.id)}
                        disabled={!selected && (!check || !check.ok)}
                        className={`rounded-xl border p-3 text-left ${
                          selected
                            ? 'border-[var(--c-text)] bg-[var(--c-header)]'
                            : check?.ok === false
                              ? 'border-[var(--c-border)] bg-[var(--c-bg)] opacity-70'
                              : 'border-[var(--c-border)] bg-[var(--c-surface)]'
                        }`}
                      >
                        <span className="flex items-start justify-between gap-2">
                          <span className="min-w-0 break-all font-mono font-bold">{coupon.code}{selected ? checkingCoupon ? '・確認中…' : '・已套用' : ''}</span>
                          {selected ? checkingCoupon ? <LoaderCircle size={18} aria-hidden="true" className="mt-0.5 shrink-0 motion-safe:animate-spin" /> : <Check size={18} aria-hidden="true" className="mt-0.5 shrink-0" /> : null}
                        </span>
                        <span className="mt-1 block text-xs text-[var(--c-muted)]">
                          {coupon.type === 'free_shipping' ? '免運' : coupon.type === 'percent' ? `${coupon.value}% 折扣` : `折抵 ${formatter.format(coupon.value)}`}
                          {coupon.min_spend > 0 ? ` / 滿 ${formatter.format(coupon.min_spend)}` : ''}
                        </span>
                        <span className={`mt-2 block text-xs ${check?.ok ? 'text-[var(--c-success)]' : 'text-[var(--c-danger)]'}`}>
                          {check ? (check.ok ? `此訂單可省 ${formatter.format(check.discount)}` : check.error) : '檢查中...'}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}
              {selectedCoupon && !selectedCoupon.userCouponId ? (
                <button type="button" data-selected-coupon aria-label="移除優惠券" aria-pressed="true" title="取消套用此優惠券" onClick={removeDiscount} className="mb-3 flex min-h-12 w-full items-center justify-between gap-2 rounded-lg border border-[var(--c-text)] bg-[var(--c-header)] px-3 py-2 text-left text-sm">
                  <span className="min-w-0 break-all">{selectedCoupon.code}{checkingCoupon ? '・確認中…' : '・已套用'}</span>
                  {checkingCoupon ? <LoaderCircle size={18} aria-hidden="true" className="shrink-0 motion-safe:animate-spin" /> : <Check size={18} aria-hidden="true" className="shrink-0" />}
                </button>
              ) : null}
              <div className="flex gap-2">
                <input
                  value={discountInput}
                  onChange={(e) => setDiscountInput(e.target.value)}
                  placeholder="輸入優惠代碼"
                  aria-label="優惠代碼"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--c-border)] px-4 py-2.5 text-base sm:text-sm"
                />
                <button
                  onClick={() => applyDiscount()}
                  className="rounded-lg border border-[var(--c-text)] px-5 py-2.5 text-sm font-semibold"
                >
                  套用
                </button>
              </div>
              {discountMsg && (
                <p role="status" className={`mt-2 text-xs ${applied ? 'text-[var(--c-success)]' : 'text-[var(--c-danger)]'}`}>{checkingCoupon ? '正在確認優惠券資格…' : discountMsg}</p>
              )}
            </section>

            {/* 付款與送貨方式 */}
            <section className="rounded-2xl bg-[var(--c-surface)] p-5 shadow-sm">
              <h2 className="mb-4 font-semibold">付款與送貨方式</h2>
              <div className="grid gap-4">
                <label className="block">
                  <span className="mb-1 block text-sm text-[var(--c-muted)]">送貨方式</span>
                  <select
                    value={selectedShippingMethod}
                    onChange={(e) => setShippingMethod(e.target.value)}
                    className="w-full rounded-lg border border-[var(--c-border)] px-3 py-2.5"
                  >
                    {availableShippingMethods.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                </label>
                {needsPickupStore && manualStore && manualEntry ? (
                  <div className="space-y-2 rounded-xl border border-[var(--c-border)] bg-[var(--c-header)] p-4">
                    <div className="flex items-center justify-between gap-3">
                      <p className="text-sm font-semibold text-[var(--c-text)]">取貨門市</p>
                      <button type="button" onClick={() => { setManualEntry(false); setPickupStore(null); }} className="text-xs font-semibold text-[var(--c-muted)] underline">改用地圖選擇</button>
                    </div>
                    <p className="text-xs leading-5 text-[var(--c-muted)]">請填寫要取貨的{selectedShippingMethod.replace(/取貨.*$/, '')}門市,店家會寄到這間門市。</p>
                    <input
                      className="w-full rounded-lg border border-[var(--c-border)] bg-[var(--c-surface)] px-3 py-2.5 text-sm"
                      placeholder="門市名稱(必填),例如:7-11 信義門市"
                      value={pickupStore?.store_lgs_type === 'MANUAL' ? pickupStore.store_name : ''}
                      onChange={(e) => setManualStore({ store_name: e.target.value })}
                    />
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        className="rounded-lg border border-[var(--c-border)] bg-[var(--c-surface)] px-3 py-2.5 text-sm"
                        placeholder="門市店號(選填)"
                        value={pickupStore?.store_lgs_type === 'MANUAL' && pickupStore.store_id !== 'MANUAL' ? pickupStore.store_id : ''}
                        onChange={(e) => setManualStore({ store_id: e.target.value.trim() })}
                      />
                      <input
                        className="rounded-lg border border-[var(--c-border)] bg-[var(--c-surface)] px-3 py-2.5 text-sm"
                        placeholder="門市地址(選填)"
                        value={pickupStore?.store_lgs_type === 'MANUAL' ? pickupStore.store_address : ''}
                        onChange={(e) => setManualStore({ store_address: e.target.value })}
                      />
                    </div>
                  </div>
                ) : needsPickupStore ? (
                  <div className="rounded-xl border border-[var(--c-border)] bg-[var(--c-header)] p-4">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <div>
                        <p className="text-sm font-semibold text-[var(--c-text)]">取貨門市</p>
                        {pickupStore ? (
                          <div className="mt-1 text-sm leading-6 text-[var(--c-text2)]">
                            <p>{pickupStore.store_name}（{pickupStore.store_id}）</p>
                            <p>{pickupStore.store_address}</p>
                            {pickupStore.store_phone ? <p>{pickupStore.store_phone}</p> : null}
                          </div>
                        ) : (
                          <p className="mt-1 text-sm text-[var(--c-danger)]">尚未選擇門市</p>
                        )}
                      </div>
                      <button
                        type="button"
                        onClick={() => openStoreMap(shipTypeFromCheckout(selectedShippingMethod))}
                        className="rounded-full bg-[var(--c-button)] px-4 py-2 text-sm font-semibold text-[var(--c-button-text)]"
                      >
                        {pickupStore ? '重新選擇' : '選擇門市'}
                      </button>
                    </div>
                    {manualStore ? (
                      <button type="button" onClick={() => { setManualEntry(true); setPickupStore(null); }} className="mt-3 text-xs font-semibold text-[var(--c-muted)] underline">地圖打不開?改手動填寫門市</button>
                    ) : null}
                  </div>
                ) : null}
                {codPickup ? (
                  <div className="rounded-xl border border-[var(--c-border)] bg-[var(--c-header)] p-4 text-sm">
                    <p className="font-semibold text-[var(--c-text)]">付款方式：門市取貨付款</p>
                    <p className="mt-1 text-[var(--c-text2)]">此方式為到門市取貨時付款（藍新代收），下單後不需線上付款。</p>
                  </div>
                ) : (
                  <label className="block">
                    <span className="mb-1 block text-sm text-[var(--c-muted)]">付款方式</span>
                    <select
                      value={selectedPaymentMethod}
                      onChange={(e) => setPaymentMethod(e.target.value)}
                      className="w-full rounded-lg border border-[var(--c-border)] px-3 py-2.5"
                    >
                      {availablePaymentMethods.map((m) => (
                        <option key={m} value={m}>
                          {m}
                        </option>
                      ))}
                    </select>
                  </label>
                )}
              </div>
            </section>

            {/* 收件資料 */}
            <section className="rounded-2xl bg-[var(--c-surface)] p-5 shadow-sm">
              <h2 className="mb-4 font-semibold">收件資料</h2>
              {visibleRecipients.length > 0 ? (
                <label className="mb-3 block">
                  <span className="mb-1 block text-sm text-[var(--c-muted)]">{needsPickupStore ? '常用取貨門市' : '常用收件人'}</span>
                  <select
                    value=""
                    onChange={(e) => { if (e.target.value !== '') fillRecipient(Number(e.target.value)); }}
                    className="w-full rounded-lg border border-[var(--c-border)] px-3 py-2.5"
                  >
                    <option value="">{needsPickupStore ? '選擇常用取貨門市自動帶入…' : '選擇常用收件人自動帶入…'}</option>
                    {visibleRecipients.map(({ r, i }) => (
                      <option key={i} value={i}>
                        {r.type === 'store'
                          ? `${r.name}（${r.phone}）${r.store_name ?? ''}`
                          : `${r.name}（${r.phone}）${[r.city, r.district].filter(Boolean).join('')}`}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <div className="grid gap-3">
                <div className="grid grid-cols-2 gap-3">
                  <input
                    className="rounded-lg border border-[var(--c-border)] px-4 py-3"
                    placeholder="收件人姓名(本名)"
                    value={name}
                    onChange={(e) => setName(e.target.value)}
                  />
                  <input
                    className="rounded-lg border border-[var(--c-border)] px-4 py-3"
                    placeholder="收件人電話"
                    inputMode="tel"
                    value={phone}
                    onChange={(e) => setPhone(e.target.value)}
                  />
                </div>
                <input
                  className="rounded-lg border border-[var(--c-border)] px-4 py-3"
                  placeholder="Email"
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                />

                {needsPickupStore ? (
                  <p className="rounded-lg bg-[var(--c-header)] px-4 py-3 text-sm text-[var(--c-muted)]">
                    {manualStore && manualEntry ? '超商取貨免填地址，取貨門市請填在上方。' : '超商取貨免填地址，取貨門市請於上方「選擇門市」設定。'}
                  </p>
                ) : (
                  <>
                    <div className="grid grid-cols-2 gap-3">
                      <select
                        className="rounded-lg border border-[var(--c-border)] px-3 py-3"
                        value={city}
                        onChange={(e) => { setCity(e.target.value); setDistrict(''); }}
                      >
                        <option value="">選擇縣市</option>
                        {TW_CITIES.map((c) => (
                          <option key={c} value={c}>{c}</option>
                        ))}
                      </select>
                      <select
                        className="rounded-lg border border-[var(--c-border)] px-3 py-3 disabled:bg-[var(--c-bg)]"
                        value={district}
                        onChange={(e) => setDistrict(e.target.value)}
                        disabled={!city}
                      >
                        <option value="">選擇行政區</option>
                        {(TW_REGIONS[city] ?? []).map((d) => (
                          <option key={d} value={d}>{d}</option>
                        ))}
                      </select>
                    </div>
                    <input
                      className="rounded-lg border border-[var(--c-border)] px-4 py-3"
                      placeholder="詳細地址(路/街、門牌號)"
                      value={address}
                      onChange={(e) => setAddress(e.target.value)}
                    />
                  </>
                )}

                {isMember ? (
                  <button
                    type="button"
                    onClick={saveRecipient}
                    disabled={savingRecipient}
                    className="justify-self-start rounded-full border border-[var(--c-text)] px-4 py-2 text-sm font-semibold text-[var(--c-text)] hover:bg-[var(--c-button)] hover:text-white disabled:opacity-50"
                  >
                    ＋ {needsPickupStore ? '加入常用取貨人' : '加入常用收件人'}
                  </button>
                ) : null}

                {extraFields.map((fld) => {
                  const value = extra[fld.id] ?? '';
                  const set = (v: string) => setExtra((x) => ({ ...x, [fld.id]: v }));
                  const cls = 'w-full rounded-lg border border-[var(--c-border)] bg-[var(--c-surface)] px-4 py-3';
                  const hint = fld.placeholder || `${fld.label}${fld.required ? '' : '(選填)'}`;
                  return (
                    <label key={fld.id} className="block">
                      <span className="mb-1 block text-sm text-[var(--c-muted)]">{fld.label}{fld.required ? <span className="text-[var(--c-sale)]"> *</span> : <span>(選填)</span>}</span>
                      {fld.type === 'textarea' ? <textarea className={cls} rows={2} value={value} placeholder={hint} onChange={(e) => set(e.target.value)} />
                        : fld.type === 'select' ? (
                          <select className={cls} value={value} onChange={(e) => set(e.target.value)}>
                            <option value="">請選擇{fld.required ? '' : '(選填)'}</option>
                            {fld.options.map((o) => <option key={o} value={o}>{o}</option>)}
                          </select>
                        ) : <input className={cls} type={fld.type === 'date' ? 'date' : 'text'} value={value} placeholder={hint} onChange={(e) => set(e.target.value)} />}
                    </label>
                  );
                })}

                <textarea
                  className="rounded-lg border border-[var(--c-border)] px-4 py-3"
                  placeholder="訂單備註(選填)"
                  rows={2}
                  value={note}
                  onChange={(e) => setNote(e.target.value)}
                />
              </div>
            </section>

            {/* 訂單資訊 */}
            <section className="rounded-2xl bg-[var(--c-surface)] p-5 shadow-sm">
              <h2 className="mb-4 font-semibold">訂單資訊</h2>
              <div className="space-y-2 text-sm">
                <div className="flex justify-between text-[var(--c-text2)]">
                  <span>小計</span>
                  <span>{formatter.format(subtotal)}</span>
                </div>
                <div className="flex justify-between text-[var(--c-text2)]">
                  <span>運費</span>
                  <span>{shipping === 0 ? '免運' : formatter.format(shipping)}</span>
                </div>
                {applied && (
                  <div className="flex justify-between text-[var(--c-success)]">
                    <span>折扣 {applied.code}</span>
                    <span>-{formatter.format(applied.amount)}</span>
                  </div>
                )}
                {creditUsed > 0 && (
                  <div className="flex justify-between text-[var(--c-success)]">
                    <span>回饋金折抵</span>
                    <span>-{formatter.format(creditUsed)}</span>
                  </div>
                )}
                <div className="flex justify-between pt-2 text-lg font-semibold">
                  <span>合計</span>
                  <span data-checkout-total className="text-[var(--c-sale)]">{formatter.format(total)}</span>
                </div>
              </div>

              {/* 轉帳匯款:開合式面板,展開訂單明細 + 收件資訊 + 賣家匯款帳號 */}
              {showAccountInfo && paymentAccount ? (
                <div className="mt-4 overflow-hidden rounded-xl border border-[#d8c7a8] bg-[var(--c-header)]">
                  <button
                    type="button"
                    onClick={() => setTransferOpen((v) => !v)}
                    className="flex w-full items-center justify-between px-4 py-3 text-left"
                  >
                    <span className="text-sm font-semibold text-[var(--c-gold)]">匯款資訊與訂單明細</span>
                    <span className="text-[var(--c-gold)]">{transferOpen ? '▲' : '▼'}</span>
                  </button>
                  {transferOpen ? (
                    <div className="space-y-3 border-t border-[#e8d9b6] px-4 py-3 text-sm">
                      <div>
                        <p className="mb-1 font-semibold text-[var(--c-gold)]">賣家收款帳號</p>
                        <p className="whitespace-pre-wrap text-[var(--c-text2)]">{paymentAccount.info}</p>
                      </div>
                      <div className="border-t border-[#e8d9b6] pt-2">
                        <p className="mb-1 font-semibold text-[var(--c-gold)]">訂單金額</p>
                        <div className="flex justify-between text-[var(--c-text2)]"><span>小計</span><span>{formatter.format(subtotal)}</span></div>
                        <div className="flex justify-between text-[var(--c-text2)]"><span>運費</span><span>{shipping === 0 ? '免運' : formatter.format(shipping)}</span></div>
                        {applied ? <div className="flex justify-between text-[var(--c-success)]"><span>折扣 {applied.code}</span><span>-{formatter.format(applied.amount)}</span></div> : null}
                        {creditUsed > 0 ? <div className="flex justify-between text-[var(--c-success)]"><span>回饋金折抵</span><span>-{formatter.format(creditUsed)}</span></div> : null}
                        <div className="flex justify-between pt-1 font-semibold"><span>應付總額</span><span className="text-[var(--c-sale)]">{formatter.format(total)}</span></div>
                      </div>
                      <div className="border-t border-[#e8d9b6] pt-2">
                        <p className="mb-1 font-semibold text-[var(--c-gold)]">收件資訊</p>
                        <p className="text-[var(--c-text2)]">{name || '(未填姓名)'}｜{phone || '(未填電話)'}</p>
                        <p className="text-[var(--c-text2)]">{finalAddress || '(未填地址)'}</p>
                        <p className="text-[var(--c-text2)]">{selectedShippingMethod}</p>
                      </div>
                      <p className="text-xs text-[var(--c-muted)]">請依上方帳號完成匯款,並保留交易明細;送出訂單後也可於「我的訂單 → 立即付款」回報帳號後五碼或上傳截圖。</p>
                    </div>
                  ) : null}
                </div>
              ) : null}

              {message && (
                <p
                  className={`mt-4 rounded-lg px-4 py-2 text-sm ${
                    message.type === 'ok' ? 'bg-[#e9f7ee] text-[var(--c-success)]' : 'bg-[#fdecec] text-[var(--c-danger)]'
                  }`}
                >
                  {message.text}
                </p>
              )}

              <button
                className="mt-5 w-full rounded-full bg-[var(--c-sale)] px-5 py-3.5 font-semibold text-white disabled:opacity-60"
                onClick={submitOrder}
                disabled={submitting || checkingCoupon || stockInvalid || settingsState !== 'ready'}
              >
                {submitting
                  ? '送出中…'
                  : isOnlinePayment(selectedPaymentMethod)
                    ? '前往藍新付款'
                    : '送出訂單'}
              </button>
            </section>
          </div>
        )}
      </div>

      {/* 加入常用收件人 提示(停約 3 秒後淡出) */}
      <div
        className={`pointer-events-none fixed inset-x-0 bottom-6 z-[70] flex justify-center px-4 transition-all duration-500 ${
          toast ? 'translate-y-0 opacity-100' : 'translate-y-2 opacity-0'
        }`}
      >
        <div className="flex items-center gap-2 rounded-full bg-[var(--c-button)] px-5 py-3 text-sm font-semibold text-[var(--c-button-text)] shadow-lg">
          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-[var(--c-success)] text-white"><svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" strokeWidth="3.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M5 13l4 4L19 7" /></svg></span>
          {toast}
        </div>
      </div>
      {guestPrompt && !orderNo && cart.length > 0 && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/40 px-4" onClick={() => setGuestPrompt(false)}>
          <div role="dialog" aria-modal="true" className="w-full max-w-sm rounded-2xl bg-[var(--c-surface)] p-6 text-center shadow-xl" onClick={(e) => e.stopPropagation()}>
            <p className="text-lg font-semibold">加入會員領取折扣優惠券</p>
            <p className="mt-2 text-sm leading-6 text-[var(--c-text2)]">註冊會員即可領取折扣優惠券，還能隨時查詢訂單、累積回饋。</p>
            <div className="mt-5 grid gap-2">
              <Link href="/register?next=/checkout" className="rounded-full bg-[var(--c-button)] px-5 py-3 font-semibold text-[var(--c-button-text)]">加入會員領優惠券</Link>
              <Link href="/login?next=/checkout" className="rounded-full border border-[var(--c-border)] px-5 py-3 text-sm font-medium">已是會員，登入</Link>
              <button type="button" onClick={() => setGuestPrompt(false)} className="py-2 text-sm text-[var(--c-muted)] underline-offset-4 hover:underline">繼續以訪客結帳</button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}

