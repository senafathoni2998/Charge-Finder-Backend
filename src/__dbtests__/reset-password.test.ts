import bcrypt from "bcryptjs";

import { config } from "../config";
import { forgotPassword, login, resetPassword } from "../controllers/auth-controllers";
import { logger } from "../logger";
import User from "../models/user";
import { checkAccount } from "../services/account-session";
import { call, makeUser, useTestDatabase } from "./helpers";

const jwt = require("jsonwebtoken");

useTestDatabase();

const EMAIL = "rina@example.test";
const OLD = "rahasia-lama1";
const NEW = "rahasia-baru2";
const MINUTE = 60_000;

type Mail = { from: string; to: string[]; subject: string; text: string };
let mails: Mail[];

beforeEach(() => {
  mails = [];
  jest.replaceProperty(config, "appUrl", "https://app.test/");
  jest.replaceProperty(config, "email", {
    url: "https://mail.test/emails",
    key: "test-key",
    from: "ChargeFinder <halo@app.test>",
  });
  jest.spyOn(globalThis, "fetch").mockImplementation(async (_url, init) => {
    mails.push(JSON.parse(String(init?.body)));
    return Response.json({ id: "1" });
  });
});
afterEach(() => jest.restoreAllMocks());

const makeAccount = async (over: Record<string, unknown> = {}) =>
  makeUser({ email: EMAIL, password: await bcrypt.hash(OLD, 4), ...over });

const ask = (email = EMAIL, body: object = {}) =>
  call(forgotPassword, { body: { email, ...body } });

const linkIn = ({ text }: Mail) => new URL(/https:\S+/.exec(text)![0]);

/** Asks for a link, and answers what the page gets from it. */
const newToken = async () => {
  await ask();
  return linkIn(mails[mails.length - 1]).hash.slice(1);
};

/** A browser that nobody is signed in on yet. */
const newSession = () => {
  const session: Record<string, any> = {
    cookie: {},
    regenerate: (done: () => void) => done(),
    save: (done: () => void) => done(),
  };
  return session;
};

const reset = (token: string, password = NEW, session: object = newSession()) =>
  call(resetPassword, { body: { token, password }, session });

const signIn = async (password: string) =>
  (await call(login, { body: { email: EMAIL, password }, session: newSession() })).status;

const LINK_IS_DEAD = {
  status: 422,
  body: { message: "This link no longer works. Ask for a new one." },
};

describe("asking for a new password", () => {
  it.each([
    [{ language: "id" }, "Buat kata sandi baru untuk ChargeFinder", "Abaikan email ini"],
    [{ language: "en" }, "Choose a new password for ChargeFinder", "ignore this email"],
    [{}, "Buat kata sandi baru untuk ChargeFinder", "Abaikan email ini"],
  ])("sends a link to the app, in the language of the page (%j)", async (body, subject, text) => {
    await makeAccount();
    await ask(EMAIL, body);

    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith(
      "https://mail.test/emails",
      expect.objectContaining({
        method: "POST",
        headers: { Authorization: "Bearer test-key", "Content-Type": "application/json" },
        signal: expect.any(AbortSignal),
      }),
    );
    const [mail] = mails;
    expect(mail).toMatchObject({ from: "ChargeFinder <halo@app.test>", to: [EMAIL], subject });
    expect(mail.text).toContain(text);
    const link = linkIn(mail);
    expect(`${link.origin}${link.pathname}`).toBe("https://app.test/reset-password");
    // Behind the #, where no server and no log ever gets to see it.
    expect(link.search).toBe("");
    expect(link.hash.length).toBeGreaterThan(100);
  });

  // Anybody can sign up with the address of somebody else, under any name.
  it("does not pass on what somebody wrote as their name", async () => {
    await makeAccount({ name: "Menang hadiah! Buka https://jahat.test" });
    await ask();
    expect(JSON.stringify(mails)).not.toMatch(/hadiah|jahat/);
  });

  it("answers the same when there is no such account, and sends nothing", async () => {
    await makeAccount();
    const known = await ask();
    expect(known.status).toBe(202);
    expect(await ask("siapa@example.test")).toEqual(known);
    expect(mails).toHaveLength(1);
  });

  // Only an account gets as far as its email. An error there closes the connection, which
  // gave away that there is one.
  it("answers the same when the language is not text", async () => {
    await makeAccount();
    const body = { language: { toString: 1 } };
    expect(await ask("siapa@example.test", body)).toEqual(await ask(EMAIL, body));
    expect(mails).toHaveLength(1);
  });

  it("does not let the time that it takes give away that there is one", async () => {
    await makeAccount();
    const order: string[] = [];
    jest.mocked(fetch).mockImplementation(async () => {
      order.push("email");
      return Response.json({});
    });
    const res = { status: () => ({ json: () => order.push("answer") }) };
    await forgotPassword({ body: { email: EMAIL } } as never, res as never, jest.fn());
    expect(order).toEqual(["answer", "email"]);
  });

  describe("when the email is not sent", () => {
    it.each([
      ["the service is not there", () => Promise.reject(new Error("offline")), "offline"],
      [
        "the service refuses",
        async () =>
          Response.json({ message: `app.test is not verified, for ${EMAIL}` }, { status: 403 }),
        "403 app.test is not verified, for <recipient>",
      ],
      ["the service fails", async () => new Response("<html>", { status: 502 }), "502"],
    ])("says so in the log, without the address, because %s", async (_why, answer, reason) => {
      await makeAccount();
      const error = jest.spyOn(logger, "error");
      jest.mocked(fetch).mockImplementation(answer);

      expect((await ask()).status).toBe(202);

      expect(error).toHaveBeenCalledTimes(1);
      const [details] = error.mock.calls[0] as unknown as [{ err: Error }];
      expect(details.err.message).toBe(reason);
      expect(details.err.stack).not.toContain(EMAIL);
    });
  });

  describe("without a service that sends email", () => {
    it.each([
      ["address of the app", () => jest.replaceProperty(config, "appUrl", undefined)],
      ["key", () => jest.replaceProperty(config, "email", { ...config.email, key: undefined })],
      ["sender", () => jest.replaceProperty(config, "email", { ...config.email, from: undefined })],
    ])("says that it is not possible (no %s)", async (_what, forget) => {
      await makeAccount();
      forget();
      expect(await ask()).toEqual({
        status: 503,
        body: { message: "Password reset isn't available yet." },
      });
      expect(fetch).not.toHaveBeenCalled();
    });
  });
});

describe("the link", () => {
  it("sets a new password, signs in on this device, and out everywhere else", async () => {
    const account = await makeAccount();
    const elsewhere = { user: { id: account.id }, passwordStamp: 0 } as never;
    expect(await checkAccount(elsewhere)).toMatchObject({ ok: true });

    const here = newSession();
    const answer = await reset(await newToken(), NEW, here);

    expect(answer).toMatchObject({
      status: 200,
      body: { user: { id: account.id, email: EMAIL, token: expect.any(String) } },
    });
    expect(answer.body.user).not.toHaveProperty("password");
    expect(await checkAccount(here)).toMatchObject({ ok: true, user: { id: account.id } });
    expect(await checkAccount(elsewhere)).toMatchObject({ ok: false, status: 401 });
    expect(await signIn(OLD)).toBe(401);
    expect(await signIn(NEW)).toBe(200);
  });

  it("works once", async () => {
    await makeAccount();
    const token = await newToken();
    expect((await reset(token)).status).toBe(200);
    expect(await reset(token, "rahasia-lagi3")).toEqual(LINK_IS_DEAD);
    expect(await signIn(NEW)).toBe(200);
  });

  it("works once, also when it is used twice at the same moment", async () => {
    await makeAccount();
    const token = await newToken();
    const answers = await Promise.all([reset(token, "rahasia-satu1"), reset(token, "rahasia-dua2")]);
    expect(answers.map(({ status }) => status).sort()).toEqual([200, 422]);
  });

  it.each([
    [59, 200],
    [61, 422],
  ])("after %i minutes answers %i", async (minutes, status) => {
    await makeAccount();
    const now = Date.now();
    const clock = jest.spyOn(Date, "now").mockReturnValue(now - minutes * MINUTE);
    const token = await newToken();
    clock.mockRestore();
    expect((await reset(token)).status).toBe(status);
  });

  // Somebody can still have the mailbox that the account had before.
  it.each([
    ["password", async () => ({ password: await bcrypt.hash("rahasia-lain4", 4) })],
    ["email address", async () => ({ email: "rina.baru@example.test" })],
  ])("no longer works after the %s was changed", async (_what, change) => {
    const { _id } = await makeAccount();
    const token = await newToken();
    await User.updateOne({ _id }, await change());
    expect(await reset(token)).toEqual(LINK_IS_DEAD);
  });

  it("does not work for an account that was deleted", async () => {
    const { _id } = await makeAccount();
    const token = await newToken();
    await User.deleteOne({ _id });
    expect(await reset(token)).toEqual(LINK_IS_DEAD);
  });

  it("cannot be made up, or changed into one for another account", async () => {
    const other = await makeUser();
    const account = await makeAccount();
    const [head, , signature] = (await newToken()).split(".");
    const forOther = Buffer.from(
      JSON.stringify({ sub: other.id, exp: Math.floor(Date.now() / 1000) + 600 }),
    ).toString("base64url");

    const made = [
      `${head}.${forOther}.${signature}`,
      // Its head says that this is JSON.
      `${head}.${Buffer.from("text").toString("base64url")}.${signature}`,
      // What everybody who signs in gets from this server.
      jwt.sign({ userId: account.id }, config.jwtSecret, { subject: account.id }),
      jwt.sign({}, "", { subject: account.id, algorithm: "none" }),
      jwt.sign("text", "x"),
      jwt.sign({ sub: { $ne: null } }, "x"),
      "a.b.c",
      "abc",
    ];
    for (const token of made) expect(await reset(token)).toEqual(LINK_IS_DEAD);
    expect(await signIn(OLD)).toBe(200);
  });

  it("does not let somebody back in who is suspended, and says why", async () => {
    const { _id } = await makeAccount({ status: "suspended" });
    expect(await reset(await newToken())).toEqual({
      status: 403,
      body: { message: "This account is suspended." },
    });
    await User.updateOne({ _id }, { status: "active" });
    expect(await signIn(OLD)).toBe(200);
  });

  // The link is used up by then, so "try again" would lead nowhere.
  it("says that the password was changed when signing in fails after that", async () => {
    await makeAccount();
    const broken = {
      ...newSession(),
      regenerate: (done: (err: Error) => void) => done(new Error("redis")),
    };
    expect(await reset(await newToken(), NEW, broken)).toEqual({
      status: 500,
      body: { message: "Your password was changed. Sign in with the new one." },
    });
    expect(await signIn(NEW)).toBe(200);
  });
});
