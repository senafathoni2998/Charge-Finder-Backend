import "express-session";

import type { GoogleErrand } from "../services/google";

declare module "express-session" {
  interface SessionData {
    user?: {
      id: string;
      role: "admin" | "user";
    };
    // Which password this session was started with. See services/account-session.
    passwordStamp?: number;
    // When its time last started over.
    extendedAt?: number;
    // Set while somebody is at Google to sign in.
    google?: GoogleErrand;
  }
}
