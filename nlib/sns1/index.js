/**
 * sns1 —— 建立 NoneOS Peer / Store 之上的试验性 SNS 领域层。
 *
 * API 尚不稳定，可能随试验结果调整或移除；不应把它当作稳定协议。
 * 它不新增传输或存储机制：资料、博客、关注和点赞全部是普通签名 Store 记录。
 */
import {
  SNS_APP_ID,
  SNS_COLLECTIONS,
  SNS_SCHEMA_VERSION,
} from "./constants.js";
import { createContext } from "./context.js";
import * as profileApi from "./profile.js";
import * as postsApi from "./posts.js";
import * as followsApi from "./follows.js";
import * as likesApi from "./likes.js";
import * as feedsApi from "./feeds.js";

export { SNS_APP_ID, SNS_COLLECTIONS, SNS_SCHEMA_VERSION };

export class Sns {
  #owner;
  #appId;
  #service;
  #ctx;

  constructor(owner, appId, service) {
    if (!owner || typeof owner.id !== "string" || !owner.id) {
      throw new TypeError("Sns requires a PeerUser-like owner");
    }
    if (typeof appId !== "string" || !appId) {
      throw new TypeError("Sns requires an appId");
    }
    if (!service?.store?.collection) {
      throw new TypeError("Sns requires a PeerService-like service");
    }
    this.#owner = owner;
    this.#appId = appId;
    this.#service = service;
    this.#ctx = createContext(owner, appId, service);
  }

  /**
   * 为指定 PeerUser 打开 SNS 门面。默认使用公共的 noneos-sns 命名空间；
   * 传入其他 appId 可得到相互隔离的 SNS 实例。
   */
  static open(owner, { appId = SNS_APP_ID, storage } = {}) {
    if (typeof owner?.openApp !== "function" || typeof owner?.id !== "string") {
      throw new TypeError("Sns.open requires a PeerUser-like owner");
    }
    const service = owner.openApp(appId, storage ? { storage } : undefined);
    return new Sns(owner, appId, service);
  }

  get owner() {
    return this.#owner;
  }

  get appId() {
    return this.#appId;
  }

  get service() {
    return this.#service;
  }

  /** 当前用户的公开资料仍由现有的 PeerCard / PeerProfile 持有。 */
  get profile() {
    return this.#owner.card;
  }

  /**
   * 让其他用户可以通过服务发现找到自己。
   * 同时发布当前签名资料，并开始响应 Store 查询。
   */
  async serve() {
    await this.#owner.profile?.ensureValid?.();
    await this.publishProfile();
    await this.#service.serve();
    return this;
  }

  /** 将当前用户已经签好名的 PeerCard 发布到 SNS profiles 集合。 */
  async publishProfile() {
    return profileApi.publishProfile(this.#ctx);
  }

  /** 读取一个用户的签名资料。离线或不存在时返回 null。 */
  async profileOf(userId) {
    return profileApi.profileOf(this.#ctx, userId);
  }

  /** 发布一篇署名博客。返回已签名内容的 SnsPost 视图。 */
  async publishPost(input) {
    return postsApi.publishPost(this.#ctx, input);
  }

  /** 修改自己的一篇博客；未传入的字段保持不变。 */
  async editPost(postId, patch) {
    return postsApi.editPost(this.#ctx, postId, patch);
  }

  /** 删除自己的博客，写入标准 Store tombstone。 */
  async deletePost(postId) {
    return postsApi.deletePost(this.#ctx, postId);
  }

  /** 读取自己的博客，按更新时间从新到旧分页。 */
  async myPosts({ limit = 20, cursor = null } = {}) {
    return postsApi.myPosts(this.#ctx, { limit, cursor });
  }

  /** 主动关注一个用户。关注本身是我签名的本地 Store 记录。 */
  async follow(userId) {
    const record = await followsApi.follow(this.#ctx, userId);
    await this.publishProfile();
    return record;
  }

  async unfollow(userId) {
    const removed = await followsApi.unfollow(this.#ctx, userId);
    if (removed) await this.publishProfile();
    return removed;
  }

  async isFollowing(userId) {
    return followsApi.isFollowing(this.#ctx, userId);
  }

  /** 返回我当前关注的 userId 列表，最新关注的排前面。 */
  async following() {
    return followsApi.following(this.#ctx);
  }

  /**
   * 读取某个用户正在关注的人。返回目标用户 userId 的分页列表；
   * 自己调用时直接读本地，不发起网络请求。
   */
  async followingOf(userId, { limit = 20, cursor = null, timeout = 3000 } = {}) {
    return followsApi.followingOf(this.#ctx, userId, { limit, cursor, timeout });
  }

  /**
   * 获取某个人的个人页面数据：
   * profile = 个人资料；followingCount = 关注数量；
   * posts = 自己写的博客；likes = 主动点赞过的帖子。
   * 自己调用时直接读本地，不发起网络请求。
   */
  async user(userId, { limit = 20, cursor = null, timeout = 3000 } = {}) {
    return feedsApi.user(this.#ctx, userId, { limit, cursor, timeout });
  }

  /** 读取某个用户主动点赞的帖子。 */
  async likedBy(userId, { limit = 20, cursor = null, timeout = 3000 } = {}) {
    return likesApi.likedBy(this.#ctx, userId, { limit, cursor, timeout });
  }

  /**
   * 广场：合并本机内容 + 当前可发现的在线 SNS 服务提供者的 posts 与 likes。
   * 当前版本没有全局索引，只返回本次发现并查询到的结果，不做跨请求分页。
   */
  async square({ limit = 20, timeout = 3000, discoverLimit = 20 } = {}) {
    return feedsApi.square(this.#ctx, { limit, timeout, discoverLimit });
  }

  /** 只看我关注的人：汇总他们自己写的博客与他们点赞的帖子。 */
  async followingFeed({ limit = 20, timeout = 3000 } = {}) {
    return feedsApi.followingFeed(this.#ctx, { limit, timeout });
  }

  /**
   * 主动点赞一篇博客，保存带原作者签名的帖子快照到自己的 likes 集合。
   * 这是用户主动行为，与是否关注原作者无关；重复点赞是幂等的。
   */
  async like(post) {
    return likesApi.like(this.#ctx, post);
  }

  /** 检查自己是否点赞过这篇博客。 */
  async isLiked(post) {
    return likesApi.isLiked(this.#ctx, post);
  }

  /** 取消自己的点赞；已经传给别人的快照无法撤回。 */
  async unlike(post) {
    return likesApi.unlike(this.#ctx, post);
  }

  close() {
    this.#service.close?.();
  }
}
