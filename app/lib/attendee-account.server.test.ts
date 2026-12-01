import { beforeEach, describe, expect, it, vi } from "vitest";

const { userFindUniqueMock, userCreateMock, profileCreateMock, transactionMock, hashPasswordMock } = vi.hoisted(() => ({
  userFindUniqueMock: vi.fn(),
  userCreateMock: vi.fn(),
  profileCreateMock: vi.fn(),
  transactionMock: vi.fn(),
  hashPasswordMock: vi.fn(),
}));

vi.mock("~/lib/db.server", () => ({
  db: {
    user: { findUnique: userFindUniqueMock },
    attendeeProfile: { create: profileCreateMock },
    $transaction: transactionMock,
  },
}));
vi.mock("~/lib/password-hash.server", () => ({ hashPassword: hashPasswordMock }));

describe("createAttendeeProfile", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    userFindUniqueMock.mockResolvedValue(null);
    userCreateMock.mockResolvedValue({
      id: "user_1",
      username: "jdoe",
      attendeeProfile: {
        id: "attendee_1",
        firstName: "Jane",
        lastName: "Doe",
        category: "ADULT",
        cellGroupId: null,
        guardianProfileId: null,
      },
    });
    profileCreateMock.mockResolvedValue({ id: "attendee_2", category: "KIDS" });
    transactionMock.mockImplementation((callback: (transaction: unknown) => Promise<unknown>) => callback({ user: { create: userCreateMock } }));
    hashPasswordMock.mockResolvedValue("starter-hash");
  });

  it("creates an adult login with the starter password when email is blank", async () => {
    const { createAttendeeProfile, ATTENDEE_STARTER_PASSWORD } = await import("~/lib/attendee-account.server");

    const result = await createAttendeeProfile({
      firstName: "Jane",
      lastName: "Doe",
      category: "ADULT",
      cellGroupId: null,
      guardianProfileId: null,
      email: null,
    });

    expect(result).toMatchObject({ username: "jdoe", starterPassword: ATTENDEE_STARTER_PASSWORD });
    expect(userCreateMock).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({
        email: null,
        username: "jdoe",
        passwordHash: "starter-hash",
        mustChangePassword: true,
      }),
    }));
    expect(hashPasswordMock).toHaveBeenCalledWith("JesusChrist");
  });

  it("keeps Kids roster-only without creating a portal user", async () => {
    const { createAttendeeProfile } = await import("~/lib/attendee-account.server");

    const result = await createAttendeeProfile({
      firstName: "Sam",
      lastName: "Doe",
      category: "KIDS",
      cellGroupId: null,
      guardianProfileId: null,
      email: null,
    });

    expect(result).toMatchObject({ username: null, starterPassword: null });
    expect(profileCreateMock).toHaveBeenCalled();
    expect(transactionMock).not.toHaveBeenCalled();
    expect(userCreateMock).not.toHaveBeenCalled();
  });
});
