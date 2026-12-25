// Stands in for lib/supabase/server.ts (cookies + Supabase Auth) so route tests can act as a chosen signed-in user.
export const USER_A = "aaaaaaaa-0000-4000-8000-000000000001";
export const USER_B = "bbbbbbbb-0000-4000-8000-000000000002";

let user = { id: USER_A };
/** null = signed out. more: other user fields, e.g. email. */
export const signInAs = (id, more = {}) => void (user = id ? { id, ...more } : null);
export const currentUser = async () => user;
export const supabaseServer = async () => ({ 
  auth: { getUser: async () => ({ data: { user } }) },
  from: () => ({ select: () => ({ eq: (_, id) => ({ maybeSingle: async () => ({ data: { user_id: id }, error: null }) }) }) }),
});
