import { db } from "../app/lib/db.server";
import { hashPassword } from "../app/lib/password-hash.server";
import { ATTENDEE_STARTER_PASSWORD } from "../app/lib/attendee-account.server";

async function main() {
  const pendingUsers = await db.user.findMany({
    where: { role: "ATTENDEE", isEmailVerified: false },
    select: { id: true },
  });

  if (!pendingUsers.length) {
    console.log("No pending attendee accounts found.");
    return;
  }

  if (!process.argv.includes("--apply")) {
    console.log(`Found ${pendingUsers.length} pending attendee account(s). No changes made. Re-run with --apply after the schema migration is deployed.`);
    return;
  }

  const userIds = pendingUsers.map(({ id }) => id);
  const passwordHash = await hashPassword(ATTENDEE_STARTER_PASSWORD);
  await db.$transaction(async (transaction) => {
    await transaction.user.updateMany({
      where: { id: { in: userIds }, role: "ATTENDEE", isEmailVerified: false },
      data: {
        passwordHash,
        isEmailVerified: true,
        mustChangePassword: true,
      },
    });
    await transaction.passwordResetToken.deleteMany({
      where: { userId: { in: userIds }, purpose: "ACCOUNT_SETUP" },
    });
    await transaction.session.deleteMany({ where: { userId: { in: userIds } } });
  });

  console.log(`Reset ${userIds.length} pending attendee account(s). Admins can share the account username and starter password; users must change it before portal access.`);
}

main()
  .catch((error) => {
    console.error("Could not reset pending attendee accounts.", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await db.$disconnect();
  });
