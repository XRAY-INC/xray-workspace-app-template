// A bundle that names the database's server side key. It bypasses row level security.
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
export default serviceKey;
