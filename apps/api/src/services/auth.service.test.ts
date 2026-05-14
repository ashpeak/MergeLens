import { describe, expect, it, vi } from "vitest";

import { upsertGitHubUser } from "./auth.service.js";

describe("auth service", () => {
  it("links unclaimed personal installations when GitHub OAuth login matches repository owner", async () => {
    const user = {
      id: "user-uuid",
      githubUserId: BigInt(41120065),
      githubLogin: "ashpeak",
      name: "Ash Peak",
      email: null,
      avatarUrl: null
    };
    const db = {
      user: {
        upsert: vi.fn().mockResolvedValue(user)
      },
      installation: {
        updateMany: vi.fn().mockResolvedValue({ count: 1 })
      },
      session: {
        create: vi.fn(),
        findUnique: vi.fn(),
        update: vi.fn(),
        deleteMany: vi.fn()
      }
    };

    await expect(
      upsertGitHubUser({
        profile: {
          id: 41120065,
          login: "ashpeak",
          name: "Ash Peak",
          email: null,
          avatarUrl: null
        },
        db
      })
    ).resolves.toEqual(user);

    expect(db.installation.updateMany).toHaveBeenCalledWith({
      where: {
        userId: null,
        OR: [
          {
            accountLogin: "ashpeak",
            OR: [
              {
                accountType: "User"
              },
              {
                accountType: null
              }
            ]
          },
          {
            repositories: {
              some: {
                owner: "ashpeak"
              }
            }
          }
        ]
      },
      data: {
        userId: "user-uuid"
      }
    });
  });
});
