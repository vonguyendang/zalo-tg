import { ThreadType, FriendEventType } from 'zca-js';
import { createReadStream } from 'fs';
import path from 'path';
import QRCode from 'qrcode';

import type { ZaloAPI, ZaloMessage, ZaloMediaContent, ZaloGroupInfoResponse } from './types.js';
import { appGetGroupInfo, appGetGroupMembersInfo, appGetFriendProfilesV2, loadAppSession } from './appApi.js';
import { ZALO_MSG_TYPES } from './types.js';
import { store, accountAliasStore } from '../store.js';
import { tgBot } from '../telegram/bot.js';
import { config } from '../config.js';
import { downloadToTemp, cleanTemp, convertToOgg, convertSpriteSheetToWebm, convertImageToWebpSticker, convertMp4ToWebmSticker } from '../utils/media.js';
import { applyZaloMarkupHtml, formatGroupMsgHtml, formatGroupMsg, groupCaption, topicName, truncate, escapeHtml } from '../utils/format.js';
import { extractHiddenData } from '../utils/steganography.js';
import { maybeAutoReply } from './autoReply.js';
import type { ZaloStyle } from '../utils/format.js';
import { msgStore, userCache, pollStore, sentMsgStore, zaloAlbumStore, reactionEchoStore, reactionSummaryStore, reactionEventDedupeStore, aliasCache, friendsCache, recentlyRecalledMsgIds, bridgedMediaMetaStore, type ZaloQuoteData } from '../store.js';
import { tgTextQueue, tgMediaQueueUrgent } from '../utils/tgQueue.js';
import { syncGroupHistory } from './historySync.js';

// Proxy that routes every tg.* call through the rate-limit queue
// so 429 errors are auto-retried instead of crashing the process.
const MEDIA_METHODS = new Set([
  'sendPhoto', 'sendVideo', 'sendDocument', 'sendAudio', 
  'sendVoice', 'sendAnimation', 'sendMediaGroup', 'sendSticker'
]);

const tg = new Proxy(tgBot.telegram, {
  get(target, prop: string) {
    const orig = (target as unknown as Record<string, unknown>)[prop];
    if (typeof orig !== 'function') return orig;
    return (...args: unknown[]) => {
      // In local mode, ALL API calls use local server. We pass true to isLocalApi.
      if (MEDIA_METHODS.has(prop)) {
        return tgMediaQueueUrgent(() => (orig as (...a: unknown[]) => Promise<unknown>).apply(target, args));
      } else {
        return tgTextQueue(() => (orig as (...a: unknown[]) => Promise<unknown>).apply(target, args));
      }
    };
  },
}) as typeof tgBot.telegram;

// ── Bank card HTML parser ────────────────────────────────────────────────────
interface BankCardInfo {
  bankName: string;
  accountNumber: string;
  holderName?: string;
  vietqr: string;
}

function parseBankCardHtml(html: string): BankCardInfo | null {
  const ptags = [...html.matchAll(/<p[^>]*>([^<]+)<\/p>/g)]
    .map(m => m[1].trim()).filter(t => t.length > 0);

  const normalised = html.replace(/&amp;/g, '&');
  const contentMatch = normalised.match(/content=([^&"< ]+)/);
  if (!contentMatch) return null;
  const vietqr = decodeURIComponent(contentMatch[1]);

  // p-tag order from Zalo HTML: [BIN, BankName, AccountNumber, HolderName?, ...]
  const numericTags = ptags.filter(t => /^\d+$/.test(t));
  const textTags = ptags.filter(t => !/^\d+$/.test(t));

  const accountNumber = numericTags.find(t => t.length !== 6) ?? numericTags[1] ?? numericTags[0] ?? '';
  const bankName = textTags[0] ?? '';
  const holderName = textTags[1]?.trim() || undefined;

  if (!vietqr) return null;
  return { bankName, accountNumber, holderName, vietqr };
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Fetch group member list and populate `userCache` so mention resolution works
 * immediately even before any group message is received.
 */
let _userInfoRateLimitUntil = 0;

async function populateGroupMemberCache(api: ZaloAPI, groupId: string): Promise<void> {
  try {
    const hasAppSession = Boolean(loadAppSession());
    let groupData = hasAppSession ? await appGetGroupInfo(groupId) : null;
    if (groupData) {
      console.log(`[API][APP] getGroupInfo group=${groupId} source=populateGroupMemberCache`);
    }

    if (!groupData) {
      if (hasAppSession) {
        console.log(`[API][WEB] getGroupInfo group=${groupId} source=populateGroupMemberCache fallback=app_empty`);
      }
      const info = await api.getGroupInfo(groupId) as {
        gridInfoMap?: Record<string, {
          memVerList?: string[];
          currentMems?: Array<{ id: string; dName?: string; zaloName?: string }>;
          totalMember?: number;
          hasMoreMember?: number;
        }>;
      };
      groupData = info?.gridInfoMap?.[groupId] ?? null;
    }

    if (!groupData) {
      console.warn(`[Zalo] getGroupInfo: no data for group ${groupId}`);
      return;
    }

    const knownNames = new Map<string, string>();
    for (const m of (groupData.currentMems ?? [])) {
      const name = m.dName?.trim() || m.zaloName?.trim();
      if (m.id && name) knownNames.set(m.id, name);
    }

    // memVerList entries are "uid_version" — extract all UIDs
    const allUids = (groupData.memVerList ?? [])
      .map(s => s.split('_')[0])
      .filter(Boolean);

    if (allUids.length === 0) {
      console.warn(`[Zalo] group ${groupId}: empty memVerList (totalMember=${groupData.totalMember})`);
      return;
    }

    // Save immediately for members already covered by currentMems
    let saved = 0;
    for (const uid of allUids) {
      const name = knownNames.get(uid);
      if (name) { userCache.saveForGroup(uid, name, groupId); saved++; }
    }

    const missingUids = allUids.filter(uid => !knownNames.has(uid));
    if (missingUids.length > 0) {
      let stillMissingAfterApp: string[] = missingUids;

      if (hasAppSession) {
        const appNames = await appGetGroupMembersInfo(missingUids).catch(() => null);
        if (appNames) {
          console.log(
            `[API][APP] getGroupMembersInfo group=${groupId} source=populateGroupMemberCache requested=${missingUids.length} resolved=${appNames.size}`,
          );
        } else {
          console.log(`[API][APP] getGroupMembersInfo group=${groupId} source=populateGroupMemberCache unavailable`);
        }
        const stillMissing: string[] = [];

        for (const uid of missingUids) {
          const name = appNames?.get(uid);
          if (name) { userCache.saveForGroup(uid, name, groupId); saved++; }
          else stillMissing.push(uid);
        }

        stillMissingAfterApp = [];
        if (stillMissing.length > 0) {
          const BATCH = 50;
          for (let i = 0; i < stillMissing.length; i += BATCH) {
            if (i > 0) await new Promise(r => setTimeout(r, 3000));
            const batch = stillMissing.slice(i, i + BATCH);
            const profiles = await appGetFriendProfilesV2(batch, {
              phonebookVersion: 0,
              language: 'vi',
              showOnlineStatus: false,
            }).catch(() => null);
            if (profiles) {
              console.log(
                `[API][APP] getFriendProfilesV2 group=${groupId} source=populateGroupMemberCache batch=${batch.length} resolved=${profiles.size}`,
              );
            }

            for (const uid of batch) {
              const p = profiles?.get(uid);
              const name = p?.displayName?.trim() || p?.zaloName?.trim();
              if (uid && name) { userCache.saveForGroup(uid, name, groupId); saved++; }
              else stillMissingAfterApp.push(uid);
            }
          }
        }
      }

      // Final fallback: zca-js getUserInfo (web API)
      // Only do this if the missing count is reasonably small to avoid immediate rate-limiting,
      // and only if we are not currently rate-limited.
      if (stillMissingAfterApp.length > 0 && stillMissingAfterApp.length <= 200) {
        const BATCH = 50;
        for (let i = 0; i < stillMissingAfterApp.length; i += BATCH) {
          if (Date.now() < _userInfoRateLimitUntil) {
            console.log(`[Zalo] Skipping getUserInfo batch for ${groupId} due to rate limit`);
            break;
          }
          if (i > 0) await new Promise(r => setTimeout(r, 3000));
          const batch = stillMissingAfterApp.slice(i, i + BATCH);
          try {
            console.log(
              `[API][WEB] getUserInfo group=${groupId} source=populateGroupMemberCache batch=${batch.length} fallback=app_unresolved`,
            );
            const resp = await api.getUserInfo(batch) as {
              changed_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
              unchanged_profiles?: Record<string, unknown>;
            };
            const profiles = resp?.changed_profiles ?? {};
            const unchanged = resp?.unchanged_profiles ?? {};
            for (const uid of batch) {
              const uidKey = uid.includes('_') ? uid : uid + '_0';
              const p = (profiles[uidKey] ?? profiles[uid] ?? unchanged[uidKey] ?? unchanged[uid]) as
                { displayName?: string; zaloName?: string } | undefined;
              const name = p?.displayName?.trim() || p?.zaloName?.trim();
              if (uid && name) { userCache.saveForGroup(uid, name, groupId); saved++; }
            }
          } catch (batchErr) {
            const errMsg = batchErr instanceof Error ? batchErr.message : String(batchErr);
            console.warn(`[Zalo] getUserInfo batch failed for ${groupId}:`, errMsg);
            if (errMsg.includes('Vượt quá số request') || errMsg.includes('221')) {
              _userInfoRateLimitUntil = Date.now() + 10 * 60 * 1000; // 10 minutes
              break; // Abort remaining batches for this group to avoid extending the rate-limit ban
            }
          }
        }
      } else if (stillMissingAfterApp.length > 200) {
        console.log(`[Zalo] Skipping web API fallback for ${groupId} because missing count (${stillMissingAfterApp.length}) is too high`);
      }
    }

    console.log(`[Zalo] Cached ${saved}/${allUids.length} members for group ${groupId}` +
      (missingUids.length ? ` (currentMems: ${knownNames.size}, extra fetch: ${missingUids.length})` : ' (all from currentMems)'));
  } catch (err) {
    console.warn(`[Zalo] populateGroupMemberCache failed for ${groupId}:`, err);
  }
}

// ── Group info cache (avoid repeated getGroupInfo on every message) ───────────
interface GroupInfoEntry { name: string; avt?: string; ts: number }
const _groupInfoCache = new Map<string, GroupInfoEntry>();
const GROUP_INFO_TTL = 5 * 60 * 1000; // 5 min

async function getCachedGroupInfo(
  api: ZaloAPI,
  zaloId: string,
): Promise<{ name?: string; avt?: string }> {
  const hit = _groupInfoCache.get(zaloId);
  if (hit && Date.now() - hit.ts < GROUP_INFO_TTL) return hit;
  try {
    const info = await api.getGroupInfo(zaloId) as ZaloGroupInfoResponse;
    const entry: GroupInfoEntry = {
      name: info?.gridInfoMap?.[zaloId]?.name ?? '',
      avt: info?.gridInfoMap?.[zaloId]?.avt,
      ts: Date.now(),
    };
    _groupInfoCache.set(zaloId, entry);
    return entry;
  } catch { return {}; }
}

// ── Muted group cache (avoid repeated getMute on every message) ───────────────
interface ZaloMuteEntry {
  id: string;
  duration: number;
  startTime: number;
  systemTime?: number;
  currentTime?: number;
}

const MUTED_GROUPS_TTL = 60 * 1000; // 1 min
let _mutedGroupsCache: { ids: Set<string>; ts: number } | null = null;

function isActiveMute(entry: ZaloMuteEntry): boolean {
  if (entry.duration === -1) return true;
  if (entry.duration <= 0) return false;

  const now = entry.currentTime ?? entry.systemTime ?? Math.floor(Date.now() / 1000);
  const expiresAt = entry.startTime + entry.duration;
  return now < expiresAt;
}

async function isMutedZaloGroup(api: ZaloAPI, groupId: string): Promise<boolean> {
  if (!config.zalo.skipMutedGroups) return false;

  const cached = _mutedGroupsCache;
  if (cached && Date.now() - cached.ts < MUTED_GROUPS_TTL) {
    return cached.ids.has(groupId);
  }

  try {
    const muteInfo = await api.getMute() as { groupChatEntries?: ZaloMuteEntry[] };
    const mutedIds = new Set(
      (muteInfo.groupChatEntries ?? [])
        .filter(isActiveMute)
        .map(entry => String(entry.id)),
    );
    _mutedGroupsCache = { ids: mutedIds, ts: Date.now() };
    return mutedIds.has(groupId);
  } catch (err) {
    console.warn('[Zalo→TG] Failed to check muted Zalo groups; forwarding message:', err);
    return false;
  }
}

// In-flight topic creation promises — prevents duplicate topic creation when
// many messages arrive concurrently for the same conversation (e.g. 20-photo album).
const _pendingTopics = new Map<string, Promise<number>>();
const _pendingUserNameLookups = new Map<string, Promise<string>>();

async function resolveUserDisplayName(api: ZaloAPI, uid: string | undefined, fallback = 'ai đó'): Promise<string> {
  const cleanUid = uid?.trim();
  if (!cleanUid) {
    console.log(`[NameResolve][ZALO] uid=<empty> source=fallback_input name="${fallback}"`);
    return fallback;
  }

  const finalize = (source: string, rawName: string): string => {
    const name = rawName.trim();
    console.log(`[NameResolve][ZALO] uid=${cleanUid} source=${source} name="${name}"`);
    return name;
  };

  const friend = friendsCache.get(cleanUid);
  const friendAlias = friend?.alias?.trim();
  if (friendAlias) return finalize('friendsCache.alias', friendAlias);

  const friendDisplayName = friend?.displayName?.trim();
  if (friendDisplayName) return finalize('friendsCache.displayName', friendDisplayName);

  const aliasName = aliasCache.get(cleanUid)?.trim();
  if (aliasName) return finalize('aliasCache', aliasName);

  const cached = userCache.getName(cleanUid)?.trim();
  if (cached) return finalize('userCache', cached);

  const inFlight = _pendingUserNameLookups.get(cleanUid);
  if (inFlight) {
    console.log(`[NameResolve][ZALO] uid=${cleanUid} source=inflight_reuse`);
    return inFlight;
  }

  const lookup = (async (): Promise<string> => {
    try {
      const names = await appGetGroupMembersInfo([cleanUid]);
      const appName = names?.get(cleanUid)?.trim();
      if (appName) {
        console.log(`[API][APP] getGroupMembersInfo uid=${cleanUid} source=resolveUserDisplayName`);
        userCache.save(cleanUid, appName);
        return finalize('app.getGroupMembersInfo', appName);
      }
    } catch (err) {
      console.warn(`[Zalo] app member lookup failed for ${cleanUid}:`, err);
    }

    try {
      const profiles = await appGetFriendProfilesV2([cleanUid], {
        phonebookVersion: 0,
        language: 'vi',
        showOnlineStatus: false,
      });
      const p = profiles?.get(cleanUid);
      const appName = p?.displayName?.trim() || p?.zaloName?.trim();
      if (appName) {
        console.log(`[API][APP] getFriendProfilesV2 uid=${cleanUid} source=resolveUserDisplayName`);
        userCache.save(cleanUid, appName);
        return finalize('app.getFriendProfilesV2', appName);
      }
    } catch (err) {
      console.warn(`[Zalo] app profile lookup failed for ${cleanUid}:`, err);
    }

    if (Date.now() < _userInfoRateLimitUntil) {
      return (fallback && fallback !== 'ai đó') ? fallback : (cleanUid || fallback);
    }

    try {
      console.log(`[API][WEB] getUserInfo uid=${cleanUid} source=resolveUserDisplayName fallback=app_empty`);
      const resp = await api.getUserInfo(cleanUid) as {
        changed_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
        unchanged_profiles?: Record<string, { displayName?: string; zaloName?: string }>;
      };
      // API appends "_0" to bare UIDs before sending, so the response key is "uid_0"
      const uidKey = cleanUid.includes('_') ? cleanUid : `${cleanUid}_0`;
      const profile =
        resp?.changed_profiles?.[uidKey] ??
        resp?.changed_profiles?.[cleanUid] ??
        resp?.unchanged_profiles?.[uidKey] ??
        resp?.unchanged_profiles?.[cleanUid];
      const name = profile?.displayName?.trim() || profile?.zaloName?.trim();
      if (name) {
        console.log(`[API][WEB] getUserInfo uid=${cleanUid} source=resolveUserDisplayName resolved`);
        userCache.save(cleanUid, name);
        return finalize('web.getUserInfo', name);
      }
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      if (errMsg.includes('Vượt quá số request') || errMsg.includes('221')) {
        _userInfoRateLimitUntil = Date.now() + 10 * 60 * 1000; // 10 mins
        console.warn(`[Zalo] resolveUserDisplayName rate-limited for ${cleanUid}`);
      } else {
        console.warn(`[Zalo] resolveUserDisplayName failed for ${cleanUid}:`, errMsg);
      }
    }

    // Prefer the caller-supplied fallback (e.g. senderName from message data)
    // over the raw UID — only use UID when no real name is available at all.
    return finalize('fallback', (fallback && fallback !== 'ai đó') ? fallback : (cleanUid || fallback));
  })();

  _pendingUserNameLookups.set(cleanUid, lookup);
  try {
    return await lookup;
  } finally {
    if (_pendingUserNameLookups.get(cleanUid) === lookup) {
      _pendingUserNameLookups.delete(cleanUid);
    }
  }
}

async function maybeRenameExistingDmTopic(
  topicId: number,
  zaloId: string,
  displayName: string,
  accountName: string,
): Promise<void> {
  const entry = store.getEntryByTopic(topicId);
  if (!entry || entry.type !== ThreadType.User || entry.name === displayName) return;

  const alias = (entry.accountId ? accountAliasStore.get(entry.accountId) : undefined) || accountName;
  const nextName = `[${alias}] ` + topicName(displayName, ThreadType.User);
  try {
    await tg.editForumTopic(config.telegram.groupId, topicId, { name: nextName });
    store.updateName(topicId, displayName);
    console.log(`[Zalo→TG] Renamed DM topic for ${zaloId}: "${entry.name}" → "${displayName}" (with prefix)`);
  } catch (err) {
    if (isTopicDeletedError(err)) throw err;
    if (String(err).includes('TOPIC_NOT_MODIFIED')) {
      store.updateName(topicId, displayName);
      return;
    }
    console.warn(`[Zalo→TG] Failed to rename DM topic ${topicId} for ${zaloId}:`, err);
  }
}

async function getOrCreateTopic(
  api: ZaloAPI,
  accountId: string,
  accountName: string,
  zaloId: string,
  type: 0 | 1,
  displayName: string,
  avatarUrl?: string,
  forceRecreate = false,
): Promise<number> {
  if (!forceRecreate) {
    const existing = store.getTopicByZalo(accountId, zaloId, type);
    if (existing !== undefined) {
      await maybeRenameExistingDmTopic(existing, zaloId, displayName, accountName);
      return existing;
    }
  }

  const pendingKey = `${accountId}:${type}:${zaloId}`;
  const inFlight = _pendingTopics.get(pendingKey);
  if (inFlight) return inFlight;

  const promise = _doCreateTopic(api, accountId, accountName, zaloId, type, displayName, avatarUrl)
    .finally(() => _pendingTopics.delete(pendingKey));
  _pendingTopics.set(pendingKey, promise);
  return promise;
}

/**
 * Check if a TG API error means the topic/thread was deleted.
 * If so, remove the stale mapping and re-throw so the caller can recreate.
 */
function isTopicDeletedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('message thread not found') || msg.includes('TOPIC_CLOSED') || msg.includes('thread not found');
}

/**
 * Wrapper around a TG send call: if it fails because the topic was deleted,
 * remove stale mapping, recreate the topic, and retry once.
 */
async function sendWithTopicRecovery<T>(
  api: ZaloAPI,
  accountId: string,
  accountName: string,
  zaloId: string,
  type: 0 | 1,
  displayName: string,
  avatarUrl: string | undefined,
  sendFn: (topicId: number) => Promise<T>,
  currentTopicId: number,
): Promise<T> {
  try {
    return await sendFn(currentTopicId);
  } catch (err) {
    if (!isTopicDeletedError(err)) throw err;
    console.warn(`[Zalo→TG] Topic ${currentTopicId} deleted — removing mapping and recreating for ${zaloId}`);
    store.remove(currentTopicId);
    const newTopicId = await getOrCreateTopic(api, accountId, accountName, zaloId, type, displayName, avatarUrl, true);
    return sendFn(newTopicId);
  }
}


async function _doCreateTopic(api: ZaloAPI, accountId: string, accountName: string, zaloId: string, type: 0 | 1, displayName: string, avatarUrl?: string): Promise<number> {
  // Re-check after acquiring "lock" — another concurrent call may have finished
  const existing = store.getTopicByZalo(accountId, zaloId, type);
  if (existing !== undefined) return existing;

  const alias = accountAliasStore.get(accountId) || accountName;
  const name = `[${alias}] ` + topicName(displayName, type);
  const color = type === ThreadType.Group ? 0xFF93B2 : 0x6FB9F0;

  let topic: { message_thread_id: number } | null = null;
  try {
    let retries = 0;
    while (retries < 5) {
      try {
        topic = await tg.createForumTopic(
          config.telegram.groupId,
          name,
          { icon_color: color },
        );
        break;
      } catch (err: unknown) {
        const e = err as { response?: { error_code?: number; parameters?: { retry_after?: number } } };
        if (e.response?.error_code === 429) {
          const retryAfter = (e.response.parameters?.retry_after ?? 5) + 1;
          console.warn(`[Zalo→TG] Rate limited creating topic "${name}". Retrying in ${retryAfter}s...`);
          await new Promise(r => setTimeout(r, retryAfter * 1000));
          retries++;
          continue;
        }
        throw err;
      }
    }
    if (!topic) {
      throw new Error('Too Many Requests: failed to create topic after 5 retries');
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`[Zalo→TG] Cannot create topic for "${name}" (zaloId=${zaloId}): ${msg}. Falling back to General topic.`);
    const fallbackId = 1;
    store.set({ topicId: fallbackId, accountId, zaloId, type, name: displayName });
    return fallbackId;
  }

  const topicId = topic.message_thread_id;
  store.set({ topicId, accountId, zaloId, type, name: displayName });
  console.log(`[Zalo→TG] New topic: "${name}" (topicId=${topicId})`);

  // Pin group avatar as the first message in the topic
  if (type === 1 /* Group */ && avatarUrl) {
    try {
      const localPath = await downloadToTemp(avatarUrl, `avatar_${Date.now()}.jpg`);
      const avatarMsg = await tg.sendPhoto(
        config.telegram.groupId,
        'file://' + localPath,
        {
          ...(topicId > 1 ? { message_thread_id: topicId } : {}),
          caption: `🖼 Ảnh đại diện nhóm <b>${escapeHtml(displayName)}</b>`,
          parse_mode: 'HTML',
        },
      );
      await cleanTemp(localPath);
      try {
        await tg.pinChatMessage(config.telegram.groupId, avatarMsg.message_id, { disable_notification: true });
      } catch { /* pinning requires admin rights */ }
    } catch (avatarErr) {
      console.warn(`[Zalo→TG] Failed to pin group avatar for ${displayName}:`, avatarErr);
    }
  }

  // Auto-sync group history khi tạo topic mới (nếu được bật)
  if (type === 1 /* Group */ && config.zalo.historyAutoSync) {
    // Chạy trong background, không block tin nhắn đang đến
    void syncGroupHistory(api, zaloId, topicId, accountId).catch(err =>
      console.warn(`[Zalo→TG] Auto history sync failed for group=${zaloId}:`, err),
    );
  }

  return topicId;
}

/**
 * Parse `content` field which is either a JSON string, a plain string, or
 * already an object. Returns a normalised `ZaloMediaContent` object.
 */
function parseContent(raw: string | ZaloMediaContent | Record<string, unknown>): {
  text: string | null;
  media: ZaloMediaContent;
} {
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as ZaloMediaContent;
      return { text: null, media: parsed };
    } catch {
      // plain text string
      return { text: raw, media: {} };
    }
  }
  return { text: null, media: raw as ZaloMediaContent };
}

// ── Poll helpers ─────────────────────────────────────────────────────────────

import type { PollOptions } from 'zca-js';

function buildScoreText(header: string, options: Pick<PollOptions, 'content' | 'votes'>[], closed: boolean): string {
  const total = options.reduce((s, o) => s + (o.votes ?? 0), 0);
  const lines = options.map(o => {
    const pct = total > 0 ? Math.round((o.votes / total) * 100) : 0;
    const bar = '█'.repeat(Math.round(pct / 10)) + '░'.repeat(10 - Math.round(pct / 10));
    return `${escapeHtml(o.content)}\n  ${bar} ${o.votes} phiếu (${pct}%)`;
  });
  const status = closed ? ' <i>[Đã đóng]</i>' : '';
  return `📊 <b>${escapeHtml(header)}</b>${status}\n\nTổng: ${total} phiếu\n\n${lines.join('\n\n')}`;
}

// ── Main handler ─────────────────────────────────────────────────────────────

/** Track which groups already had their member cache populated this session. */
const _memberCacheLoaded = new Set<string>();

/** Queue to ensure messages from the same thread are processed sequentially */
const _messageQueues = new Map<string, Promise<void>>();

export async function setupZaloHandler(api: ZaloAPI, accountId: string, accountName: string): Promise<void> {
  // Pre-populate userCache for all existing group topics on startup.
  // Stagger calls by 2 s each to avoid triggering the rate limiter (code 221).
  const startupGroups = store.all().filter(
    e => e.type === 1 /* Group */ && (!e.accountId || e.accountId === 'default' || e.accountId === accountId),
  );
  for (const entry of startupGroups) {
    _memberCacheLoaded.add(entry.zaloId);
  }
  void (async () => {
    for (let i = 0; i < startupGroups.length; i++) {
      if (i > 0) await new Promise(r => setTimeout(r, 5000));
      await populateGroupMemberCache(api, startupGroups[i].zaloId);
    }
  })();

  // Load address-book names BEFORE attaching listeners so that the first
  // message event already has names available for topic naming.
  // getAliasList only returns explicitly set aliases (small subset), while
  // getAllFriends returns the full contact list with displayName already using
  // the saved contact name when present.
  try {
    let aliasCount = 0;
    const aliasResult = await api.getAliasList() as { items?: Array<{ userId: string; alias: string }> };
    if (aliasResult?.items?.length) {
      aliasCache.setAll(aliasResult.items);
      aliasCount = aliasResult.items.length;
    }

    let friendCount = 0;
    const friends = await api.getAllFriends() as Array<{
      userId: string;
      displayName?: string;
      zaloName?: string;
      username?: string;
    }>;
    if (Array.isArray(friends) && friends.length) {
      // @ts-ignore
      friendsCache.set(friends.map(f => ({
        userId: f.userId,
        // zca-js User.displayName is the logged-in account's address-book label.
        // zaloName is the public profile name. Do NOT overwrite displayName with
        // getAliasList-only aliases, or we lose saved contact names such as "Tỷ cưng".
        displayName: (f.displayName || f.zaloName || f.username || f.userId).trim(),
      })));
      friendCount = friends.length;
    }

    console.log(`[Zalo] Loaded ${aliasCache.size()} contact names (${aliasCount} aliases, ${friendCount} friends)`);
  } catch (err) {
    console.warn('[Zalo] Failed to load address-book names:', err);
  }
  api.listener.on('closed', (code: any, reason: any) => {
    console.warn(`[ZaloHandler] Socket closed for ${accountName} (${accountId}): code=${code} reason=${reason}`);
    tg.sendMessage(config.telegram.groupId, `⚠️ <b>Cảnh báo Zalo mất kết nối</b>\n\nTài khoản <b>${accountName}</b> vừa bị Zalo ngắt kết nối nhận tin nhắn.\n\n<i>Mã lỗi: ${code} - ${reason}</i>\n\n💡 <b>Cách khắc phục:</b> Hãy dùng lệnh /login hoặc /loginapp để đăng nhập lại nhằm làm mới phiên!`, { parse_mode: 'HTML' }).catch(console.error);
  });

  api.listener.on('disconnected', (code: any, reason: any) => {
    console.warn(`[ZaloHandler] Socket disconnected for ${accountName} (${accountId}): code=${code} reason=${reason}`);
  });

  api.listener.on('error', (err: any) => {
    console.error(`[ZaloHandler] Socket error for ${accountName} (${accountId}):`, err);
  });

  api.listener.on('message', (msg: ZaloMessage) => {
    console.log(`[ZaloHandler DEBUG] Received raw msg event: threadId=${msg.threadId} msgType=${msg.data?.msgType} isSelf=${msg.isSelf} acc=${accountId}`);
    if (msg.data.msgType === ZALO_MSG_TYPES.VIDEO || msg.data.msgType === ZALO_MSG_TYPES.LINK) {
      console.log(`[ZaloHandler DEBUG] Raw message content:`, msg.data.content);
    }
    if (msg.data?.msgType === 'chat.photo' || msg.data?.msgType === 'chat.video' || msg.data?.msgType === 'chat.voice') {
      console.log(`[ZaloHandler DEBUG] Media payload:`, JSON.stringify(msg.data, null, 2));
    }
    const queueKey = `${accountId}:${msg.threadId}`;
    const currentPromise = _messageQueues.get(queueKey) || Promise.resolve();
    
    // Ensure the chain never breaks if a previous promise unexpectedly rejects
    const nextPromise = currentPromise.catch((err) => {
      console.error(`[ZaloHandler] Queue rejection for ${queueKey}:`, err);
    }).then(async () => {
      console.log(`[ZaloHandler DEBUG TRACE] queue then block ENTERED - msgId=${msg.data?.msgId} threadId=${msg.threadId} queueKey=${queueKey}`);
      try {
      // Skip TG→Zalo echo (re-emitted by Zalo server) but forward
      // real self messages sent directly from the Zalo app.
      if (msg.isSelf) {
        // Hydrate quote metadata from self echo:
        // TG→Zalo media is first stored with placeholder quote data; when echo
        // arrives we replace it with real msgType/content so future replies in
        // Telegram produce native quote previews in Zalo.
        const _tgId = msgStore.getTgMsgId(accountId, msg.data.msgId)
          ?? (msg.data.realMsgId ? msgStore.getTgMsgId(accountId, msg.data.realMsgId) : undefined)
          ?? ((msg.data.cliMsgId && msg.data.cliMsgId !== '0')
            ? msgStore.getTgMsgId(accountId, msg.data.cliMsgId)
            : undefined);

        if (_tgId !== undefined) {
          const { text: _echoText, media: _echoMedia } = parseContent(msg.data.content);
          const _echoContent = _echoText !== null ? _echoText : (_echoMedia as Record<string, unknown>);
          msgStore.updateQuoteFromEcho(_tgId, {
            msgId: msg.data.msgId || msg.data.realMsgId || '',
            cliMsgId: msg.data.cliMsgId ?? '',
            msgType: msg.data.msgType ?? ZALO_MSG_TYPES.TEXT,
            content: _echoContent,
            ts: msg.data.ts,
            ttl: msg.data.ttl ?? 0,
          });
        }

        // If this msgId is already tracked in sentMsgStore OR we're in the
        // middle of sending to this Zalo thread → it's an echo, skip.
        const rawMsgId = msg.data.msgId || msg.data.realMsgId || msg.data.cliMsgId;
        const isEcho = (rawMsgId && sentMsgStore.getByZaloMsgId(accountId, rawMsgId) !== undefined)
          || sentMsgStore.isSendingTo(accountId, msg.threadId);
        if (isEcho) {
          console.log(`[Zalo→TG] Skip echo self message (${rawMsgId})`);
          return;
        }
        // Real self message from Zalo app — fall through and forward to Telegram
      }
      
      console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data?.msgId} - past isSelf check`);

      // Skip duplicate deliveries — Zalo re-emits the same message event when
      // someone reacts (❤️, 👍, etc.), causing the same content to be forwarded
      // multiple times. Check both the persistent store AND the in-flight set
      // (handles concurrent re-emits that arrive before any is saved to msgStore).
      const _primaryMsgId = msg.data.msgId;
      if (_primaryMsgId) {
        if (msgStore.getTgMsgId(accountId, _primaryMsgId) !== undefined || msgStore.isInFlight(accountId, _primaryMsgId)) {
          console.log(`[Zalo→TG] Skip duplicate/reaction re-emit msgId=${_primaryMsgId}`);
          return;
        }
        msgStore.markInFlight(accountId, _primaryMsgId);
        // Will be unmarked in the finally block of the queue promise
      }


      const zaloId = msg.threadId;
      const type = msg.type as 0 | 1;
      const ownUid = String(api.getOwnId?.() ?? '');
      const senderUid = msg.isSelf && ownUid ? ownUid : (msg.data.uidFrom ?? '');
      const senderName = msg.isSelf ? 'Bạn' : (msg.data.dName ?? msg.data.uidFrom);
      const msgType = msg.data.msgType ?? ZALO_MSG_TYPES.TEXT;

      if (type === ThreadType.Group && await isMutedZaloGroup(api, zaloId)) {
        console.log(`[Zalo→TG] Skip muted group ${zaloId}`);
        return;
      }

      // Pre-populate member cache the first time we see a new group
      if (type === 1 && !_memberCacheLoaded.has(zaloId)) {
        _memberCacheLoaded.add(zaloId);
        void populateGroupMemberCache(api, zaloId);
      }

      // Parse content early so we can start media download in parallel with topic resolution
      console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data.msgId} - about to parseContent`);
      const { text, media } = parseContent(msg.data.content);
      console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data.msgId} - parseContent done`);

      const localBridgedMeta = bridgedMediaMetaStore.get(msg.data.msgId)
        ?? (msg.data.realMsgId ? bridgedMediaMetaStore.get(msg.data.realMsgId) : undefined);

      // Determine media URL eagerly (before topic lookup) so download starts immediately
      const _eagerMediaUrl = (() => {
        if (msgType === ZALO_MSG_TYPES.VIDEO) {
          if (localBridgedMeta?.vidUrl) return localBridgedMeta.vidUrl;
          let u = media.videoUrl || media.hdUrl || media.href;
          try {
            const p = JSON.parse(media.params ?? '{}') as any;
            if (p.videoUrl) u = p.videoUrl;
            else if (p.hdUrl) u = p.hdUrl;
            else if (p.hd) u = p.hd;
          } catch { }
          return u;
        }
        if (msgType === ZALO_MSG_TYPES.VOICE ||
          msgType === ZALO_MSG_TYPES.GIF || msgType === ZALO_MSG_TYPES.FILE) return media.href;
        if (msgType === ZALO_MSG_TYPES.PHOTO) {
          let u = media.href;
          try { const p = JSON.parse(media.params ?? '{}') as { hd?: string }; if (p.hd) u = p.hd; } catch { }
          return u;
        }
        return undefined;
      })();
      let eagerFileName = media.title?.trim() || `dl_${Date.now()}`;
      let hasExt = false;
      if (media.params) {
        try {
          const params = JSON.parse(media.params);
          if (params.fileExt) {
            const ext = '.' + params.fileExt.toLowerCase();
            if (!eagerFileName.toLowerCase().endsWith(ext)) eagerFileName += ext;
            hasExt = true;
          }
        } catch (e) { /* ignore */ }
      }
      if (!hasExt && _eagerMediaUrl) {
        const urlExt = path.extname(_eagerMediaUrl.split('?')[0] ?? '').toLowerCase();
        if (urlExt && urlExt !== '.') {
          if (!eagerFileName.toLowerCase().endsWith(urlExt)) eagerFileName += urlExt;
          hasExt = true;
        }
      }
      if (!hasExt) {
        if (msgType === ZALO_MSG_TYPES.PHOTO) eagerFileName += '.jpg';
        else if (msgType === ZALO_MSG_TYPES.VIDEO) eagerFileName += '.mp4';
        else if (msgType === ZALO_MSG_TYPES.VOICE) eagerFileName += '.m4a';
        else if (msgType === ZALO_MSG_TYPES.GIF) eagerFileName += '.mp4';
        else eagerFileName += '.bin';
      }

      // Start download immediately; we'll await it inside the type-specific branch
      const earlyDlPromise = _eagerMediaUrl
        ? downloadToTemp(_eagerMediaUrl, eagerFileName)
        : null;

      // Resolve display name:
      //   - Group: use group name from getGroupInfo for topic, but use the sender's
      //     contact-book name in message captions/headers when available.
      //   - DM: use the PEER's contact-book name (zaloId = peer UID), not the raw sender dName.
      // NOTE: We pass `senderName` (msg.data.dName) as fallback to resolveUserDisplayName.
      // While Zalo's dName field is sometimes unreliable (e.g. containing "My Documents" 
      // instead of the sender's real name for file uploads), it is much better to 
      // display a slightly incorrect name than to display a raw UID during API rate limits.
      let displayName = senderName;
      console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data.msgId} - about to resolveUserDisplayName (1)`);
      let bridgeSenderName = msg.isSelf ? senderName : await resolveUserDisplayName(api, senderUid, senderName);
      console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data.msgId} - resolveUserDisplayName (1) done`);
      let groupAvatarUrl: string | undefined;
      if (type === ThreadType.Group) {
        const info = await getCachedGroupInfo(api, zaloId);
        displayName = info.name || senderName;
        groupAvatarUrl = info.avt;
      } else {
        // For DMs, zaloId is the peer's UID — resolve their real name for the topic name.
        // bridgeSenderName is already set correctly above (sender's name, or 'Bạn' if isSelf).
        console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data.msgId} - about to resolveUserDisplayName (2)`);
        const realName = await resolveUserDisplayName(api, zaloId, senderName);
        console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data.msgId} - resolveUserDisplayName (2) done`);
        displayName = realName;
      }

      // Keep userCache up-to-date so TG→Zalo mention resolution works.
      // Use the resolved bridgeSenderName rather than the raw senderName (dName)
      // to avoid caching metadata-like values (e.g. "My Documents").
      if (type === ThreadType.Group && senderUid) {
        userCache.saveForGroup(senderUid, bridgeSenderName, zaloId);
      } else if (senderUid) {
        userCache.save(senderUid, bridgeSenderName);
      }

      console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data.msgId} - about to getOrCreateTopic`);
      const topicId = await getOrCreateTopic(api, accountId, accountName, zaloId, type, displayName, groupAvatarUrl);
      console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data.msgId} - getOrCreateTopic done`);

      // Resolve Telegram reply target from incoming Zalo quote (if any)
      let tgReplyMsgId: number | undefined;
      if (msg.data.quote) {
        // Zalo sets globalMsgId=0 for DMs — fall back to cliMsgId in that case.
        // Build a list of candidate IDs to try in order.
        const _candidateIds: string[] = [];
        const _g = msg.data.quote.globalMsgId;
        const _c = msg.data.quote.cliMsgId;
        if (_g && _g !== 0) _candidateIds.push(String(_g));
        if (_c && _c !== 0) _candidateIds.push(String(_c));

        for (const globalId of _candidateIds) {
          if (tgReplyMsgId !== undefined) break;
          // Primary: messages received from Zalo and forwarded to TG.
          // IMPORTANT: Zalo globalMsgId is NOT unique across groups — validate the found
          // mapping belongs to the same thread to avoid quoting a message from a different group.
          const _candidateTg = msgStore.getTgMsgId(accountId, globalId);
          if (_candidateTg !== undefined) {
            const _quoteData = msgStore.getQuote(_candidateTg);
            if (!_quoteData || _quoteData.zaloId === zaloId) {
              tgReplyMsgId = _candidateTg;
              break;
            } else {
              console.warn(`[Zalo→TG] Quote msgId=${globalId} maps to thread ${_quoteData.zaloId} but current thread is ${zaloId} — ignoring stale cross-group mapping`);
            }
          }
          // Fallback: messages we sent from TG to Zalo (reverse lookup), also validate thread
          const _sentTg = sentMsgStore.getByZaloMsgId(accountId, globalId);
          if (_sentTg !== undefined) {
            const _sentInfo = sentMsgStore.get(_sentTg);
            if (!_sentInfo || _sentInfo.zaloId === zaloId) {
              tgReplyMsgId = _sentTg;
              break;
            }
          }
        }
      }

      // Base TG send options (with optional reply_parameters)
      const tgBase: {
        message_thread_id?: number;
        reply_parameters?: { message_id: number; allow_sending_without_reply: boolean };
      } = topicId > 1 ? { message_thread_id: topicId } : {};
      if (tgReplyMsgId !== undefined) {
        tgBase.reply_parameters = { message_id: tgReplyMsgId, allow_sending_without_reply: true };
      }

      const msgTs = Number(msg.data.ts || 0);
      let timeSuffix = '';
      if (msgTs > 0) {
        const d = new Date(msgTs);
        const pad = (n: number) => n.toString().padStart(2, '0');
        const days = ['Chủ Nhật', 'Thứ 2', 'Thứ 3', 'Thứ 4', 'Thứ 5', 'Thứ 6', 'Thứ 7'];
        const dayOfWeek = days[d.getDay()];
        timeSuffix = ` <i>[${dayOfWeek}, ${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}]</i>`;
      }

      const caption = groupCaption(bridgeSenderName, timeSuffix);
      const tgOpts = { ...tgBase, parse_mode: 'HTML' as const, caption };

      // Build quote data + mapping helper — saved after every successful TG send
      const rawMsgId = msg.data.msgId || msg.data.realMsgId || msg.data.cliMsgId;
      const zaloMsgIds = rawMsgId && rawMsgId !== '0' ? [rawMsgId] : [];
      const zaloQuoteData: ZaloQuoteData = {
        msgId: msg.data.msgId,
        cliMsgId: msg.data.cliMsgId ?? '',
        uidFrom: senderUid,
        ts: msg.data.ts,
        msgType: msgType,
        // For text messages (content is a plain string), keep it as-is so zca-js
        // can send it as qmsg. For media messages (photo, video, etc.), store the
        // parsed object so prepareQMSGAttach builds a correct thumbnail reference
        // (thumb/href fields) instead of receiving a raw JSON string.
        content: text !== null
          ? (msg.data.content as string)
          : (media as Record<string, unknown>),
        ttl: msg.data.ttl ?? 0,
        zaloId,
        threadType: type,
      };
      const saveTgMapping = (sent: { message_id: number }) => {
        msgStore.save(accountId, sent.message_id, zaloMsgIds, zaloQuoteData);
      };

      // ── 1. Plain text / rich text ─────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.TEXT || (text !== null)) {
        console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data.msgId} - entering TEXT block`);
        // Zalo rich-text messages still use msgType "webchat", but content is
        // an object like { title, action: "rtf", params: "{styles:...}" }.
        // Without using media.title here, formatted announcements silently drop.
        let body = text
          ?? ((typeof msg.data.content === 'string' ? msg.data.content : '')
            || media.title
            || media.description
            || '');

        // If the content is an object and we couldn't extract text, stringify it
        if (!body.trim() && typeof msg.data.content === 'object' && msg.data.content !== null) {
          body = JSON.stringify(msg.data.content);
        }

        if (!body.trim()) {
          console.log(`[ZaloHandler] Empty text body dropped, msgId=${msg.data.msgId}`, JSON.stringify(msg.data));
          return;
        }
        const mentions = msg.data.mentions;

        // Parse Zalo text-style metadata (bold, italic, underline, strike).
        // Rich text may store styles in msg.data.textProperties OR media.params.
        let styles: ZaloStyle[] | undefined;
        for (const rawProps of [
          (msg.data as unknown as Record<string, unknown>).textProperties,
          media.params,
        ]) {
          try {
            if (typeof rawProps === 'string' && rawProps) {
              const parsed = JSON.parse(rawProps) as { styles?: ZaloStyle[] };
              if (Array.isArray(parsed.styles) && parsed.styles.length > 0) {
                styles = parsed.styles;
                break;
              }
            }
          } catch { /* ignore malformed style metadata */ }
        }

        const safeBody = truncate(body);
        const safeStyles = styles
          ?.filter(s => s.start < safeBody.length)
          .map(s => ({ ...s, len: Math.min(s.len, safeBody.length - s.start) }));
        const safeMentions = mentions
          ?.filter(m => m.pos < safeBody.length)
          .map(m => {
            const len = Math.min(m.len, safeBody.length - m.pos);
            const contactName = m.type === 0
              ? (friendsCache.get(m.uid)?.alias?.trim()
                || friendsCache.get(m.uid)?.displayName?.trim()
                || aliasCache.get(m.uid)?.trim())
              : undefined;
            return {
              ...m,
              len,
              label: contactName ? `@${contactName}` : undefined,
            };
          });
        const bodyHtml = (safeMentions?.length || safeStyles?.length)
          ? applyZaloMarkupHtml(safeBody, safeMentions, safeStyles)
          : escapeHtml(safeBody);
        const tgText = formatGroupMsgHtml(bridgeSenderName, bodyHtml, timeSuffix);
        console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data.msgId} - about to send TEXT message`);
        const sent = await tg.sendMessage(
          config.telegram.groupId,
          tgText,
          { ...tgBase, parse_mode: 'HTML' },
        );
        console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data.msgId} - TEXT message sent`);
        saveTgMapping(sent);
        return;
      }

      // ── 2. Photo / Image ───────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.PHOTO) {
        // prefer HD from params, fall back to href
        let url = media.href;
        if (media.params) {
          try {
            const p = JSON.parse(media.params) as { hd?: string };
            if (p.hd) url = p.hd;
          } catch { /* ignore */ }
        }
        if (!url) { console.warn('[ZaloHandler] Photo: no URL found in content:', media); return; }

        const { hiddenData, cleanText } = extractHiddenData(media.title ?? '');
        const photoCaption = cleanText.trim() || undefined;
        let zlType = localBridgedMeta?.zlType;
        if (!zlType && hiddenData?.startsWith('zl_type:')) {
          zlType = hiddenData.slice(8);
        }

        const childnumber: number = (media as { childnumber?: number }).childnumber ?? 0;
        const albumKey = `${zaloId}:${senderUid}`;

        console.log(`[ZaloHandler DEBUG] ABOUT TO CALL zaloAlbumStore.add for ${albumKey} msgId=${zaloMsgIds[0]}`);
        zaloAlbumStore.add(
          albumKey,
          url,
          zaloMsgIds,
          photoCaption,
          { senderName: bridgeSenderName, topicId, tgBase, zaloQuote: zaloQuoteData, delaySuffix: timeSuffix, zlType },
          async (buf: any) => {
            console.log(`[ZaloHandler DEBUG] onFlush triggered for single photo`);
            if (buf.items.length === 1) {
              const singleUrl = buf.items[0].url;
              console.log(`[ZaloHandler DEBUG] single photo awaiting earlyDlPromise`);
              const localPath = await (earlyDlPromise ?? downloadToTemp(singleUrl, `photo_${Date.now()}.jpg`));
              console.log(`[ZaloHandler DEBUG] single photo localPath:`, localPath);
              try {
                let sent;
                const sendOptions = {
                  ...buf.tgBase,
                  parse_mode: 'HTML' as const,
                  caption: (buf.caption
                    ? `${groupCaption(buf.senderName, buf.delaySuffix)}\n${escapeHtml(buf.caption)}`
                    : groupCaption(buf.senderName, buf.delaySuffix)),
                };

                if (buf.zlType === 'tg_static_sticker') {
                  console.log(`[ZaloHandler DEBUG] single photo is tg_static_sticker, calling sendSticker`);
                  const webpPath = await convertImageToWebpSticker(localPath);
                  try {
                    sent = await tg.sendSticker(
                      config.telegram.groupId,
                      config.telegram.localServer ? 'file://' + webpPath : { source: webpPath, filename: 'sticker.webp' },
                      buf.tgBase
                    );
                    
                    // Send caption/name separately since stickers don't have captions
                    const animCaption = `${groupCaption(buf.senderName)} <i>(sticker tĩnh)</i>`;
                    if (buf.senderName) {
                      await tg.sendMessage(config.telegram.groupId, animCaption, {
                        reply_parameters: { message_id: sent.message_id },
                        parse_mode: 'HTML'
                      });
                    }
                  } finally {
                    await cleanTemp(webpPath);
                  }
                } else if (localPath.toLowerCase().endsWith('.gif')) {
                  console.log(`[ZaloHandler DEBUG] single photo calling tg.sendAnimation for GIF`);
                  sent = await tg.sendAnimation(
                    config.telegram.groupId,
                    'file://' + localPath,
                    sendOptions,
                  );
                } else {
                  console.log(`[ZaloHandler DEBUG] single photo calling tg.sendPhoto`);
                  sent = await tg.sendPhoto(
                    config.telegram.groupId,
                    'file://' + localPath,
                    sendOptions,
                  );
                }
                console.log(`[ZaloHandler DEBUG] single photo send succeeded:`, sent?.message_id);
                // Use buf.zaloQuote which already has the correct cliMsgId and
                // parsed media content object (not raw JSON string).
                msgStore.save(accountId, sent.message_id, buf.items[0].msgIds, buf.items[0].zaloQuote);
                console.log(`[ZaloHandler DEBUG] single photo saved to msgStore`);
              } catch (err) {
                console.error(`[ZaloHandler DEBUG] single photo sendPhoto ERROR:`, err);
                throw err;
              } finally { await cleanTemp(localPath); }
            } else {
              // Multi-photo album — download all concurrently and send as media group
              const localPaths: string[] = [];
              try {
                const dlResults = await Promise.allSettled(buf.items.map((i: any) => downloadToTemp(i.url, `photo_${Date.now()}.jpg`)));
                const dlPaths = dlResults.flatMap(r => {
                  if (r.status === 'fulfilled') return [r.value];
                  console.warn('[ZaloHandler] Album: skipping failed photo download:', r.reason);
                  return [];
                });
                if (dlPaths.length === 0) return;
                localPaths.push(...dlPaths);
                const captionText = (buf.caption
                  ? `${groupCaption(buf.senderName, buf.delaySuffix)}\n${escapeHtml(buf.caption)}`
                  : groupCaption(buf.senderName, buf.delaySuffix));
                // Telegram limits media groups to 10 items — split into batches
                const BATCH = 10;
                for (let i = 0; i < localPaths.length; i += BATCH) {
                  const batch = localPaths.slice(i, i + BATCH);
                  // eslint-disable-next-line @typescript-eslint/no-explicit-any
                  const mediaItems: any[] = batch.map((lp, j) => ({
                    type: 'photo',
                    media: 'file://' + lp,
                    ...(i === 0 && j === 0 && captionText ? { caption: captionText, parse_mode: 'HTML' } : {}),
                  }));
                  const sentMsgs = await tg.sendMediaGroup(
                    config.telegram.groupId,
                    mediaItems,
                    { ...buf.tgBase, message_thread_id: buf.topicId } as Parameters<typeof tg.sendMediaGroup>[2],
                  );
                  // Save mapping for every photo so replying to ANY album photo
                  // produces a valid Zalo quote
                  for (let j = 0; j < sentMsgs.length; j++) {
                    const idx = i + j;
                    msgStore.save(accountId, sentMsgs[j].message_id, buf.items[idx].msgIds, buf.items[idx].zaloQuote);
                  }
                }
              } finally {
                for (const lp of localPaths) await cleanTemp(lp);
              }
            }
          },
          childnumber,
        );

        return;
      }

      // ── 2b. Doodle (sketch/drawing) ────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.DOODLE) {
        const url = media.href || media.thumb;
        if (!url) { console.warn('[ZaloHandler] Doodle: no URL'); return; }
        const localPath = await downloadToTemp(url, `doodle_${Date.now()}.jpg`);
        try {
          const sent = await tg.sendPhoto(config.telegram.groupId, 'file://' + localPath, tgOpts);
          saveTgMapping(sent);
        } finally { await cleanTemp(localPath); }
        return;
      }


      if (msgType === ZALO_MSG_TYPES.GIF) {
        const url = media.href;
        if (!url) {
          console.warn('[ZaloHandler] GIF: no URL found in content:', media);
          return;
        }
        const ext = path.extname(url.split('?')[0] ?? '').toLowerCase() || '.mp4';
        const localPath = await (earlyDlPromise ?? downloadToTemp(url, `gif_${Date.now()}${ext}`));
        try {
          const sent = await tg.sendAnimation(
            config.telegram.groupId,
            'file://' + localPath,
            tgOpts,
          );
          saveTgMapping(sent);
        } finally { await cleanTemp(localPath); }
        return;
      }

      // ── 4. File ────────────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.FILE) {
        const url = media.href;
        if (!url) { console.warn('[ZaloHandler] File: no URL found in content:', media); return; }
        
        let fileName = media.title?.trim() || `file_${Date.now()}`;
        
        // Zalo sometimes drops the extension from title. Restore it from params to avoid .bin on Telegram
        if (media.params) {
          try {
            const params = JSON.parse(media.params);
            if (params.fileExt) {
              const ext = '.' + params.fileExt.toLowerCase();
              if (!fileName.toLowerCase().endsWith(ext)) {
                fileName += ext;
              }
            }
          } catch (e) { /* ignore */ }
        }
        
        const localPath = await (earlyDlPromise ?? downloadToTemp(url, fileName));
        try {
          const sent = await tg.sendDocument(
            config.telegram.groupId,
            'file://' + localPath,
            tgOpts,
          );
          saveTgMapping(sent);
        } finally { await cleanTemp(localPath); }
        return;
      }

      if (msgType === ZALO_MSG_TYPES.VIDEO) {
        const titleDesc = (media.title || '') + ' ' + (media.description || '');
        const { hiddenData, cleanText } = extractHiddenData(titleDesc);
        
        let url = media.videoUrl || media.hdUrl || media.href;
        
        let vWidth: number | undefined;
        let vHeight: number | undefined;
        let vDuration: number | undefined;
        
        if (media.params) {
          try {
            const p = JSON.parse(media.params) as any;
            if (p.videoUrl) url = p.videoUrl;
            else if (p.hdUrl) url = p.hdUrl;
            else if (p.hd) url = p.hd;
            
            if (p.video_width) vWidth = p.video_width;
            if (p.video_height) vHeight = p.video_height;
            if (p.duration) vDuration = p.duration;
          } catch { }
        }
        
        let zlType = localBridgedMeta?.zlType;
        if (localBridgedMeta?.vidUrl) {
          url = localBridgedMeta.vidUrl;
          console.log(`[ZaloHandler] Found local bridged video URL, bypassing Zalo crop: ${url}`);
        } else if (hiddenData?.startsWith('zl_vid_url:')) {
          url = hiddenData.slice(11);
          console.log(`[ZaloHandler] Found hidden video URL from bridged message, bypassing Zalo crop: ${url}`);
        } else if (!zlType && hiddenData?.startsWith('zl_type:')) {
          zlType = hiddenData.slice(8);
        }
        
        if (!url) { console.warn('[ZaloHandler] Video: no URL found in content:', media); return; }
        const localPath = await (earlyDlPromise ?? downloadToTemp(url, `video_${Date.now()}.mp4`));
        const thumbUrl = media.thumb;
        const thumbPath = thumbUrl ? await downloadToTemp(thumbUrl, `thumb_${Date.now()}.jpg`).catch(() => undefined) : undefined;
        const finalFileName = `zalo_video_${Date.now()}.mp4`;
        try {
          let sent;
          if (zlType === 'tg_anim_sticker') {
            console.log(`[ZaloHandler DEBUG] Video is tg_anim_sticker, converting to WebM sticker`);
            const webmPath = await convertMp4ToWebmSticker(localPath);
            try {
              sent = await tg.sendSticker(
                config.telegram.groupId,
                config.telegram.localServer ? 'file://' + webmPath : { source: webmPath, filename: 'sticker.webm' },
                tgOpts as any
              );
              
              // Send caption/name separately since stickers don't have captions
              const animCaption = `${groupCaption(bridgeSenderName)} <i>(sticker động)</i>`;
              if (bridgeSenderName) {
                await tg.sendMessage(config.telegram.groupId, animCaption, {
                  reply_parameters: { message_id: sent.message_id },
                  parse_mode: 'HTML'
                });
              }
            } finally {
              await cleanTemp(webmPath);
            }
          } else if (zlType === 'tg_gif') {
            console.log(`[ZaloHandler DEBUG] Video is tg_gif, sending as Animation`);
            sent = await tg.sendAnimation(config.telegram.groupId, config.telegram.localServer ? 'file://' + localPath : { source: localPath }, {
              ...tgOpts,
              width: vWidth,
              height: vHeight,
              duration: vDuration ? Math.floor(vDuration / 1000) : undefined,
            });
          } else {
            const videoPayload = config.telegram.localServer ? 'file://' + localPath : { source: localPath };
            const thumbPayload = thumbPath 
              ? (config.telegram.localServer ? 'file://' + thumbPath : { source: thumbPath }) 
              : undefined;
              
            sent = await tg.sendVideo(config.telegram.groupId, videoPayload, {
              ...tgOpts,
              width: vWidth,
              height: vHeight,
              duration: vDuration ? Math.floor(vDuration / 1000) : undefined,
              ...(thumbPayload ? { thumbnail: thumbPayload as any } : {})
            });
          }
          saveTgMapping(sent);
        } finally { 
          await cleanTemp(localPath); 
          if (thumbPath) await cleanTemp(thumbPath); 
        }
        return;
      }

      // ── 6. Voice ───────────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.VOICE) {
        const url = media.href;
        if (!url) { console.warn('[ZaloHandler] Voice: no URL found in content:', media); return; }
        const ext = path.extname(url.split('?')[0] ?? '').toLowerCase() || '.m4a';
        const localPath = await (earlyDlPromise ?? downloadToTemp(url, `voice_${Date.now()}${ext}`));
        const finalFileName = `zalo_voice_${Date.now()}${ext}`;
        let oggPath: string | undefined;
        try {
          oggPath = await convertToOgg(localPath);
          const sent = await tg.sendVoice(
            config.telegram.groupId, 
            config.telegram.localServer ? 'file://' + oggPath : { source: oggPath, filename: 'voice.ogg' }, 
            tgOpts
          );
          saveTgMapping(sent);
        } finally { 
          await cleanTemp(localPath); 
          if (oggPath) await cleanTemp(oggPath);
        }
        return;
      }

      // ── 7. Sticker – fetch real URL via getStickersDetail ──────────────────
      if (msgType === ZALO_MSG_TYPES.STICKER) {
        const stickerId = media.id;
        if (!stickerId) {
          console.warn('[ZaloHandler] Sticker: no id in content:', media);
          return;
        }
        try {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const details: any[] = await api.getStickersDetail([stickerId]);
          const detail = details?.[0];
          const isAnimated = !!detail?.stickerSpriteUrl && (detail?.totalFrames > 1 || !detail?.stickerWebpUrl);
          const url: string | undefined =
            (isAnimated ? detail?.stickerSpriteUrl : undefined) ?? detail?.stickerWebpUrl ?? detail?.stickerUrl ?? detail?.stickerSpriteUrl;
          if (!url) {
            console.warn('[ZaloHandler] Sticker: no URL in detail:', detail);
            return;
          }
          const ext = path.extname(url.split('?')[0] ?? '').toLowerCase() || '.webp';
          const localPath = await downloadToTemp(url, `sticker_${Date.now()}${ext}`);
          try {
            let sent: { message_id: number };
            if (isAnimated) {
              let gifPath: string | undefined;
              try {
                gifPath = await convertSpriteSheetToWebm(localPath, detail?.totalFrames || 0, 100);
                // Send as Video Sticker (Telegram natively supports .webm for this, keeping transparency)
                sent = await tg.sendSticker(
                  config.telegram.groupId, 
                  config.telegram.localServer ? 'file://' + gifPath : { source: gifPath, filename: 'sticker.webm' }, 
                  tgBase as Parameters<typeof tg.sendSticker>[2]
                );
                
                // Stickers don't support captions, so we reply with the sender name
                const animCaption = `${groupCaption(bridgeSenderName)} <i>(sticker động)</i>`;
                if (bridgeSenderName) {
                  await tg.sendMessage(config.telegram.groupId, animCaption, {
                    reply_parameters: { message_id: sent.message_id },
                    parse_mode: 'HTML'
                  });
                }
              } catch (animErr) {
                console.error('[ZaloHandler] Failed to convert animated sticker to GIF, falling back to photo:', animErr);
                const animCaption = `${groupCaption(bridgeSenderName)} <i>(sticker động 🎥)</i>`;
                sent = await tg.sendPhoto(config.telegram.groupId, 'file://' + localPath, {
                  ...tgBase,
                  caption: animCaption,
                  parse_mode: 'HTML',
                });
              } finally {
                if (gifPath) await cleanTemp(gifPath);
              }
            } else {
              try {
                // Try native TG sticker (webp ≤512 KB displays as a proper sticker)
                sent = await tg.sendSticker(
                  config.telegram.groupId,
                  'file://' + localPath,
                  tgBase as Parameters<typeof tg.sendSticker>[2],
                );
              } catch {
                // Fall back to photo if file is too large or format unsupported
                sent = await tg.sendPhoto(config.telegram.groupId, 'file://' + localPath, tgOpts);
              }
            }
            saveTgMapping(sent);
          } finally { await cleanTemp(localPath); }
        } catch (stickerErr) {
          console.error('[ZaloHandler] Sticker fetch error:', stickerErr);
        }
        return;
      }

      // ── 8. Link (chat.recommended) ─────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.LINK) {
        // ── Missed call notification ──────────────────────────────────────────
        const rawMedia = media as Record<string, unknown>;
        if (media.action === 'recommened.misscall') {
          let params: { duration?: number; isCaller?: number; calltype?: number } = {};
          try { params = JSON.parse(media.params ?? '{}'); } catch { /* ignore */ }
          const callText = params.calltype === 1 ? '📹 cuộc gọi video nhỡ' : '📞 cuộc gọi thoại nhỡ';
          const sent = await tg.sendMessage(config.telegram.groupId, callText, tgBase);
          saveTgMapping(sent);
          return;
        }
        const href = media.href
          || (typeof rawMedia['src'] === 'string' ? rawMedia['src'] : '')
          || (typeof rawMedia['msg'] === 'string' ? rawMedia['msg'] : '')
          || '';
        const title = media.title
          || (typeof rawMedia['desc'] === 'string' ? rawMedia['desc'] : '')
          || href;
        if (!href) {
          console.warn('[ZaloHandler] Link: no URL found in content:', JSON.stringify(rawMedia));
          return;
        }
        const safeTitle = escapeHtml(title);
        const linkText = `${groupCaption(bridgeSenderName)}\n<a href="${href}">${safeTitle}</a>`;
        const sent = await tg.sendMessage(config.telegram.groupId, linkText, {
          ...tgBase,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: false },
        });
        saveTgMapping(sent);
        return;
      }

      // ── 9. Web content (Zalo instant: bank card, mini app, etc.) ──────────
      if (msgType === ZALO_MSG_TYPES.WEBCONTENT) {
        // For bank cards: fetch HTML, parse data, send QR image + caption
        if (media.action === 'zinstant.bankcard' && media.params) {
          try {
            const parsedParams = JSON.parse(media.params) as {
              pcItem?: { data_url?: string };
              item?: { data_url?: string };
            };
            const dataUrl = parsedParams.pcItem?.data_url ?? parsedParams.item?.data_url;
            if (dataUrl) {
              const htmlResp = await fetch(`${dataUrl}?data=html`);
              const html = await htmlResp.text();
              const info = parseBankCardHtml(html);
              if (!info) {
                console.error('[ZaloHandler] Failed to parse bank card HTML. Saving to debug_bankcard.html');
                import('fs').then(fs => fs.writeFileSync('/Users/dangvo/Projects/zalo-tg/debug_bankcard.html', html));
              }
              if (info) {
                const qrBuf = await QRCode.toBuffer(info.vietqr, {
                  width: 300, margin: 2,
                  color: { dark: '#000000ff', light: '#ffffffff' },
                });
                let caption = `🏦 <b>Tài khoản ngân hàng</b>`;
                if (info.bankName) caption += `\nNgân hàng: <b>${info.bankName}</b>`;
                if (info.accountNumber) caption += `\nSTK: <code>${info.accountNumber}</code>`;
                if (info.holderName) caption += `\nChủ TK: <b>${info.holderName}</b>`;
                const fullCaption = `${groupCaption(bridgeSenderName)}\n${caption}`;
                const sent = await tg.sendPhoto(
                  config.telegram.groupId,
                  { source: qrBuf },
                  { ...tgBase, caption: fullCaption, parse_mode: 'HTML' },
                );
                saveTgMapping(sent);
                return;
              }
            }
          } catch (err) {
            console.error('[ZaloHandler] bankcard parse error:', err);
          }
        }

        // Generic webcontent fallback
        let label = media.title || '';
        try {
          if (media.params) {
            const p = JSON.parse(media.params) as {
              customMsg?: { msg?: { vi?: string; en?: string } };
            };
            const vi = p.customMsg?.msg?.vi;
            const en = p.customMsg?.msg?.en;
            if (vi && vi.trim()) label = vi.trim();
            else if (en && en.trim()) label = en.trim();
          }
        } catch { /* use fallback */ }
        if (!label) label = '[Nội dung web]';

        const ACTION_ICONS: Record<string, string> = {
          'zinstant.bankcard': '🏦',
          'zinstant.transfer': '💸',
          'zinstant.invoice': '🧾',
          'zinstant.qr': '📷',
        };
        const icon = ACTION_ICONS[media.action ?? ''] ?? '📋';
        const body = `${icon} ${label}`;
        const text = `${groupCaption(bridgeSenderName)}\n${body}`;
        const sent = await tg.sendMessage(config.telegram.groupId, text, {
          ...tgBase,
          parse_mode: 'HTML',
        });
        saveTgMapping(sent);
        return;
      }

      // ── 10. Location ───────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.LOCATION) {
        let lat: number | undefined;
        let lng: number | undefined;
        try {
          const p = JSON.parse(media.params ?? '{}') as { latitude?: number; longitude?: number };
          lat = p.latitude;
          lng = p.longitude;
        } catch { /* ignore */ }

        if (lat !== undefined && lng !== undefined) {
          // Send as native TG location — shows map preview with Maps button
          const sent = await tg.sendLocation(
            config.telegram.groupId,
            lat,
            lng,
            { ...tgBase } as Parameters<typeof tg.sendLocation>[3],
          );
          // Send sender name as a follow-up caption since sendLocation has no HTML caption
          await tg.sendMessage(
            config.telegram.groupId,
            `${groupCaption(bridgeSenderName)}📍 Vị trí`,
            { ...tgBase, parse_mode: 'HTML' },
          );
          saveTgMapping(sent);
        } else {
          // Fallback: Google Maps link
          const mapsUrl = media.href || '#';
          const body = `📍 <a href="${mapsUrl}">Vị trí</a>`;
          const text = `${groupCaption(bridgeSenderName)}\n${body}`;
          const sent = await tg.sendMessage(config.telegram.groupId, text, { ...tgBase, parse_mode: 'HTML' });
          saveTgMapping(sent);
        }
        return;
      }

      // ── 11. Poll ────────────────────────────────────────────────────────────
      if (msgType === ZALO_MSG_TYPES.POLL) {
        let pollId: number | undefined;
        let question = '';
        let isAnonymous = false;
        let action = '';
        try {
          const p = JSON.parse(media.params ?? '{}') as {
            pollId?: number;
            question?: string;
            isAnonymous?: boolean;
            action?: string;
          };
          pollId = p.pollId;
          question = p.question ?? '';
          isAnonymous = p.isAnonymous ?? false;
          action = media.action ?? '';
        } catch { /* ignore */ }

        console.log(`[ZaloHandler] Poll event: action="${action}" pollId=${pollId}`);

        if (!pollId) return;

        // Fetch full poll details (options + vote counts)
        let pollDetail: Awaited<ReturnType<typeof api.getPollDetail>> | undefined;
        try {
          pollDetail = await api.getPollDetail(pollId);
          console.log(`[ZaloHandler] Poll detail: num_vote=${pollDetail?.num_vote} options=`, pollDetail?.options?.map((o: { content: string; votes: number }) => `${o.content}=${o.votes}`).join(','));
        } catch (e) {
          console.warn('[ZaloHandler] getPollDetail failed:', e);
        }

        const existingEntry = pollStore.getByPollId(pollId);
        console.log(`[ZaloHandler] Poll existingEntry=${existingEntry ? 'found' : 'NOT found'}`);
        type ZaloPollOption = { option_id: number; content: string; votes: number; voted: boolean; voters: string[] };

        if (action === 'create' && !existingEntry) {
          const options: ZaloPollOption[] = pollDetail?.options ?? [];
          if (options.length < 2) {
            // Can't create TG poll with < 2 options, send as text
            const text = type === ThreadType.Group
              ? `${groupCaption(bridgeSenderName)}📊 <b>${escapeHtml(question)}</b>\n<i>Cuộc bình chọn mới (${options.length} lựa chọn)</i>`
              : `📊 <b>${escapeHtml(question)}</b>`;
            const sent = await tg.sendMessage(config.telegram.groupId, text, { ...tgBase, parse_mode: 'HTML' });
            saveTgMapping(sent);
            return;
          }

          const header = type === ThreadType.Group
            ? `${bridgeSenderName} tạo bình chọn`
            : 'Bình chọn mới';

          const tgPollMsg = await tg.sendPoll(
            config.telegram.groupId,
            question,
            options.map(o => o.content),
            {
              ...tgBase,
              is_anonymous: isAnonymous,
              allows_multiple_answers: pollDetail?.allow_multi_choices ?? false,
              question_parse_mode: undefined,
            } as Parameters<typeof tg.sendPoll>[3],
          );

          // Send editable score message below
          const scoreText = buildScoreText(header, pollDetail?.options ?? [], pollDetail?.closed ?? false);
          const tgScoreMsg = await tg.sendMessage(
            config.telegram.groupId,
            scoreText,
            { ...(topicId > 1 ? { message_thread_id: topicId } : {}), parse_mode: 'HTML' },
          );

          pollStore.save({
            pollId,
            zaloGroupId: zaloId,
            tgPollMsgId: tgPollMsg.message_id,
            tgPollUUID: (tgPollMsg as { poll?: { id?: string } }).poll?.id ?? '',
            tgScoreMsgId: tgScoreMsg.message_id,
            tgThreadId: topicId,
            options: options.map(o => ({ option_id: o.option_id, content: o.content })),
          });
          saveTgMapping(tgPollMsg);
        } else {
          // ── Vote update (or unknown existing poll after restart) ──────────
          // Small delay so Zalo server has time to record the vote before we fetch
          await new Promise(r => setTimeout(r, 800));
          let updatedDetail = pollDetail;
          try { updatedDetail = await api.getPollDetail(pollId); } catch { /* use existing */ }
          const header = type === ThreadType.Group
            ? `${bridgeSenderName} vừa bình chọn`
            : 'Cập nhật bình chọn';
          const detailOptions = updatedDetail?.options ?? [];
          const scoreText = buildScoreText(
            header,
            detailOptions.length > 0 ? detailOptions : (existingEntry?.options.map(o => ({ ...o, votes: 0, voted: false, voters: [] })) ?? []),
            updatedDetail?.closed ?? false,
          );
          console.log(`[ZaloHandler] Poll ${pollId} score:`, detailOptions.map((o: { content: string; votes: number }) => `${o.content}=${o.votes}`).join(', '));

          if (existingEntry) {
            try {
              await tg.editMessageText(
                config.telegram.groupId,
                existingEntry.tgScoreMsgId,
                undefined,
                scoreText,
                {
                  parse_mode: 'HTML',
                  reply_markup: updatedDetail?.closed
                    ? { inline_keyboard: [] }
                    : { inline_keyboard: [[{ text: '🔒 Khoá bình chọn', callback_data: `lock_poll:${pollId}` }]] },
                },
              );
              console.log(`[ZaloHandler] Poll ${pollId} score message edited OK`);
            } catch (editErr) {
              console.warn(`[ZaloHandler] Poll ${pollId} edit failed, sending new:`, editErr);
              const newScore = await tg.sendMessage(
                config.telegram.groupId,
                scoreText,
                {
                  message_thread_id: existingEntry.tgThreadId, parse_mode: 'HTML',
                  reply_parameters: { message_id: existingEntry.tgPollMsgId, allow_sending_without_reply: true }
                },
              );
              pollStore.updateScoreMsg(pollId, newScore.message_id);
            }
          } else {
            // existingEntry lost (bot restarted) — just send score as standalone message
            const sent = await tg.sendMessage(
              config.telegram.groupId,
              scoreText,
              { ...tgBase, parse_mode: 'HTML' },
            );
            saveTgMapping(sent);
          }
        }
        return;
      }

      // ── Fallback ───────────────────────────────────────────────────────────
      // Before fallback: detect contact card by content shape (contactUid field)
      // Zalo sends contact cards as msgType 'chat.forward' with contactUid in content
      {
        const rawContent = msg.data.content;
        const contactUid: string | undefined =
          (typeof rawContent === 'object' && rawContent !== null && 'contactUid' in rawContent)
            ? String((rawContent as Record<string, unknown>).contactUid)
            : (media.contactUid ? String(media.contactUid) : undefined);

        if (contactUid || msgType === ZALO_MSG_TYPES.CONTACT) {
          const uid = contactUid ?? '';
          const contactName = uid ? await resolveUserDisplayName(api, uid, uid) : uid;
          const qrUrl: string | undefined =
            (typeof rawContent === 'object' && rawContent !== null && 'qrCodeUrl' in rawContent)
              ? String((rawContent as Record<string, unknown>).qrCodeUrl)
              : media.qrCodeUrl;

          const body = `👤 <b>Danh thiếp</b>\nTên: <b>${escapeHtml(contactName)}</b>\nZalo ID: <code>${uid}</code>`;
          const fullText = type === ThreadType.Group ? `${groupCaption(bridgeSenderName)}\n${body}` : body;

          if (qrUrl) {
            // Send QR code image + caption
            try {
              const localPath = await downloadToTemp(qrUrl, `qr_${Date.now()}.jpg`);
              const sent = await tg.sendPhoto(
                config.telegram.groupId,
                'file://' + localPath,
                { ...tgBase, caption: fullText, parse_mode: 'HTML' },
              );
              saveTgMapping(sent);
              await cleanTemp(localPath);
            } catch {
              const sent = await tg.sendMessage(config.telegram.groupId, fullText, { ...tgBase, parse_mode: 'HTML' });
              saveTgMapping(sent);
            }
          } else {
            const sent = await tg.sendMessage(config.telegram.groupId, fullText, { ...tgBase, parse_mode: 'HTML' });
            saveTgMapping(sent);
          }
          return;
        }
      }

      // ── 13. E-card (birthday / event notification) ────────────────────────
      if (msgType === ZALO_MSG_TYPES.ECARD) {
        const ecardTitle = media.title ?? '';
        const ecardDesc = media.description ?? '';
        let ecardNotify = '';
        try {
          const p = JSON.parse(media.params ?? '{}') as { notifyTxt?: string };
          ecardNotify = p.notifyTxt ?? '';
        } catch { /* ignore */ }

        const lines: string[] = [];
        if (type === ThreadType.Group) lines.push(groupCaption(bridgeSenderName));
        lines.push(`🎂 <b>${escapeHtml(ecardTitle)}</b>`);
        if (ecardDesc && ecardDesc !== ecardTitle) lines.push(escapeHtml(ecardDesc));
        if (ecardNotify) lines.push(`<i>${escapeHtml(ecardNotify)}</i>`);
        const ecardCaption = lines.join('\n');

        const imgUrl = media.href;
        if (imgUrl) {
          try {
            const localPath = await downloadToTemp(imgUrl, `ecard_${Date.now()}.png`);
            const sent = await tg.sendPhoto(
              config.telegram.groupId,
              'file://' + localPath,
              { ...tgBase, caption: ecardCaption, parse_mode: 'HTML' },
            );
            saveTgMapping(sent);
            await cleanTemp(localPath);
          } catch {
            const sent = await tg.sendMessage(config.telegram.groupId, ecardCaption, { ...tgBase, parse_mode: 'HTML' });
            saveTgMapping(sent);
          }
        } else {
          const sent = await tg.sendMessage(config.telegram.groupId, ecardCaption, { ...tgBase, parse_mode: 'HTML' });
          saveTgMapping(sent);
        }
        return;
      }

      // ── 14. Admin xoá tin nhắn (chat.delete) ──────────────────────────────
      if (msgType === 'chat.delete') {
        // content là mảng JSON: [{type,actionType,uidFrom,uidTo,clientDelMsgId,globalDelMsgId,destId}]
        let deletedItems: Array<{
          uidFrom?: string;
          clientDelMsgId?: string | number;
          globalDelMsgId?: string | number;
          destId?: string | number;
        }> = [];
        try {
          const raw = msg.data.content;
          if (typeof raw === 'string') {
            deletedItems = JSON.parse(raw) as typeof deletedItems;
          } else if (Array.isArray(raw)) {
            deletedItems = raw as typeof deletedItems;
          }
        } catch { /* ignore parse error */ }

        if (deletedItems.length === 0) return;

        // Resolve tên admin đã xoá (uidFrom của event, không phải của tin bị xoá)
        const delActorUid = msg.data.uidFrom;
        const delActorName = await resolveUserDisplayName(api, delActorUid, 'Admin');

        for (const item of deletedItems) {
          // Zalo gửi các ID của tin bị xoá trong 3 trường:
          //   globalDelMsgId = server msgId (= globalMsgId / realMsgId)
          //   clientDelMsgId = client cliMsgId
          //   destId         = thường là msgId gốc (thêm vào để tăng khả năng tìm thấy)
          const globalId =
            item.globalDelMsgId !== undefined && String(item.globalDelMsgId) !== '0'
              ? String(item.globalDelMsgId)
              : undefined;
          const clientId =
            item.clientDelMsgId !== undefined && String(item.clientDelMsgId) !== '0'
              ? String(item.clientDelMsgId)
              : undefined;
          const destId =
            item.destId !== undefined && String(item.destId) !== '0'
              ? String(item.destId)
              : undefined;

          // Lookup lần lượt: msgStore (Zalo→TG messages) rồi sentMsgStore (TG→Zalo messages)
          const tgMsgId =
            (globalId ? (msgStore.getTgMsgId(accountId, globalId) ?? sentMsgStore.getByZaloMsgId(accountId, globalId)) : undefined) ??
            (clientId ? (msgStore.getTgMsgId(accountId, clientId) ?? sentMsgStore.getByZaloMsgId(accountId, clientId)) : undefined) ??
            (destId ? (msgStore.getTgMsgId(accountId, destId) ?? sentMsgStore.getByZaloMsgId(accountId, destId)) : undefined);

          if (tgMsgId === undefined) {
            // Tin nhắn bị xoá chưa từng được bridge (gửi trước khi bridge start,
            // hoặc từ thiết bị khác) — gửi thông báo chung vào topic, không reply.
            console.log(
              `[ZaloHandler] chat.delete: no TG mapping — globalDelMsgId=${globalId} clientDelMsgId=${clientId} destId=${destId}`,
              JSON.stringify(item),
            );
            await tg.sendMessage(
              config.telegram.groupId,
              `<i>🗑 Admin <b>${escapeHtml(delActorName)}</b> đã xoá một tin nhắn (chưa được bridge) trên Zalo</i>`,
              {
                ...(topicId > 1 ? { message_thread_id: topicId } : {}),
                parse_mode: 'HTML',
              },
            );
            continue;
          }

          await tg.sendMessage(
            config.telegram.groupId,
            `<i>🗑 Tin nhắn này đã bị <b>${escapeHtml(delActorName)}</b> (admin) xoá trên Zalo</i>`,
            {
              ...(topicId > 1 ? { message_thread_id: topicId } : {}),
              parse_mode: 'HTML',
              reply_parameters: { message_id: tgMsgId, allow_sending_without_reply: true },
            },
          );
          console.log(`[ZaloHandler] chat.delete: notified TG msg ${tgMsgId} deleted by ${delActorName} (${delActorUid})`);
        }
        return;
      }

      console.log(`[ZaloHandler] Unhandled msgType="${msgType}" content:`, JSON.stringify(msg.data.content));
      const fallback = type === ThreadType.Group
        ? `${groupCaption(bridgeSenderName)}\n<i>[${msgType}]</i>`
        : `<i>[${msgType}]</i>`;
      const sentFallback = await tg.sendMessage(config.telegram.groupId, fallback, {
        ...tgBase,
        parse_mode: 'HTML',
      });
      saveTgMapping(sentFallback);
    } catch (err) {
      // If the TG topic was deleted, clear the stale mapping so the next message
      // from this conversation will trigger topic recreation automatically.
      if (isTopicDeletedError(err)) {
        const staleTopicId = store.getTopicByZalo(accountId, msg.threadId, msg.type as 0 | 1);
        if (staleTopicId !== undefined) {
          console.warn(`[Zalo→TG] Topic ${staleTopicId} was deleted — removing stale mapping for ${msg.threadId}`);
          store.remove(staleTopicId);
        }
      } else {
        console.error('[ZaloHandler] Error:', err);
      }
    }
    }).finally(() => {
      console.log(`[ZaloHandler DEBUG TRACE] msgId=${msg.data.msgId} - finally block`);
      if (msg.data?.msgId) msgStore.unmarkInFlight(accountId, msg.data.msgId);
    });
    _messageQueues.set(queueKey, nextPromise);
  });


  // Catch-up stream from zca-js after reconnect.
  // Replays recent messages through the same main handler to refill bridges.
  api.listener.on('old_messages', (messages: ZaloMessage[]) => {
    if (!Array.isArray(messages) || messages.length === 0) return;
    const sorted = [...messages].sort((a, b) => Number(a?.data?.ts ?? 0) - Number(b?.data?.ts ?? 0));
    console.log(`[Zalo→TG] Catch-up old_messages: replay ${sorted.length} item(s)`);
    for (const oldMsg of sorted) {
      api.listener.emit('message', oldMsg as any);
    }
  });

  // ── Undo (thu hồi tin nhắn) ────────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.listener.on('undo', async (undo: any) => {
    try {
      const data = undo?.data;
      // The recalled Zalo message ID.
      // Group chat: content.globalMsgId is set.
      // Personal chat: globalMsgId=0, realMsgId="0", but content.cliMsgId is the cliMsgId
      // of the recalled message (which we also store in _zaloToTg via zaloMsgIds).
      const rawMsgId =
        (data?.content?.globalMsgId && data.content.globalMsgId !== 0)
          ? String(data.content.globalMsgId)
          : (data?.content?.cliMsgId && String(data.content.cliMsgId) !== '0')
            ? String(data.content.cliMsgId)
            : '';
      const zaloMsgId = rawMsgId;
      if (!zaloMsgId) {
        console.log(`[ZaloHandler] Undo: could not resolve msgId, raw undo data:`, JSON.stringify(data));
        return;
      }

      // Skip notification if we just initiated this recall from Telegram (prevents duplicate "🗑" message)
      if (recentlyRecalledMsgIds.has(zaloMsgId)) {
        console.log(`[ZaloHandler] Undo: skip notification for recently-recalled msgId=${zaloMsgId}`);
        return;
      }

      const tgMsgId = msgStore.getTgMsgId(accountId, zaloMsgId);
      if (tgMsgId === undefined) {
        console.log(`[ZaloHandler] Undo: no TG mapping for zaloMsgId=${zaloMsgId}`);
        return;
      }

      // Find which topic this message belongs to
      const zaloId = undo?.threadId ?? data?.idTo;
      const type = (undo?.isGroup ? 1 : 0) as 0 | 1;
      const topicId = store.getTopicByZalo(accountId, String(zaloId), type);
      if (topicId === undefined) return;

      // Reply to the original forwarded TG message to notify it was recalled on Zalo
      await tg.sendMessage(
        config.telegram.groupId,
        `<i>🗑 Tin nhắn này đã bị thu hồi trên Zalo</i>`,
        {
          ...(topicId > 1 ? { message_thread_id: topicId } : {}),
          parse_mode: 'HTML',
          reply_parameters: { message_id: tgMsgId, allow_sending_without_reply: true },
        },
      );
      console.log(`[ZaloHandler] Undo: notified recall for TG msg ${tgMsgId} (zaloMsgId=${zaloMsgId})`);
    } catch (err) {
      console.error('[ZaloHandler] Undo error:', err);
    }
  });

  // ── Reaction (cảm xúc) ─────────────────────────────────────────────────────
  const REACTION_EMOJI: Record<string, string> = {
    '/-heart': '❤️',
    '/-strong': '👍',
    ':>': '😄',
    ':o': '😮',
    ':-((': '😢',
    ':-h': '😡',
    ':-*': '😘',
    ":')": '😂',
    '/-shit': '💩',
    '/-rose': '🌹',
    '/-break': '💔',
    '/-weak': '👎',
    ';xx': '🥰',
    ';-/': '😕',
    ';-)': '😉',
    '/-fade': '✨',
    '/-ok': '👌',
    '/-v': '✌️',
    '/-thanks': '🙏',
    '/-punch': '👊',
    '/-no': '🙅',
    '/-loveu': '🤟',
    '--b': '😞',
    ':((': '😭',
    'x-)': '😎',
    '_()_': '🙏',
    '/-bd': '🎂',
    '/-bome': '💣',
    '/-beer': '🍺',
    '/-li': '☀️',
    '/-share': '🔁',
    '/-bad': '😤',
    '': '❌',  // remove reaction
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.listener.on('reaction', async (reaction: any) => {
    try {
      const data = reaction?.data;
      const rIcon: string = data?.content?.rIcon ?? '';
      const emoji = REACTION_EMOJI[rIcon] ?? rIcon;

      // If empty reaction icon → user removed reaction; skip notification
      if (!rIcon) return;

      const rMsgs: Array<{ gMsgID?: string | number; cMsgID?: string | number }> = data?.content?.rMsg ?? [];
      const targetMsgIds = Array.from(new Set([
        String(rMsgs[0]?.gMsgID ?? ''),
        String(rMsgs[0]?.cMsgID ?? ''),
        String(data?.msgId ?? ''),
        String(data?.cliMsgId ?? ''),
      ].map(id => id.trim()).filter(id => id && id !== '0')));
      if (targetMsgIds.length === 0) return;

      const zaloId = String(reaction?.threadId ?? data?.idTo ?? "");
      if (!zaloId) return;

      const actorUid = typeof data?.uidFrom === 'string' ? data.uidFrom.trim() : '';
      const rawName = typeof data?.dName === 'string' ? data.dName.trim() : '';

      if (reactionEventDedupeStore.isDuplicateZaloInbound({
        zaloId,
        targetMsgIds,
        icon: rIcon,
        actorUid: actorUid || undefined,
        actorName: rawName || undefined,
      })) {
        console.log(`[ZaloHandler] Reaction: skip duplicate event ${zaloId}/${targetMsgIds.join('|')}/${rIcon}`);
        return;
      }

      if (reaction?.isSelf && targetMsgIds.some(msgId => reactionEchoStore.consume(zaloId, msgId, rIcon))) {
        console.log(`[ZaloHandler] Reaction: skip bridge echo for ${zaloId}/${targetMsgIds.join('|')}/${rIcon}`);
        return;
      }

      let tgMsgId: number | undefined;
      for (const msgId of targetMsgIds) {
        tgMsgId = msgStore.getTgMsgId(accountId, msgId) ?? sentMsgStore.getByZaloMsgId(accountId, msgId);
        if (tgMsgId !== undefined) break;
      }
      if (tgMsgId === undefined) {
        console.log(`[ZaloHandler] Reaction: no TG mapping for target=${targetMsgIds.join('|')}`);
        return;
      }

      const type = (reaction?.isGroup ? 1 : 0) as 0 | 1;
      const topicId = store.getTopicByZalo(accountId, zaloId, type);
      if (topicId === undefined) return;

      const actorName = rawName || await resolveUserDisplayName(api, actorUid || undefined, 'ai đó');

      // Aggregate reactions: update the summary entry then debounce send/edit
      const entry = reactionSummaryStore.upsert(tgMsgId, emoji, actorName);

      if (entry.debounceTimer) clearTimeout(entry.debounceTimer);
      entry.debounceTimer = setTimeout(async () => {
        entry.debounceTimer = null;
        const didReply = await maybeAutoReply(api, accountId, zaloId, type);
        if (didReply) return;
        const text = reactionSummaryStore.buildText(entry);
        if (!text) return;
        // Skip if text hasn't changed (same person reacting fires multiple events)
        if (text === entry.lastSentText) return;
        try {
          if (entry.summaryTgMsgId === null) {
            // First reaction: send a new reply message
            const sent = await tg.sendMessage(
              config.telegram.groupId,
              text,
              {
                ...(topicId > 1 ? { message_thread_id: topicId } : {}),
                parse_mode: 'HTML',
                reply_parameters: { message_id: tgMsgId, allow_sending_without_reply: true },
              },
            );
            reactionSummaryStore.setSummaryMsgId(tgMsgId, sent.message_id);
            entry.lastSentText = text;
          } else {
            // Subsequent reactions: edit the existing summary message
            await tg.editMessageText(
              config.telegram.groupId,
              entry.summaryTgMsgId,
              undefined,
              text,
              { parse_mode: 'HTML' },
            );
            entry.lastSentText = text;
          }
        } catch (editErr) {
          const msg = editErr instanceof Error ? editErr.message : String(editErr);
          if (!msg.includes('message is not modified')) {
            console.warn('[ZaloHandler] Reaction summary update failed:', editErr);
          }
        }
      }, 600);
    } catch (err) {
      console.error('[ZaloHandler] Reaction error:', err);
    }
  });

  // Catch-up stream from zca-js after reconnect.
  // Replays reaction history through the same reaction pipeline + dedupe.
  api.listener.on('old_reactions', (reactions: any[], isGroup: boolean) => {
    if (!Array.isArray(reactions) || reactions.length === 0) return;
    console.log(`[Zalo→TG] Catch-up old_reactions: replay ${reactions.length} item(s), isGroup=${isGroup}`);
    for (const reaction of reactions) {
      if (reaction && reaction.isGroup === undefined) reaction.isGroup = isGroup;
      api.listener.emit('reaction', reaction);
    }
  });

  // ── Group events (vào/rời nhóm) ────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.listener.on('group_event', async (event: any) => {
    try {
      const type = event?.type as string | undefined;
      const data = event?.data;
      const groupId = String(event?.threadId ?? data?.groupId ?? '');
      if (!groupId) return;

      // ── Join request: someone wants to join the group ─────────────────────
      if (type === 'join_request') {
        const uids: string[] = data?.uids ?? [];
        if (!uids.length) return;

        // Check admin status — must call web API (adminIds not in AppGroupData)
        let adminIds: string[] = [];
        let creatorId = '';
        try {
          const fullInfo = await api.getGroupInfo(groupId) as {
            gridInfoMap?: Record<string, { adminIds?: string[]; creatorId?: string }>;
          };
          const gInfo = fullInfo?.gridInfoMap?.[groupId];
          adminIds = gInfo?.adminIds ?? [];
          creatorId = gInfo?.creatorId ?? '';
        } catch { /* ignore */ }

        const ownUid = String(api.getOwnId?.() ?? '');
        const isAdmin = ownUid && (adminIds.includes(ownUid) || creatorId === ownUid);
        if (!isAdmin) {
          console.log(`[ZaloHandler] join_request group=${groupId}: bot is not admin, skip`);
          return;
        }

        const topicId = store.getTopicByZalo(accountId, groupId, 1 /* Group */);
        if (topicId === undefined) return;

        const totalPending: number = data?.totalPending ?? uids.length;

        for (const uid of uids) {
          const displayName = await resolveUserDisplayName(api, uid, uid);

          const text = `🔔 <b>${escapeHtml(displayName)}</b> (<code>${uid}</code>) muốn tham gia nhóm.\n\nTổng đang chờ duyệt: ${totalPending}`;
          await tg.sendMessage(
            config.telegram.groupId,
            text,
            {
              ...(topicId > 1 ? { message_thread_id: topicId } : {}),
              parse_mode: 'HTML',
              reply_markup: {
                inline_keyboard: [[
                  { text: '✅ Duyệt', callback_data: `gm:approve:${accountId}:${groupId}:${uid}` },
                  { text: '❌ Từ chối', callback_data: `gm:reject:${accountId}:${groupId}:${uid}` },
                ]],
              },
            },
          );
        }
        console.log(`[ZaloHandler] join_request group=${groupId} uids=${uids.join(',')} (admin=${ownUid})`);
        return;
      }

      // ── Poll vote: UPDATE_BOARD with BoardType.Poll ────────────────────────
      if (type === 'update_board' || type === 'remove_board') {
        // groupTopic.params is a JSON string containing poll info
        const rawParams = data?.groupTopic?.params ?? data?.topic?.params ?? '';
        let params: { boardType?: number; pollId?: number } = {};
        try { params = JSON.parse(rawParams); } catch { /* ignore */ }
        // BoardType.Poll = 3
        if (params.boardType === 3 && params.pollId) {
          const pollId = params.pollId;
          console.log(`[ZaloHandler] group_event update_board pollId=${pollId}`);
          const entry = pollStore.getByPollId(pollId);
          if (entry) {
            await new Promise(r => setTimeout(r, 600));
            let detail: Awaited<ReturnType<typeof api.getPollDetail>> | undefined;
            try { detail = await api.getPollDetail(pollId); } catch { /* ignore */ }
            if (detail?.options) {
              const actorName = data?.updateMembers?.[0]?.dName ?? data?.creatorId ?? '';
              const header = actorName ? `${actorName} vừa bình chọn` : 'Cập nhật bình chọn';
              const scoreText = buildScoreText(header, detail.options, detail.closed ?? false);
              console.log(`[ZaloHandler] Poll ${pollId} update:`, detail.options.map((o: { content: string; votes: number }) => `${o.content}=${o.votes}`).join(', '));
              try {
                await tg.editMessageText(
                  config.telegram.groupId,
                  entry.tgScoreMsgId,
                  undefined,
                  scoreText,
                  {
                    parse_mode: 'HTML',
                    reply_markup: detail.closed
                      ? { inline_keyboard: [] }
                      : { inline_keyboard: [[{ text: '🔒 Khoá bình chọn', callback_data: `lock_poll:${pollId}` }]] },
                  },
                );
              } catch {
                const newScore = await tg.sendMessage(
                  config.telegram.groupId,
                  scoreText,
                  {
                    message_thread_id: entry.tgThreadId, parse_mode: 'HTML',
                    reply_parameters: { message_id: entry.tgPollMsgId, allow_sending_without_reply: true },
                    reply_markup: detail.closed
                      ? { inline_keyboard: [] }
                      : { inline_keyboard: [[{ text: '🔒 Khoá bình chọn', callback_data: `lock_poll:${pollId}` }]] }
                  },
                );
                pollStore.updateScoreMsg(pollId, newScore.message_id);
              }
            }
          } else {
            console.log(`[ZaloHandler] update_board pollId=${pollId} not in pollStore (no TG mapping)`);
          }
        }
        return;
      }

      // ── Group name change: update TG topic name ────────────────────────────────────────
      // Zalo sends act="update" (type="update") when group is renamed, with groupName in data.
      // act="update_setting" is kept as fallback.
      if (type === 'update' || type === 'update_setting') {
        const newName: string = (
          (data?.groupName as string | undefined) ??
          (data?.name as string | undefined) ??
          ''
        ).trim();
        if (newName) {
          const tId = store.getTopicByZalo(accountId, groupId, 1);
          if (tId !== undefined) {
            await tg.editForumTopic(
              config.telegram.groupId, tId, { name: `[${accountName}] ` + topicName(newName, 1) },
            ).catch(() => undefined);
            const existing = store.getEntryByTopic(tId);
            if (existing) store.set({ ...existing, name: newName });
            _groupInfoCache.delete(groupId);
            console.log(`[ZaloHandler] GroupEvent ${type}: group ${groupId} renamed to "${newName}"`);
          }
        }
        return;
      }

      // Only notify for join/leave/remove — skip other setting changes, pins, etc.
      const NOTIFY_TYPES = new Set(['join', 'leave', 'remove_member', 'block_member']);
      if (!type || !NOTIFY_TYPES.has(type)) return;

      const topicId = store.getTopicByZalo(accountId, groupId, 1 /* Group */);
      if (topicId === undefined) return;

      const members: Array<{ id?: string, uid?: string, dName?: string }> = data?.updateMembers ?? [];
      const resolvedNames = await Promise.all(members.map(async m => {
        const dName = m.dName?.trim();
        if (dName) return dName;
        const uid = m.id || m.uid;
        if (uid) return await resolveUserDisplayName(api, uid, '?');
        return '?';
      }));
      const names = resolvedNames.join(', ');
      const actor = data?.creatorId === data?.sourceId ? '' : '';  // unused for now
      void actor;

      let notifText = '';
      if (type === 'join') {
        notifText = `➕ <b>${escapeHtml(names)}</b> đã tham gia nhóm`;
      } else if (type === 'leave') {
        notifText = `➖ <b>${escapeHtml(names)}</b> đã rời nhóm`;
      } else if (type === 'remove_member') {
        notifText = `🚫 <b>${escapeHtml(names)}</b> đã bị xóa khỏi nhóm`;
      } else if (type === 'block_member') {
        notifText = `🔒 <b>${escapeHtml(names)}</b> đã bị chặn khỏi nhóm`;
      }

      if (!notifText) return;

      await tg.sendMessage(
        config.telegram.groupId,
        `<i>${notifText}</i>`,
        { ...(topicId > 1 ? { message_thread_id: topicId } : {}), parse_mode: 'HTML' },
      );
      console.log(`[ZaloHandler] GroupEvent type=${type} group=${groupId}`);
    } catch (err) {
      console.error('[ZaloHandler] GroupEvent error:', err);
    }
  });

  // ── Friend events (lời mời kết bạn, chấp nhận, ...) ──────────────────────
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  api.listener.on('friend_event', async (evt: any) => {
    try {
      // Only care about incoming friend request (someone requesting to be our friend)
      if (evt.type !== FriendEventType.REQUEST) return;
      // isSelf = we sent the request, skip
      if (evt.isSelf) return;

      const data = evt.data as { fromUid: string; toUid: string; message: string };
      const fromUid = data?.fromUid;
      if (!fromUid) return;

      const displayName = await resolveUserDisplayName(api, fromUid, fromUid);

      const msgText = data?.message?.trim();

      await tg.sendMessage(
        config.telegram.groupId,
        `👤 <b>${escapeHtml(displayName)}</b> muốn kết bạn với bạn qua Zalo!${msgText ? `\n💬 <i>${escapeHtml(msgText)}</i>` : ''}`,
        {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [[
              { text: '✅ Chấp nhận', callback_data: `fr:accept:${accountId}:${fromUid}` },
              { text: '❌ Từ chối', callback_data: `fr:reject:${accountId}:${fromUid}` },
            ]],
          },
        },
      );
      console.log(`[ZaloHandler] FriendEvent REQUEST from ${fromUid} (${displayName})`);
    } catch (err) {
      console.error('[ZaloHandler] FriendEvent error:', err);
    }
  });
}
