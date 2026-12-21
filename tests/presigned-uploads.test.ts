import assert from "node:assert/strict";
import test from "node:test";

import { createPresignedUrl, uploadWithPresignedUrl } from "../src/server/api.ts";

async function withApi(
  respond: () => Response,
  run: (requests: Array<{ url: URL; init: RequestInit }>) => Promise<void>,
) {
  const previousFetch = globalThis.fetch;
  const previousGetConvar = globalThis.GetConvar;
  const requests: Array<{ url: URL; init: RequestInit }> = [];
  globalThis.GetConvar = (name, fallback = "") =>
    name === "FIVEMESH_API_KEY" ? "test-key" : fallback;
  globalThis.fetch = async (url, init = {}) => {
    requests.push({ url: new URL(String(url)), init });
    return respond();
  };
  try {
    await run(requests);
  } finally {
    globalThis.fetch = previousFetch;
    globalThis.GetConvar = previousGetConvar;
  }
}

test("sends the overwrite, random name and exact filename options", async () => {
  await withApi(
    () => Response.json({ success: true }),
    async (requests) => {
      await createPresignedUrl({ path: "avatars", filename: "42.png", allowOverwrite: true });
      await createPresignedUrl({ path: "screenshots", randomizeName: true });
      await createPresignedUrl({ path: "uploads" });

      const queries = requests.map(({ url }) => Object.fromEntries(url.searchParams));
      assert.deepEqual(queries, [
        { path: "avatars", filename: "42.png", allowOverwrite: "true" },
        { path: "screenshots", randomizeName: "true" },
        { path: "uploads" },
      ]);
    },
  );
});

test("reports an existing file as a CONFLICT error", async () => {
  await withApi(
    () => Response.json(
      { success: false, error: { code: "CONFLICT", message: "A file already exists." } },
      { status: 409 },
    ),
    async () => {
      await assert.rejects(
        uploadWithPresignedUrl("upload_token_0123456789", "data", { filename: "a.txt" }),
        { code: "CONFLICT", status: 409 },
      );
    },
  );
});
