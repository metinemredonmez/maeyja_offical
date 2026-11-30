'use client';

import { useTranslations } from 'next-intl';
import { FormEvent, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { api, ApiError } from '@/lib/api.client';
import type { Order } from '@/lib/types';
import { OrderDetail } from './order-detail';

/**
 * Order tracking for guests. The link in the order e-mails carries a token (`token`) and opens the order at once;
 * typing the number and e-mail shows it with the address masked (the API decides, AZ-02).
 */
export function OrderLookup({ initialOrderNumber, token }: { initialOrderNumber: string; token?: string }) {
  const t = useTranslations('order');
  const tc = useTranslations('common');
  const [orderNumber, setOrderNumber] = useState(initialOrderNumber);
  const [email, setEmail] = useState('');
  const [order, setOrder] = useState<Order | null>(null);
  const [busy, setBusy] = useState(Boolean(token && initialOrderNumber));
  const opened = useRef(false);

  useEffect(() => {
    if (!token || !initialOrderNumber || opened.current) return;
    opened.current = true;
    api
      .post<Order>('/orders/lookup', { orderNumber: initialOrderNumber, token })
      .then(setOrder)
      // An expired or cut-off link: the form below still works.
      .catch(() => undefined)
      .finally(() => setBusy(false));
  }, [token, initialOrderNumber]);

  const lookup = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      setOrder(await api.post<Order>('/orders/lookup', { orderNumber, email }));
    } catch (err) {
      toast.error(err instanceof ApiError ? err.message : tc('error'));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mt-10 flex flex-col gap-12">
      <form onSubmit={lookup} className="grid gap-4 sm:grid-cols-[1fr_1fr_auto] sm:items-end">
        <label className="flex flex-col gap-2">
          <span className="label text-muted">{t('orderNumber')}</span>
          <input required value={orderNumber} onChange={(e) => setOrderNumber(e.target.value.toUpperCase())} placeholder="MY-261028-K7M2QX" className="field uppercase" />
        </label>
        <label className="flex flex-col gap-2">
          <span className="label text-muted">{tc('email')}</span>
          <input type="email" required value={email} onChange={(e) => setEmail(e.target.value)} className="field" />
        </label>
        <button type="submit" disabled={busy} className="btn-primary">
          {t('lookup')}
        </button>
      </form>
      {order ? <OrderDetail order={order} guestEmail={email || order.email} /> : null}
    </div>
  );
}
