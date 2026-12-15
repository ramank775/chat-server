const { IAuthDB } = require('./auth-db');
const { addMongodbOptions, initMongoClient } = require('../../../../libs/mongo-utils');
const { sha256 } = require('../../../../helper');

const OTP_SESSION_TTL_SEC = 600;
const PROJECTION = { projection: { _id: 0 } };

class MongoAuthDB extends IAuthDB {
  /** @type { import('mongodb').MongoClient } */
  #client;

  /** @type { import('mongodb').Collection } */
  #otpSessions;

  /** @type { import('mongodb').Collection } */
  #sessions;

  #deviceKeys;

  /**
   * Auth Database interface
   * @param {*} context
   */
  constructor(context) {
    super(context);
    this.#client = initMongoClient(context);
  }

  async createOtpSession(session) {
    await this.#otpSessions.insertOne({ ...session });
  }

  async getOtpSession(sessionId) {
    return this.#otpSessions.findOne({ sessionId }, PROJECTION);
  }

  async getActiveOtpSession(phoneKey, deviceId, now) {
    return this.#otpSessions.findOne(
      { phoneKey, deviceId, consumed: false, resendAfter: { $gt: now }, expiresAt: { $gt: now } },
      PROJECTION
    );
  }

  async updateOtpSession(sessionId, updates) {
    return this.#otpSessions.findOneAndUpdate(
      { sessionId },
      { $set: updates },
      { returnDocument: 'after', ...PROJECTION }
    );
  }

  async incrementOtpAttempts(sessionId) {
    return this.#otpSessions.findOneAndUpdate(
      { sessionId },
      { $inc: { attempts: 1 } },
      { returnDocument: 'after', ...PROJECTION }
    );
  }

  async consumeOtpSession(sessionId) {
    return this.#otpSessions.findOneAndUpdate(
      { sessionId, consumed: false },
      { $set: { consumed: true } },
      { returnDocument: 'after', ...PROJECTION }
    );
  }

  async upsertSession(session) {
    const { user_id: userId, deviceId } = session;
    await this.#sessions.replaceOne({ user_id: userId, deviceId }, { ...session }, { upsert: true });
  }

  async setSessionAttestation(userId, deviceId, attestation) {
    await this.#sessions.updateOne({ user_id: userId, deviceId }, { $set: { attestation } });
  }

  async getLiveSessionByAccesskey(accesskey, now) {
    return this.#sessions.findOne(
      { accesskey, revokedAt: null, expiresAt: { $gt: now } },
      PROJECTION
    );
  }

  async rotateSession(refreshTokenHash, deviceId, next, now) {
    return this.#sessions.findOneAndUpdate(
      {
        refreshTokenHash,
        deviceId,
        revokedAt: null,
        refreshTokenExpiresAt: { $gt: now }
      },
      { $set: next },
      { returnDocument: 'after', ...PROJECTION }
    );
  }

  async revokeSessionByAccesskey(accesskey) {
    await this.#sessions.updateOne(
      { accesskey, revokedAt: null },
      { $set: { revokedAt: new Date() } }
    );
  }

  async revokeAllSessions(userId, exceptDeviceId) {
    await this.#sessions.updateMany(
      { user_id: userId, revokedAt: null, ...(exceptDeviceId ? { deviceId: { $ne: exceptDeviceId } } : {}) },
      { $set: { revokedAt: new Date() } }
    );
  }

  async devicesOf(userIds, revokedSince) {
    return this.#sessions
      .find(
        {
          user_id: { $in: userIds },
          $or: [{ revokedAt: null }, { revokedAt: { $gte: revokedSince } }]
        },
        { projection: { _id: 0, user_id: 1, deviceId: 1 } }
      )
      .toArray();
  }

  async getDeviceKeys(userId, deviceId) {
    return this.#deviceKeys.findOne({ user_id: userId, deviceId }, PROJECTION);
  }

  async saveDeviceKeys(record, expectedRevision) {
    if (expectedRevision === null) {
      try {
        await this.#deviceKeys.insertOne({ ...record });
        return true;
      } catch (error) {
        if (error.code === 11000) return false;
        throw error;
      }
    }
    const result = await this.#deviceKeys.replaceOne({
      user_id: record.user_id, deviceId: record.deviceId, revision: expectedRevision
    }, record);
    return result.matchedCount === 1;
  }

  async listDeviceKeys(userId) {
    return this.#deviceKeys.find({ user_id: userId }, PROJECTION).toArray();
  }

  async deleteDeviceKeys(userId, { deviceId, exceptDeviceId } = {}) {
    await this.#deviceKeys.deleteMany({
      user_id: userId,
      ...(deviceId ? { deviceId } : {}),
      ...(exceptDeviceId ? { deviceId: { $ne: exceptDeviceId } } : {})
    });
  }

  async init() {
    await this.#client.connect();
    const db = this.#client.db();
    this.#otpSessions = db.collection('otp_sessions');
    this.#sessions = db.collection('sessions');
    this.#deviceKeys = db.collection('device_keys');
    await this.#deviceKeys.createIndex({ user_id: 1, deviceId: 1 }, { unique: true });
    await this.#otpSessions.createIndex({ sessionId: 1 }, { unique: true });
    // decision 223: a challenge keeps the phone key, never the number. One
    // from before holds a plain number: dropped, its owner asks for a new code.
    await this.#otpSessions.deleteMany({ phone: { $exists: true } });
    await this.#otpSessions.dropIndex('phone_1_deviceId_1').catch((error) => {
      // 26 NamespaceNotFound, 27 IndexNotFound
      if (![26, 27].includes(error.code)) throw error;
    });
    await this.#otpSessions.createIndex({ phoneKey: 1, deviceId: 1 });
    await this.#otpSessions.createIndex(
      { createdAt: 1 },
      { expireAfterSeconds: OTP_SESSION_TTL_SEC }
    );
    await this.#sessions.createIndex({ user_id: 1, deviceId: 1 }, { unique: true });
    await this.#sessions.createIndex({ accesskey: 1 });
    // decision 328: accesskey holds the key's sha256, so a copy of the database
    // signs nobody in. A row from before holds the key itself, a UUID: hashed
    // here, its phone stays signed in.
    const plain = await this.#sessions.find({ accesskey: /^.{36}$/ }).toArray();
    await Promise.all(plain.map(({ _id, accesskey }) =>
      this.#sessions.updateOne({ _id, accesskey }, { $set: { accesskey: sha256(accesskey) } })));
    await this.#sessions.createIndex({ refreshTokenHash: 1 });
  }

  async dispose() {
    await this.#client.close();
  }
}

function addDatabaseOptions(cmd) {
  cmd = addMongodbOptions(cmd);
  return cmd;
}

module.exports = {
  code: 'mongo',
  addOptions: addDatabaseOptions,
  Implementation: MongoAuthDB,
  OTP_SESSION_TTL_SEC
};
