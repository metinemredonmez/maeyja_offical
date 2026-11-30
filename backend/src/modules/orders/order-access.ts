import { createHmac, timingSafeEqual } from 'crypto';

/**
 * AZ-02 / API-02: the link in an order's e-mails. It reached the checkout mailbox, so for a while it opens that one
 * guest order in full; an order number and e-mail typed by hand only show the order with the address and phone masked.
 */
export const ORDER_ACCESS_DAYS = 60;

/** A key of its own, derived from the app secret: never the encryption or JWT key itself (KEY-01). */
export const orderAccessKey = (appKey: Buffer) => createHmac('sha256', appKey).update('order-access:v1').digest();

const sign = (key: Buffer, orderNumber: string, exp: number) => createHmac('sha256', key).update(`${orderNumber}:${exp}`).digest('base64url');

export function signOrderAccess(key: Buffer, orderNumber: string, now = Date.now()) {
  const exp = now + ORDER_ACCESS_DAYS * 86400_000;
  return `${exp.toString(36)}.${sign(key, orderNumber, exp)}`;
}

export function verifyOrderAccess(key: Buffer, orderNumber: string, token: string | undefined, now = Date.now()) {
  if (typeof token !== 'string') return false;
  const [expPart, sig, ...rest] = token.split('.');
  const exp = /^[0-9a-z]{1,12}$/.test(expPart ?? '') ? parseInt(expPart, 36) : NaN;
  if (!sig || rest.length || !Number.isFinite(exp) || exp < now) return false;
  const given = Buffer.from(sig);
  const wanted = Buffer.from(sign(key, orderNumber, exp));
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

const dots = (v: unknown, keep = 0) => (typeof v === 'string' && v ? `${'•'.repeat(Math.max(3, v.length - keep))}${keep ? v.slice(-keep) : ''}` : v);

/** What order number + e-mail alone may see of an address: who and which town, not the street or the phone. */
export function maskAddress<T>(address: T): T {
  if (!address || typeof address !== 'object' || Array.isArray(address)) return address;
  const a = address as Record<string, unknown>;
  const masked: Record<string, unknown> = { ...a };
  for (const k of ['line1', 'line2', 'postalCode', 'identityNumber', 'taxNumber', 'taxOffice', 'companyName']) if (a[k]) masked[k] = dots(a[k]);
  if (a.phone) masked.phone = dots(a.phone, 2);
  if (typeof a.lastName === 'string' && a.lastName) masked.lastName = `${a.lastName[0]}.`;
  return masked as T;
}
