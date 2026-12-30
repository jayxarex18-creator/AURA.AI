// Times a member out each time their active warnings reach another multiple of 20.
import { ModerationService } from './moderationService.js';
import { WarningService } from './warningService.js';
import { logger } from '../../utils/logger.js';

export const WARNINGS_PER_TIMEOUT = 20;
export const WARNING_TIMEOUT_MS = 60 * 60 * 1000;

// Call right after adding a warning. Returns a line to show in chat, or null.
export async function applyWarningTimeout(guild, member) {
  try {
    if (!member) return null;
    // Removed and cleared warnings don't count.
    const count = await WarningService.getWarningCount(guild.id, member.id);
    if (count === 0 || count % WARNINGS_PER_TIMEOUT !== 0) return null;

    if (!member.moderatable) {
      return `<@${member.id}> reached ${count} warnings, but I can't time them out. `
        + 'Administrators and the owner can\'t be timed out; for others, give me **Moderate Members** and a role above theirs.';
    }

    await ModerationService.timeoutUser({
      guild,
      member,
      moderator: guild.members.me,
      durationMs: WARNING_TIMEOUT_MS,
      reason: `Reached ${count} warnings`,
    });
    return `<@${member.id}> has been timed out for 1 hour after reaching ${count} warnings.`;
  } catch (error) {
    logger.error('Error timing out member for warnings:', error);
    return null;
  }
}
