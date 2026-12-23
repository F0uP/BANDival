import { NextRequest, NextResponse } from "next/server";
import { openSecretRotating, sealSecret } from "@/lib/secret-box";
import { z } from "zod";
import { prisma } from "@/lib/prisma";
import {
  ACCOUNT_LIMITS,
  assertLoginAllowed,
  AuthError,
  clearFailedLogin,
  createCsrfToken,
  createSession,
  getClientIp,
  registerFailedLogin,
  setCsrfCookie,
  setSessionCookie,
} from "@/lib/auth";
import { errorResponse } from "@/lib/http";
import { verifyChallenge } from "@/lib/tokens";
import { normalizeRecoveryCode, recoveryCodeHashes, matchTotpStep } from "@/lib/totp";

const schema = z.object({
  challenge: z.string().min(10).max(300),
  code: z.string().trim().min(6).max(20),
});

/** Second login step: TOTP code from the authenticator app or a one-time recovery code. */
export async function POST(request: NextRequest) {
  try {
    const payload = schema.parse(await request.json());
    const userId = verifyChallenge(payload.challenge);
    const ip = getClientIp(request);
    const user = await prisma.appUser.findUnique({ where: { id: userId } });
    if (!user?.totpSecret || !user.totpEnabledAt) {
      throw new AuthError("Zwei-Faktor-Anmeldung ist nicht aktiv.", 400);
    }
    // Per-account budget as well: the second factor must hold even when the password is known and the
    // attacker rotates addresses.
    await assertLoginAllowed(`2fa:${user.email}`, ip, ACCOUNT_LIMITS.twoFactor);

    const opened = openSecretRotating(user.totpSecret);
    const secret = opened?.value ?? null;
    const step = secret ? matchTotpStep(secret, payload.code) : null;
    // Replay protection: every time step can be used only once (conditional update – parallel requests
    // with the same code cannot both succeed).
    let ok = false;
    if (step !== null) {
      const updated = await prisma.appUser.updateMany({
        where: { id: user.id, OR: [{ totpLastStep: null }, { totpLastStep: { lt: step } }] },
        data: { totpLastStep: step, ...(opened?.needsReseal && secret ? { totpSecret: sealSecret(secret) } : {}) },
      });
      ok = updated.count === 1;
    }
    const recovery = ok ? null : normalizeRecoveryCode(payload.code);
    if (recovery) {
      const used = await prisma.twoFactorRecoveryCode.updateMany({
        where: { userId, codeHash: { in: recoveryCodeHashes(recovery) }, usedAt: null },
        data: { usedAt: new Date() },
      });
      ok = used.count >= 1;
    }
    if (!ok) {
      await registerFailedLogin(`2fa:${user.email}`, ip, ACCOUNT_LIMITS.twoFactor);
      throw new AuthError("Der Code ist falsch oder abgelaufen.", 401);
    }
    await clearFailedLogin(`2fa:${user.email}`, ip, ACCOUNT_LIMITS.twoFactor);

    const token = await createSession({ userId: user.id, email: user.email }, ip, request.headers.get("user-agent"));
    const response = NextResponse.json({ ok: true });
    setSessionCookie(response, token);
    setCsrfCookie(response, createCsrfToken());
    return response;
  } catch (error) {
    return errorResponse(error, "Anmeldung fehlgeschlagen.");
  }
}
