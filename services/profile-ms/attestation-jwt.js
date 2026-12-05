const crypto = require('crypto');

/**
 * Decision 297: the device's own attestation JWT. Once per sign-in the phone
 * attests a lasting keystore key (decision 296's /users/me/attestation) and
 * the server keeps that key on the session, named by `kid` (the SHA-256 of
 * its certificate). Afterwards the phone signs short JWTs with it:
 * header {alg: ES256, kid}, claims {sub: user_id, did: deviceId, iat, exp},
 * sent as `X-Attestation`. `exp` is required and at most --attestation-jwt-days
 * ahead. The server issues nothing; it only checks.
 */

/** The `kid` and SPKI public key (base64 DER) of an attestation chain's leaf. */
function attestationKeyOf(leafBase64) {
  const der = Buffer.from(leafBase64, 'base64');
  return {
    kid: crypto.createHash('sha256').update(der).digest('base64url'),
    publicKey: new crypto.X509Certificate(der).publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  };
}

/**
 * The claims of [token] when it is this session's device's, signed by the
 * key it registered, and not expired; throws with the reason otherwise.
 */
function verifyAttestationJwt(token, session, { maxTtlSec, now = Date.now() }) {
  const parts = String(token).split('.');
  if (parts.length !== 3) throw new Error('not a JWT');
  const [head, body, sig] = parts;
  let header;
  let claims;
  try {
    header = JSON.parse(Buffer.from(head, 'base64url').toString());
    claims = JSON.parse(Buffer.from(body, 'base64url').toString());
  } catch {
    throw new Error('not a JWT');
  }
  if (header.alg !== 'ES256') throw new Error('alg must be ES256');
  if (typeof claims.exp !== 'number') throw new Error('no exp');
  const nowSec = now / 1000;
  if (claims.exp <= nowSec) throw new Error('expired');
  if (claims.exp - nowSec > maxTtlSec) throw new Error('exp too far ahead');
  if (claims.sub !== session.user_id || claims.did !== session.deviceId) throw new Error('not this session');
  const key = session.attestation;
  if (!key?.kid || header.kid !== key.kid) throw new Error('unknown kid');
  const ok = crypto.verify(
    'sha256',
    Buffer.from(`${head}.${body}`),
    { key: Buffer.from(key.publicKey, 'base64'), format: 'der', type: 'spki', dsaEncoding: 'ieee-p1363' },
    Buffer.from(sig, 'base64url')
  );
  if (!ok) throw new Error('bad signature');
  return claims;
}

module.exports = { attestationKeyOf, verifyAttestationJwt };
