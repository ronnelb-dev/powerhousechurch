import { useRef } from "react";
import {
  Form,
  redirect,
  useActionData,
  useLoaderData,
  useNavigation,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import type { MetaFunction } from "react-router";
import { z } from "zod";
import { PendingButton } from "~/components/ui/PendingButton";
import { describedBy, useFocusFirstInvalidField, ValidationSummary } from "~/components/ui/FormAccessibility";
import { db } from "~/lib/db.server";
import { getSession } from "~/lib/auth.server";
import { hashPassword } from "~/lib/password-hash.server";
import { ATTENDEE_STARTER_PASSWORD } from "~/lib/attendee-account.server";

export const meta: MetaFunction = () => [
  { title: "Choose a Password — Powerhouse Church Portal" },
];

const FirstLoginPasswordSchema = z
  .object({
    password: z
      .string()
      .min(8, "Password must be at least 8 characters")
      .regex(/[A-Z]/, "Must contain an uppercase letter")
      .regex(/[0-9]/, "Must contain a number"),
    confirmPassword: z.string(),
  })
  .refine((data) => data.password === data.confirmPassword, {
    message: "Passwords do not match",
    path: ["confirmPassword"],
  })
  .refine((data) => data.password !== ATTENDEE_STARTER_PASSWORD, {
    message: "Choose a personal password instead of the shared starter password.",
    path: ["password"],
  });

export async function loader({ request }: LoaderFunctionArgs) {
  const { user } = await getSession(request);
  if (!user) throw redirect("/auth/login");
  if (!user.mustChangePassword) throw redirect("/portal/dashboard");
  return { firstName: user.firstName };
}

export async function action({ request }: ActionFunctionArgs) {
  const { user, session } = await getSession(request);
  if (!user || !session) throw redirect("/auth/login");
  if (!user.mustChangePassword) throw redirect("/portal/dashboard");

  const formData = await request.formData();
  const parsed = FirstLoginPasswordSchema.safeParse({
    password: String(formData.get("password") ?? ""),
    confirmPassword: String(formData.get("confirmPassword") ?? ""),
  });
  if (!parsed.success) {
    return {
      success: false as const,
      errors: parsed.error.flatten().fieldErrors,
    };
  }

  const passwordHash = await hashPassword(parsed.data.password);
  const updated = await db.user.updateMany({
    where: { id: user.id, mustChangePassword: true },
    data: { passwordHash, mustChangePassword: false },
  });
  if (!updated.count) throw redirect("/portal/dashboard");

  return redirect("/portal/dashboard");
}

const inputClass =
  "w-full rounded-lg border border-gray-200 bg-white px-4 py-3 text-sm text-gray-800 placeholder-gray-400 transition-all focus:border-transparent focus:outline-none focus:ring-2 focus:ring-red-300";

function FieldError({ errors, id }: { errors?: string[]; id: string }) {
  if (!errors?.length) return null;
  return <p id={id} role="alert" className="mt-1.5 text-xs text-red-600">{errors[0]}</p>;
}

export default function FirstLoginPasswordPage() {
  const formRef = useRef<HTMLFormElement>(null);
  const { firstName } = useLoaderData<typeof loader>();
  const actionData = useActionData<typeof action>();
  const navigation = useNavigation();
  const errors = actionData?.success === false ? actionData.errors : {};
  const isSubmitting = navigation.state === "submitting";

  useFocusFirstInvalidField({
    formRef,
    errors,
    fieldOrder: ["password", "confirmPassword"],
  });

  return (
    <div className="flex min-h-screen items-center justify-center bg-primary-50 px-4 py-10 sm:px-6">
      <div className="w-full max-w-md rounded-2xl border border-gray-100 bg-white p-6 shadow-sm sm:p-8">
        <h1 className="font-serif text-2xl font-bold text-gray-900">Choose your password</h1>
        <p className="mt-2 text-sm leading-6 text-gray-600">
          Welcome, {firstName}. Before you use the portal, replace the shared starter password with your own.
        </p>

        <Form ref={formRef} method="post" noValidate aria-label="Choose a personal password" className="mt-6 space-y-5">
          <ValidationSummary errors={errors} className="mb-5" />
          <div>
            <label htmlFor="password" className="mb-1.5 block text-sm font-bold text-gray-700">New password</label>
            <input
              id="password"
              name="password"
              type="password"
              autoComplete="new-password"
              required
              aria-required="true"
              aria-invalid={!!errors.password}
              aria-describedby={describedBy("password-hint", errors.password && "password-error")}
              className={`${inputClass} ${errors.password ? "border-red-300" : ""}`}
            />
            <p id="password-hint" className="mt-1.5 text-xs text-gray-500">Use at least 8 characters, including an uppercase letter and a number.</p>
            <FieldError id="password-error" errors={errors.password} />
          </div>
          <div>
            <label htmlFor="confirmPassword" className="mb-1.5 block text-sm font-bold text-gray-700">Confirm new password</label>
            <input
              id="confirmPassword"
              name="confirmPassword"
              type="password"
              autoComplete="new-password"
              required
              aria-required="true"
              aria-invalid={!!errors.confirmPassword}
              aria-describedby={describedBy(errors.confirmPassword && "confirm-password-error")}
              className={`${inputClass} ${errors.confirmPassword ? "border-red-300" : ""}`}
            />
            <FieldError id="confirm-password-error" errors={errors.confirmPassword} />
          </div>
          <PendingButton
            type="submit"
            isPending={isSubmitting}
            pendingText="Saving password…"
            className="w-full rounded-lg bg-red-700 py-3 text-sm font-bold text-white transition-colors hover:bg-red-800 disabled:opacity-60"
          >
            Save password and continue
          </PendingButton>
        </Form>
      </div>
    </div>
  );
}
