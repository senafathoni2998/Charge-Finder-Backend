import "express-session";

declare module "express-session" {
  interface SessionData {
    user?: {
      id: string;
      username: string;
      role: "admin" | "user";
    };
    // Which password this session was started with. See services/account-session.
    passwordStamp?: number;
    // When its time last started over.
    extendedAt?: number;
  }
}
