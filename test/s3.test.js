const { describe, it, before, after } = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { S3Bucket } = require('@vendor/s3');

const KEYS = { accessKeyId: 'AKID', secretAccessKey: 'se/cr+et', bucket: 'media' };
const now = new Date('2026-12-31T10:11:12Z');

describe('S3 links', () => {
  // the signatures the AWS SDK (3.1197.0) makes for the same requests
  const r2 = new S3Bucket({
    ...KEYS, region: 'auto', endpoint: 'https://acc.r2.cloudflarestorage.com', forcePathStyle: true
  });
  const signature = (url) => new URL(url).searchParams.get('X-Amz-Signature');

  it('signs a download', () => {
    const url = r2.signUrl('GET', 'uploads/message/0b9a-f', { expiresIn: 3600, now });
    assert.ok(url.startsWith('https://acc.r2.cloudflarestorage.com/media/uploads/message/0b9a-f?'));
    assert.equal(signature(url), 'e514a6fd1cf00f2aa27060a7b5b4be1d5ac08e70736077ddf1d90496feca49c5');
  });

  it('signs an upload with its type, length and MD5', () => {
    const url = r2.signUrl('PUT', 'uploads/message/0b9a-f', {
      expiresIn: 3600,
      now,
      headers: {
        'content-type': 'image/jpeg', 'content-length': 9, 'content-md5': 'XrY7u+Ae7tCTyyK7j1rNww=='
      }
    });
    assert.equal(signature(url), 'a35315555dcb52995e19265d45ef9619438b592b269cd9919efde321a7560f98');
  });

  it('signs for AWS itself, with characters that need encoding', () => {
    const aws = new S3Bucket({ ...KEYS, region: 'us-east-1' });
    const url = aws.signUrl('GET', "ü(1)!'*+&=~.jpg", { expiresIn: 3600, now });
    assert.ok(url.startsWith('https://media.s3.us-east-1.amazonaws.com/%C3%BC%281%29%21%27%2A%2B%26%3D~.jpg?'));
    assert.equal(signature(url), '3f8297c6df7b1b77662af0530e343f027088c4416020e1f17d680f32b48bc472');
  });
});

describe('S3 requests of our own', () => {
  let server;
  let bucket;
  let answers;
  let asked;

  before(async () => {
    server = http.createServer((req, res) => {
      asked.push(`${req.method} ${req.url.split('?')[0]}`);
      res.statusCode = answers.shift();
      res.end();
    });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    bucket = new S3Bucket({
      ...KEYS, region: 'auto', endpoint: `http://127.0.0.1:${server.address().port}`, forcePathStyle: true
    });
  });

  after(() => server.close());

  const answering = (...statuses) => { answers = statuses; asked = []; };

  it('tells a stored object from a missing one', async () => {
    answering(200, 404);
    assert.equal(await bucket.exists('a/b'), true);
    assert.equal(await bucket.exists('a/b'), false);
    assert.deepEqual(asked, ['HEAD /media/a/b', 'HEAD /media/a/b']);
  });

  it('tries once more when the store fails, and no more than that', async () => {
    answering(503, 204);
    await bucket.delete('a/b');
    assert.deepEqual(asked, ['DELETE /media/a/b', 'DELETE /media/a/b']);
    answering(503, 503, 204);
    await assert.rejects(bucket.delete('a/b'), /S3 DELETE answered 503/);
    assert.equal(asked.length, 2);
  });

  it('never takes a refusal for an answer', async () => {
    answering(403, 403);
    await assert.rejects(bucket.exists('a/b'), /S3 HEAD answered 403/);
    await assert.rejects(bucket.delete('a/b'), /S3 DELETE answered 403/);
  });
});
