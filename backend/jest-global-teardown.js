/**
 * Jest globalTeardown: remove the run-scoped temp root created by
 * jest-global-setup.js. Only directories named `citadel-jest-*` are removed.
 */
const fs = require("fs");
const path = require("path");

module.exports = async function globalTeardown() {
  const root = process.env.CITADEL_JEST_TMP_ROOT;
  if (!root || !path.basename(root).startsWith("citadel-jest-")) return;
  fs.rmSync(root, { recursive: true, force: true });
  delete process.env.CITADEL_JEST_TMP_ROOT;
};
