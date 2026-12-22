// The names of the test databases, shared by globalSetup.ts (which makes the server's template once and drops
// every database of the run after it) and fileDatabase.setup.ts (each file clones the template).

/** The variable the run's tag travels in, from globalSetup.ts to the test workers. */
export const runVariable = "CAUSALOG_PG_TEST_RUN"

/** The variable a worker keeps the server's own `GES_PG_URL` in, once it has pointed that at a file's database. */
export const baseUrlVariable = "CAUSALOG_PG_TEST_SERVER_URL"

/** The variable the run's template database travels in, from globalSetup.ts to the test workers. */
export const templateVariable = "CAUSALOG_PG_TEST_TEMPLATE"

/** The prefix of every database of the run tagged `run`. */
export const runDatabasePrefix = (run: string): string => `zz_file_${run}_`

/**
 * The server's template database: its own database's extensions (PostGIS) installed once, cloned by every test file
 * of every run. Named by the extensions and their versions, so an upgraded server gets a new one.
 */
export const serverTemplate = (digest: string): string => `zz_causalog_template_${digest}`
