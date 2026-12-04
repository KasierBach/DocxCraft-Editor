import { Prisma, type PrismaClient } from './generated/prisma/client.ts';

export type OAuthProfile = {
  provider: string;
  providerAccountId: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  avatarUrl: string | null;
};

export type SignedInAccount = {
  userId: string;
  /** True when this sign-in created the account rather than matching an existing one. */
  created: boolean;
};

/**
 * Account lifecycle for the hosted product: anonymous guests, OAuth sign-in, and
 * merging a guest's documents into the account they sign in to.
 */
export class AccountService {
  private readonly prisma: PrismaClient;

  constructor({ prisma }: { prisma: PrismaClient }) {
    this.prisma = prisma;
  }

  /** Creates the anonymous user behind an instant, no-signup workspace. */
  async createGuest() {
    const user = await this.prisma.user.create({ data: { isAnonymous: true } });
    return { id: user.id, createdAt: user.createdAt };
  }

  /** The provider subject determines account ownership. A verified email can receive shares. */
  async findOrCreateUserFromProfile(profile: OAuthProfile): Promise<SignedInAccount> {
    const identity = { provider: profile.provider, providerAccountId: profile.providerAccountId };
    const verifiedEmail = profile.emailVerified ? profile.email?.trim().toLowerCase() || null : null;

    for (let attempt = 0; ; attempt += 1) {
      try {
        return await this.prisma.$transaction(async (tx) => {
          const linked = await tx.oAuthAccount.findUnique({
            where: { provider_providerAccountId: identity },
            include: { user: { select: { deletedAt: true } } },
          });
          if (linked?.user.deletedAt) throw new Error('This account is no longer available.');

          const claimed = verifiedEmail
            ? await tx.user.findUnique({ where: { email: verifiedEmail }, select: { id: true } })
            : null;
          const email = claimed && claimed.id !== linked?.userId ? null : verifiedEmail;
          const data = { email, emailVerified: email !== null, name: profile.name ?? undefined, avatarUrl: profile.avatarUrl ?? undefined };
          if (linked) {
            await tx.user.update({ where: { id: linked.userId }, data });
            return { userId: linked.userId, created: false };
          }

          const user = await tx.user.create({ data: { ...data, oauthAccounts: { create: identity } } });
          return { userId: user.id, created: true };
        });
      } catch (error) {
        // A simultaneous sign-in may have claimed this subject or email first.
        if (!(error instanceof Prisma.PrismaClientKnownRequestError) || error.code !== 'P2002' || attempt >= 2) throw error;
      }
    }
  }

  /**
   * Moves a guest's documents to the signed-in account and removes the guest.
   * Documents are reassigned before the delete so the cascade removes nothing.
   * Returns the number of documents claimed, or null if the guest cannot be claimed.
   */
  async mergeGuestIntoUser(guestUserId: string, userId: string) {
    if (guestUserId === userId) return null;

    return this.prisma.$transaction(async (tx) => {
      // Reassignment must serialize with writes for both accounts.
      await tx.$queryRaw`SELECT id FROM users WHERE id IN (${guestUserId}::uuid, ${userId}::uuid) ORDER BY id FOR NO KEY UPDATE`;
      // Only one upgrade can claim the guest and receive the draft handoff.
      const claimed = await tx.user.updateMany({
        where: { id: guestUserId, isAnonymous: true },
        data: { isAnonymous: false },
      });
      if (claimed.count === 0) return null;

      const moved = await tx.document.updateMany({
        where: { ownerId: guestUserId },
        data: { ownerId: userId },
      });
      await tx.user.delete({ where: { id: guestUserId } });
      return moved.count;
    });
  }

  /**
   * Sets the display name. A provider sign-in may overwrite it later:
   * a later OAuth sign-in refreshes `name` when the provider supplies one.
   */
  async updateDisplayName(userId: string, displayName: string) {
    return this.prisma.user.update({
      where: { id: userId },
      data: { name: displayName },
    });
  }

  /** The OAuth identities linked to the account, oldest first. */
  async listLinkedProviders(userId: string) {
    const rows = await this.prisma.oAuthAccount.findMany({
      where: { userId },
      orderBy: { createdAt: 'asc' },
    });

    return rows.map((row) => ({ provider: row.provider, linkedAt: row.createdAt }));
  }

  /**
   * Unlinks one identity. Refusing the caller's last sign-in method keeps a
   * non-anonymous account from being locked out; the check and the delete share
   * a transaction so two concurrent disconnects cannot both pass it.
   */
  async disconnectProvider(
    userId: string,
    provider: string,
    { isAnonymous }: { isAnonymous: boolean },
  ): Promise<'disconnected' | 'not-linked' | 'last-method'> {
    return this.prisma.$transaction(async (tx) => {
      const linked = await tx.oAuthAccount.findMany({
        where: { userId },
        select: { provider: true },
      });

      if (!linked.some((entry) => entry.provider === provider)) {
        return 'not-linked';
      }
      if (linked.length === 1 && !isAnonymous) {
        return 'last-method';
      }

      await tx.oAuthAccount.deleteMany({ where: { userId, provider } });
      return 'disconnected';
    });
  }

  /** Metadata-only export of the account and its documents (no blob contents). */
  async exportAccount(userId: string) {
    const user = await this.prisma.user.findUniqueOrThrow({ where: { id: userId } });
    const documents = await this.prisma.document.findMany({
      where: { ownerId: userId, deletedAt: null },
      orderBy: { updatedAt: 'desc' },
      select: {
        id: true,
        name: true,
        sizeInBytes: true,
        versionCount: true,
        createdAt: true,
        updatedAt: true,
      },
    });

    return {
      exportedAt: new Date().toISOString(),
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        isAnonymous: user.isAnonymous,
        createdAt: user.createdAt.toISOString(),
      },
      documents: documents.map((document) => ({
        ...document,
        sizeInBytes: Number(document.sizeInBytes),
        createdAt: document.createdAt.toISOString(),
        updatedAt: document.updatedAt.toISOString(),
      })),
    };
  }

  /** Deletes the account; documents, versions, sessions, and links cascade. */
  async deleteAccount(userId: string) {
    await this.prisma.user.delete({ where: { id: userId } });
  }
}
