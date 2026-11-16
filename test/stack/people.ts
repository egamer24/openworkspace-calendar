import { expect } from "bun:test";

import { required } from "@open-workspace/core/shared";
import { env, worker } from "@open-workspace/core/testing";
import { z } from "zod";

export const origin = "http://example.test";

export type Reply = { status: number; body: unknown };

/** A JSON request as the browser app sends it, with `cookie` (or a bearer token). */
export async function call(
  credential: string,
  path: string,
  init: { method?: string; json?: unknown } = {}
): Promise<Reply> {
  const headers = new Headers({ origin, "content-type": "application/json" });

  if (credential.startsWith("Bearer ")) {
    headers.set("authorization", credential);
  } else if (credential) headers.set("cookie", credential);

  const response = await worker.fetch(
    new Request(`${origin}${path}`, {
      method: init.method ?? "GET",
      headers,
      body: init.json === undefined ? undefined : JSON.stringify(init.json),
    })
  );

  const text = await response.text();

  return {
    status: response.status,
    body: text.startsWith("{") ? JSON.parse(text) : text,
  };
}

/** `body` parsed with `schema`, failing the test with the body if it doesn't fit. */
export function parsed<T>(reply: Reply, schema: z.ZodType<T>) {
  const result = schema.safeParse(reply.body);

  if (!result.success) {
    throw new Error(`${reply.status}: ${JSON.stringify(reply.body)}`);
  }

  return result.data;
}

function sessionCookie(response: Response) {
  return required(
    response.headers
      .getSetCookie()
      .map((header) => header.split(";", 1)[0] ?? "")
      .find((pair) => pair.startsWith("op_session_dev=")),
    "signing in sets a session cookie"
  );
}

/** The first administrator, signed in. */
export async function bootstrapAdmin() {
  const response = await worker.fetch(
    new Request(`${origin}/api/auth/mock/bootstrap`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Admin Person",
        email: "admin@example.test",
      }),
    })
  );

  expect(response.status).toBe(200);
  const cookie = sessionCookie(response);
  await response.text();

  const { id } = required(
    await env.DB.prepare("SELECT id FROM users WHERE role = 'admin'").first<{
      id: string;
    }>(),
    "the bootstrap creates an admin"
  );

  return { cookie, id };
}

/** A member invited by `adminCookie`, made active and signed in. */
export async function member(adminCookie: string, name: string, email: string) {
  const invited = await call(adminCookie, "/api/admin/invitations", {
    method: "POST",
    json: { name, email },
  });

  const id = parsed(
    invited,
    z.object({ accessLink: z.object({ userId: z.string() }) })
  ).accessLink.userId;

  await env.DB.prepare("UPDATE users SET status = 'active' WHERE id = ?")
    .bind(id)
    .run();

  const login = await worker.fetch(
    new Request(`${origin}/api/auth/mock/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ userId: id }),
    })
  );

  const cookie = sessionCookie(login);
  await login.text();

  return { cookie, id };
}
