import bcrypt from "bcryptjs";

import { config } from "../config";
import {
  forgotPassword,
  login,
  resetPassword,
} from "../controllers/auth-controllers";
import { updateUser } from "../controllers/admin-controllers";
import {
  beginWithGoogle,
  getOptions,
  returnFromGoogle,
} from "../controllers/google-controllers";
import {
  deleteOwnAccount,
  emailUpdate,
  getOwnData,
  getProfile,
  passwordUpdate,
} from "../controllers/profile-controllers";
import { logger } from "../logger";
import PushSubscription from "../models/push-subscription";
import User from "../models/user";
import { checkAccount } from "../services/account-session";
import { DEMO_USER } from "../startup/data/demo-data";
import { call, makeUser, useTestDatabase } from "./helpers";

const jwt = require("jsonwebtoken");

useTestDatabase();

const PASSWORD = "secret1";
const CLIENT = "client.apps.test";
const SARI = { sub: "1001", email: "sari@gmail.com", email_verified: true, name: "Sari" };

let hash: string;
beforeAll(async () => {
  hash = await bcrypt.hash(PASSWORD, 4);
});

/** What Google says about whoever signs in there, apart from what is the same for all. */
let who: Record<string, unknown>;
/** What the server asked Google. */
let asked: URLSearchParams[];
let mails: { to: string[]; text: string }[];
let nonce: string;

beforeEach(() => {
  who = { ...SARI };
  asked = [];
  mails = [];
  jest.replaceProperty(config, "appUrl", "https://app.test");
  jest.replaceProperty(config, "apiUrl", "https://api.test");
  jest.replaceProperty(config, "disableSignup", false);
  jest.replaceProperty(config, "email", { url: "https://mail.test", key: "k", from: "a@app.test" });
  jest.replaceProperty(config, "google", {
    id: CLIENT,
    secret: "hush",
    signInUrl: "https://google.test/auth",
    tokenUrl: "https://google.test/token",
  });
  jest.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => {
    if (String(url).startsWith("https://mail.test")) {
      mails.push(JSON.parse(String(init?.body)));
      return Response.json({ id: "1" });
    }
    asked.push(new URLSearchParams(String(init?.body)));
    const claims = {
      iss: "https://accounts.google.com",
      aud: CLIENT,
      exp: Math.floor(Date.now() / 1000) + 3600,
      nonce,
      ...who,
    };
    return Response.json({ id_token: jwt.sign(claims, "not checked, it comes straight from Google") });
  });
});
afterEach(() => jest.restoreAllMocks());

type Browser = Record<string, any>;

/** A browser. Its session is a new one after signing in, as the real library does it. */
const newBrowser = (): Browser => {
  const browser: Browser = {
    cookie: {},
    regenerate: (done: () => void) => {
      for (const key of ["user", "google", "passwordStamp"]) delete browser[key];
      done();
    },
    save: (done: () => void) => done(),
    destroy: (done: () => void) => done(),
  };
  return browser;
};

const begin = async (browser: Browser, query: object = {}) => {
  const answer = await call(beginWithGoogle, { session: browser, query: { ...query } });
  nonce = browser.google?.nonce;
  return answer;
};

const comeBack = async (browser: Browser, query: object = {}) =>
  call(returnFromGoogle, {
    session: browser,
    query: { state: browser.google?.state, code: "code-1", ...query },
  });

/** All of it, on a browser of their own. */
const signInWithGoogle = async (browser = newBrowser(), query: object = {}) => {
  await begin(browser, query);
  return { ...(await comeBack(browser)), browser };
};

const REFUSED = (why: string, next = "%2F") =>
  `https://app.test/login?google=${why}&next=${next}`;
const DONE = "https://app.test/login/google?next=%2F";

const accountOf = (email: string) =>
  User.findOne({ email }).select("+googleId +emailProvenAt").lean();

const move = (user: { _id: unknown }) =>
  User.updateOne({ _id: user._id }, { email: "moved@gmail.com" });

/** Moves the account to another address right after somebody has found it by that. */
const moveOnceFound = (user: { _id: unknown }) => {
  const look = User.findOne.bind(User) as (by: any) => any;
  jest.spyOn(User, "findOne").mockImplementation(((by: any) => {
    const query = look(by);
    const { select } = query;
    query.select = async (fields: string) => {
      const found = await select.call(query, fields);
      await move(user);
      return found;
    };
    return query;
  }) as never);
};

/** Lets something happen right after the next one who looks up an account by its id. */
const inBetween = (happens: () => Promise<unknown>) => {
  const look = User.findById.bind(User);
  jest.spyOn(User, "findById").mockImplementationOnce((async (id: string) => {
    const found = await look(id);
    await happens();
    return found;
  }) as never);
};

/** Chooses a new password for whoever has this address, with the link that they get. */
const useLink = async (email: string, password = "secret2", browser = newBrowser()) => {
  await call(forgotPassword, { body: { email } });
  const token = new URL(/https:\S+/.exec(mails.at(-1)!.text)![0]).hash.slice(1);
  return call(resetPassword, { session: browser, body: { token, password } });
};

describe("the button in the app", () => {
  it("is only offered when it leads somewhere", async () => {
    expect((await call(getOptions, {})).body).toEqual({ google: true });
    jest.replaceProperty(config, "google", { ...config.google, id: undefined });
    expect((await call(getOptions, {})).body).toEqual({ google: false });
  });
});

describe("going to Google", () => {
  it("sends people there with what only this browser knows", async () => {
    const browser = newBrowser();
    const { status, to } = await begin(browser, { next: "/station/1?a=b" });
    expect(status).toBe(303);
    const address = new URL(to as string);
    expect(address.origin + address.pathname).toBe("https://google.test/auth");
    expect(Object.fromEntries(address.searchParams)).toEqual({
      client_id: CLIENT,
      redirect_uri: "https://api.test/api/auth/google/callback",
      response_type: "code",
      scope: "openid email profile",
      state: browser.google.state,
      nonce: browser.google.nonce,
      code_challenge: expect.stringMatching(/^[\w-]{43}$/),
      code_challenge_method: "S256",
      prompt: "select_account",
    });
    expect(browser.google).toMatchObject({ next: "/station/1?a=b" });
    // Otherwise every visitor who only looks would keep a session for a day.
    expect(browser.cookie.maxAge).toBe(10 * 60_000);
    const other = newBrowser();
    await begin(other);
    expect(other.google.state).not.toBe(browser.google.state);
  });

  it.each(["https://evil.test", "//evil.test", "/\\evil.test", "", ["/a"], `/${"a".repeat(600)}`])(
    "does not lead on to %j afterwards",
    async (next) => {
      const browser = newBrowser();
      await begin(browser, { next });
      expect(browser.google.next).toBe("/");
    },
  );

  it("does not cut short the stay of somebody who is signed in", async () => {
    const browser = newBrowser();
    browser.user = { id: "1", role: "user" };
    browser.cookie.maxAge = 1234;
    await begin(browser);
    expect(browser.cookie.maxAge).toBe(1234);
  });

  it("leads back to signing in when it is not set up, or nothing can be remembered", async () => {
    expect((await call(beginWithGoogle, { session: undefined, query: {} })).to).toBe(REFUSED("failed"));
    const browser = newBrowser();
    browser.save = (done: (err: Error) => void) => done(new Error("Redis is away"));
    expect((await begin(browser)).to).toBe(REFUSED("failed"));
    jest.replaceProperty(config, "google", { ...config.google, id: undefined });
    expect((await begin(newBrowser())).to).toBe(REFUSED("failed"));
  });
});

describe("coming back from Google", () => {
  it("makes an account for somebody new, and signs them in", async () => {
    who.email = "Sari.Dewi@Gmail.com";
    const { status, to, browser } = await signInWithGoogle(newBrowser(), { next: "/trip" });
    expect([status, to]).toEqual([303, "https://app.test/login/google?next=%2Ftrip"]);
    const account = await accountOf("saridewi@gmail.com");
    expect(account).toMatchObject({ name: "Sari", role: "user", googleId: SARI.sub });
    expect(account?.password).toBeUndefined();
    expect(browser.user).toEqual({ id: String(account?._id), role: "user" });
    expect(browser.google).toBeUndefined();
    expect(await checkAccount(browser as never)).toMatchObject({ ok: true });
  });

  it("proves to Google that it is still the same errand", async () => {
    const browser = newBrowser();
    await begin(browser);
    const { verifier } = browser.google;
    await comeBack(browser);
    expect(Object.fromEntries(asked[0])).toEqual({
      grant_type: "authorization_code",
      code: "code-1",
      client_id: CLIENT,
      client_secret: "hush",
      redirect_uri: "https://api.test/api/auth/google/callback",
      code_verifier: verifier,
    });
  });

  it("knows them by their number, also when the address at Google is another one now", async () => {
    await signInWithGoogle();
    who.email = "sari.baru@gmail.com";
    expect((await signInWithGoogle()).to).toBe(DONE);
    expect(await User.countDocuments()).toBe(1);
    expect(await accountOf(SARI.email)).not.toBeNull();
  });

  it("finds them without going through everybody", async () => {
    await User.create(
      Array.from({ length: 5 }, (_, i) => ({ name: "A", email: `${i}@x.test`, googleId: `${i}` })),
    );
    const plan = await User.findOne({ googleId: "3" }).explain("executionStats");
    expect(plan).toMatchObject({ executionStats: { nReturned: 1, totalDocsExamined: 1 } });
  });

  it("leads to one account at most", async () => {
    await makeUser({ email: "a@x.test", googleId: "1" });
    await expect(makeUser({ email: "b@x.test", googleId: "1" })).rejects.toThrow(/E11000/);
    // Whoever does not use Google does not get in the way of the others.
    await makeUser({ email: "b@x.test" });
    await makeUser({ email: "c@x.test" });
  });

  it("makes one account when they press twice", async () => {
    const answers = await Promise.all([begin(newBrowser()), begin(newBrowser())]).then(async () => {
      const browsers = [newBrowser(), newBrowser()];
      await begin(browsers[0]);
      browsers[1].google = { ...browsers[0].google };
      return Promise.all(browsers.map((browser) => comeBack(browser)));
    });
    expect(answers.map(({ to }) => to)).toEqual([DONE, DONE]);
    expect(await User.countDocuments()).toBe(1);
  });

  describe("without having been sent there by this browser", () => {
    it.each([
      ["another state", { state: "guessed" }],
      ["no state", { state: undefined }],
      ["a list of states", { state: ["a"] }],
      ["no code", { code: undefined }],
    ])("gets nowhere with %s", async (_what, query) => {
      const browser = newBrowser();
      await begin(browser);
      expect((await comeBack(browser, query)).to).toBe(REFUSED("failed"));
      expect(asked).toEqual([]);
      expect(await User.countDocuments()).toBe(0);
    });

    // The same for whoever has cookies switched off, or took too long.
    it("gets nowhere at all with a link from somebody else", async () => {
      const answer = await call(returnFromGoogle, {
        session: newBrowser(),
        query: { state: "theirs", code: "theirs" },
      });
      expect(answer.to).toBe(REFUSED("lost"));
      expect(asked).toEqual([]);
    });

    // Pressed on two tabs, or another site sends the browser there in between.
    it("does not lose what it is really waiting for", async () => {
      const browser = newBrowser();
      await begin(browser);
      expect((await comeBack(browser, { state: "of the other tab" })).to).toBe(REFUSED("failed"));
      expect((await comeBack(browser)).to).toBe(DONE);
    });

    it("cannot be used again after it went wrong", async () => {
      const browser = newBrowser();
      await begin(browser);
      const { state } = browser.google;
      await comeBack(browser, { error: "access_denied", code: undefined });
      expect((await comeBack(browser, { state })).to).toBe(REFUSED("lost"));
      expect(asked).toEqual([]);
    });

    it("works once, and not much later either", async () => {
      const browser = newBrowser();
      await begin(browser);
      const { state } = browser.google;
      await comeBack(browser);
      expect((await comeBack(browser, { state })).to).toBe(REFUSED("lost"));

      await begin(browser);
      browser.google.startedAt -= 10 * 60_000 + 1;
      expect((await comeBack(browser)).to).toBe(REFUSED("lost"));
      expect(asked).toHaveLength(1);
    });
  });

  it.each([
    ["another app", { aud: "other.apps.test" }],
    ["another errand", { nonce: "other" }],
    ["somebody else than Google", { iss: "https://evil.test" }],
    ["long ago", { exp: 1 }],
    ["nobody", { sub: undefined }],
  ])("refuses an answer that is for %s", async (_what, claims) => {
    const error = jest.spyOn(logger, "error").mockImplementation(() => {});
    Object.assign(who, claims);
    expect((await signInWithGoogle()).to).toBe(REFUSED("failed"));
    expect(await User.countDocuments()).toBe(0);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("says so when Google does not answer, without a word about the secret", async () => {
    const error = jest.spyOn(logger, "error").mockImplementation(() => {});
    jest.mocked(fetch).mockResolvedValueOnce(Response.json({ error: "invalid_client" }, { status: 401 }));
    expect((await signInWithGoogle(newBrowser(), { next: "/trip" })).to).toBe(REFUSED("failed", "%2Ftrip"));
    expect(String((error.mock.calls[0][0] as { err: Error }).err)).toContain("401 invalid_client");
    expect(JSON.stringify(error.mock.calls)).not.toContain("hush");
  });

  it("goes back quietly when they change their mind", async () => {
    const browser = newBrowser();
    await begin(browser);
    expect((await comeBack(browser, { error: "access_denied", code: undefined })).to).toBe(REFUSED("cancelled"));
  });

  it.each([false, undefined, "false"])("does not take an address that is not proven (%j)", async (verified) => {
    who.email_verified = verified;
    expect((await signInWithGoogle()).to).toBe(REFUSED("unverified"));
    expect(await User.countDocuments()).toBe(0);
  });

  it("makes no accounts while signing up is closed, and lets the others in", async () => {
    jest.replaceProperty(config, "disableSignup", true);
    expect((await signInWithGoogle()).to).toBe(REFUSED("closed"));
    expect(await User.countDocuments()).toBe(0);
    await makeUser({ email: SARI.email, googleId: SARI.sub, password: undefined });
    expect((await signInWithGoogle()).to).toBe(DONE);
  });

  it("does not let somebody in who is suspended", async () => {
    await makeUser({ email: SARI.email, googleId: SARI.sub, status: "suspended" });
    const { to, browser } = await signInWithGoogle();
    expect(to).toBe(REFUSED("suspended"));
    expect(browser.user).toBeUndefined();
  });

  it("keeps an admin an admin, for as long as an admin stays signed in", async () => {
    await makeUser({ email: SARI.email, googleId: SARI.sub, role: "admin" });
    const { browser } = await signInWithGoogle();
    expect(browser.user.role).toBe("admin");
    expect(browser.cookie.maxAge).toBe(24 * 60 * 60 * 1000);
  });
});

describe("an address that has an account here already", () => {
  const makeAccount = (over: object = {}) =>
    makeUser({ email: SARI.email, password: hash, ...over });
  const signedInBefore = (user: { id: string }) =>
    ({ user: { id: user.id, role: "user" }, passwordStamp: 0 }) as never;

  // Somebody could have signed up with it before its owner came, and be waiting inside.
  it("belongs to whoever reads that mailbox", async () => {
    const user = await makeAccount();
    await PushSubscription.create({
      user: user._id,
      endpoint: "https://push.example.test/1",
      keys: { auth: "a", p256dh: "b" },
      expiresAt: new Date(Date.now() + 1000),
    });
    expect(await checkAccount(signedInBefore(user))).toMatchObject({ ok: true });

    const { to, browser } = await signInWithGoogle();

    expect(to).toBe(`${DONE}&password=gone`);
    expect(browser.user.id).toBe(user.id);
    expect(await checkAccount(browser as never)).toMatchObject({ ok: true });
    // Neither the password nor what it opened.
    expect(await checkAccount(signedInBefore(user))).toMatchObject({ ok: false });
    expect((await call(login, { session: newBrowser(), body: { email: SARI.email, password: PASSWORD } })).status).toBe(401);
    expect(await PushSubscription.countDocuments()).toBe(0);
    expect(await accountOf(SARI.email)).toMatchObject({ googleId: SARI.sub, emailProvenAt: expect.any(Date) });
    // The next time there is nothing to say.
    expect((await signInWithGoogle()).to).toBe(DONE);
  });

  // What Gmail is called in some countries.
  it("belongs to them as well when it ends in googlemail.com", async () => {
    await makeAccount();
    who.email = "sari@googlemail.com";
    expect((await signInWithGoogle()).to).toBe(`${DONE}&password=gone`);
  });

  // Otherwise their password would be back a moment later, and the owner outside.
  it.each([
    ["password", passwordUpdate, { currentPassword: PASSWORD, newPassword: "secret3" }],
    ["address", emailUpdate, { currentPassword: PASSWORD, email: "elsewhere@gmail.com" }],
  ])("stays theirs when somebody inside is just changing the %s", async (_what, change, body) => {
    const user = await makeAccount();
    let owner: Browser = {};
    inBetween(async () => {
      owner = (await signInWithGoogle()).browser;
    });
    expect(await call(change, { user, session: signedInBefore(user), body })).toEqual({
      status: 401,
      body: { message: "Current password is incorrect." },
    });
    expect(await checkAccount(owner as never)).toMatchObject({ ok: true });
    const account = await accountOf(SARI.email);
    expect(account).toMatchObject({ _id: user._id, googleId: SARI.sub });
    expect(account?.password).toBeUndefined();
  });

  it("keeps its password when the address was proven before", async () => {
    const user = await makeAccount({ emailProvenAt: new Date() });
    expect((await signInWithGoogle()).to).toBe(DONE);
    expect(await checkAccount(signedInBefore(user))).toMatchObject({ ok: true });
    expect((await accountOf(SARI.email))?.password).toBe(hash);
  });

  it("does not count as proven for a second account at Google", async () => {
    await makeAccount({ emailProvenAt: new Date(), googleId: "somebody before" });
    expect((await signInWithGoogle()).to).toBe(`${DONE}&password=gone`);
    expect((await accountOf(SARI.email))?.googleId).toBe(SARI.sub);
    // By now it has none, so there is nothing to say about it.
    who.sub = "1002";
    expect((await signInWithGoogle()).to).toBe(DONE);
  });

  // Google only knows that somebody could read it once, when they signed up there.
  it.each(["sari@kantor.test", "sari@gmail.com.kantor.test", "sari@notgmail.com"])(
    "stays with its password when Google does not run the mailbox: %s",
    async (email) => {
      who.email = email;
      await makeAccount({ email });
      const { to, browser } = await signInWithGoogle();
      expect(to).toBe(REFUSED("known"));
      expect(browser.user).toBeUndefined();
      expect(await accountOf(email)).toMatchObject({ password: hash });
      expect((await accountOf(email))?.googleId).toBeUndefined();

      // It does for a company that has its mail there.
      who.hd = "kantor.test";
      expect((await signInWithGoogle()).to).toBe(`${DONE}&password=gone`);
    },
  );

  // It may have got another owner since they showed it to Google.
  it("goes to whoever uses a link, when Google does not run the mailbox", async () => {
    Object.assign(who, { email: "sari@kantor.test" });
    expect((await signInWithGoogle()).to).toBe(DONE);
    expect((await signInWithGoogle()).to).toBe(DONE);
    expect((await useLink("sari@kantor.test")).status).toBe(200);
    expect((await signInWithGoogle()).to).toBe(REFUSED("known"));
    expect(await User.countDocuments()).toBe(1);
  });

  // They have shown both now, so nothing is taken away from them.
  it("keeps Google when the link is used on a browser that came in with it", async () => {
    Object.assign(who, { email: "sari@kantor.test" });
    const { browser } = await signInWithGoogle();
    expect((await useLink("sari@kantor.test", "secret2", browser)).status).toBe(200);
    expect((await signInWithGoogle()).to).toBe(DONE);
    // Not on that of somebody else.
    const other = await makeUser({ email: "other@gmail.com", googleId: "2" });
    const theirs = Object.assign(newBrowser(), { user: { id: other.id, role: "user" } });
    await useLink("sari@kantor.test", "secret3", theirs);
    expect((await signInWithGoogle()).to).toBe(REFUSED("known"));
  });

  // We keep one spelling per mailbox. At Yahoo it is that of somebody else.
  it("is not one that Google has not seen", async () => {
    Object.assign(who, { email: "budi-iklan@yahoo.com" });
    expect((await signInWithGoogle()).to).toBe(REFUSED("unverified"));
    expect(await User.countDocuments()).toBe(0);
  });

  it("is not taken over while it is suspended", async () => {
    await makeAccount({ status: "suspended" });
    expect((await signInWithGoogle()).to).toBe(REFUSED("suspended"));
    expect((await accountOf(SARI.email))?.googleId).toBeUndefined();
  });

  it("is left alone when it got another address in the meantime", async () => {
    const user = await makeAccount();
    jest.spyOn(logger, "error").mockImplementation(() => {});
    moveOnceFound(user);
    expect((await signInWithGoogle()).to).toBe(REFUSED("failed"));
    expect((await User.findById(user._id))?.password).toBe(hash);
  });

  // Its address is at a domain that is not ours, and everybody shares it.
  it("is never the example account", async () => {
    Object.assign(who, { email: DEMO_USER.email, hd: "chargefinder.com" });
    await makeUser({ email: DEMO_USER.email, password: hash });
    expect((await signInWithGoogle()).to).toBe(REFUSED("known"));
    expect((await accountOf(DEMO_USER.email))?.password).toBe(hash);
    await call(forgotPassword, { body: { email: DEMO_USER.email } });
    expect(mails).toEqual([]);
  });
});

describe("an account without a password", () => {
  const setUp = async () => {
    const { browser } = await signInWithGoogle();
    const user = (await User.findOne({ email: SARI.email }))!;
    return { user, session: browser };
  };

  it("says that it has none", async () => {
    const { user, session } = await setUp();
    const { body } = await call(getProfile, { user, session });
    expect(body.user).toMatchObject({ email: SARI.email, hasPassword: false, hasGoogle: true });
    expect(body.user).not.toHaveProperty("password");
    expect(body.user).not.toHaveProperty("googleId");
    const other = await makeUser({ password: hash });
    const answer = await call(getProfile, { user: other, session: { user: { id: other.id } } });
    expect(answer.body.user).toMatchObject({ hasPassword: true, hasGoogle: false });
    expect(JSON.stringify(answer.body)).not.toContain(hash);
  });

  it("has the number and the proof in the copy of its data", async () => {
    const { user, session } = await setUp();
    const { body } = await call(getOwnData, { user, session });
    expect(body.account).toMatchObject({
      googleId: SARI.sub,
      emailProvenAt: expect.anything(),
    });
  });

  it("cannot be signed in to with any, or change what is not there", async () => {
    const { user, session } = await setUp();
    for (const password of ["undefined", "null", "secret1"]) {
      expect((await call(login, { session: newBrowser(), body: { email: SARI.email, password } })).status).toBe(401);
    }
    const none = { status: 409, body: { message: "This account has no password yet." } };
    expect(await call(passwordUpdate, { user, session, body: { currentPassword: "x", newPassword: "secret2" } })).toEqual(none);
    expect(await call(emailUpdate, { user, session, body: { currentPassword: "x", email: "a@b.test" } })).toEqual(none);
  });

  it("gets its first one with a link, which works once", async () => {
    await setUp();
    const { status, body } = await useLink(SARI.email);
    expect(status).toBe(200);
    expect(body.user).toMatchObject({ email: SARI.email, hasPassword: true });
    expect(body.user).not.toHaveProperty("googleId");
    const token = new URL(/https:\S+/.exec(mails[0].text)![0]).hash.slice(1);
    const again = await call(resetPassword, { session: newBrowser(), body: { token, password: "secret3" } });
    expect(again.status).toBe(422);
    expect((await call(login, { session: newBrowser(), body: { email: SARI.email, password: "secret2" } })).status).toBe(200);
    // Both ways in work now.
    expect((await signInWithGoogle()).to).toBe(DONE);
    expect((await accountOf(SARI.email))?.password).toBeDefined();
  });

  it("is deleted after typing its address", async () => {
    const { user, session } = await setUp();
    const leave = (body: Record<string, unknown>) => call(deleteOwnAccount, { user, session, body });
    expect((await leave({})).status).toBe(422);
    expect(await leave({ email: "other@gmail.com" })).toEqual({
      status: 401,
      body: { message: "That is not the address of this account." },
    });
    expect(await User.countDocuments()).toBe(1);
    expect((await leave({ email: " Sari@Gmail.com " })).status).toBe(200);
    expect(await User.countDocuments()).toBe(0);
  });

  it("does not make the address enough for an account that has one", async () => {
    const user = await makeUser({ password: hash });
    const answer = await call(deleteOwnAccount, {
      user,
      session: { user: { id: user.id } },
      body: { email: user.email },
    });
    expect(answer.status).toBe(422);
    expect(await User.countDocuments()).toBe(1);
  });
});

describe("proving an address", () => {
  it("happens with a link that was sent there, and is over when it changes", async () => {
    const user = await makeUser({ email: SARI.email, password: hash });
    await useLink(SARI.email, PASSWORD);
    expect((await accountOf(SARI.email))?.emailProvenAt).toEqual(expect.any(Date));

    const session = { user: { id: user.id } };
    await call(emailUpdate, { user, session, body: { email: "new@gmail.com", currentPassword: PASSWORD } });
    expect((await accountOf("new@gmail.com"))?.emailProvenAt).toBeUndefined();
  });

  it("does not happen for an address that the account has left in the meantime", async () => {
    const user = await makeUser({ email: SARI.email, password: hash });
    await call(forgotPassword, { body: { email: SARI.email } });
    const token = new URL(/https:\S+/.exec(mails[0].text)![0]).hash.slice(1);
    inBetween(() => move(user));
    const answer = await call(resetPassword, { session: newBrowser(), body: { token, password: "secret2" } });
    expect(answer.status).toBe(422);
    expect(await accountOf("moved@gmail.com")).toMatchObject({ password: hash });
  });

  it("is over as well when an admin changes it", async () => {
    const proven = { googleId: SARI.sub, emailProvenAt: expect.any(Date) };
    const user = await makeUser({ email: SARI.email, googleId: SARI.sub, emailProvenAt: new Date() });
    await call(updateUser, { params: { userId: user.id }, body: { name: "Sari", email: SARI.email } });
    expect(await accountOf(SARI.email)).toMatchObject(proven);
    await call(updateUser, { params: { userId: user.id }, body: { email: "new@gmail.com" } });
    const account = await accountOf("new@gmail.com");
    expect(account?.emailProvenAt).toBeUndefined();
    expect(account?.googleId).toBeUndefined();
  });

  // Somebody leaves the company, and moves their account away from its address. Or gives
  // it to somebody else, who takes it for theirs alone.
  it("does not outlast that address for Google either", async () => {
    await signInWithGoogle();
    await useLink(SARI.email, PASSWORD);
    const user = (await User.findOne({ email: SARI.email }))!;
    const session = { user: { id: user.id } };
    await call(emailUpdate, { user, session, body: { email: "budi@gmail.com", currentPassword: PASSWORD } });

    const { to, browser } = await signInWithGoogle();
    expect(to).toBe(DONE);
    expect(browser.user.id).not.toBe(user.id);
    // It goes with the new one.
    Object.assign(who, { sub: "1002", email: "budi@gmail.com" });
    expect((await signInWithGoogle()).browser.user.id).toBe(user.id);
  });
});
