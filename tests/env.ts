/** What a program is run with in the tests: nothing of the settings of whoever runs them has a say. Git before 2.32 does not know the last of the variables that say so. */
export const NO_SETTINGS: Record<string, string | undefined> = {
  ...process.env,
  HOME: "/dev/null",
  XDG_CONFIG_HOME: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

/**
 * The same for the git that a test itself runs: of a server, and of a person.
 * It does not tidy a repository up by itself. That goes on in the background
 * after git has ended, once for each repository and with hundreds of
 * megabytes each, and enough of them bring a computer to a halt. (A
 * repository that is sent something has to be told by its own settings.)
 *
 * The git that the plugin runs is not given this: it is to say so itself.
 */
export const QUIET_GIT: Record<string, string | undefined> = {
  ...NO_SETTINGS,
  // Known to every version of git, and handed on to what git starts, as `git -c` is
  GIT_CONFIG_PARAMETERS: "'gc.auto=0' 'maintenance.auto=false'",
};
