import {
  PeerCard,
  isValidRecordTime,
  verifyRecord,
} from "../../nos/peer/index.js";
import { SNS_COLLECTIONS, SNS_SCHEMA_VERSION } from "./constants.js";
import { isObject, readPostPayload } from "./normalize.js";

export const decodeProfileRecord = async (ctx, record, expectedUserId) => {
  if (
    !record
    || record.appId !== ctx.appId
    || record.collection !== SNS_COLLECTIONS.profiles
    || record.authorId !== expectedUserId
    || record.deleted
    || !record.payload
    || record.payload.v !== SNS_SCHEMA_VERSION
    || !isValidRecordTime(record)
    || !(await verifyRecord(record))
  ) {
    return null;
  }
  const card = PeerCard.from(record.payload.card);
  if (
    card.userId !== expectedUserId
    || card.publicKey !== record.publicKey
    || !(await PeerCard.verify(card))
  ) {
    return null;
  }
  return card;
};

export const decodePost = async (ctx, record, likedBy) => {
  if (
    !record
    || record.appId !== ctx.appId
    || record.collection !== SNS_COLLECTIONS.posts
    || record.deleted
    || !record.id
    || !record.authorId
    || !isValidRecordTime(record)
    || !(await verifyRecord(record))
  ) {
    return null;
  }
  const content = readPostPayload(record.payload);
  if (!content) return null;
  return {
    id: record.id,
    authorId: record.authorId,
    title: content.title,
    content: content.content,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    version: record.version,
    ...(likedBy ? { likedBy } : {}),
    record,
  };
};

export const decodeLikeRecord = async (ctx, record, expectedLiker = null) => {
  if (
    !record
    || record.appId !== ctx.appId
    || record.collection !== SNS_COLLECTIONS.likes
    || record.deleted
    || !record.payload
    || record.payload.v !== SNS_SCHEMA_VERSION
    || !isObject(record.payload.snapshot)
    || (expectedLiker && record.authorId !== expectedLiker)
    || !(await verifyRecord(record))
  ) {
    return null;
  }
  return decodePost(ctx, record.payload.snapshot, record.authorId);
};

export const decodeFollowRecord = async (ctx, record, expectedFollower = null) => {
  if (
    !record
    || record.appId !== ctx.appId
    || record.collection !== SNS_COLLECTIONS.follows
    || record.deleted
    || !record.payload
    || record.payload.v !== SNS_SCHEMA_VERSION
    || typeof record.payload.targetId !== "string"
    || !record.payload.targetId
    || (expectedFollower && record.authorId !== expectedFollower)
    || !(await verifyRecord(record))
  ) {
    return null;
  }
  return {
    userId: record.payload.targetId,
    updatedAt: record.updatedAt,
    record,
  };
};
