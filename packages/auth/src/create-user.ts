import { z } from "zod";
import type { AuthInstance, CreateUserInput, User } from "./types";

/**
 * Creates a user with an email and password from trusted server code. It works
 * when `disableSignUp` is on, which is what it is for: it goes around the
 * public sign-up endpoint, so never call it with input from an
 * unauthenticated request.
 *
 * Applies the instance's password length rules and its password hashing, and
 * throws if the email is invalid or already in use. It does not sign the user in.
 */
export async function createUser(
  auth: AuthInstance,
  input: CreateUserInput
): Promise<User> {
  const email = input.email.trim().toLowerCase();
  // The same check as Better Auth's sign-in. A looser one would create users who cannot sign in.
  if (!z.email().safeParse(email).success) {
    throw new Error(`"${input.email}" is not a valid email address.`);
  }

  const { internalAdapter, password } = await auth.$context;
  const { minPasswordLength, maxPasswordLength } = password.config;
  if (input.password.length < minPasswordLength) {
    throw new Error(`The password must be at least ${minPasswordLength} characters.`);
  }
  if (input.password.length > maxPasswordLength) {
    throw new Error(`The password must be at most ${maxPasswordLength} characters.`);
  }

  if (await internalAdapter.findUserByEmail(email)) {
    throw new Error(`A user with the email ${email} already exists.`);
  }

  const hash = await password.hash(input.password);
  const user = await internalAdapter.createUser(
    { email, name: input.name?.trim() || email, emailVerified: false },
    { method: "email-password" }
  );
  try {
    await internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: hash,
    });
  } catch (error) {
    // Without its credential account the user could never sign in, and the email
    // would be taken for the next attempt.
    try {
      await internalAdapter.deleteUser(user.id);
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        `Could not store the password for ${email}, and could not remove the user again. Delete the user with id ${user.id} before retrying. Cause: ${error instanceof Error ? error.message : String(error)}`
      );
    }
    throw error;
  }
  return user;
}
