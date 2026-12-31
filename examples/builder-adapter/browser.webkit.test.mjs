/**
 * browser.test.mjs in Playwright WebKit (NOT Safari; see README.md).
 *
 *   npm run test:adapter:browser:webkit     # needs `npx playwright install webkit`
 *
 * A file of its own, rather than an environment variable on the command line,
 * so the script is the same on every operating system.
 */
process.env.ADAPTER_BROWSER = "webkit";
await import("./browser.test.mjs");
