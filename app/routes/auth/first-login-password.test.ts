import { beforeEach, describe, expect, it, vi } from "vitest";

const { getSessionMock, updateManyMock, hashPasswordMock } = vi.hoisted(() => ({
  getSessionMock: vi.fn(),
  updateManyMock: vi.fn(),
  hashPasswordMock: vi.fn(),
}));

vi.mock("~/lib/auth.server", () => ({ getSession: getSessionMock }));
vi.mock("~/lib/db.server", () => ({ db: { user: { updateMany: updateManyMock } } }));
vi.mock("~/lib/password-hash.server", () => ({ hashPassword: hashPasswordMock }));

describe("first login password action", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getSessionMock.mockResolvedValue({
      user: { id: "attendee_1", firstName: "Jane", mustChangePassword: true },
      session: { id: "session_1" },
    });
    updateManyMock.mockResolvedValue({ count: 1 });
    hashPasswordMock.mockResolvedValue("new-hash");
  });

  it("stores a compliant personal password and clears the forced-change flag", async () => {
    const { action } = await import("~/routes/auth/first-login-password");
    const form = new FormData();
    form.set("password", "Personal123");
    form.set("confirmPassword", "Personal123");

    const request = new Request("https://church.test/auth/first-login-password", { method: "POST", body: form });
    const result = await action({ request, params: {}, context: {}, unstable_url: new URL(request.url), unstable_pattern: "/auth/first-login-password" });

    expect(result).toBeInstanceOf(Response);
    if (!(result instanceof Response)) throw new Error("Expected redirect response");
    expect(result.headers.get("Location")).toBe("/portal/dashboard");
    expect(hashPasswordMock).toHaveBeenCalledWith("Personal123");
    expect(updateManyMock).toHaveBeenCalledWith({
      where: { id: "attendee_1", mustChangePassword: true },
      data: { passwordHash: "new-hash", mustChangePassword: false },
    });
  });

  it("rejects the shared starter password", async () => {
    const { action } = await import("~/routes/auth/first-login-password");
    const form = new FormData();
    form.set("password", "JesusChrist");
    form.set("confirmPassword", "JesusChrist");

    const request = new Request("https://church.test/auth/first-login-password", { method: "POST", body: form });
    const result = await action({ request, params: {}, context: {}, unstable_url: new URL(request.url), unstable_pattern: "/auth/first-login-password" });

    expect(result).toMatchObject({ success: false });
    expect(updateManyMock).not.toHaveBeenCalled();
  });
});
