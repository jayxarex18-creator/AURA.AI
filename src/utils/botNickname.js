import { logger } from './logger.js';

export const BOT_NICKNAME = 'ᴀᴜʀᴀ.ᴀɪ';

// Keeps the bot's server nickname in the styled font. A server that denies
// "Change Nickname" is logged and skipped.
export async function applyBotNickname(guild) {
  try {
    const me = guild.members.me ?? await guild.members.fetchMe();
    if (me.nickname !== BOT_NICKNAME) {
      await me.setNickname(BOT_NICKNAME);
    }
  } catch (error) {
    logger.warn(`Could not set nickname in guild ${guild.id}: ${error.message}`);
  }
}
