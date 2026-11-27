/**
 * The connection string for test scripts that DELETE data (dropDatabase on a "*_test" database).
 *
 * Tests never use the app's MONGODB_URI for that: the app's database user should have only `readWrite` on the
 * app database (least privilege), which cannot touch `taletalk_test` and cannot drop databases.
 * Make a SEPARATE Atlas user for tests, e.g. `taletalk-test` with `readWrite` + `dbAdmin` on `taletalk_test` only,
 * and put its connection string in MONGODB_TEST_URI (in .env.local or the shell — never on Vercel).
 *
 * The app server under test must use the same test user:
 *   MONGODB_URI="$MONGODB_TEST_URI" MONGODB_DB_NAME=taletalk_test npx next start -p 3002
 */
export function testDbUri(env) {
  if (env.VERCEL === "1") {
    console.error("Refusing to run: test scripts never run on Vercel.");
    process.exit(1);
  }
  const uri = (env.MONGODB_TEST_URI ?? "").trim();
  if (!uri) {
    console.error(
      "Refusing to run: set MONGODB_TEST_URI (a TEST-ONLY database user with readWrite + dbAdmin on the *_test database).\n" +
        "The app's MONGODB_URI is never used to delete test data. See scripts/test-db-uri.mjs.",
    );
    process.exit(1);
  }
  if (uri === (env.MONGODB_URI ?? "").trim()) {
    console.warn("WARNING: MONGODB_TEST_URI is the same as MONGODB_URI. Use a separate test-only database user (least privilege).");
  }
  return uri;
}
