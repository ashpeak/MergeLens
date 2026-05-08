import type { FastifyRequest } from "fastify";

import { parseCookies } from "./cookies.js";
import {
  findSessionUser,
  type AuthPersistence
} from "../services/auth.service.js";

export const SESSION_COOKIE_NAME = "reviewforge_session";

export function getSessionToken(request: FastifyRequest) {
  return parseCookies(request.headers.cookie).get(SESSION_COOKIE_NAME);
}

export async function getSessionUser(input: {
  request: FastifyRequest;
  db?: AuthPersistence;
}) {
  return findSessionUser({
    token: getSessionToken(input.request),
    db: input.db
  });
}
