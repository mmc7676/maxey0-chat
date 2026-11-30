// What test/worker.test.mjs needs: the Worker itself (built with the OAuth library stubbed) and the sign-in fingerprint.
export { default as worker } from "../src/worker";
export { keyFingerprint } from "../src/auth";
