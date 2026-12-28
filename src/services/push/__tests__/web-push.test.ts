import { createPublicKey, verify } from "node:crypto";

import { encrypt, identify, isPushService, publicKeyOf, sendTo } from "../web-push";

// The worked example of https://www.rfc-editor.org/rfc/rfc8291#section-5
const EXAMPLE = {
  message: "When I grow up, I want to be a watermelon",
  keys: {
    p256dh:
      "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
    auth: "BTBZMqHH6r4Tts7J_aSIgg",
  },
  sender: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
  salt: "DGv6ra1nlYgDCS1FRnbzlw",
  body:
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
    "mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
    "pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};
const KEY = "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw";

describe("encrypt", () => {
  it("makes exactly what the standard says", () => {
    const { message, keys, sender, salt, body } = EXAMPLE;
    expect(encrypt(message, keys, { sender, salt }).toString("base64url")).toBe(body);
  });

  it("makes something else every time", () => {
    const [a, b] = [1, 2].map(() => encrypt("hi", EXAMPLE.keys).toString("base64url"));
    expect(a).not.toBe(b);
  });

  it("refuses a key that is no point on the curve", () => {
    const p256dh = Buffer.concat([Buffer.from([4]), Buffer.alloc(64, 1)]).toString("base64url");
    expect(() => encrypt("hi", { ...EXAMPLE.keys, p256dh })).toThrow();
  });
});

describe("identify", () => {
  const [token, k] = identify("https://fcm.googleapis.com/fcm/send/x:y", {
    key: KEY,
    contact: "https://app.example.test",
    now: new Date("2026-12-29T00:00:00Z"),
  })
    .replace("vapid t=", "")
    .split(", k=");
  const [header, claims, signature] = token.split(".");
  const read = (part: string) => JSON.parse(Buffer.from(part, "base64url").toString());

  it("says who is sending, to whom, and for how long that counts", () => {
    expect(read(header)).toEqual({ typ: "JWT", alg: "ES256" });
    expect(read(claims)).toEqual({
      aud: "https://fcm.googleapis.com",
      exp: Date.parse("2026-12-29T12:00:00Z") / 1000,
      sub: "https://app.example.test",
    });
    expect(k).toBe(publicKeyOf(KEY));
  });

  it("is signed with the key that it names", () => {
    const point = Buffer.from(k, "base64url");
    const jwk = {
      kty: "EC",
      crv: "P-256",
      x: point.subarray(1, 33).toString("base64url"),
      y: point.subarray(33).toString("base64url"),
    };
    const signed = (text: string) =>
      verify(
        "sha256",
        Buffer.from(text),
        { key: createPublicKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" },
        Buffer.from(signature, "base64url"),
      );
    expect(signed(`${header}.${claims}`)).toBe(true);
    expect(signed(`${header}.${claims}x`)).toBe(false);
  });
});

// The address comes from a browser, so from anybody. Without this list the server could be
// made to knock on every door in its own network.
describe("isPushService", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/abc",
    "https://wns2-sg2p.notify.windows.com/w/?token=abc",
  ])("knows %s", (url) => expect(isPushService(url)).toBe(true));

  it.each([
    "http://fcm.googleapis.com/fcm/send/abc",
    "https://fcm.googleapis.com:8443/abc",
    "https://user:pass@fcm.googleapis.com/abc",
    "https://fcm.googleapis.com.evil.test/abc",
    "https://evil.test/fcm.googleapis.com",
    "https://evilpush.apple.com/abc",
    "https://169.254.169.254/latest/meta-data",
    "http://127.0.0.1:6379/",
    "not a url",
    "",
  ])("does not know %j", (url) => expect(isPushService(url)).toBe(false));
});

describe("sendTo", () => {
  const device = { endpoint: "https://web.push.apple.com/abc", keys: EXAMPLE.keys };
  const options = { key: KEY, contact: "https://app.example.test", ttlSeconds: 600 };
  let fetched: jest.SpyInstance;
  beforeEach(() => {
    fetched = jest.spyOn(global, "fetch");
  });
  afterEach(() => fetched.mockRestore());

  it("hands the message to the service of that browser", async () => {
    fetched.mockResolvedValue(new Response(null, { status: 201 }));
    expect(await sendTo(device, "hi", options)).toBe("sent");
    const [url, request] = fetched.mock.calls[0];
    expect(url).toBe(device.endpoint);
    expect(request).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: {
        "Content-Encoding": "aes128gcm",
        "Content-Type": "application/octet-stream",
        TTL: "600",
        Urgency: "high",
        Authorization: expect.stringMatching(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=[\w-]+$/),
      },
    });
    // The message itself is nowhere to be read.
    expect(Buffer.from(request.body).toString("latin1")).not.toContain("hi");
  });

  it.each([
    [404, "gone"],
    [410, "gone"],
    [201, "sent"],
    [429, "failed"],
    [500, "failed"],
  ])("knows what %i means: %s", async (status, meaning) => {
    fetched.mockResolvedValue(new Response(null, { status }));
    expect(await sendTo(device, "hi", options)).toBe(meaning);
  });

  it("does not throw when nobody is there", async () => {
    fetched.mockRejectedValue(new TypeError("fetch failed"));
    expect(await sendTo(device, "hi", options)).toBe("failed");
  });

  it("asks nobody else, whatever is in the database", async () => {
    const elsewhere = { ...device, endpoint: "http://127.0.0.1:6379/" };
    expect(await sendTo(elsewhere, "hi", options)).toBe("gone");
    expect(fetched).not.toHaveBeenCalled();
  });
});
