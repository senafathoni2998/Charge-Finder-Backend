import bcrypt from "bcryptjs";
import User from "../models/user";
import { logger } from "../logger";
import { storedEmail } from "../routes/validators";

type AdminSeedConfig = {
  email: string;
  password: string;
  name: string;
  region: string;
};

async function getAdminSeedConfig(): Promise<AdminSeedConfig | null> {
  const { ADMIN_EMAIL, ADMIN_PASSWORD } = process.env;

  if (!ADMIN_EMAIL || !ADMIN_PASSWORD) {
    logger.warn(
      "No admin user found and ADMIN_EMAIL/ADMIN_PASSWORD not set. Skipping admin creation."
    );
    return null;
  }

  // Signing in looks for this spelling, and refuses a shorter password. An admin with
  // anything else could never sign in.
  const email = await storedEmail(ADMIN_EMAIL.trim());
  if (!email || ADMIN_PASSWORD.length < 6) {
    logger.warn(
      "ADMIN_EMAIL has to be an email address, and ADMIN_PASSWORD at least 6 characters. Skipping admin creation."
    );
    return null;
  }

  return {
    email,
    password: ADMIN_PASSWORD,
    name: process.env.ADMIN_NAME || "Admin",
    region: process.env.ADMIN_REGION || "",
  };
}

export async function ensureAdminUser() {
  try {
    const existingAdmin = await User.findOne({ role: "admin" })
      .select("email")
      .lean();

    if (existingAdmin) {
      logger.info(`Admin user exists (${existingAdmin.email})`);
      return;
    }

    const seedConfig = await getAdminSeedConfig();
    if (!seedConfig) {
      return;
    }

    const existingUser = await User.findOne({ email: seedConfig.email });
    if (existingUser) {
      existingUser.role = "admin";
      await existingUser.save();
      logger.info(`Promoted user to admin (${seedConfig.email})`);
      return;
    }

    const hashedPassword = await bcrypt.hash(seedConfig.password, 12);
    const adminUser = new User({
      name: seedConfig.name,
      email: seedConfig.email,
      password: hashedPassword,
      region: seedConfig.region,
      role: "admin",
    });

    await adminUser.save();
    logger.info(`Admin user created (${seedConfig.email})`);
  } catch (err) {
    logger.error({ err }, "Failed to ensure admin user");
  }
}
