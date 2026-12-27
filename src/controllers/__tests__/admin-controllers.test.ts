import {
  getUsers,
  createUser,
  updateUser,
  deleteUser,
} from "../admin-controllers";
import User from "../../models/user";
import Vehicle from "../../models/vehicle";
import ChargingTicket from "../../models/charging-ticket";
import HttpError from "../../models/http-error";
import { validationResult } from "express-validator";
import bcrypt from "bcryptjs";
import mongoose from "mongoose";
import { deletePublicImageFile, getPublicImagePathFromFile } from "../../utils/image-paths";

jest.mock("express-validator", () => ({
  validationResult: jest.fn(),
}));

jest.mock("bcryptjs", () => ({
  hash: jest.fn(),
}));

jest.mock("mongoose", () => ({
  startSession: jest.fn(),
  Types: {
      ObjectId: jest.fn()
  }
}));

jest.mock("../../utils/image-paths", () => ({
  deletePublicImageFile: jest.fn(),
  getPublicImagePathFromFile: jest.fn(),
}));

jest.mock("../../models/user", () => {
    const UserMock = jest.fn() as jest.Mock & {
        find: jest.Mock;
        findOne: jest.Mock;
        findById: jest.Mock;
    };
    UserMock.find = jest.fn();
    UserMock.findOne = jest.fn();
    UserMock.findById = jest.fn();
    return { __esModule: true, default: UserMock };
});

jest.mock("../../models/vehicle", () => {
    const VehicleMock = jest.fn() as jest.Mock & {
        deleteMany: jest.Mock;
    };
    VehicleMock.deleteMany = jest.fn();
    return { __esModule: true, default: VehicleMock };
});

jest.mock("../../models/charging-ticket", () => {
    const ChargingMock = jest.fn() as jest.Mock & {
        deleteMany: jest.Mock;
    };
    ChargingMock.deleteMany = jest.fn();
    return { __esModule: true, default: ChargingMock };
});

type MockResponse = {
  status: jest.Mock;
  json: jest.Mock;
};

const buildRes = (): MockResponse => ({
  status: jest.fn().mockReturnThis(),
  json: jest.fn(),
});

// Mirrors the paginated query chain: find().select().sort().skip().limit().lean()
const buildPagedChain = (rows: unknown[]) => {
  const lean = jest.fn().mockResolvedValue(rows);
  const limit = jest.fn().mockReturnValue({ lean });
  const skip = jest.fn().mockReturnValue({ limit });
  const sort = jest.fn().mockReturnValue({ skip });
  const select = jest.fn().mockReturnValue({ sort });
  return { query: { select }, select, sort, skip, limit, lean };
};

const UserMock = User as unknown as jest.Mock & {
  find: jest.Mock;
  findOne: jest.Mock;
  findById: jest.Mock;
  countDocuments: jest.Mock;
};
const VehicleMock = Vehicle as unknown as jest.Mock & {
    deleteMany: jest.Mock;
};
const ChargingTicketMock = ChargingTicket as unknown as jest.Mock & {
    deleteMany: jest.Mock;
};

const validationResultMock = validationResult as unknown as jest.Mock;
const bcryptHashMock = bcrypt.hash as jest.Mock;
const startSessionMock = mongoose.startSession as jest.Mock;
const deleteImageMock = deletePublicImageFile as jest.Mock;
const getImagePathMock = getPublicImagePathFromFile as jest.Mock;

describe("admin-controllers", () => {
  beforeEach(() => {
    UserMock.find.mockReset();
    UserMock.findOne.mockReset();
    UserMock.findById.mockReset();
    VehicleMock.deleteMany.mockReset();
    ChargingTicketMock.deleteMany.mockReset();
    validationResultMock.mockReset();
    bcryptHashMock.mockReset();
    startSessionMock.mockReset();
    deleteImageMock.mockReset();
    getImagePathMock.mockReset();

    validationResultMock.mockReturnValue({ 
        isEmpty: () => true,
        array: () => [] 
    });
  });

  describe("getUsers", () => {
    it("returns 500 if database fetch fails", async () => {
        const req = { query: {} };
        const res = buildRes();
        const next = jest.fn();

        const chain = buildPagedChain([]);
        chain.lean.mockRejectedValue(new Error("DB Error"));
        UserMock.find.mockReturnValue(chain.query);
        UserMock.countDocuments = jest.fn().mockResolvedValue(0);

        await getUsers(req as any, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(500);
    });

    it("returns users successfully without passwords", async () => {
        const req = { query: {} };
        const res = buildRes();
        const next = jest.fn();

        const mockUsers = [{ name: "User1" }, { name: "User2" }];
        UserMock.find.mockReturnValue(buildPagedChain(mockUsers).query);
        UserMock.countDocuments = jest.fn().mockResolvedValue(2);

        await getUsers(req as any, res as any, next);

        expect(UserMock.find).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(200);
        expect(res.json).toHaveBeenCalledWith(
            expect.objectContaining({ users: mockUsers })
        );
    });

    // User.find() with no bound loaded every account — each with its embedded
    // vehicles and tickets arrays — into memory and serialized the lot. At 100k
    // users that is not a slow page, it is an out-of-memory crash of the whole
    // process, triggered by an admin opening a screen.
    it("bounds the query and reports the true total", async () => {
        const res = buildRes();
        const chain = buildPagedChain([{ name: "User1" }]);
        UserMock.find.mockReturnValue(chain.query);
        UserMock.countDocuments = jest.fn().mockResolvedValue(4321);

        await getUsers({ query: {} } as any, res as any, jest.fn());

        expect(chain.limit).toHaveBeenCalled();
        expect(chain.limit.mock.calls[0][0]).toBeGreaterThan(0);
        expect(res.json).toHaveBeenCalledWith(
            expect.objectContaining({ total: 4321 })
        );
    });

    it("clamps a caller-supplied limit", async () => {
        const res = buildRes();
        const chain = buildPagedChain([]);
        UserMock.find.mockReturnValue(chain.query);
        UserMock.countDocuments = jest.fn().mockResolvedValue(0);

        await getUsers({ query: { limit: "100000" } } as any, res as any, jest.fn());

        expect(chain.limit.mock.calls[0][0]).toBeLessThanOrEqual(500);
    });

    it("sorts on a stable key so pages cannot overlap or skip rows", async () => {
        const res = buildRes();
        const chain = buildPagedChain([]);
        UserMock.find.mockReturnValue(chain.query);
        UserMock.countDocuments = jest.fn().mockResolvedValue(0);

        await getUsers({ query: { offset: "50" } } as any, res as any, jest.fn());

        expect(chain.sort).toHaveBeenCalled();
        expect(chain.skip).toHaveBeenCalledWith(50);
    });
  });

  describe("createUser", () => {
    it("returns 422 if validation fails", async () => {
        validationResultMock.mockReturnValue({ 
            isEmpty: () => false,
            array: () => [{ msg: "Error" }] 
        });
        const req = { body: {} };
        const res = buildRes();
        const next = jest.fn();

        await createUser(req as any, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(422);
    });

    it("returns 500 if user check fails", async () => {
        const req = { body: { email: "test@test.com" } };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findOne.mockRejectedValue(new Error("DB Error"));

        await createUser(req as any, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(500);
    });

    it("returns 422 if user already exists", async () => {
        const req = { body: { email: "test@test.com" } };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findOne.mockResolvedValue({ id: "existing" });

        await createUser(req as any, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(422);
    });

    it("returns 500 if hashing fails", async () => {
        const req = { body: { email: "test@test.com", password: "pw" } };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findOne.mockResolvedValue(null);
        bcryptHashMock.mockRejectedValue(new Error("Hash Error"));

        await createUser(req as any, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(500);
    });

    it("creates user successfully", async () => {
        const req = { 
            body: { 
                name: "New", 
                email: "new@test.com", 
                password: "pw",
                role: "admin"
            } 
        };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findOne.mockResolvedValue(null);
        bcryptHashMock.mockResolvedValue("hashed_pw");

        const saveMock = jest.fn();
        const toObjectMock = jest.fn().mockReturnValue({ 
            name: "New", 
            email: "new@test.com", 
            role: "admin", 
            password: "hashed_pw" // Will be stripped
        });
        
        UserMock.mockImplementation(() => ({
            save: saveMock,
            toObject: toObjectMock
        }));

        await createUser(req as any, res as any, next);

        expect(bcryptHashMock).toHaveBeenCalledWith("pw", 12);
        expect(saveMock).toHaveBeenCalled();
        expect(res.status).toHaveBeenCalledWith(201);
        expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
            user: expect.not.objectContaining({ password: expect.anything() })
        }));
    });
  });

  describe("updateUser", () => {
    it("returns 422 if validation fails", async () => {
        validationResultMock.mockReturnValue({ 
            isEmpty: () => false,
            array: () => [{ msg: "Error" }] 
        });
        const req = { params: { userId: "u1" }, body: {} };
        const res = buildRes();
        const next = jest.fn();

        await updateUser(req as any, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(422);
    });

    it("returns 404 if user not found", async () => {
        const req = { params: { userId: "u1" }, body: {} };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findById.mockResolvedValue(null);

        await updateUser(req as any, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(404);
    });

    it("returns 422 if new email already in use", async () => {
        const req = { params: { userId: "u1" }, body: { email: "new@test.com" } };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findById.mockResolvedValue({ email: "old@test.com" });
        UserMock.findOne.mockResolvedValue({ id: "other_user" });

        await updateUser(req as any, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(422);
    });

    it("updates user successfully with new image and password", async () => {
        const req = { 
            params: { userId: "u1" }, 
            body: { 
                name: "Updated Name",
                email: "new@test.com",
                password: "new_pw",
                role: "admin"
            },
            file: { path: "new_image.jpg" }
        };
        const res = buildRes();
        const next = jest.fn();

        const mockUser = {
            email: "old@test.com",
            image: "old_image.jpg",
            save: jest.fn(),
            toObject: jest.fn().mockReturnValue({ name: "Updated Name" })
        };
        UserMock.findById.mockResolvedValue(mockUser);
        UserMock.findOne.mockResolvedValue(null); // Email check
        getImagePathMock.mockReturnValue("processed_new_image.jpg");
        bcryptHashMock.mockResolvedValue("new_hashed_pw");

        await updateUser(req as any, res as any, next);

        expect(mockUser.save).toHaveBeenCalled();
        expect(deleteImageMock).toHaveBeenCalledWith("old_image.jpg");
        // @ts-ignore
        expect(mockUser.password).toBe("new_hashed_pw");
        expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe("changing a password as admin", () => {
    const change = async (body: object, account: string) => {
        const session: any = {
            regenerate: jest.fn((done) => done()),
            save: jest.fn((done) => done())
        };
        const req = {
            params: { userId: account }, body, session, user: { id: "admin-1", role: "admin" }
        };
        const stored: any = {};
        const user: any = {
            id: account, name: "Budi", role: "admin", toObject: () => ({}),
            // What was saved, not what the object holds afterwards: only the database
            // signs anybody out.
            save: jest.fn(async () => {
                stored.passwordChangedAt = user.passwordChangedAt;
            })
        };
        UserMock.findById.mockResolvedValue(user);
        bcryptHashMock.mockResolvedValue("new_hashed_pw");
        const res = buildRes();
        await updateUser(req as any, res as any, jest.fn());
        expect(res.status).toHaveBeenCalledWith(200);
        return { stored, session };
    };

    it("signs that person out everywhere, and leaves the admin alone", async () => {
        const { stored, session } = await change({ password: "new_pw" }, "u1");

        expect(stored.passwordChangedAt).toBeInstanceOf(Date);
        expect(session.regenerate).not.toHaveBeenCalled();
    });

    it("keeps the admin signed in after changing their own", async () => {
        const { stored, session } = await change({ password: "new_pw" }, "admin-1");

        expect(session.passwordStamp).toBe(stored.passwordChangedAt.getTime());
    });

    it("signs nobody out over another change", async () => {
        const { stored, session } = await change({ name: "Budi S." }, "u1");

        expect(stored).toEqual({ passwordChangedAt: undefined });
        expect(session.regenerate).not.toHaveBeenCalled();
    });
  });

  // The last admin who locks themselves out leaves nobody to undo it.
  describe("an admin's own account", () => {
    const me = () => ({
        id: "abc123", name: "Admin", role: "admin", status: "active",
        save: jest.fn(), deleteOne: jest.fn(), toObject: () => ({})
    });
    const ask = async (action: any, userId: string, body = {}) => {
        const account = me();
        UserMock.findById.mockResolvedValue(account);
        const res = buildRes();
        const next = jest.fn();
        await action(
            { params: { userId }, body, user: { id: "abc123", role: "admin" } },
            res,
            next
        );
        return { account, res, next };
    };

    // The database reads "ABC123" and "abc123" as the same id.
    it.each(["abc123", "ABC123"])("cannot be deleted by themselves (%s)", async (id) => {
        const { account, next } = await ask(deleteUser, id);

        expect(next.mock.calls[0][0]).toMatchObject({
            code: 409, message: "You can't delete your own account."
        });
        expect(startSessionMock).not.toHaveBeenCalled();
        expect(account.deleteOne).not.toHaveBeenCalled();
    });

    it.each([
        ["suspended", { status: "suspended", name: "X" }, "You can't suspend your own account."],
        ["demoted", { role: "user", name: "X" }, "You can't remove your own admin role."]
    ])("cannot be %s by themselves, and nothing else is saved", async (_what, body, message) => {
        const { account, next } = await ask(updateUser, "ABC123", body);

        expect(next.mock.calls[0][0]).toMatchObject({ code: 409, message });
        expect(account.name).toBe("Admin");
        expect(account.save).not.toHaveBeenCalled();
    });

    // The edit form always sends role and status along with the name.
    it("can still be renamed by themselves", async () => {
        const { account, res } = await ask(updateUser, "abc123", {
            name: "Nama Baru", role: "admin", status: "active"
        });

        expect(account.name).toBe("Nama Baru");
        expect(res.status).toHaveBeenCalledWith(200);
    });
  });

  describe("deleteUser", () => {
    it("returns 404 if user not found", async () => {
        const req = { params: { userId: "u1" } };
        const res = buildRes();
        const next = jest.fn();

        UserMock.findById.mockResolvedValue(null);

        await deleteUser(req as any, res as any, next);

        expect(next).toHaveBeenCalledWith(expect.any(HttpError));
        expect(next.mock.calls[0][0].code).toBe(404);
    });

    it("deletes user and associated data successfully", async () => {
        const req = { params: { userId: "u1" } };
        const res = buildRes();
        const next = jest.fn();

        const mockUser = {
            _id: "u1",
            image: "profile.jpg",
            deleteOne: jest.fn()
        };
        UserMock.findById.mockResolvedValue(mockUser);

        const mockSession = { 
            startTransaction: jest.fn(), 
            commitTransaction: jest.fn(),
            endSession: jest.fn() // Not called in code but good practice to mock
        };
        startSessionMock.mockResolvedValue(mockSession);
        VehicleMock.deleteMany.mockReturnValue({ session: jest.fn() });
        ChargingTicketMock.deleteMany.mockReturnValue({ session: jest.fn() });

        await deleteUser(req as any, res as any, next);

        expect(VehicleMock.deleteMany).toHaveBeenCalledWith({ owner: "u1" });
        expect(ChargingTicketMock.deleteMany).toHaveBeenCalledWith({ user: "u1" });
        expect(mockUser.deleteOne).toHaveBeenCalled();
        expect(deleteImageMock).toHaveBeenCalledWith("profile.jpg");
        expect(res.status).toHaveBeenCalledWith(200);
    });
  });
});
