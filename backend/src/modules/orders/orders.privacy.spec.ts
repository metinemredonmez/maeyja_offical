import { PaymentProvider, PaymentStatus } from '@prisma/client';
import { CheckoutService, REFUND_PENDING } from './checkout.service';
import { OrdersService } from './orders.service';

const address = { firstName: 'Ayşe', lastName: 'Yılmaz', phone: '+90 555 111 22 33', city: 'İzmir', district: 'Konak', line1: 'Gül Sokak No 4 D 2' };
const base = { id: 'o1', status: 'PAID', paymentProvider: PaymentProvider.STRIPE, shippingAddress: address, billingAddress: address, customerNote: 'Zili çalmayın', items: [], history: [], returnRequests: [] };
const orders: Record<string, object> = {
  'MY-261130-ACCNT1': { ...base, orderNumber: 'MY-261130-ACCNT1', email: 'member@example.com', userId: 'u1' },
  'MY-261130-GUEST1': { ...base, orderNumber: 'MY-261130-GUEST1', email: 'guest@example.com', userId: null },
};

function ordersService(take = jest.fn(async () => true)) {
  const prisma = { order: { findUnique: async ({ where }: { where: { orderNumber: string } }) => orders[where.orderNumber] ?? null } };
  const lifecycle = { validAccess: (_n: string, token?: string) => token === 'link-token' };
  return { service: new OrdersService(prisma as never, lifecycle as never, {} as never, {} as never, {} as never, { take } as never), take };
}
const member = { id: 'u1', email: 'member@example.com', role: 'CUSTOMER' as const };

describe('order lookup (AZ-02, API-02)', () => {
  it("does not open an account's order without its session, even with the right number and e-mail", async () => {
    const { service } = ordersService();
    const pair = { orderNumber: 'MY-261130-ACCNT1', email: 'member@example.com' };
    await expect(service.lookup(pair, undefined)).rejects.toThrow('Sipariş bulunamadı');
    await expect(service.lookup(pair, { ...member, id: 'u2' })).rejects.toThrow('Sipariş bulunamadı');
    await expect(service.lookup({ ...pair, token: 'link-token' }, undefined)).rejects.toThrow('Sipariş bulunamadı');
    expect(await service.lookup(pair, member)).toMatchObject({ orderNumber: 'MY-261130-ACCNT1', shippingAddress: { line1: 'Gül Sokak No 4 D 2' } });
  });

  it('shows a guest order with the address and phone masked for a typed number and e-mail', async () => {
    const { service } = ordersService();
    const seen = (await service.lookup({ orderNumber: 'my-261130-guest1 ', email: 'guest@example.com' }, undefined)) as unknown as { shippingAddress: typeof address; billingAddress: typeof address; customerNote: unknown };
    expect(seen.shippingAddress).toMatchObject({ firstName: 'Ayşe', lastName: 'Y.', city: 'İzmir' });
    expect(JSON.stringify(seen)).not.toContain('Gül Sokak');
    expect(JSON.stringify(seen)).not.toContain('555 111');
    expect(seen.customerNote).toBeNull();
  });

  it('opens a guest order in full with the link from its e-mails, without counting a guess', async () => {
    const { service, take } = ordersService();
    expect(await service.lookup({ orderNumber: 'MY-261130-GUEST1', token: 'link-token' }, undefined)).toMatchObject({ shippingAddress: { line1: 'Gül Sokak No 4 D 2', phone: '+90 555 111 22 33' } });
    expect(take).not.toHaveBeenCalled();
  });

  it('answers a wrong e-mail, an unknown number and a missing e-mail the same way', async () => {
    const { service } = ordersService();
    const errors = await Promise.all(
      [
        { orderNumber: 'MY-261130-GUEST1', email: 'other@example.com' },
        { orderNumber: 'MY-261130-NOSUCH', email: 'guest@example.com' },
        { orderNumber: 'MY-261130-GUEST1' },
        { orderNumber: 'MY-261130-GUEST1', token: 'forged' },
      ].map((dto) => service.lookup(dto, undefined).catch((e: Error) => e.message)),
    );
    expect(new Set(errors).size).toBe(1);
    expect(errors[0]).toContain('Sipariş bulunamadı');
  });

  it('stops answering once the guesses for an address or a number run out', async () => {
    const { service } = ordersService(jest.fn(async () => false));
    await expect(service.lookup({ orderNumber: 'MY-261130-GUEST1', email: 'guest@example.com' }, undefined)).rejects.toMatchObject({ status: 429 });
  });
});

/** CheckoutService over a fake transaction; only what a payment attempt and a refund retry touch. */
function checkoutService(state: { status?: string; open?: object[]; owed?: object[] } = {}) {
  const payment = {
    findMany: jest.fn(async () => state.open ?? state.owed ?? []),
    updateMany: jest.fn(async () => ({ count: 1 })),
    create: jest.fn(async ({ data }: { data: object }) => ({ id: 'pay_new', ...data })),
  };
  const order = { findUniqueOrThrow: async () => ({ status: state.status ?? 'PENDING_PAYMENT' }), findUnique: async () => ({ adminNote: null }), update: jest.fn(async () => undefined) };
  const tx = { $executeRaw: jest.fn(async () => 1), payment, order };
  const prisma = { ...tx, $transaction: async (fn: (t: typeof tx) => Promise<unknown>) => fn(tx) };
  const alerts = { raise: jest.fn(async () => undefined) };
  const service = new CheckoutService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never, alerts as never);
  const claim = () => (service as unknown as { claimAttempt(o: object, p: PaymentProvider): Promise<{ id: string }> }).claimAttempt({ id: 'o1', total: 100 }, PaymentProvider.STRIPE);
  return { service, payment, tx, alerts, claim };
}
const pending = (over: object) => ({ id: 'pay_1', provider: PaymentProvider.STRIPE, providerToken: null, createdAt: new Date(), ...over });

describe('one payment attempt per order (BUS-02)', () => {
  it('claims the attempt under the per-order lock', async () => {
    const { claim, tx, payment } = checkoutService();
    expect((await claim()).id).toBe('pay_new');
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    expect(payment.create).toHaveBeenCalledTimes(1);
  });

  it('refuses a second attempt while the first one is still opening its payment page, or has just opened it', async () => {
    for (const open of [[pending({})], [pending({ providerToken: 'cs_1' })]]) {
      const { claim, payment } = checkoutService({ open });
      await expect(claim()).rejects.toMatchObject({ status: 409 });
      expect(payment.create).not.toHaveBeenCalled();
    }
  });

  it('closes an attempt a crashed request left behind, then starts a new one', async () => {
    const { claim, payment } = checkoutService({ open: [pending({ createdAt: new Date(Date.now() - 10 * 60_000) })] });
    await claim();
    expect(payment.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: PaymentStatus.FAILED }) }));
    expect(payment.create).toHaveBeenCalledTimes(1);
  });

  it('does not start a payment for an order that is no longer waiting for one', async () => {
    const { claim, payment } = checkoutService({ status: 'PAID' });
    await expect(claim()).rejects.toMatchObject({ status: 400 });
    expect(payment.create).not.toHaveBeenCalled();
  });
});

describe('a refund owed for a duplicate charge is retried (BUS-02)', () => {
  const owed = [{ id: 'pay_2', orderId: 'o1', provider: PaymentProvider.STRIPE, providerPaymentId: 'pi_2', failureReason: `${REFUND_PENDING} ikinci ödeme`, order: { orderNumber: 'MY-261130-GUEST1', ip: null } }];

  it('records the refund once it goes through', async () => {
    const { service, payment, alerts } = checkoutService({ owed });
    const refund = jest.spyOn(service, 'refundPayment').mockResolvedValue(undefined);
    expect(await service.retryPendingRefunds()).toEqual({ owed: 1, refunded: 1 });
    // A retry is a new request for the provider, not a replay of the failed one.
    expect(refund.mock.calls[0][2]).toMatch(/^r\d+$/);
    expect(payment.updateMany).toHaveBeenCalledWith(expect.objectContaining({ data: { status: PaymentStatus.REFUNDED, failureReason: null } }));
    expect(alerts.raise).toHaveBeenCalledWith('payment.duplicate_refunded', expect.any(String), expect.anything());
  });

  it('keeps it owed, quietly, when the provider refuses again', async () => {
    const { service, payment, alerts } = checkoutService({ owed });
    jest.spyOn(service, 'refundPayment').mockRejectedValue(new Error('Stripe: down'));
    expect(await service.retryPendingRefunds()).toEqual({ owed: 1, refunded: 0 });
    expect(payment.updateMany).not.toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({ status: PaymentStatus.REFUNDED }) }));
    expect(alerts.raise).not.toHaveBeenCalled();
  });
});
