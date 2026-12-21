import test from "node:test";
import assert from "node:assert/strict";
import { createSqliteDb, seedPlayers } from "./helpers/sqliteDb.js";
import { createAuthenticatedRequest, TEST_JWT_SECRET } from "./helpers/auth.js";
import {
  encryptPushPayload,
  createVapidJwt,
  sendPushToUser,
  base64UrlDecode,
  base64UrlEncode,
} from "../functions/api/utils/push.js";
import { onRequestPost as subscribe, onRequestDelete as unsubscribe } from "../functions/api/push/subscribe.js";

test("aes128gcm encryption matches the RFC 8291 Appendix A test vector", async () => {
  const subscription = {
    p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
  };
  const body = await encryptPushPayload(subscription, "When I grow up, I want to be a watermelon", {
    ephemeralPrivateScalar: base64UrlDecode("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"),
    ephemeralPublic: base64UrlDecode(
      "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
    ),
    salt: base64UrlDecode("DGv6ra1nlYgDCS1FRnbzlw"),
  });
  // RFC 8291 §5 message body, line-wrapped there exactly like this.
  const expected =
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN";
  assert.equal(base64UrlEncode(body), expected);
});

async function createVapidEnv() {
  const pair = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"],
  );
  const publicRaw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return {
    env: {
      VAPID_PUBLIC_KEY: base64UrlEncode(publicRaw),
      VAPID_PRIVATE_KEY: jwk.d,
      VAPID_SUBJECT: "mailto:test@example.com",
    },
    pair,
  };
}

test("VAPID JWT verifies against the public key with the push origin as audience", async () => {
  const { env, pair } = await createVapidEnv();
  const jwt = await createVapidJwt(env, "https://push.example.com/push/abc123");
  const [headerPart, payloadPart, signaturePart] = jwt.split(".");
  assert.deepEqual(
    JSON.parse(new TextDecoder().decode(base64UrlDecode(headerPart))),
    { typ: "JWT", alg: "ES256" },
  );
  const payload = JSON.parse(new TextDecoder().decode(base64UrlDecode(payloadPart)));
  assert.equal(payload.aud, "https://push.example.com");
  assert.equal(payload.sub, "mailto:test@example.com");
  const valid = await crypto.subtle.verify(
    { name: "ECDSA", hash: "SHA-256" },
    pair.publicKey,
    base64UrlDecode(signaturePart),
    new TextEncoder().encode(`${headerPart}.${payloadPart}`),
  );
  assert.equal(valid, true);
});

test("subscribe upserts by endpoint and transfers ownership; unsubscribe only deletes own rows", async (t) => {
  const db = createSqliteDb();
  t.after(() => db.sqlite.close());
  seedPlayers(db);
  const env = { DB: db, JWT_SECRET: TEST_JWT_SECRET };
  const subBody = {
    endpoint: "https://push.example.com/sub/1",
    keys: { p256dh: "BAAA", auth: "authsecret123456" },
    user_agent: "test-agent",
  };
  const requestFor = (userId, body, method = "POST") =>
    createAuthenticatedRequest("/api/push/subscribe", { userId, role: "player", method, body });

  const created = await subscribe({ request: await requestFor(2, subBody), env });
  assert.equal(created.status, 201);

  const transferred = await subscribe({ request: await requestFor(3, subBody), env });
  assert.equal(transferred.status, 201);
  const rows = db.sqlite.prepare("SELECT user_id FROM push_subscriptions").all();
  assert.deepEqual(rows.map((r) => r.user_id), [3]);

  // A previous owner cannot delete someone else's subscription now.
  await unsubscribe({ request: await requestFor(2, { endpoint: subBody.endpoint }, "DELETE"), env });
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get().n, 1);

  await unsubscribe({ request: await requestFor(3, { endpoint: subBody.endpoint }, "DELETE"), env });
  assert.equal(db.sqlite.prepare("SELECT COUNT(*) AS n FROM push_subscriptions").get().n, 0);

  const invalid = await subscribe({
    request: await requestFor(2, { endpoint: "http://push.example.com/sub/1", keys: subBody.keys }),
    env,
  });
  assert.equal(invalid.status, 400);
});

test("sendPushToUser encrypts, sends via fetch, and prunes 404/410 subscriptions", async (t) => {
  const db = createSqliteDb();
  t.after(() => db.sqlite.close());
  seedPlayers(db);
  const { env: vapid } = await createVapidEnv();
  const env = { DB: db, JWT_SECRET: TEST_JWT_SECRET, ...vapid };
  const sub = (userId, endpoint) =>
    db.sqlite.prepare(
      "INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth) VALUES (?, ?, ?, ?)",
    ).run(userId, endpoint,
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      "BTBZMqHH6r4Tts7J_aSIgg");
  sub(2, "https://push.example.com/gone");
  sub(2, "https://push.example.com/alive");
  sub(3, "https://push.example.com/other-user");

  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return url.endsWith("/gone") ? { status: 410, ok: false } : { status: 201, ok: true };
  };
  const result = await sendPushToUser(env, 2, { title: "Hi", body: "There" }, { fetchImpl });
  assert.equal(result.sent, 1);
  assert.equal(calls.length, 2);
  assert.match(calls[0].init.headers.Authorization, /^vapid t=.+, k=.+$/);
  assert.equal(calls[0].init.headers["Content-Encoding"], "aes128gcm");
  assert.ok(calls[0].init.body.length > 86); // 86-byte header + encrypted record
  const remaining = db.sqlite.prepare("SELECT endpoint FROM push_subscriptions ORDER BY endpoint").all().map((r) => r.endpoint);
  assert.deepEqual(remaining, ["https://push.example.com/alive", "https://push.example.com/other-user"]);

  // Missing VAPID config is a silent skip (local dev without secrets).
  assert.deepEqual(await sendPushToUser({}, 2, { title: "x" }, { fetchImpl }), { sent: 0, skipped: true });
});
