const { S3Bucket } = require('@vendor/s3');
const { IMediaStorage } = require('./media-storage');

class S3Storage extends IMediaStorage {
  #options;

  /** @type {S3Bucket} signs the links phones use */
  #bucket;

  /** @type {S3Bucket} for the requests this service makes itself */
  #internal;

  /**
   * @param {options:{}} context
   */
  constructor(context) {
    super(context);
    this.#options = context.options;
  }

  #key({ category, fileId }) {
    return `${this.#options.baseUploadDir}/${category}/${fileId}`;
  }

  /**
   * Get Signed URL
   * @param {{fileId: string; category: string; contentType: string; contentLength?: number; contentMd5?: string; operation: 'upload'|'download'}} payload
   * @returns {Promise<string>}
   */
  async getSignedUrl(payload) {
    const expiresIn = this.#options.urlExpireTime;
    if (payload.operation !== 'upload') {
      return this.#bucket.signUrl('GET', this.#key(payload), { expiresIn });
    }
    // Sign content-type and content-length so an upload url cannot be replayed
    // with another payload type or a larger body than the one we authorized.
    const headers = { 'content-type': payload.contentType };
    if (payload.contentLength) headers['content-length'] = Number(payload.contentLength);
    // Decision 190: the store itself rejects a body whose MD5 differs
    // (S3, R2 and MinIO all check a signed Content-MD5 on PutObject).
    if (payload.contentMd5) headers['content-md5'] = payload.contentMd5;
    return this.#bucket.signUrl('PUT', this.#key(payload), { expiresIn, headers });
  }

  /**
   * Whether the object was stored.
   * @param {{fileId: string; category: string}} payload
   * @returns {Promise<boolean>}
   */
  async exists(payload) {
    return this.#internal.exists(this.#key(payload));
  }

  /**
   * Delete the object.
   * @param {{fileId: string; category: string}} payload
   */
  async delete(payload) {
    await this.#internal.delete(this.#key(payload));
  }

  /**
   * Initialize the file storage instance
   */
  async init() {
    const {
      s3AccessKeyId, s3SecretAccessKey, s3Region, s3BucketName,
      s3Endpoint, s3InternalEndpoint, s3ForcePathStyle
    } = this.#options;
    const bucket = (endpoint) => new S3Bucket({
      accessKeyId: s3AccessKeyId,
      secretAccessKey: s3SecretAccessKey,
      region: s3Region,
      bucket: s3BucketName,
      endpoint,
      forcePathStyle: !!s3ForcePathStyle
    });
    this.#bucket = bucket(s3Endpoint);
    this.#internal = s3InternalEndpoint ? bucket(s3InternalEndpoint) : this.#bucket;
  }

  /** Nothing to close: each request stands alone. */
  async dispose() {
    this.#bucket = null;
    this.#internal = null;
  }
}

function addFileServiceOptions(cmd) {
  cmd.option('--base-upload-dir <upload-dir>', 'base directory for upload', 'uploads');
  cmd.option('--s3-access-key-id <access-key-id>', 's3 access key id');
  cmd.option('--s3-secret-access-key <secret-access-key>', 's3 secret access key');
  cmd.option('--s3-region <region>', 's3 region', 'ap-south-1');
  cmd.option('--url-expire-time <expire-time>', 'pre signed url expire time', (c) => Number(c), 600);
  cmd.option('--s3-bucket-name <bucket-name>', 's3 bucket name');
  cmd.option('--s3-endpoint <endpoint>', 's3 compatible endpoint (eg http://minio:9000), empty for aws');
  cmd.option('--s3-internal-endpoint <endpoint>',
    'where this service itself reaches the store, when it differs from the endpoint signed into urls (a dev stack)');
  cmd.option('--s3-force-path-style', 'use path style bucket addressing (required by minio)', false);
  return cmd;
}

module.exports = {
  code: 's3',
  addOptions: addFileServiceOptions,
  Implementation: S3Storage,
}
