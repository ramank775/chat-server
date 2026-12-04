const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');
const { join } = require('path');
const protobufjs = require('protobufjs');
const {
  EVENT_FLAGS, EnvelopeEvent, SERVER_EVENT_MARKER, dmChannelId, opIdUserBits
} = require('../libs/v3-envelope');
const { sha256 } = require('../helper');
const { startProfileMs, signupWithUsername, bearer } = require('./helpers/profile-ms');

const ServerEventPayload = protobufjs
  .loadSync(join(__dirname, '..', 'proto', 'v3-server-event-payload.proto'))
  .lookupType('vartalap.v3.payload.ServerEventPayload');

describe('REST-write fanout (SYNC_PROTOCOL 10.2)', () => {
  /** @type {Awaited<ReturnType<typeof startProfileMs>>} */
  let app;

  before(async () => {
    app = await startProfileMs('profile_ms_test_fanout');
  });

  after(async () => {
    await app.stop();
  });

  const patch = (accesskey, payload) =>
    app.inject({ method: 'PATCH', url: '/users/me', headers: bearer(accesskey), payload });

  /**
   * The server-event envelopes published since `from`, decoded. Each one is
   * put through the bus codec first: the memory store hands the object back
   * untouched, a real broker does not.
   */
  const emitted = (from) =>
    app.eventStore.events.slice(from).map(({ event, args, key }) => {
      const { envelope, recipients } = EnvelopeEvent.fromBinary(args.toBinary());
      assert.equal(event, 'new-message', 'fanout rides the chat topic');
      assert.ok(envelope.channelId, 'carries a shared channel, or the client drops it');
      assert.equal(key, envelope.channelId, 'partitioned by channel like a chat envelope');
      assert.equal(envelope.payload[0], SERVER_EVENT_MARKER, 'payload is marked server authored');
      assert.equal(envelope.senderUserId, '', 'no user authored this');
      assert.equal(envelope.flags, EVENT_FLAGS, 'class EVENT and SILENT: wakes no one (decisions 218, 220)');
      return {
        recipients,
        channelId: envelope.channelId,
        peer: envelope.peer,
        opId: envelope.opId,
        serverTimestampMs: envelope.serverTimestampMs,
        body: ServerEventPayload.toObject(
          ServerEventPayload.decode(envelope.payload.subarray(1)),
          { defaults: false }
        )
      };
    });

  test('a profile edit reaches every co-member exactly once, and never the editor', async () => {
    const editor = await signupWithUsername(app, { phone: '+919500000001', username: 'editor_one' });
    const peer = await signupWithUsername(app, { phone: '+919500000002', username: 'peer_one' });
    const groupMate = await signupWithUsername(app, {
      phone: '+919500000003',
      username: 'mate_one'
    });
    await signupWithUsername(app, { phone: '+919500000004', username: 'stranger_one' });

    app.stubChannels([
      {
        channel_id: '01efabcd-7000-8000-8abc-000000000000',
        members: [editor.user_id, peer.user_id]
      },
      {
        channel_id: '01efabcd-7000-8000-8abc-000000000001',
        // the same peer in a second channel: still one envelope for them
        members: [
          editor.user_id,
          peer.user_id,
          groupMate.user_id
        ]
      },
      {
        channel_id: '01efabcd-7000-8000-8abc-000000000002',
        members: [peer.user_id, groupMate.user_id]
      }
    ]);

    const from = app.eventStore.events.length;
    const res = await patch(editor.accesskey, { displayName: 'Editor One', statusText: null });
    assert.equal(res.statusCode, 200);

    const events = emitted(from);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0].recipients.sort(), [peer.user_id, groupMate.user_id].sort());
    assert.equal(events[0].body.type, 6, 'PROFILE_EDITED');
    assert.equal(events[0].body.profileEdited.userId, editor.user_id);
    assert.equal(events[0].body.profileEdited.displayName, 'Editor One');
    assert.equal(
      events[0].body.profileEdited.statusText,
      '',
      'present and empty means the field was cleared'
    );
    assert.equal(
      'avatarUrl' in events[0].body.profileEdited,
      false,
      'an untouched field is absent, not empty'
    );
    assert.ok(events[0].serverTimestampMs > 0);
  });

  test('a username change fans UsernameChanged alongside the profile event', async () => {
    const editor = await signupWithUsername(app, { phone: '+919500000005', username: 'editor_two' });
    const peer = await signupWithUsername(app, { phone: '+919500000006', username: 'peer_two' });
    app.stubChannels([
      {
        channel_id: '01efabcd-7000-8000-8abc-000000000004',
        members: [editor.user_id, peer.user_id]
      }
    ]);

    const from = app.eventStore.events.length;
    const res = await patch(editor.accesskey, { username: 'editor_two_b', avatarUrl: 'http://a/b' });
    assert.equal(res.statusCode, 200);

    const events = emitted(from);
    assert.equal(events.length, 2);
    events.forEach((event) => assert.deepEqual(event.recipients, [peer.user_id]));
    assert.equal(events[0].body.type, 6, 'PROFILE_EDITED first');
    assert.equal(events[0].body.profileEdited.avatarUrl, 'http://a/b');
    assert.equal(events[1].body.type, 7, 'then USERNAME_CHANGED');
    assert.deepEqual(events[1].body.usernameChanged.userId, editor.user_id);
    assert.equal(events[1].body.usernameChanged.newUsername, 'editor_two_b');
  });

  test('nothing is emitted without a change, a co-member, or a channel', async () => {
    const editor = await signupWithUsername(app, {
      phone: '+919500000007',
      username: 'editor_three'
    });

    // channel-ms knows of no channel for this user
    app.stubChannels([]);
    let from = app.eventStore.events.length;
    assert.equal((await patch(editor.accesskey, { displayName: 'Alone' })).statusCode, 200);
    assert.deepEqual(emitted(from), []);

    // a channel the editor shares with nobody
    app.stubChannels([
      { channel_id: '01efabcd-7000-8000-8abc-0000000000f1', members: [editor.user_id] }
    ]);
    from = app.eventStore.events.length;
    assert.equal((await patch(editor.accesskey, { displayName: 'Still alone' })).statusCode, 200);
    assert.deepEqual(emitted(from), []);

    // re-sending the username they already hold is a no-op (decision 31)
    const peer = await signupWithUsername(app, { phone: '+919500000008', username: 'peer_three' });
    app.stubChannels([
      {
        channel_id: '01efabcd-7000-8000-8abc-000000000005',
        members: [editor.user_id, peer.user_id]
      }
    ]);
    from = app.eventStore.events.length;
    assert.equal((await patch(editor.accesskey, { username: 'editor_three' })).statusCode, 200);
    assert.deepEqual(emitted(from), []);

    // so is a usernameKey change: nobody else can observe it
    from = app.eventStore.events.length;
    assert.equal((await patch(editor.accesskey, { usernameKey: '1234' })).statusCode, 200);
    assert.deepEqual(emitted(from), []);
  });

  test('a profile edit reaches connections too, addressed 1:1, never across a block', async () => {
    const editor = await signupWithUsername(app, { phone: '+919500000010', username: 'editor_five' });
    const friend = await signupWithUsername(app, { phone: '+919500000011', username: 'friend_five' });
    const mate = await signupWithUsername(app, { phone: '+919500000012', username: 'mate_five' });
    const blocked = await signupWithUsername(app, { phone: '+919500000013', username: 'blocked_five' });
    app.connect(editor, friend);
    app.connect(editor, mate);
    app.connect(editor, blocked);
    app.block(blocked, editor);
    const group = '01efabcd-7000-8000-8abc-000000000006';
    app.stubChannels([{ channel_id: group, members: [editor.user_id, mate.user_id] }]);

    const from = app.eventStore.events.length;
    const res = await patch(editor.accesskey, { avatarUrl: 'http://a/new' });
    assert.equal(res.statusCode, 200);

    const events = emitted(from);
    assert.equal(events.length, 2, 'the group once, the friend once; the blocker never');
    assert.deepEqual(events[0].recipients, [mate.user_id]);
    assert.equal(events[0].channelId, group, 'a co-member hears it on the group, once');
    assert.deepEqual(events[1].recipients, [friend.user_id]);
    assert.equal(events[1].peer, friend.user_id, 'addressed like a 1:1 frame');
    assert.equal(events[1].channelId, dmChannelId(editor.user_id, friend.user_id),
      'the pair\'s derived channel, which the wire leaves to the phone');
    assert.equal(opIdUserBits(events[1].opId), parseInt(editor.user_id, 16),
      'the actor in the op_id: the phone derives the pair\'s channel from it');
    assert.equal(events[1].body.profileEdited.avatarUrl, 'http://a/new');
  });

  test('a channel-ms outage does not fail the edit', async () => {
    const editor = await signupWithUsername(app, {
      phone: '+919500000009',
      username: 'editor_four'
    });
    const original = app.server.channelClient.get;
    app.server.channelClient.get = async () => {
      throw new Error('channel-ms is down');
    };
    const from = app.eventStore.events.length;
    const res = await patch(editor.accesskey, { displayName: 'Written anyway' });
    app.server.channelClient.get = original;

    assert.equal(res.statusCode, 200);
    assert.equal(JSON.parse(res.payload).displayName, 'Written anyway');
    assert.deepEqual(emitted(from), []);
  });

  describe('someone a user looked up and did not find (decision 285)', () => {
    const lookup = (who, ...phones) => app.inject({
      method: 'POST',
      url: '/contacts/lookup',
      headers: bearer(who.accesskey),
      payload: { phoneHashes: phones.map((phone) => sha256(phone)) }
    });
    const findMe = (who, mode, chosen) => app.inject({
      method: 'PUT',
      url: '/users/me/discoverability',
      headers: bearer(who.accesskey),
      payload: chosen ? { mode, phoneHashes: chosen.map((phone) => sha256(phone)) } : { mode }
    });

    test('joins: once they say who may find them, the looker hears CONTACT_JOINED, once', async () => {
      const looker = await signupWithUsername(app, { phone: '+919500000101', username: 'looker_one' });
      const missed = await lookup(looker, '+919500000102');
      assert.deepEqual(JSON.parse(missed.payload).matches, []);
      const joiner = await signupWithUsername(app, { phone: '+919500000102', username: 'joiner_one' });

      let from = app.eventStore.events.length;
      assert.equal((await findMe(joiner, 'everyone')).statusCode, 200);
      const events = emitted(from);
      assert.equal(events.length, 1);
      assert.deepEqual(events[0].recipients, [looker.user_id]);
      assert.equal(events[0].peer, looker.user_id, 'addressed like an invite');
      assert.equal(events[0].channelId, dmChannelId(joiner.user_id, looker.user_id));
      assert.equal(opIdUserBits(events[0].opId), parseInt(joiner.user_id, 16));
      assert.equal(events[0].body.type, 60, 'CONTACT_JOINED');
      assert.deepEqual(events[0].body.contactJoined, { userId: joiner.user_id });

      from = app.eventStore.events.length;
      await findMe(joiner, 'everyone');
      assert.deepEqual(emitted(from), [], 'told once');
      const found = await lookup(looker, '+919500000102');
      assert.equal(JSON.parse(found.payload).matches[0].user_id, joiner.user_id,
        'the lookup the event sets off finds them');
    });

    test('nobody tells no one, chosen only those on the list, everyone the rest', async () => {
      const shy = await signupWithUsername(app, { phone: '+919500000103', username: 'shy_one' });
      await findMe(shy, 'nobody');
      const friend = await signupWithUsername(app, { phone: '+919500000104', username: 'friend_two' });
      const other = await signupWithUsername(app, { phone: '+919500000105', username: 'other_two' });
      // shy has an account already: these are lookups it may not answer
      await lookup(friend, '+919500000103');
      await lookup(other, '+919500000103');

      let from = app.eventStore.events.length;
      await findMe(shy, 'nobody');
      assert.deepEqual(emitted(from), []);

      from = app.eventStore.events.length;
      await findMe(shy, 'chosen', ['+919500000104']);
      assert.deepEqual(emitted(from).map((event) => event.recipients), [[friend.user_id]]);

      from = app.eventStore.events.length;
      await findMe(shy, 'everyone');
      assert.deepEqual(emitted(from).map((event) => event.recipients), [[other.user_id]]);
    });

    test('a deleted account waits for no one', async () => {
      const gone = await signupWithUsername(app, { phone: '+919500000106', username: 'gone_one' });
      const stays = await signupWithUsername(app, { phone: '+919500000107', username: 'stays_one' });
      await lookup(gone, '+919500000108');
      await lookup(stays, '+919500000108');
      const erased = await app.inject({
        method: 'POST',
        url: '/users/me/delete',
        headers: bearer(gone.accesskey),
        payload: { confirmation: 'DELETE gone_one' }
      });
      assert.equal(erased.statusCode, 200);
      const joiner = await signupWithUsername(app, { phone: '+919500000108', username: 'joiner_two' });

      const from = app.eventStore.events.length;
      await findMe(joiner, 'everyone');
      assert.deepEqual(emitted(from).map((event) => event.recipients), [[stays.user_id]]);
    });
  });
});
