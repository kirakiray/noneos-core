import { PeerCard } from "../../nos/peer/index.js";
import { SNS_COLLECTIONS, SNS_SCHEMA_VERSION } from "./constants.js";
import { normalizeUserId, readFollowingCount } from "./normalize.js";
import { decodeProfileRecord } from "./records.js";
import { countFollowingFromRecords } from "./follows.js";

export const publishProfile = async (ctx, card = ctx.owner.card) => {
  if (!card || card.userId !== ctx.owner.id) {
    throw new Error("SNS profile does not belong to the current user");
  }
  if (!(await PeerCard.verify(card))) {
    throw new Error("SNS profile requires a valid signed PeerCard");
  }

  const profiles = ctx.collection(SNS_COLLECTIONS.profiles);
  const followingCount = (await countFollowingFromRecords(ctx, ctx.owner.id)).count;
  const existing = await profiles.getLocal(ctx.owner.id);
  if (
    existing
    && !existing.deleted
    && existing.payload?.v === SNS_SCHEMA_VERSION
    && existing.payload?.card?.signature === card.signature
    && readFollowingCount(existing.payload) === followingCount
  ) {
    return card;
  }
  await profiles.put({
    v: SNS_SCHEMA_VERSION,
    card: card.toJSON(),
    stats: { followingCount },
  }, { id: ctx.owner.id });
  return card;
};

export const profileOf = async (ctx, userId) => {
  const targetId = normalizeUserId(userId);
  if (targetId === ctx.owner.id) return ctx.owner.card;

  const page = await ctx.store.queryPage({
    from: [targetId],
    authors: [targetId],
    collection: SNS_COLLECTIONS.profiles,
    limit: 1,
  });
  for (const record of page.records) {
    const profile = await decodeProfileRecord(ctx, record, targetId);
    if (profile) return profile;
  }

  // 已经建立 PeerSession 时，连接握手交换的卡片也可作为资料。
  const peerCard = ctx.owner.peer?.(targetId)?.card;
  if (
    peerCard
    && peerCard.userId === targetId
    && await PeerCard.verify(peerCard)
  ) {
    return peerCard;
  }
  return null;
};
