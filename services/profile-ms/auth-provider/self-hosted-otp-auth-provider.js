const crypto = require('crypto');
const { Option } = require('commander');
const { uuidv4, hashSecret, verifySecret, sha256 } = require('../../../helper');
const { IAuthProvider, AuthError } = require('./auth-provider');

const OTP_EXPIRES_IN_SEC = 600;
const OTP_RESEND_AFTER_SEC = 30;
const OTP_MAX_ATTEMPTS = 5;
const ACCESSKEY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const REFRESH_TOKEN_TTL_MS = 90 * 24 * 60 * 60 * 1000;

function sixDigitCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

function secondsUntil(date, now) {
  return Math.max(0, Math.ceil((date.getTime() - now.getTime()) / 1000));
}

/**
 * Phone + OTP auth, no third party identity provider (AUTH_CONTRACT 1.2).
 */
class SelfHostedOtpAuthProvider extends IAuthProvider {
  /** @type {import('../database/auth/auth-db').IAuthDB} */
  #db;

  /** @type {import('./sms-sender/sms-sender').ISmsSender} */
  #sms;

  #otpKey;

  #resendAfterSec;

  constructor(context) {
    super(context);
    this.#db = context.authDB;
    this.#sms = context.smsSender;
    this.#resendAfterSec = this.#sms.resendAfterSec || OTP_RESEND_AFTER_SEC;
    const { otpEncryptionKey, smsSender } = context.options;
    if (!otpEncryptionKey && (smsSender === 'mock' || this.#sms.ownsCode)) {
      // shortcut: mock SMS uses a process-local key; set a stable key to test
      // restarts. A sender that owns the code (decision 268) never uses it.
      this.#otpKey = crypto.randomBytes(32);
    } else {
      if (!/^[0-9a-f]{64}$/i.test(otpEncryptionKey || '')) {
        throw new Error('OTP_ENCRYPTION_KEY must be 64 hex characters (openssl rand -hex 32)');
      }
      this.#otpKey = Buffer.from(otpEncryptionKey, 'hex');
    }
  }

  /** Of the gateway that texted this session's code; a code of ours names Vartalap. */
  #codeText({ gatewayRef }) {
    return gatewayRef ? this.#sms.codeText(gatewayRef) : undefined;
  }

  async startOtp({ phone, phoneKey, deviceId, userId = null }) {
    const now = new Date();
    const active = await this.#db.getActiveOtpSession(phoneKey, deviceId, now);
    // a login challenge is never reused as a rebind challenge (or the other
    // way round): the binding is what 9.3 step 1 checks
    if (active && (active.userId || null) === userId) {
      // 3.1 idempotency: no second code, no second SMS, no second gateway bill
      return {
        sessionId: active.sessionId,
        resendAfterSec: secondsUntil(active.resendAfter, now),
        expiresInSec: secondsUntil(active.expiresAt, now),
        sms: this.#codeText(active)
      };
    }
    const sessionId = uuidv4();
    // send before the insert so a gateway failure leaves no phantom session (12)
    let secret;
    if (this.#sms.ownsCode) {
      // the gateway makes and checks the code; we keep its reference
      secret = { gatewayRef: await this.#sms.start({ phone }) };
    } else {
      const code = sixDigitCode();
      const nonce = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', this.#otpKey, nonce);
      cipher.setAAD(Buffer.from(sessionId));
      const encryptedCode = Buffer.concat([
        nonce, cipher.update(code, 'utf8'), cipher.final(), cipher.getAuthTag()
      ]).toString('base64');
      await this.#sms.send({ phone, code });
      secret = { codeHash: await hashSecret(code), encryptedCode };
    }
    await this.#db.createOtpSession({
      sessionId,
      phoneKey,
      deviceId,
      userId,
      ...secret,
      attempts: 0,
      consumed: false,
      resendAfter: new Date(now.getTime() + this.#resendAfterSec * 1000),
      expiresAt: new Date(now.getTime() + OTP_EXPIRES_IN_SEC * 1000),
      createdAt: now
    });
    return {
      sessionId,
      resendAfterSec: this.#resendAfterSec,
      expiresInSec: OTP_EXPIRES_IN_SEC,
      sms: this.#codeText(secret)
    };
  }

  async resendOtp(sessionId, { phone, phoneKey }, beforeSend = async () => {}) {
    const now = new Date();
    const session = await this.#liveOtpSession(sessionId, now);
    // the code goes only to the number it was started for
    if (session.phoneKey !== phoneKey) {
      throw new AuthError(404, 'SESSION_NOT_FOUND', 'Unknown session');
    }
    // no SMS for a code that can no longer be used
    if (session.attempts >= OTP_MAX_ATTEMPTS) {
      throw this.#lockedError(session, now);
    }
    if (session.resendAfter > now) {
      return {
        sessionId,
        resendAfterSec: secondsUntil(session.resendAfter, now),
        expiresInSec: secondsUntil(session.expiresAt, now),
        sms: this.#codeText(session)
      };
    }
    const update = { resendAfter: new Date(now.getTime() + this.#resendAfterSec * 1000) };
    if (this.#sms.ownsCode) {
      await beforeSend();
      // the gateway texts a new code; the old one stops working
      update.gatewayRef = await this.#sms.start({ phone, previous: session.gatewayRef });
      await this.#db.updateOtpSession(sessionId, update);
      return {
        sessionId,
        resendAfterSec: this.#resendAfterSec,
        expiresInSec: secondsUntil(session.expiresAt, now),
        sms: this.#codeText(update)
      };
    }
    let code;
    try {
      const sealed = Buffer.from(session.encryptedCode, 'base64');
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.#otpKey, sealed.subarray(0, 12), {
        authTagLength: 16
      });
      decipher.setAAD(Buffer.from(sessionId));
      decipher.setAuthTag(sealed.subarray(-16));
      code = Buffer.concat([decipher.update(sealed.subarray(12, -16)), decipher.final()])
        .toString('utf8');
    } catch {
      // a changed OTP_ENCRYPTION_KEY (or a mock restart): 410 sends the app
      // to /otp/send for a fresh code; the old one still verifies.
      throw new AuthError(410, 'RESEND_UNAVAILABLE', 'Request a new code');
    }
    await beforeSend();
    await this.#sms.send({ phone, code });
    await this.#db.updateOtpSession(sessionId, update);
    return {
      sessionId,
      resendAfterSec: this.#resendAfterSec,
      expiresInSec: secondsUntil(session.expiresAt, now)
    };
  }

  async verifyOtp({ sessionId, code, deviceId }) {
    const now = new Date();
    const session = await this.#liveOtpSession(sessionId, now, deviceId);
    if (session.attempts >= OTP_MAX_ATTEMPTS) {
      throw this.#lockedError(session, now);
    }
    const right = session.gatewayRef
      ? await this.#sms.check(session.gatewayRef, code)
      : await verifySecret(code, session.codeHash);
    if (!right) {
      const updated = await this.#db.incrementOtpAttempts(sessionId);
      if (updated && updated.attempts >= OTP_MAX_ATTEMPTS) {
        throw this.#lockedError(session, now);
      }
      throw new AuthError(401, 'INVALID_CODE', 'The code is not valid');
    }
    const consumed = await this.#db.consumeOtpSession(sessionId);
    if (!consumed) {
      throw new AuthError(410, 'SESSION_CONSUMED', 'This session was already verified');
    }
    return { phoneKey: session.phoneKey, deviceId: session.deviceId, userId: session.userId || null };
  }

  async issueSession(userId, deviceId) {
    const now = new Date();
    const accesskey = uuidv4();
    const refreshToken = `rt_${crypto.randomBytes(16).toString('hex')}`;
    const expiresAt = new Date(now.getTime() + ACCESSKEY_TTL_MS);
    const refreshTokenExpiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);
    // one session per (user_id, deviceId): issuing invalidates the prior accesskey (4.1)
    await this.#db.upsertSession({
      user_id: userId,
      deviceId,
      accesskey: sha256(accesskey),
      refreshTokenHash: sha256(refreshToken),
      createdAt: now,
      expiresAt,
      refreshTokenExpiresAt,
      revokedAt: null
    });
    return {
      accesskey,
      refreshToken,
      accesskeyExpiresAt: expiresAt.getTime(),
      refreshTokenExpiresAt: refreshTokenExpiresAt.getTime()
    };
  }

  async refreshSession(refreshToken, deviceId) {
    const now = new Date();
    const accesskey = uuidv4();
    const nextToken = `rt_${crypto.randomBytes(16).toString('hex')}`;
    const expiresAt = new Date(now.getTime() + ACCESSKEY_TTL_MS);
    const refreshTokenExpiresAt = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS);
    // match and replace in a single atomic write: a replayed token matches nothing (4.3)
    const rotated = await this.#db.rotateSession(
      sha256(refreshToken),
      deviceId,
      {
        accesskey: sha256(accesskey),
        refreshTokenHash: sha256(nextToken),
        expiresAt,
        refreshTokenExpiresAt
      },
      now
    );
    if (!rotated) {
      throw new AuthError(401, 'INVALID_REFRESH_TOKEN', 'refresh token is not valid');
    }
    return {
      user_id: rotated.user_id,
      accesskey,
      refreshToken: nextToken,
      accesskeyExpiresAt: expiresAt.getTime(),
      refreshTokenExpiresAt: refreshTokenExpiresAt.getTime()
    };
  }

  async verifyAccessKey(accesskey) {
    // ponytail: one indexed mongo read per authenticated request. Add a shared
    // (redis) accesskey cache when the read shows up in the latency budget; an
    // in-process cache would keep revoked keys alive on the other replicas.
    const session = await this.#db.getLiveSessionByAccesskey(sha256(accesskey), new Date());
    if (!session) {
      throw new AuthError(401, 'INVALID_ACCESSKEY', 'accesskey is not valid');
    }
    return session;
  }

  async revoke(accesskey) {
    await this.#db.revokeSessionByAccesskey(sha256(accesskey));
  }

  async revokeAll(userId, exceptDeviceId) {
    await this.#db.revokeAllSessions(userId, exceptDeviceId);
  }

  async #liveOtpSession(sessionId, now, deviceId) {
    const session = await this.#db.getOtpSession(sessionId);
    if (!session || (deviceId && session.deviceId !== deviceId)) {
      throw new AuthError(404, 'SESSION_NOT_FOUND', 'Unknown session');
    }
    if (session.consumed) {
      throw new AuthError(410, 'SESSION_CONSUMED', 'This session was already verified');
    }
    if (session.expiresAt <= now) {
      throw new AuthError(410, 'SESSION_EXPIRED', 'This session has expired');
    }
    return session;
  }

  // eslint-disable-next-line class-methods-use-this
  #lockedError(session, now) {
    return new AuthError(423, 'SESSION_LOCKED', 'Too many wrong codes, request a new code', {
      retryAfterSec: secondsUntil(session.expiresAt, now),
      scope: 'session'
    });
  }

  async dispose() {
    await this.#sms.dispose();
    await this.#db.dispose();
  }
}

function addOptions(cmd) {
  return cmd.addOption(new Option(
    '--otp-encryption-key <hex>',
    '32-byte hex key for same-code OTP resend; required for real SMS'
  ).env('OTP_ENCRYPTION_KEY'));
}

module.exports = {
  code: 'self-hosted-otp',
  addOptions,
  Implementation: SelfHostedOtpAuthProvider
};
