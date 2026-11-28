/**
 * PeerCard：随身份一起保存、在互联时交换的公开资料卡片
 *
 * 卡片不是加密身份的一部分，但属于这个 userId。
 * 只包含公开信息，不包含私钥。
 */
const MAX_NAME = 80;
const MAX_BIO = 500;
const MAX_AVATAR = 200_000;

const toString = (value, max) =>
  typeof value === "string" ? value.slice(0, max) : "";

export class PeerCard {
  constructor({ name, bio, avatar, updatedAt } = {}) {
    this.name = toString(name, MAX_NAME);
    this.bio = toString(bio, MAX_BIO);
    this.avatar = toString(avatar, MAX_AVATAR);
    this.updatedAt = typeof updatedAt === "string" ? updatedAt : null;
  }

  static from(value) {
    if (value instanceof PeerCard) return value;
    return new PeerCard(value || {});
  }

  static createDefault(account = "default") {
    return new PeerCard({
      name: account === "default" ? "未命名用户" : account,
      updatedAt: null,
    });
  }

  update(patch = {}) {
    if (Object.hasOwn(patch, "name")) this.name = toString(patch.name, MAX_NAME);
    if (Object.hasOwn(patch, "bio")) this.bio = toString(patch.bio, MAX_BIO);
    if (Object.hasOwn(patch, "avatar")) {
      this.avatar = toString(patch.avatar, MAX_AVATAR);
    }
    this.updatedAt = new Date().toISOString();
    return this;
  }

  toJSON() {
    return {
      name: this.name,
      bio: this.bio,
      avatar: this.avatar,
      updatedAt: this.updatedAt,
    };
  }
}
