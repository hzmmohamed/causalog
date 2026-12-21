// The names of one test run's databases, shared by fileDatabase.setup.ts (each
// file creates one) and globalSetup.ts (which drops them after the run).

/** The variable the run's tag travels in, from globalSetup.ts to the test workers. */
export const runVariable = "CAUSALOG_PG_TEST_RUN"

/** The variable a worker keeps the server's own `GES_PG_URL` in, once it has pointed that at a file's database. */
export const baseUrlVariable = "CAUSALOG_PG_TEST_SERVER_URL"

/** The prefix of every database of the run tagged `run`. */
export const runDatabasePrefix = (run: string): string => `zz_file_${run}_`
