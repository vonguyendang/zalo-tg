import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

process.env.TG_TOKEN ||= 'test-token';
process.env.TG_GROUP_ID ||= '-1001234567890';
process.env.DATA_DIR = path.join(os.tmpdir(), `zalo-tg-store-test-${process.pid}-${Date.now()}`);

const { config } = await import('../src/config.js');
const {
  aliasCache,
  bridgedMediaMetaStore,
  friendsCache,
  groupsCache,
  msgStore,
  pollStore,
  reactionEchoStore,
  reactionEventDedupeStore,
  reactionSummaryStore,
  sentMsgStore,
  store,
  userCache,
} = await import('../src/store.js');

type Quote = Parameters<typeof msgStore.save>[2];
function quote(id: string, zaloId = 'thread-a', threadType: 0 | 1 = 0): Quote {
  return {
    msgId: id,
    cliMsgId: `${id}-cli`,
    uidFrom: 'user-a',
    ts: '1',
    msgType: 'webchat',
    content: 'hello',
    ttl: 0,
    zaloId,
    threadType,
  };
}

test('topic store keeps topic and Zalo indexes one-to-one', () => {
  store.set({ accountId: 'default', topicId: 9101, zaloId: 'za', type: 0, name: 'A' });
  store.set({ accountId: 'default', topicId: 9101, zaloId: 'zb', type: 0, name: 'B' });
  assert.equal(store.getTopicByZalo('default', 'za', 0), undefined);
  assert.equal(store.getTopicByZalo('default', 'zb', 0), 9101);

  store.set({ accountId: 'default', topicId: 9102, zaloId: 'zb', type: 0, name: 'B2' });
  assert.equal(store.getEntryByTopic(9101), undefined);
  assert.equal(store.getEntryByTopic(9102)?.name, 'B2');
});

test('topic store updates names and removes both directions', () => {
  store.set({ accountId: 'default', topicId: 9103, zaloId: 'group-x', type: 1, name: 'Old' });
  store.updateName(9103, 'New');
  assert.equal(store.getEntryByTopic(9103)?.name, 'New');
  assert.equal(store.remove(9103)?.zaloId, 'group-x');
  assert.equal(store.getEntryByTopic(9103), undefined);
  assert.equal(store.getTopicByZalo('default', 'group-x', 1), undefined);
});

test('topic store reload recovers from malformed JSON without throwing', async () => {
  const topicsPath = path.join(config.dataDir, 'topics.json');
  await mkdir(path.dirname(topicsPath), { recursive: true });
  await writeFile(topicsPath, '{broken', 'utf8');
  store.reload();
  assert.deepEqual(store.all(), []);
});

test('msgStore ignores sentinel IDs and deduplicates input IDs', () => {
  const before = msgStore.stats();
  msgStore.save('default', 9201, ['0', '', 'm-9201', 'm-9201'], quote('m-9201'));
  const after = msgStore.stats();
  assert.equal(msgStore.getTgMsgId('default', '0'), undefined);
  assert.equal(msgStore.getTgMsgId('default', 'm-9201'), 9201);
  assert.equal(after.cacheSize, before.cacheSize + 1);
  assert.equal(after.keyOrderLen, before.keyOrderLen + 1);
});

test('msgStore remapping moves reference ownership and removes orphan quote', () => {
  msgStore.save('default', 9202, ['shared-remap'], quote('old'));
  msgStore.save('default', 9203, ['shared-remap'], quote('new'));
  assert.equal(msgStore.getTgMsgId('default', 'shared-remap'), 9203);
  assert.equal(msgStore.getQuote(9202), undefined);
  assert.equal(msgStore.getQuote(9203)?.msgId, 'new');
});

test('msgStore patches echo metadata without losing thread identity', () => {
  msgStore.save('default', 9204, ['echo-id'], quote('placeholder', 'group-echo', 1));
  msgStore.updateQuoteFromEcho(9204, {
    msgId: 'real-id',
    cliMsgId: 'real-cli',
    msgType: 'chat.photo',
    content: { href: 'https://x' },
  });
  assert.deepEqual(msgStore.getQuote(9204), {
    ...quote('placeholder', 'group-echo', 1),
    msgId: 'real-id',
    cliMsgId: 'real-cli',
    msgType: 'chat.photo',
    content: { href: 'https://x' },
  });
});

test('userCache resolves names case- and diacritic-insensitively', () => {
  userCache.save('u-store-1', 'Đặng Mỹ Linh');
  assert.equal(userCache.resolveByName('dang my linh'), 'u-store-1');
  assert.equal(userCache.resolveByName('ĐẶNG   MỸ LINH'), 'u-store-1');
});

test('userCache removes stale global reverse lookup after rename', () => {
  userCache.save('u-store-2', 'Tên Cũ');
  userCache.save('u-store-2', 'Tên Mới');
  assert.equal(userCache.resolveByName('Tên Cũ'), undefined);
  assert.equal(userCache.resolveByName('Tên Mới'), 'u-store-2');
});

test('userCache removes stale group-scoped reverse lookup after rename', () => {
  userCache.save('u-store-3', 'Tên toàn cục');
  userCache.saveForGroup('u-store-3', 'Biệt danh cũ', 'g-store');
  userCache.saveForGroup('u-store-3', 'Biệt danh mới', 'g-store');
  assert.equal(userCache.resolveByNameInGroup('Biệt danh cũ', 'g-store'), undefined);
  assert.equal(userCache.resolveByNameInGroup('Biệt danh mới', 'g-store'), 'u-store-3');
  assert.equal(userCache.getNameInGroup('u-store-3', 'g-store'), 'Biệt danh mới');
});

test('group-scoped names do not overwrite an existing contact-book name', () => {
  userCache.save('u-store-4', 'Tên danh bạ');
  userCache.saveForGroup('u-store-4', 'Tên trong nhóm', 'g-store-2');
  assert.equal(userCache.getName('u-store-4'), 'Tên danh bạ');
  assert.equal(userCache.getNameInGroup('u-store-4', 'g-store-2'), 'Tên trong nhóm');
});

test('aliasCache removes stale reverse lookup when an alias changes', () => {
  aliasCache.merge([{ userId: 'alias-u', alias: 'Alias Cũ' }]);
  aliasCache.merge([{ userId: 'alias-u', alias: 'Alias Mới' }]);
  assert.equal(aliasCache.resolveByAlias('Alias Cũ'), undefined);
  assert.equal(aliasCache.resolveByAlias('alias moi'), 'alias-u');
  assert.equal(aliasCache.label('alias-u', 'Tên thật'), 'Alias Mới (Tên thật)');
});

test('friendsCache searches aliases and real names without diacritics', () => {
  friendsCache.set([
    { userId: 'f1', displayName: 'Nguyễn Văn A', alias: 'Anh Cả' },
    { userId: 'f2', displayName: 'Trần Thị B' },
  ]);
  assert.equal(friendsCache.search('anh ca')[0]?.userId, 'f1');
  assert.equal(friendsCache.search('tran thi')[0]?.userId, 'f2');
  assert.equal(friendsCache.get('f2')?.displayName, 'Trần Thị B');
  assert.equal(friendsCache.isFresh(), true);
});

test('groupsCache searches names without diacritics and respects limit', () => {
  groupsCache.set([
    { groupId: 'g1', name: 'Nhóm Một', totalMember: 2 },
    { groupId: 'g2', name: 'Nhóm Hai', totalMember: 3 },
  ]);
  assert.deepEqual(groupsCache.search('nhom', 1).map(g => g.groupId), ['g1']);
  assert.equal(groupsCache.isFresh(), true);
});

test('sentMsgStore clears stale reverse IDs when an entry is replaced', () => {
  sentMsgStore.save(9301, { accountId: 'default', msgIds: ['z-old'], zaloId: 'peer', threadType: 0 });
  sentMsgStore.save(9301, { accountId: 'default', msgIds: ['z-new'], zaloId: 'peer', threadType: 0 });
  assert.equal(sentMsgStore.getByZaloMsgId('default', 'z-old'), undefined);
  assert.equal(sentMsgStore.getByZaloMsgId('default', 'z-new'), 9301);
});

test('sentMsgStore reference-counts concurrent in-flight sends', () => {
  sentMsgStore.markSending('default', 'peer-concurrent');
  sentMsgStore.markSending('default', 'peer-concurrent');
  sentMsgStore.unmarkSending('default', 'peer-concurrent');
  assert.equal(sentMsgStore.isSendingTo('default', 'peer-concurrent'), true);
  sentMsgStore.unmarkSending('default', 'peer-concurrent');
  assert.equal(sentMsgStore.isSendingTo('default', 'peer-concurrent'), false);
});

test('bridgedMediaMetaStore stores and retrieves metadata by zaloMsgId without modifying captions', () => {
  bridgedMediaMetaStore.set(123456, { zlType: 'tg_anim_sticker' });
  bridgedMediaMetaStore.set('789012', { vidUrl: 'https://cdn.example.com/video.mp4' });
  assert.deepEqual(bridgedMediaMetaStore.get('123456'), { zlType: 'tg_anim_sticker' });
  assert.deepEqual(bridgedMediaMetaStore.get(789012), { vidUrl: 'https://cdn.example.com/video.mp4' });
  assert.equal(bridgedMediaMetaStore.get(undefined), undefined);
  assert.equal(bridgedMediaMetaStore.get('0'), undefined);
});

test('reactionEchoStore consumes exactly the number of marked echoes', () => {
  reactionEchoStore.mark('g', 'm', '/-heart');
  reactionEchoStore.mark('g', 'm', '/-heart');
  assert.equal(reactionEchoStore.consume('g', 'm', '/-heart'), true);
  assert.equal(reactionEchoStore.consume('g', 'm', '/-heart'), true);
  assert.equal(reactionEchoStore.consume('g', 'm', '/-heart'), false);
});

test('reactionEventDedupeStore normalizes target order and actor names', () => {
  const first = reactionEventDedupeStore.isDuplicateZaloInbound({
    zaloId: 'g-dedupe',
    targetMsgIds: ['b', 'a', 'a'],
    icon: '/-heart',
    actorName: '  Nguyễn   A ',
  });
  const second = reactionEventDedupeStore.isDuplicateZaloInbound({
    zaloId: 'g-dedupe',
    targetMsgIds: ['a', 'b'],
    icon: '/-heart',
    actorName: 'nguyễn a',
  });
  assert.equal(first, false);
  assert.equal(second, true);
});

test('reactionSummaryStore does not duplicate the same actor per emoji', () => {
  const entry = reactionSummaryStore.upsert(9401, '❤️', 'Alice');
  reactionSummaryStore.upsert(9401, '❤️', 'Alice');
  reactionSummaryStore.upsert(9401, '👍', 'Bob');
  assert.equal(reactionSummaryStore.buildText(entry), '❤️ Alice  👍 Bob');
});

test('pollStore removes stale Telegram and UUID indexes when a poll is replaced', () => {
  pollStore.save({
    pollId: 9501,
    zaloGroupId: 'g',
    tgPollMsgId: 9511,
    tgPollUUID: 'uuid-old',
    tgScoreMsgId: 9521,
    tgThreadId: 9531,
    options: [{ option_id: 1, content: 'A' }],
  });
  pollStore.save({
    pollId: 9501,
    zaloGroupId: 'g',
    tgPollMsgId: 9512,
    tgPollUUID: 'uuid-new',
    tgScoreMsgId: 9522,
    tgThreadId: 9531,
    options: [{ option_id: 1, content: 'A' }],
  });
  assert.equal(pollStore.getByTgMsgId(9511), undefined);
  assert.equal(pollStore.getByTgPollUUID('uuid-old'), undefined);
  assert.equal(pollStore.getByTgMsgId(9512)?.pollId, 9501);
  assert.equal(pollStore.getByTgPollUUID('uuid-new')?.pollId, 9501);
});

test('debounced msgStore persistence writes a gzip payload', async () => {
  msgStore.save('default', 9601, ['persist-id'], quote('persist-id'));
  await new Promise(resolve => setTimeout(resolve, 1200));
  const data = await readFile(path.join(config.dataDir, 'msg-map.json'));
  assert.equal(data[0], 0x1f);
  assert.equal(data[1], 0x8b);
});
