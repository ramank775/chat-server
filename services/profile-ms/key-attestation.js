/**
 * Android Key Attestation for /auth/otp/send (decision 278): the phone makes a
 * keystore key over our challenge and its secure hardware signs a certificate
 * chain up to Google. A valid one shows the request came from our app on a real
 * phone, not a script; it works without Play services, so for both flavors.
 * https://developer.android.com/privacy-and-security/security-key-attestation
 */
/* eslint-disable max-classes-per-file */
const crypto = require('crypto');

function spkiOf(cert) {
  const x509 = cert instanceof crypto.X509Certificate ? cert : new crypto.X509Certificate(cert);
  return x509.publicKey.export({ type: 'spki', format: 'der' });
}

// Google's hardware attestation roots, as https://android.googleapis.com/attestation/root
// served them on 2026-11-30: the RSA root (its key has been reissued in newer
// certificates, so a chain is matched on the key, not the certificate) and the
// EC "Key Attestation CA1" root of 2025.
// GrapheneOS's Auditor trusts exactly these two keys (its google_root_0..4): custom OSes
// attest with the phone's own Google-provisioned hardware keys, so they need no root of their own.
const ROOT_KEYS = [
  `-----BEGIN CERTIFICATE-----
MIIFHDCCAwSgAwIBAgIJAPHBcqaZ6vUdMA0GCSqGSIb3DQEBCwUAMBsxGTAXBgNV
BAUTEGY5MjAwOWU4NTNiNmIwNDUwHhcNMjIwMzIwMTgwNzQ4WhcNNDIwMzE1MTgw
NzQ4WjAbMRkwFwYDVQQFExBmOTIwMDllODUzYjZiMDQ1MIICIjANBgkqhkiG9w0B
AQEFAAOCAg8AMIICCgKCAgEAr7bHgiuxpwHsK7Qui8xUFmOr75gvMsd/dTEDDJdS
Sxtf6An7xyqpRR90PL2abxM1dEqlXnf2tqw1Ne4Xwl5jlRfdnJLmN0pTy/4lj4/7
tv0Sk3iiKkypnEUtR6WfMgH0QZfKHM1+di+y9TFRtv6y//0rb+T+W8a9nsNL/ggj
nar86461qO0rOs2cXjp3kOG1FEJ5MVmFmBGtnrKpa73XpXyTqRxB/M0n1n/W9nGq
C4FSYa04T6N5RIZGBN2z2MT5IKGbFlbC8UrW0DxW7AYImQQcHtGl/m00QLVWutHQ
oVJYnFPlXTcHYvASLu+RhhsbDmxMgJJ0mcDpvsC4PjvB+TxywElgS70vE0XmLD+O
JtvsBslHZvPBKCOdT0MS+tgSOIfga+z1Z1g7+DVagf7quvmag8jfPioyKvxnK/Eg
sTUVi2ghzq8wm27ud/mIM7AY2qEORR8Go3TVB4HzWQgpZrt3i5MIlCaY504LzSRi
igHCzAPlHws+W0rB5N+er5/2pJKnfBSDiCiFAVtCLOZ7gLiMm0jhO2B6tUXHI/+M
RPjy02i59lINMRRev56GKtcd9qO/0kUJWdZTdA2XoS82ixPvZtXQpUpuL12ab+9E
aDK8Z4RHJYYfCT3Q5vNAXaiWQ+8PTWm2QgBR/bkwSWc+NpUFgNPN9PvQi8WEg5Um
AGMCAwEAAaNjMGEwHQYDVR0OBBYEFDZh4QB8iAUJUYtEbEf/GkzJ6k8SMB8GA1Ud
IwQYMBaAFDZh4QB8iAUJUYtEbEf/GkzJ6k8SMA8GA1UdEwEB/wQFMAMBAf8wDgYD
VR0PAQH/BAQDAgIEMA0GCSqGSIb3DQEBCwUAA4ICAQB8cMqTllHc8U+qCrOlg3H7
174lmaCsbo/bJ0C17JEgMLb4kvrqsXZs01U3mB/qABg/1t5Pd5AORHARs1hhqGIC
W/nKMav574f9rZN4PC2ZlufGXb7sIdJpGiO9ctRhiLuYuly10JccUZGEHpHSYM2G
tkgYbZba6lsCPYAAP83cyDV+1aOkTf1RCp/lM0PKvmxYN10RYsK631jrleGdcdkx
oSK//mSQbgcWnmAEZrzHoF1/0gso1HZgIn0YLzVhLSA/iXCX4QT2h3J5z3znluKG
1nv8NQdxei2DIIhASWfu804CA96cQKTTlaae2fweqXjdN1/v2nqOhngNyz1361mF
mr4XmaKH/ItTwOe72NI9ZcwS1lVaCvsIkTDCEXdm9rCNPAY10iTunIHFXRh+7KPz
lHGewCq/8TOohBRn0/NNfh7uRslOSZ/xKbN9tMBtw37Z8d2vvnXq/YWdsm1+JLVw
n6yYD/yacNJBlwpddla8eaVMjsF6nBnIgQOf9zKSe06nSTqvgwUHosgOECZJZ1Eu
zbH4yswbt02tKtKEFhx+v+OTge/06V+jGsqTWLsfrOCNLuA8H++z+pUENmpqnnHo
vaI47gC+TNpkgYGkkBT6B/m/U01BuOBBTzhIlMEZq9qkDWuM2cA5kW5V3FJUcfHn
w1IdYIg2Wxg7yHcQZemFQg==
-----END CERTIFICATE-----`,
  `-----BEGIN CERTIFICATE-----
MIICIjCCAaigAwIBAgIRAISp0Cl7DrWK5/8OgN52BgUwCgYIKoZIzj0EAwMwUjEc
MBoGA1UEAwwTS2V5IEF0dGVzdGF0aW9uIENBMTEQMA4GA1UECwwHQW5kcm9pZDET
MBEGA1UECgwKR29vZ2xlIExMQzELMAkGA1UEBhMCVVMwHhcNMjUwNzE3MjIzMjE4
WhcNMzUwNzE1MjIzMjE4WjBSMRwwGgYDVQQDDBNLZXkgQXR0ZXN0YXRpb24gQ0Ex
MRAwDgYDVQQLDAdBbmRyb2lkMRMwEQYDVQQKDApHb29nbGUgTExDMQswCQYDVQQG
EwJVUzB2MBAGByqGSM49AgEGBSuBBAAiA2IABCPaI3FO3z5bBQo8cuiEas4HjqCt
G/mLFfRT0MsIssPBEEU5Cfbt6sH5yOAxqEi5QagpU1yX4HwnGb7OtBYpDTB57uH5
Eczm34A5FNijV3s0/f0UPl7zbJcTx6xwqMIRq6NCMEAwDwYDVR0TAQH/BAUwAwEB
/zAOBgNVHQ8BAf8EBAMCAQYwHQYDVR0OBBYEFFIyuyz7RkOb3NaBqQ5lZuA0QepA
MAoGCCqGSM49BAMDA2gAMGUCMETfjPO/HwqReR2CS7p0ZWoD/LHs6hDi422opifH
EUaYLxwGlT9SLdjkVpz0UUOR5wIxAIoGyxGKRHVTpqpGRFiJtQEOOTp/+s1GcxeY
uR2zh/80lQyu9vAFCj6E4AXc+osmRg==
-----END CERTIFICATE-----`
].map(spkiOf);

// 1.3.6.1.4.1.11129.2.1.17, the KeyDescription extension of the leaf
const KEY_DESCRIPTION_OID = Buffer.from('2b06010401d679020111', 'hex');
const ROOT_OF_TRUST = 704;
const APPLICATION_ID = 709;
const SECURITY_LEVELS = ['Software', 'TrustedEnvironment', 'StrongBox'];
const BOOT_STATES = ['Verified', 'SelfSigned', 'Unverified', 'Failed'];

const STATUS_URL = 'https://android.googleapis.com/attestation/status';
const DAY_MS = 24 * 60 * 60 * 1000;

class AttestationError extends Error {}

/** One DER element at `pos`: context class, tag number and contents. */
/* eslint-disable no-bitwise */
function readTlv(buf, pos) {
  let at = pos;
  const first = buf[at];
  at += 1;
  let tag = first & 0x1f;
  if (tag === 0x1f) {
    // high tag numbers, e.g. [704] rootOfTrust
    tag = 0;
    let byte;
    do {
      byte = buf[at];
      at += 1;
      tag = tag * 128 + (byte & 0x7f);
    } while (byte & 0x80);
  }
  let length = buf[at];
  at += 1;
  if (length & 0x80) {
    const bytes = length & 0x7f;
    length = 0;
    for (let i = 0; i < bytes; i += 1) length = length * 256 + buf[at + i];
    at += bytes;
  }
  // also past the end of buf, where the bytes read are undefined
  if (!(at + length <= buf.length)) throw new AttestationError('bad DER');
  return { context: first >> 6 === 2, tag, value: buf.subarray(at, at + length), end: at + length };
}
/* eslint-enable no-bitwise */

function children(buf) {
  const out = [];
  for (let pos = 0; pos < buf.length; pos = out[out.length - 1].end) out.push(readTlv(buf, pos));
  return out;
}

const uint = (tlv) => tlv.value.reduce((n, byte) => n * 256 + byte, 0);
const field = (list, tag) => children(list.value).find((t) => t.context && t.tag === tag);

/** The leaf's KeyDescription: what the secure hardware says about the key and the app. */
function keyDescription(leafDer) {
  const [tbs] = children(readTlv(leafDer, 0).value);
  const extensions = children(tbs.value).find((t) => t.context && t.tag === 3);
  if (!extensions) throw new AttestationError('no extensions');
  const ext = children(children(extensions.value)[0].value)
    .map((e) => children(e.value))
    .find(([oid]) => oid.value.equals(KEY_DESCRIPTION_OID));
  if (!ext) throw new AttestationError('no key description');
  const [, securityLevel, , , challenge, , softwareEnforced, hardwareEnforced] =
    children(readTlv(ext[ext.length - 1].value, 0).value);
  const rootOfTrust = field(hardwareEnforced, ROOT_OF_TRUST);
  const [bootKey, locked, bootState] = rootOfTrust
    ? children(readTlv(rootOfTrust.value, 0).value)
    : [];
  const appId = field(softwareEnforced, APPLICATION_ID);
  let packages = [];
  let digests = [];
  if (appId) {
    const [infos, sigs] = children(readTlv(readTlv(appId.value, 0).value, 0).value);
    packages = children(infos.value).map((info) => children(info.value)[0].value.toString('utf8'));
    digests = children(sigs.value).map((sig) => sig.value.toString('hex'));
  }
  return {
    securityLevel: SECURITY_LEVELS[uint(securityLevel)] || 'Unknown',
    challenge: challenge.value,
    deviceLocked: locked ? locked.value[0] !== 0 : null,
    bootState: bootState ? BOOT_STATES[uint(bootState)] || 'Unknown' : null,
    bootKey: bootKey ? bootKey.value.toString('hex') : null,
    packages,
    digests
  };
}

const serialKey = (serial) => serial.toLowerCase().replace(/^0+/, '');

/**
 * Throws an AttestationError saying what is wrong, or returns the leaf's
 * KeyDescription. The boot state is returned, not judged: a phone with an
 * unlocked bootloader (a custom ROM) still had to be a real phone to sign this.
 * @param {string[]} chain base64 DER, leaf first (KeyStore.getCertificateChain order)
 * @param {{challenge: Buffer, packageName: string, certDigests: string[], revoked?: Set<string>}} expect
 */
function verifyKeyAttestation(chain, { challenge, packageName, certDigests, revoked = new Set() }) {
  if (!Array.isArray(chain) || chain.length < 2 || chain.length > 10) {
    throw new AttestationError('bad chain length');
  }
  let certs;
  try {
    certs = chain.map((b64) => new crypto.X509Certificate(Buffer.from(b64, 'base64')));
  } catch {
    throw new AttestationError('bad certificate');
  }
  // No validity dates: phones ship with factory chains whose certificates have
  // since expired (the 2016 root did in 2026). A leaked key is on Google's
  // revocation list instead.
  certs.forEach((cert, i) => {
    if (i + 1 < certs.length && !cert.verify(certs[i + 1].publicKey)) {
      throw new AttestationError('broken chain');
    }
    if (revoked.has(serialKey(cert.serialNumber))) throw new AttestationError('revoked');
  });
  const root = spkiOf(certs[certs.length - 1]);
  if (!ROOT_KEYS.some((key) => key.equals(root))) throw new AttestationError('not a Google root');
  const description = keyDescription(certs[0].raw);
  if (description.securityLevel !== 'TrustedEnvironment' && description.securityLevel !== 'StrongBox') {
    throw new AttestationError(`security level ${description.securityLevel}`);
  }
  if (!description.challenge.equals(challenge)) throw new AttestationError('wrong challenge');
  if (!description.packages.includes(packageName)) throw new AttestationError('wrong package');
  if (!description.digests.some((d) => certDigests.includes(d))) {
    throw new AttestationError('wrong signing certificate');
  }
  return description;
}

/**
 * Google's list of revoked attestation certificates, fetched once a day. A
 * failed fetch keeps the last list and retries in an hour.
 */
class RevocationList {
  #revoked = new Set();

  #nextFetch = 0;

  #log;

  constructor(log) {
    this.#log = log;
  }

  async get(now = Date.now()) {
    if (now < this.#nextFetch) return this.#revoked;
    this.#nextFetch = now + DAY_MS / 24;
    try {
      const res = await fetch(STATUS_URL, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const { entries } = await res.json();
      this.#revoked = new Set(Object.keys(entries).map(serialKey));
      this.#nextFetch = now + DAY_MS;
    } catch (error) {
      this.#log.warn(`Attestation revocation list fetch failed: ${error.message}`);
    }
    return this.#revoked;
  }
}

module.exports = { verifyKeyAttestation, keyDescription, RevocationList, AttestationError };
