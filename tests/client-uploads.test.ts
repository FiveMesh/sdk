import assert from "node:assert/strict";
import test from "node:test";

import {
  assertClientImageData,
  createClientRequestGate,
  MAX_CLIENT_IMAGE_DATA_LENGTH,
  sanitizeClientUploadOptions,
} from "../src/server/client-uploads.ts";

test("client upload options cannot select a server key profile", () => {
  assert.deepEqual(
    sanitizeClientUploadOptions({
      keyProfile: "ADMIN",
      path: "screenshots/profile",
      filename: "profile.webp",
    }),
    { path: "screenshots/profile", filename: "profile.webp" },
  );
  assert.equal(sanitizeClientUploadOptions("ADMIN"), undefined);
  assert.equal(sanitizeClientUploadOptions(null), undefined);
});

test("client image data must be a bounded string", () => {
  assert.doesNotThrow(() => assertClientImageData("data:image/webp;base64,AAAA"));
  assert.throws(() => assertClientImageData(""), /non-empty/);
  assert.throws(() => assertClientImageData({}), /non-empty/);
  assert.throws(
    () => assertClientImageData("a".repeat(MAX_CLIENT_IMAGE_DATA_LENGTH + 1)),
    /limit/,
  );
});

test("client uploads allow one in-flight request per player with a cooldown", async () => {
  let now = 0;
  const gate = createClientRequestGate(1_000, () => now);
  let release!: () => void;
  const first = gate(1, () => new Promise<string>((resolve) => {
    release = () => resolve("ok");
  }));
  await assert.rejects(gate(1, async () => "second"), /Too many/);
  assert.equal(await gate(2, async () => "other player"), "other player");
  release();
  assert.equal(await first, "ok");
  await assert.rejects(gate(1, async () => "too soon"), /Too many/);
  now = 1_000;
  assert.equal(await gate(1, async () => "later"), "later");
});
