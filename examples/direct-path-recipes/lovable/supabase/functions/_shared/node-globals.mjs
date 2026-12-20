/**
 * The kit's verifier and callback use Node's `Buffer` as a global, the way
 * Node and the Deno CLI provide it. An edge runtime that does not provide it
 * gets it here, from `node:buffer`, so the kit files stay byte for byte the
 * reference's. Import this module FIRST, before anything from `workspace-kit/`.
 */
import { Buffer } from "node:buffer";

if (typeof globalThis.Buffer === "undefined") {
  globalThis.Buffer = Buffer;
}
