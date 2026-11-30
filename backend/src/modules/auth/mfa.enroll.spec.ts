import { AuthTokenType, UserRole } from '@prisma/client';
import { authenticator } from 'otplib';
import { MfaService } from './mfa.service';

type Token = { id: string; userId: string; type: AuthTokenType; tokenHash: string; usedAt: Date | null; expiresAt: Date; createdAt: Date };
type Where = Record<string, unknown>;

/** MfaService over an in-memory user and token table; `sent` holds every e-mail body. */
function build(opts: { env?: string; smtp?: boolean; sendOk?: boolean } = {}) {
  const { env = 'production', smtp = true, sendOk = true } = opts;
  const user: Record<string, unknown> = { id: 'u1', email: 'staff@example.com', role: UserRole.ADMIN, mfaSecret: null, mfaEnabledAt: null, mfaLastStep: null, mfaFailures: 0, mfaLockedUntil: null, mfaBackupCodes: [] };
  const tokens: Token[] = [];
  const sent: string[] = [];

  const tokenMatches = (t: Token, w: Where) =>
    (w.id === undefined || t.id === w.id) &&
    (w.userId === undefined || t.userId === w.userId) &&
    (w.type === undefined || t.type === w.type) &&
    (w.usedAt !== null || t.usedAt === null) &&
    (!w.expiresAt || t.expiresAt > (w.expiresAt as { gt: Date }).gt);

  const prisma = {
    user: {
      findUniqueOrThrow: async () => ({ ...user }),
      update: async ({ data }: { data: Where }) => {
        for (const [k, v] of Object.entries(data)) user[k] = v && typeof v === 'object' && 'increment' in v ? (user[k] as number) + (v as { increment: number }).increment : v;
        return { ...user };
      },
      updateMany: async ({ where, data }: { where: Where; data: Where }) => {
        if ('mfaEnabledAt' in where && user.mfaEnabledAt !== where.mfaEnabledAt) return { count: 0 };
        if ('mfaSecret' in where && user.mfaSecret !== where.mfaSecret) return { count: 0 };
        if (where.OR && user.mfaLastStep !== null && !((user.mfaLastStep as number) < (where.OR as [unknown, { mfaLastStep: { lt: number } }])[1].mfaLastStep.lt)) return { count: 0 };
        Object.assign(user, data);
        return { count: 1 };
      },
    },
    authToken: {
      findFirst: async ({ where }: { where: Where }) => [...tokens].reverse().find((t) => tokenMatches(t, where)) ?? null,
      updateMany: async ({ where, data }: { where: Where; data: Partial<Token> }) => {
        const hit = tokens.filter((t) => tokenMatches(t, where));
        hit.forEach((t) => Object.assign(t, data));
        return { count: hit.length };
      },
      create: async ({ data }: { data: Omit<Token, 'id' | 'usedAt' | 'createdAt'> }) => {
        tokens.push({ id: `t${tokens.length + 1}`, usedAt: null, createdAt: new Date(), ...data });
      },
    },
    $transaction: async (arg: unknown) => (Array.isArray(arg) ? Promise.all(arg) : (arg as (tx: unknown) => Promise<unknown>)(prisma)),
  };
  const mail = {
    enabled: smtp,
    send: jest.fn(async (_to: string, content: unknown) => {
      sent.push(JSON.stringify(content));
      return sendOk;
    }),
  };
  const sessions = { endAll: jest.fn(async () => undefined) };
  const values: Record<string, string> = { NODE_ENV: env, APP_ENCRYPTION_KEY: '', JWT_ACCESS_SECRET: 'x'.repeat(48), ADMIN_NOTIFY_EMAIL: '' };
  const service = new MfaService(prisma as never, mail as never, sessions as never, { raise: jest.fn() } as never, { get: (k: string) => values[k] } as never);
  /** The six digits of the last enrolment e-mail. */
  const emailCode = () => /letter-spacing[^>]*>(\d{6})</.exec([...sent].reverse().find((s) => s.includes('letter-spacing')) ?? '')?.[1] ?? '';
  return { service, user, tokens, sessions, emailCode };
}

describe('MFA enrolment needs the e-mailed code (AUT-04)', () => {
  it('enrols with the authenticator code and the e-mailed code, and uses that code up', async () => {
    const { service, user, tokens, sessions, emailCode } = build();
    const { secret, emailCodeSent } = await service.setup('u1');
    expect(emailCodeSent).toBe(true);
    const { backupCodes } = await service.enable('u1', authenticator.generate(secret), emailCode());
    expect(backupCodes).toHaveLength(8);
    expect(user.mfaEnabledAt).toBeInstanceOf(Date);
    expect(tokens.every((t) => t.usedAt)).toBe(true);
    expect(sessions.endAll).toHaveBeenCalledWith('u1');
  });

  it('refuses a missing or wrong e-mailed code even with a right authenticator code', async () => {
    const { service, user, emailCode } = build();
    const { secret } = await service.setup('u1');
    const wrong = emailCode() === '000000' ? '000001' : '000000';
    await expect(service.enable('u1', authenticator.generate(secret))).rejects.toThrow('onay kodu geçersiz');
    await expect(service.enable('u1', authenticator.generate(secret), wrong)).rejects.toThrow('onay kodu geçersiz');
    expect(user.mfaEnabledAt).toBeNull();
    expect(user.mfaFailures).toBe(2);
  });

  it('refuses once the e-mailed code has expired: waiting is not a way around it', async () => {
    const { service, user, tokens, emailCode } = build();
    const { secret } = await service.setup('u1');
    tokens.forEach((t) => (t.expiresAt = new Date(Date.now() - 1000)));
    await expect(service.enable('u1', authenticator.generate(secret))).rejects.toThrow('süresi doldu');
    await expect(service.enable('u1', authenticator.generate(secret), emailCode())).rejects.toThrow('süresi doldu');
    expect(user.mfaEnabledAt).toBeNull();
  });

  it('does not let a code sent for an earlier secret confirm a new one', async () => {
    const { service, user, tokens, emailCode } = build();
    await service.setup('u1');
    const first = emailCode();
    const firstToken = tokens[0];
    const { secret } = await service.setup('u1');
    expect(firstToken.usedAt).toBeInstanceOf(Date);
    // Even if the old row were still open, its hash belongs to the first secret.
    firstToken.usedAt = null;
    tokens.splice(1);
    await expect(service.enable('u1', authenticator.generate(secret), first)).rejects.toThrow('onay kodu geçersiz');
    expect(user.mfaEnabledAt).toBeNull();
  });

  it('does not start in production when mail is off or the code could not be sent', async () => {
    const off = build({ smtp: false });
    await expect(off.service.setup('u1')).rejects.toThrow('SMTP');
    expect(off.user.mfaSecret).toBeNull();
    const failing = build({ sendOk: false });
    await expect(failing.service.setup('u1')).rejects.toThrow('gönderilemedi');
    await expect(failing.service.enable('u1', '123456')).rejects.toThrow('süresi doldu');
  });

  it('lets a development machine without SMTP enrol with the authenticator alone', async () => {
    const { service, user } = build({ env: 'development', smtp: false });
    const { secret, emailCodeSent } = await service.setup('u1');
    expect(emailCodeSent).toBe(false);
    await service.enable('u1', authenticator.generate(secret));
    expect(user.mfaEnabledAt).toBeInstanceOf(Date);
  });
});
