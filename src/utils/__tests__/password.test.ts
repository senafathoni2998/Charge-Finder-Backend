import bcrypt from "bcryptjs";

import { isPassword } from "../password";

afterEach(() => jest.restoreAllMocks());

const soon = () => new Promise((resolve) => setImmediate(resolve));

it("knows the right password from a wrong one", async () => {
  const hash = await bcrypt.hash("rahasia1", 4);
  expect(await isPassword("rahasia1", hash)).toBe(true);
  expect(await isPassword("rahasia2", hash)).toBe(false);
});

it("is never right without an account", async () => {
  expect(await isPassword("rahasia1")).toBe(false);
});

// 60 people signing in at once kept everybody else waiting for 20 seconds.
it("compares one at a time, and answers in the order they came", async () => {
  const running: string[] = [];
  const most: number[] = [];
  jest.spyOn(bcrypt, "compare").mockImplementation(async (password) => {
    running.push(String(password));
    most.push(running.length);
    await soon();
    running.pop();
    return true;
  });
  const done: string[] = [];
  await Promise.all(
    ["a", "b", "c"].map((password) => isPassword(password, "hash").then(() => done.push(password))),
  );
  expect(most).toEqual([1, 1, 1]);
  expect(done).toEqual(["a", "b", "c"]);
});

it("goes on after one that fails", async () => {
  jest.spyOn(bcrypt, "compare").mockImplementationOnce(async () => {
    throw new Error("not a hash");
  });
  const hash = await bcrypt.hash("rahasia1", 4);
  const [broken, next] = [isPassword("rahasia1", "x"), isPassword("rahasia1", hash)];
  await expect(broken).rejects.toThrow("not a hash");
  expect(await next).toBe(true);
});
