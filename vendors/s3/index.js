const { createHash, createHmac } = require('node:crypto');

/** What the store calls each request, in the link's `x-id` as in the AWS SDK's links. */
const OPERATION = {
  GET: 'GetObject', PUT: 'PutObject', HEAD: 'HeadObject', DELETE: 'DeleteObject'
};

/** Percent-encoding as Signature V4 wants it: everything but A-Z a-z 0-9 - . _ ~ */
const encode = (value) => encodeURIComponent(value)
  .replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/**
 * One bucket of an S3 store (AWS, Cloudflare R2, MinIO), by signed link: a
 * link lets whoever holds it make that one request until it expires. What we
 * need of S3 and no more, so no AWS SDK.
 * https://docs.aws.amazon.com/AmazonS3/latest/API/sigv4-query-string-auth.html
 * No dependencies: Node's crypto and fetch.
 */
class S3Bucket {
  #options;

  #base;

  /**
   * @param {{accessKeyId: string, secretAccessKey: string, region: string, bucket: string,
   *   endpoint?: string, forcePathStyle?: boolean, timeoutMs?: number}} options
   *   endpoint = AWS's own when empty; a bucket name with a dot needs forcePathStyle
   */
  constructor(options) {
    this.#options = { timeoutMs: 10000, ...options };
    this.#base = new URL(options.endpoint || `https://s3.${options.region}.amazonaws.com`);
  }

  /**
   * @param {'GET'|'PUT'|'HEAD'|'DELETE'} method
   * @param {string} key
   * @param {{expiresIn: number, headers?: Object<string, string|number>, now?: Date}} options
   *   expiresIn = seconds; headers = lower case, signed: the store refuses the
   *   request unless it carries exactly these
   * @returns {string}
   */
  signUrl(method, key, { expiresIn, headers = {}, now = new Date() }) {
    const { accessKeyId, secretAccessKey, region, bucket, forcePathStyle } = this.#options;
    const { protocol, host: baseHost, pathname } = this.#base;
    const host = forcePathStyle ? baseHost : `${bucket}.${baseHost}`;
    const path = pathname.replace(/\/$/, '')
      + [...(forcePathStyle ? [bucket] : []), ...key.split('/')].map((part) => `/${encode(part)}`).join('');

    const time = now.toISOString().replace(/[-:]|\.\d{3}/g, '');
    const scope = `${time.slice(0, 8)}/${region}/s3/aws4_request`;
    const signed = Object.entries({ ...headers, host }).sort(([a], [b]) => (a < b ? -1 : 1));
    const names = signed.map(([name]) => name).join(';');
    const query = Object.entries({
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Content-Sha256': 'UNSIGNED-PAYLOAD',
      'X-Amz-Credential': `${accessKeyId}/${scope}`,
      'X-Amz-Date': time,
      'X-Amz-Expires': expiresIn,
      'X-Amz-SignedHeaders': names,
      'x-id': OPERATION[method]
    }).map(([name, value]) => `${name}=${encode(value)}`).join('&');

    const request = [
      method, path, query, ...signed.map(([name, value]) => `${name}:${value}`), '', names, 'UNSIGNED-PAYLOAD'
    ].join('\n');
    const digest = createHash('sha256').update(request).digest('hex');
    const signingKey = scope.split('/').reduce(hmac, `AWS4${secretAccessKey}`);
    const signature = hmac(signingKey, `AWS4-HMAC-SHA256\n${time}\n${scope}\n${digest}`).toString('hex');
    return `${protocol}//${host}${path}?${query}&X-Amz-Signature=${signature}`;
  }

  /** Whether the object is there: a HEAD, no body read. */
  async exists(key) {
    const status = await this.#request('HEAD', key);
    if (status === 404) return false;
    if (status !== 200) throw new Error(`S3 HEAD answered ${status}`);
    return true;
  }

  /** Delete the object. S3 answers a missing key with success too. */
  async delete(key) {
    const status = await this.#request('DELETE', key);
    if (status !== 204 && status !== 200) throw new Error(`S3 DELETE answered ${status}`);
  }

  /** Our own request, tried once more when the store fails or does not answer. */
  async #request(method, key, retries = 1) {
    try {
      const res = await fetch(this.signUrl(method, key, { expiresIn: 900 }), {
        method, signal: AbortSignal.timeout(this.#options.timeoutMs)
      });
      if (res.body) await res.body.cancel();
      if (res.status < 500 || !retries) return res.status;
    } catch (error) {
      if (!retries) throw new Error(`S3 ${method} failed: ${error.cause?.code || error.message}`);
    }
    return this.#request(method, key, retries - 1);
  }
}

module.exports = { S3Bucket };
