import { z } from "zod";

export const supportedPullRequestActions = [
  "opened",
  "synchronize",
  "reopened",
  "ready_for_review"
] as const;

export type SupportedPullRequestAction =
  (typeof supportedPullRequestActions)[number];

export function isSupportedPullRequestAction(
  action: string | undefined
): action is SupportedPullRequestAction {
  return supportedPullRequestActions.includes(
    action as SupportedPullRequestAction
  );
}

const nullableDateString = z.string().datetime().nullable().optional();

export const githubPullRequestWebhookPayloadSchema = z.object({
  action: z.string(),
  installation: z.object({
    id: z.number(),
    account: z
      .object({
        login: z.string().optional(),
        type: z.string().optional()
      })
      .optional()
  }),
  repository: z.object({
    id: z.number(),
    name: z.string(),
    full_name: z.string(),
    default_branch: z.string().nullable().optional(),
    owner: z.object({
      login: z.string()
    })
  }),
  pull_request: z.object({
    number: z.number(),
    title: z.string(),
    body: z.string().nullable().optional(),
    state: z.string(),
    draft: z.boolean().optional(),
    created_at: nullableDateString,
    // PR event ordering requires a reliable source timestamp.
    updated_at: z.string().datetime(),
    closed_at: nullableDateString,
    merged_at: nullableDateString,
    user: z.object({
      login: z.string()
    }),
    base: z.object({
      ref: z.string(),
      sha: z.string().optional()
    }),
    head: z.object({
      ref: z.string(),
      sha: z.string()
    })
  })
});

export type GitHubPullRequestWebhookPayload = z.infer<
  typeof githubPullRequestWebhookPayloadSchema
>;

export const githubIssueCommentWebhookPayloadSchema = z.object({
  action: z.string(),
  installation: z.object({
    id: z.number(),
    account: z
      .object({
        login: z.string().optional(),
        type: z.string().optional()
      })
      .optional()
  }),
  repository: z.object({
    id: z.number(),
    name: z.string(),
    full_name: z.string(),
    default_branch: z.string().nullable().optional(),
    owner: z.object({
      login: z.string()
    })
  }),
  issue: z.object({
    number: z.number(),
    pull_request: z.object({}).passthrough().optional()
  }),
  comment: z.object({
    id: z.number(),
    body: z.string().nullable().optional(),
    user: z
      .object({
        login: z.string().optional(),
        type: z.string().optional()
      })
      .optional()
  })
});

export type GitHubIssueCommentWebhookPayload = z.infer<
  typeof githubIssueCommentWebhookPayloadSchema
>;
