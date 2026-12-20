// A built client bundle that is safe to ship: the Workspace origin is public,
// and the page reads data only through its own server.
const WORKSPACE_ORIGIN = "https://workspace.xray.tech";
const SUPABASE_URL = "https://YOUR-PROJECT-REF.supabase.co";
export function listOrders(session) {
  return session.api("/api/app/orders");
}
console.log(WORKSPACE_ORIGIN, SUPABASE_URL);
