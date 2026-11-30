import { ownsOrder, orderSuffix } from './checkout.service';
import { maskAddress, ORDER_ACCESS_DAYS, orderAccessKey, signOrderAccess, verifyOrderAccess } from './order-access';

const key = orderAccessKey(Buffer.alloc(32, 7));
const DAY = 86400_000;

describe('order link token (AZ-02)', () => {
  it('opens the order it was signed for, until it expires', () => {
    const now = Date.UTC(2026, 10, 30);
    const token = signOrderAccess(key, 'MY-261130-K7M2QX', now);
    expect(verifyOrderAccess(key, 'MY-261130-K7M2QX', token, now)).toBe(true);
    expect(verifyOrderAccess(key, 'MY-261130-K7M2QX', token, now + (ORDER_ACCESS_DAYS - 1) * DAY)).toBe(true);
    expect(verifyOrderAccess(key, 'MY-261130-K7M2QX', token, now + (ORDER_ACCESS_DAYS + 1) * DAY)).toBe(false);
  });

  it('is worthless for another order, with another key, or when altered', () => {
    const token = signOrderAccess(key, 'MY-261130-K7M2QX');
    expect(verifyOrderAccess(key, 'MY-261130-AAAAAA', token)).toBe(false);
    expect(verifyOrderAccess(orderAccessKey(Buffer.alloc(32, 8)), 'MY-261130-K7M2QX', token)).toBe(false);
    const [exp, sig] = token.split('.');
    // A later expiry needs a new signature.
    expect(verifyOrderAccess(key, 'MY-261130-K7M2QX', `${(parseInt(exp, 36) + DAY).toString(36)}.${sig}`)).toBe(false);
    expect(verifyOrderAccess(key, 'MY-261130-K7M2QX', `${exp}.${sig.slice(0, -1)}x`)).toBe(false);
  });

  it('refuses anything that is not a token', () => {
    for (const junk of [undefined, '', '.', 'abc', 'zzzz.', '.sig', 'a.b.c', { toString: () => 'x' } as unknown as string]) {
      expect(verifyOrderAccess(key, 'MY-261130-K7M2QX', junk)).toBe(false);
    }
  });
});

describe('who may act on an order (AZ-02)', () => {
  const account = { userId: 'u1', email: 'a@example.com' };
  const guest = { userId: null, email: 'g@example.com' };

  it("opens an account's order for its own session only, whatever e-mail is sent", () => {
    expect(ownsOrder(account, { id: 'u1' }, undefined)).toBe(true);
    expect(ownsOrder(account, undefined, 'a@example.com')).toBe(false);
    expect(ownsOrder(account, { id: 'u2' }, 'a@example.com')).toBe(false);
  });

  it('opens a guest order with the checkout e-mail', () => {
    expect(ownsOrder(guest, undefined, 'g@example.com')).toBe(true);
    expect(ownsOrder(guest, { id: 'u2' }, 'g@example.com')).toBe(true);
    expect(ownsOrder(guest, undefined, 'other@example.com')).toBe(false);
    expect(ownsOrder(guest, undefined, undefined)).toBe(false);
  });
});

describe('order numbers and masked addresses', () => {
  it('ends an order number in six characters nobody can count through', () => {
    const seen = new Set(Array.from({ length: 200 }, orderSuffix));
    for (const s of seen) expect(s).toMatch(/^[A-HJ-NP-Z2-9]{6}$/);
    expect(seen.size).toBe(200);
  });

  it('keeps the town and first name, hides the street, phone and numbers (API-02)', () => {
    const address = { firstName: 'Ayşe', lastName: 'Yılmaz', phone: '+90 555 111 22 33', country: 'TR', city: 'İzmir', district: 'Konak', line1: 'Gül Sokak No 4 D 2', postalCode: '35250', identityNumber: '12345678901' };
    const masked = maskAddress(address);
    expect(masked).toMatchObject({ firstName: 'Ayşe', lastName: 'Y.', city: 'İzmir', district: 'Konak', country: 'TR' });
    expect(masked.line1).not.toContain('Gül');
    expect(masked.phone.endsWith('33')).toBe(true);
    expect(masked.phone).not.toContain('555');
    expect(masked.postalCode).not.toContain('35250');
    expect(masked.identityNumber).not.toMatch(/\d/);
    expect(maskAddress(null)).toBeNull();
  });
});
