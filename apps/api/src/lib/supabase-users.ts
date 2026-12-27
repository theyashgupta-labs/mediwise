import { supabase } from "./supabase.js";
import { withUserLookupTimeout } from "./user-lookup.js";

const usersPerPage = 1000;

export async function findUserIdByEmail(email: string) {
  const wanted = email.trim().toLowerCase();
  for (let page = 1; ; page++) {
    const { data, error } = await withUserLookupTimeout(() =>
      supabase.auth.admin.listUsers({ page, perPage: usersPerPage }),
    );
    if (error) throw error;
    const user = data.users.find((candidate) => candidate.email?.toLowerCase() === wanted);
    if (user) return user.id;
    if (data.users.length < usersPerPage) throw new Error(`No account has the email ${email}`);
  }
}

export async function findSignInEmail(userId: string) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), 6000);
    });
    const lookup = withUserLookupTimeout(() => supabase.auth.admin.getUserById(userId));
    const result = await Promise.race([lookup, timeout]);
    if (!result || result.error) return;
    return result.data.user?.email;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}
