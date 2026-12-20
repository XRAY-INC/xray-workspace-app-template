// A bundle that reaches for a server secret from the browser. Vite inlines
// import.meta.env values at build time, so this would ship the key itself.
const key = import.meta.env.VITE_WORKSPACE_API_KEY;
export const call = () => fetch("/api/app/orders", { headers: { "x-key": key } });
