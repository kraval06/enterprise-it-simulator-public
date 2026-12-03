/** Wording of the account policies, shown wherever they apply (registration, sign-in, account settings, guest demo). */

export const INACTIVITY_DAYS = 7;

export const RETENTION_NOTICE =
  "Your account and all saved training data will be permanently deleted after 7 consecutive days of inactivity. Log in at least once every 7 days to keep your progress.";

export const GUEST_NOTICE = "Guest environments are temporary and are automatically deleted after 24 hours.";

/** What counts as activity, in plain words (the server's rule: AccountActivityService). */
export const ACTIVITY_EXPLAINED =
  "Activity means signing in with your password, or doing something in the simulator or on this page (saving, changing, starting or resolving something). Leaving a tab open, automatic refreshes and background simulation don't count.";
