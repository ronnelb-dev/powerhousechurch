import { db } from "~/lib/db.server";
import { hashPassword } from "~/lib/password-hash.server";
import { attendeeUsernameBase } from "~/lib/attendee-username";

export const ATTENDEE_STARTER_PASSWORD = "JesusChrist";
const USERNAME_MAX_LENGTH = 40;

export async function createAttendeeProfile({
  firstName,
  lastName,
  category,
  cellGroupId,
  guardianProfileId,
  email,
}: {
  firstName: string;
  lastName: string;
  category: "ADULT" | "YOUNG_PROFESSIONAL" | "KIDS";
  cellGroupId: string | null;
  guardianProfileId: string | null;
  email: string | null;
}) {
  const normalizedEmail = email?.trim().toLowerCase() || null;
  if (normalizedEmail) {
    const existingUser = await db.user.findUnique({
      where: { email: normalizedEmail },
      select: { id: true },
    });
    if (existingUser) {
      throw new Error("That email already belongs to a portal account. Search the roster or ask an admin to link the existing account.");
    }
  }

  if (category === "KIDS") {
    const attendee = await db.attendeeProfile.create({
      data: { firstName, lastName, category, cellGroupId, guardianProfileId },
      select: {
        id: true,
        firstName: true,
        lastName: true,
        category: true,
        cellGroupId: true,
        guardianProfileId: true,
      },
    });
    return { attendee, username: null, starterPassword: null };
  }

  const baseUsername = attendeeUsernameBase(firstName, lastName);
  const passwordHash = await hashPassword(ATTENDEE_STARTER_PASSWORD);
  let created: Awaited<ReturnType<typeof db.$transaction>> | null = null;
  let username = baseUsername;

  for (let suffix = 1; suffix <= 1000; suffix += 1) {
    username = suffix === 1
      ? baseUsername
      : `${baseUsername.slice(0, USERNAME_MAX_LENGTH - String(suffix).length)}${suffix}`;
    if (await db.user.findUnique({ where: { username }, select: { id: true } })) continue;

    try {
      created = await db.$transaction(async (transaction) => transaction.user.create({
        data: {
          firstName,
          lastName,
          email: normalizedEmail,
          username,
          passwordHash,
          age: null,
          gender: null,
          birthday: null,
          role: "ATTENDEE",
          isEmailVerified: true,
          mustChangePassword: true,
          cellGroupId,
          attendeeProfile: {
            create: { firstName, lastName, category, cellGroupId, guardianProfileId },
          },
        },
        select: {
          id: true,
          username: true,
          attendeeProfile: {
            select: {
              id: true,
              firstName: true,
              lastName: true,
              category: true,
              cellGroupId: true,
              guardianProfileId: true,
            },
          },
        },
      }));
      break;
    } catch (error) {
      if (isUniqueConstraintError(error, "username")) continue;
      throw error;
    }
  }

  if (!created || typeof created !== "object" || !("attendeeProfile" in created) || !created.attendeeProfile) {
    throw new Error("Could not generate an available username. Please try again.");
  }

  const user = created as {
    username: string;
    attendeeProfile: {
      id: string;
      firstName: string;
      lastName: string;
      category: string | null;
      cellGroupId: string | null;
      guardianProfileId: string | null;
    };
  };
  return {
    attendee: user.attendeeProfile,
    username: user.username,
    starterPassword: ATTENDEE_STARTER_PASSWORD,
  };
}

export async function resetAttendeeStarterPassword(attendeeProfileId: string) {
  const attendee = await db.attendeeProfile.findUnique({
    where: { id: attendeeProfileId },
    select: {
      id: true,
      firstName: true,
      lastName: true,
      isActive: true,
      linkedUser: { select: { id: true, role: true, username: true, isActive: true } },
    },
  });
  if (!attendee?.isActive || !attendee.linkedUser || !attendee.linkedUser.isActive || attendee.linkedUser.role !== "ATTENDEE" || !attendee.linkedUser.username) {
    throw new Error("This attendee has no eligible portal login.");
  }

  const passwordHash = await hashPassword(ATTENDEE_STARTER_PASSWORD);
  await db.$transaction(async (transaction) => {
    await transaction.user.update({
      where: { id: attendee.linkedUser!.id },
      data: {
        passwordHash,
        mustChangePassword: true,
        isEmailVerified: true,
      },
    });
    await transaction.session.deleteMany({ where: { userId: attendee.linkedUser!.id } });
    await transaction.passwordResetToken.deleteMany({ where: { userId: attendee.linkedUser!.id } });
  });

  return {
    attendeeId: attendee.id,
    firstName: attendee.firstName,
    lastName: attendee.lastName,
    username: attendee.linkedUser.username,
    starterPassword: ATTENDEE_STARTER_PASSWORD,
  };
}

function isUniqueConstraintError(error: unknown, field: string) {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "P2002" &&
      "meta" in error &&
      JSON.stringify(error.meta).includes(field),
  );
}
