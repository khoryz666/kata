// The Studio needs a signed-in user on the access list. Imported first by main.ts:
// its top-level await holds the Studio back until access is confirmed, and anyone
// else goes to the sign-in page, which brings them back here afterwards.

import { hasAccess, rememberNext } from "../app/access.ts";
import { db } from "../app/supabase.ts";

const { data } = await db.auth.getSession();
if (!data.session || !(await hasAccess())) {
  rememberNext(location.pathname + location.search + location.hash);
  location.replace("/app");
  // Stop the Studio from starting while the browser leaves.
  await new Promise(() => {});
}
