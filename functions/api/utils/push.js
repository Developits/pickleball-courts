// Browser Web Push sender (BR-17): VAPID ES256 signatures and RFC 8291
// aes128gcm payload encryption using WebCrypto only (Cloudflare Workers
// has no Node crypto). Keys come from env secrets:
//   VAPID_PUBLIC_KEY  - base64url uncompressed P-256 point (65 bytes)
//   VAPID_PRIVATE_KEY - base64url P-256 private scalar (32 bytes)
//   VAPID_SUBJECT     - mailto: or https: URL identifying the sender
// When any of them is missing, sending is skipped silently so local
// development and the in-app notification inbox keep working.

const encoder = new TextEncoder();

export function base64UrlDecode(value) {
  const normalized = String(value).replace(/-/g, "+").replace(/_/g, "/");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
}

export function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function concatBytes(...parts) {
  const total = parts.reduce((sum, part) => sum + part.length, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

async function hmacSha256(keyBytes, dataBytes) {
  const key = await crypto.subtle.importKey(
    "raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, dataBytes));
}

async function importVapidPrivateKey(env) {
  const publicBytes = base64UrlDecode(env.VAPID_PUBLIC_KEY);
  const privateBytes = base64UrlDecode(env.VAPID_PRIVATE_KEY);
  if (publicBytes.length !== 65 || publicBytes[0] !== 0x04 || privateBytes.length !== 32) {
    throw new Error("Invalid VAPID key material");
  }
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: base64UrlEncode(publicBytes.subarray(1, 33)),
    y: base64UrlEncode(publicBytes.subarray(33, 65)),
    d: base64UrlEncode(privateBytes),
  };
  return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}

export async function createVapidJwt(env, audience) {
  const header = base64UrlEncode(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const payload = base64UrlEncode(encoder.encode(JSON.stringify({
    aud: new URL(audience).origin,
    exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
    sub: env.VAPID_SUBJECT,
  })));
  const signingInput = encoder.encode(`${header}.${payload}`);
  const key = await importVapidPrivateKey(env);
  const signature = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, signingInput),
  );
  return `${header}.${payload}.${base64UrlEncode(signature)}`;
}

// RFC 8291 §3.4: ECDH + HKDF(auth secret) -> IKM, then RFC 8188 HKDF(salt)
// -> CEK/nonce, single-record AES-128-GCM with 0x02 padding delimiter.
// options.ephemeralPrivateScalar/ephemeralPublic/salt exist for the RFC
// 8291 Appendix A test vector; production always generates fresh values.
export async function encryptPushPayload(subscription, plaintext, options = {}) {
  const uaPublic = base64UrlDecode(subscription.p256dh);
  const authSecret = base64UrlDecode(subscription.auth);
  if (uaPublic.length !== 65 || uaPublic[0] !== 0x04) {
    throw new Error("Invalid subscriber public key");
  }

  let ephemeralPrivate;
  let ephemeralPublic;
  if (options.ephemeralPrivateScalar && options.ephemeralPublic) {
    ephemeralPublic = options.ephemeralPublic;
    ephemeralPrivate = await crypto.subtle.importKey("jwk", {
      kty: "EC",
      crv: "P-256",
      x: base64UrlEncode(ephemeralPublic.subarray(1, 33)),
      y: base64UrlEncode(ephemeralPublic.subarray(33, 65)),
      d: base64UrlEncode(options.ephemeralPrivateScalar),
    }, { name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  } else {
    const pair = await crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"],
    );
    ephemeralPrivate = pair.privateKey;
    ephemeralPublic = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  }

  const uaPublicKey = await crypto.subtle.importKey(
    "raw", uaPublic, { name: "ECDH", namedCurve: "P-256" }, false, [],
  );
  const sharedSecret = new Uint8Array(await crypto.subtle.deriveBits(
    { name: "ECDH", public: uaPublicKey }, ephemeralPrivate, 256,
  ));
  const salt = options.salt ?? crypto.getRandomValues(new Uint8Array(16));

  const keyInfo = concatBytes(encoder.encode("WebPush: info"), Uint8Array.of(0), uaPublic, ephemeralPublic);
  const prkKey = await hmacSha256(authSecret, sharedSecret);
  const ikm = await hmacSha256(prkKey, concatBytes(keyInfo, Uint8Array.of(1)));
  const prk = await hmacSha256(salt, ikm);
  const cek = (await hmacSha256(prk, concatBytes(encoder.encode("Content-Encoding: aes128gcm"), Uint8Array.of(0, 1)))).subarray(0, 16);
  const nonce = (await hmacSha256(prk, concatBytes(encoder.encode("Content-Encoding: nonce"), Uint8Array.of(0, 1)))).subarray(0, 12);

  const aesKey = await crypto.subtle.importKey("raw", cek, { name: "AES-GCM" }, false, ["encrypt"]);
  const record = concatBytes(encoder.encode(plaintext), Uint8Array.of(0x02));
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, aesKey, record));

  const recordSize = new Uint8Array(4);
  new DataView(recordSize.buffer).setUint32(0, 4096);
  return concatBytes(salt, recordSize, Uint8Array.of(ephemeralPublic.length), ephemeralPublic, cipher);
}

export function hasVapidConfig(env) {
  return Boolean(env?.VAPID_PUBLIC_KEY && env?.VAPID_PRIVATE_KEY && env?.VAPID_SUBJECT);
}

export async function sendPushToUser(env, userId, payload, options = {}) {
  if (!hasVapidConfig(env)) return { sent: 0, skipped: true };
  const fetchImpl = options.fetchImpl ?? fetch;
  const subscriptions = await env.DB.prepare(
    "SELECT * FROM push_subscriptions WHERE user_id = ?",
  ).bind(userId).all();
  let sent = 0;
  for (const subscription of subscriptions.results) {
    try {
      const body = await encryptPushPayload(
        subscription,
        typeof payload === "string" ? payload : JSON.stringify(payload),
        options,
      );
      const jwt = await createVapidJwt(env, subscription.endpoint);
      const response = await fetchImpl(subscription.endpoint, {
        method: "POST",
        headers: {
          Authorization: `vapid t=${jwt}, k=${base64UrlEncode(base64UrlDecode(env.VAPID_PUBLIC_KEY))}`,
          "Content-Encoding": "aes128gcm",
          "Content-Type": "application/octet-stream",
          TTL: "86400",
          Urgency: "normal",
        },
        body,
      });
      if (response.status === 404 || response.status === 410) {
        await env.DB.prepare("DELETE FROM push_subscriptions WHERE id = ?")
          .bind(subscription.id)
          .run();
      } else if (response.ok) {
        sent += 1;
      } else {
        console.error(`Push delivery failed with status ${response.status} for subscription ${subscription.id}`);
      }
    } catch (error) {
      console.error(`Push delivery failed for subscription ${subscription.id}:`, error);
    }
  }
  return { sent, skipped: false };
}

export async function sendPushToUsers(env, userIds, payload, options = {}) {
  const results = [];
  for (const userId of [...new Set(userIds)]) {
    results.push(await sendPushToUser(env, userId, payload, options));
  }
  return results;
}
