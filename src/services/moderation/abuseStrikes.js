// Counts abusive messages so that only every third one becomes a warning.
import { getFromDb, setInDb } from '../../utils/database.js';
import { Mutex } from '../../utils/mutex.js';

export const STRIKES_PER_WARNING = 3;

// Returns true when this abusive message should be warned.
export async function addAbuseStrike(guildId, userId) {
  const key = `guild:${guildId}:abuse_strikes:${userId}`;
  // Several messages can arrive at once; count them one at a time.
  return Mutex.runExclusive(key, async () => {
    const strikes = (Number(await getFromDb(key, 0)) || 0) + 1;
    const warn = strikes >= STRIKES_PER_WARNING;
    await setInDb(key, warn ? 0 : strikes);
    return warn;
  });
}
