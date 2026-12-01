import { config } from "dotenv";
import { z } from "zod";

config();

const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "test", "production"])
    .default("development"),
  PORT: z.coerce.number().int().positive().default(4000),
  DATABASE_URL: z.string().min(1),
  REDIS_URL: z.string().min(1),
  GITHUB_APP_ID: z.string().optional().default(""),
  GITHUB_APP_PRIVATE_KEY: z.string().optional().default(""),
  GITHUB_WEBHOOK_SECRET: z.string().optional().default(""),
  GITHUB_CLIENT_ID: z.string().optional().default(""),
  GITHUB_CLIENT_SECRET: z.string().optional().default(""),
  SESSION_SECRET: z.string().optional().default(""),
  BYOK_ENCRYPTION_KEY: z.string().optional().default(""),
  LLM_PROVIDER: z
    .enum(["mock", "vertex", "gemini", "openai", "anthropic"])
    .default("mock"),
  GEMINI_API_KEY: z.string().optional().default(""),
  OPENAI_API_KEY: z.string().optional().default(""),
  ANTHROPIC_API_KEY: z.string().optional().default(""),
  GOOGLE_CLOUD_PROJECT: z.string().optional().default(""),
  GOOGLE_CLOUD_LOCATION: z.string().optional().default("global"),
  GOOGLE_GENAI_MODEL: z.string().optional().default("gemini-2.5-pro"),
  VERTEX_AI_PROJECT_ID: z.string().optional().default(""),
  VERTEX_AI_LOCATION: z.string().optional().default(""),
  VERTEX_AI_MODEL: z.string().optional().default(""),
  APP_BASE_URL: z.string().url().default("http://localhost:3000"),
  API_BASE_URL: z.string().url().default("http://localhost:4000")
});

const parsedEnv = envSchema.safeParse(process.env);

if (!parsedEnv.success) {
  const message = parsedEnv.error.issues
    .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
    .join("; ");

  throw new Error(`Invalid API environment configuration: ${message}`);
}

export const env = parsedEnv.data;
