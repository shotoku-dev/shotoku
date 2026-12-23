/**
 * Runs before every test file in every package (see each vitest.config.ts).
 *
 * SHOTOKU_LEDGER, SHOTOKU_HOME and the Telegram variables can be set globally on
 * a developer machine. A test that inherits them would read or write the real
 * ledger, or reach a real phone. Tests that need one of these variables set it
 * themselves, on a temporary directory.
 */
for (const name of Object.keys(process.env)) {
  if (name.startsWith("SHOTOKU_")) delete process.env[name];
}
