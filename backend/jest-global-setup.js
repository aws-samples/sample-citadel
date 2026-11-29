/**
 * Jest globalSetup: give each run its own temp root.
 *
 * aws-cdk-lib creates `$TMPDIR/cdk.out<random>` (with copied assets, tens of
 * MB each) for every `new App()` without an explicit `outdir`, and nothing
 * removes them. Pointing TMPDIR at a per-run directory lets
 * jest-global-teardown.js delete everything the run created.
 *
 * Set CITADEL_KEEP_TEST_TMP=1 to keep the outputs for debugging.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");

module.exports = async function globalSetup() {
  if (process.env.CITADEL_KEEP_TEST_TMP) return;
  const root = fs.mkdtempSync(
    path.join(process.env.TMPDIR || os.tmpdir(), "citadel-jest-"),
  );
  process.env.CITADEL_JEST_TMP_ROOT = root;
  process.env.TMPDIR = root;
};
