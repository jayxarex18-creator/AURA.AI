import { Events } from 'discord.js';
import { logger } from '../utils/logger.js';
import { getLevelingConfig, getUserLevelData } from '../services/leveling/leveling.js';
import { addXp } from '../services/leveling/xpSystem.js';
import { checkRateLimit } from '../utils/rateLimiter.js';
import { parsePrefixCommand } from '../utils/prefixParser.js';
import { executePrefixCommand, resolvePrefixAccessKey } from '../utils/messageAdapter.js';
import { resolveCommandAlias } from '../config/commands/commandAliases.js';
import { getGuildConfig } from '../services/config/guildConfig.js';
import { getCommandPrefix, getBotMessage, isBotOwner, isCommandCategoryEnabled, isMaintenanceMode } from '../config/bot.js';
import { enforceAbuseProtection, formatCooldownDuration } from '../utils/abuseProtection.js';
import { createEmbed } from '../utils/embeds.js';
import { isCommandEnabled } from '../services/commandAccessService.js';
import {
  getCountingGameConfig,
  saveCountingGameConfig,
  isValidCountingMessage,
  recordCorrectCount,
} from '../services/countingGameService.js';
import { askAura } from '../services/aiChatService.js';
import { containsAbuse } from '../services/moderation/abuseFilter.js';
import { WarningService, isWarningExempt } from '../services/moderation/warningService.js';
import { addAbuseStrike } from '../services/moderation/abuseStrikes.js';
import { applyWarningTimeout } from '../services/moderation/warningTimeout.js';
import { logModerationAction } from '../utils/moderation.js';

const MESSAGE_XP_RATE_LIMIT_ATTEMPTS = 12;
const MESSAGE_XP_RATE_LIMIT_WINDOW_MS = 10000;
const MAX_TRACKED_AI_REPLIES = 1000;

// Replying to one of these continues the chat without another mention.
const aiReplyIds = new Set();

// In this channel every message is a question, no mention needed.
// Channel names are often styled with small capitals, so map those back first.
const AI_CHANNEL_NAME = 'chat-with-aura';
const SMALL_CAPS = 'ᴀʙᴄᴅᴇꜰɢʜɪᴊᴋʟᴍɴᴏᴘʀꜱᴛᴜᴠᴡʏᴢ';
const PLAIN_LETTERS = 'abcdefghijklmnoprstuvwyz';

function isAiChannel(channel) {
  const name = [...String(channel.name || '').normalize('NFKC').toLowerCase()]
    .map((char) => PLAIN_LETTERS[SMALL_CAPS.indexOf(char)] ?? char)
    .join('');
  return name.includes(AI_CHANNEL_NAME);
}

export default {
  name: Events.MessageCreate,
  async execute(message, client) {
    try {
      if (message.author.bot || !message.guild) return;

      logger.debug(`Message received from ${message.author.tag}: ${message.content}`);

      await handleAbuse(message, client);

      const countingProcessed = await handleCountingGame(message, client);
      if (countingProcessed) {
        return;
      }

      await handlePrefixCommand(message, client);

      await handleLeveling(message, client);

      await handleAiChat(message, client);
    } catch (error) {
      logger.error('Error in messageCreate event:', error);
    }
  }
};

async function handleAbuse(message, client) {
  try {
    if (isWarningExempt(message.author.id, message.guild)) return;
    let text = message.content;
    const guildConfig = await getGuildConfig(client, message.guild.id);
    const parsed = parsePrefixCommand(text, guildConfig?.prefix || getCommandPrefix());
    // A command name is not abuse (there is an economy command called "slut").
    if (parsed && client.commands.has(resolveCommandAlias(parsed.commandName))) {
      text = parsed.args.join(' ');
    }
    if (!containsAbuse(text)) return;
    if (!(await addAbuseStrike(message.guild.id, message.author.id))) return;

    const reason = 'Abusive language';
    const { id, totalCount } = await WarningService.addWarning({
      guildId: message.guild.id,
      userId: message.author.id,
      moderatorId: client.user.id,
      reason,
    });

    await message.channel.send({
      content: `<@${message.author.id}>`,
      embeds: [createEmbed({
        title: '⚠️ Warning',
        description: `Please don't use abusive language here.\n**Total warnings:** ${totalCount}`,
        color: 'warning',
      })],
      allowedMentions: { users: [message.author.id] },
    }).catch((error) => logger.warn('Could not send abuse warning:', error));

    await logModerationAction({
      client,
      guild: message.guild,
      event: {
        action: 'User Warned',
        target: `${message.author.tag} (${message.author.id})`,
        executor: `${client.user.tag} (${client.user.id})`,
        reason,
        metadata: {
          userId: message.author.id,
          moderatorId: client.user.id,
          totalWarns: totalCount,
          warningNumber: totalCount,
          warningId: id,
        },
      },
    });

    const notice = await applyWarningTimeout(message.guild, message.member);
    if (notice) {
      await message.channel.send({ content: notice, allowedMentions: { users: [message.author.id] } })
        .catch((error) => logger.warn('Could not send abuse warning:', error));
    }
  } catch (error) {
    logger.error('Error handling abusive message:', error);
  }
}

async function handlePrefixCommand(message, client) {
  try {
    const guildConfig = await getGuildConfig(client, message.guild.id);
    const prefix = guildConfig?.prefix || getCommandPrefix();
    const parsed = parsePrefixCommand(message.content, prefix);
    
    if (!parsed) {
      return; 
    }

    let { commandName, args } = parsed;
    const musicPrefixShortcut = commandName.toLowerCase();
    const MUSIC_PREFIX_SHORTCUTS = new Set(['leave', 'pause', 'resume', 'skip', 'stop', 'volume']);
    if (MUSIC_PREFIX_SHORTCUTS.has(musicPrefixShortcut)) {
      commandName = 'music';
      args = [musicPrefixShortcut, ...args];
    }

    logger.info(`Prefix command detected: ${commandName}, args: ${args.join(', ')}`);

    const resolvedCommandName = resolveCommandAlias(commandName);
    logger.info(`Resolved command name: ${resolvedCommandName}`);
    const command = client.commands.get(resolvedCommandName);

    if (!command) {
      logger.warn(`Command not found: ${resolvedCommandName}`);
      return; 
    }

    if (isMaintenanceMode() && !isBotOwner(message.author.id)) {
      await message.channel.send({
        embeds: [createEmbed({
          title: 'Maintenance Mode',
          description: getBotMessage('maintenanceMode'),
          color: 'warning',
        })],
      }).catch(() => {});
      return;
    }

    if (!isCommandCategoryEnabled(command.category)) {
      await message.channel.send({
        embeds: [createEmbed({
          title: 'Feature Disabled',
          description: getBotMessage('commandDisabled'),
          color: 'error',
        })],
      }).catch(() => {});
      return;
    }

    if (!(await isCommandEnabled(client, message.guild.id, resolvePrefixAccessKey(command.data, args), command.category))) {
      const embed = createEmbed({
        title: 'Command Disabled',
        description: 'This command has been disabled for this server.',
        color: 'error',
      });
      await message.channel.send({ embeds: [embed] }).catch(() => {});
      return;
    }

    const mockInteractionForProtection = {
      guildId: message.guild.id,
      user: message.author,
    };
    const abuseProtection = await enforceAbuseProtection(
      mockInteractionForProtection,
      command,
      resolvedCommandName,
    );
    if (!abuseProtection.allowed) {
      const formattedCooldown = formatCooldownDuration(abuseProtection.remainingMs);
      const embed = createEmbed({
        title: 'Command Cooldown',
        description: `This command is on cooldown. Please wait ${formattedCooldown} before trying again.`,
        color: 'error',
      });
      await message.channel.send({ embeds: [embed] }).catch(() => {});
      return;
    }

    logger.info(`Executing prefix command: ${prefix}${commandName} (resolved to ${resolvedCommandName}) by ${message.author.tag}`);
    
    await executePrefixCommand(command, message, args, client, prefix, guildConfig);
  } catch (error) {
    logger.error('Error handling prefix command:', error);
  }
}

async function handleAiChat(message, client) {
  try {
    const botId = client.user.id;
    const botRoleId = message.guild.members.me?.roles.botRole?.id;
    // Discord's autocomplete can insert the bot's role instead of the bot user.
    const mentions = [`<@${botId}>`, `<@!${botId}>`, ...(botRoleId ? [`<@&${botRoleId}>`] : [])];
    const mentioned = mentions.some((mention) => message.content.includes(mention));
    if (!mentioned && !aiReplyIds.has(message.reference?.messageId)) {
      // Leave replies and messages addressed to a member alone, and skip image-only posts.
      if (!isAiChannel(message.channel) || !message.content.trim()) return;
      if (message.reference || /^\s*<@!?\d+>/.test(message.content)) return;
    }

    const guildConfig = await getGuildConfig(client, message.guild.id);
    if (parsePrefixCommand(message.content, guildConfig?.prefix || getCommandPrefix())) return;
    if (isMaintenanceMode() && !isBotOwner(message.author.id)) return;
    if (!isCommandCategoryEnabled('Search')) return;
    if (!(await isCommandEnabled(client, message.guild.id, 'ask', 'Search'))) return;

    const question = mentions.reduce((text, mention) => text.replaceAll(mention, ''), message.content).trim();
    await message.channel.sendTyping().catch(() => {});
    const content = await askAura({ question, userId: message.author.id, channelId: message.channel.id, guild: message.guild });
    const reply = await message.reply({ content, allowedMentions: { parse: [], repliedUser: true } });

    aiReplyIds.add(reply.id);
    if (aiReplyIds.size > MAX_TRACKED_AI_REPLIES) aiReplyIds.delete(aiReplyIds.values().next().value);
  } catch (error) {
    logger.error('Error handling AI chat message:', error);
  }
}

async function handleCountingGame(message, client) {
  try {
    const config = await getCountingGameConfig(client, message.guild.id);
    if (!config.enabled || !config.channelId || message.channel.id !== config.channelId) {
      return false;
    }

    const content = message.content.trim();
    const validCount = isValidCountingMessage(content, config);
    const invalidAttempt = !validCount || message.author.id === config.lastUserId;

    if (invalidAttempt) {
      await message.delete().catch(() => {});
      await saveCountingGameConfig(client, message.guild.id, {
        ...config,
        nextNumber: 1,
        lastUserId: null,
        currentStreak: 0,
      });

      const failureMessage = await message.channel.send(`❌ Count broken by <@${message.author.id}>. The sequence has been reset to **1**.`);
      setTimeout(() => {
        failureMessage.delete().catch(() => {});
      }, 10000);

      return true;
    }

    await recordCorrectCount(client, message.guild.id, message.author.id);
    return true;
  } catch (error) {
    logger.error('Error handling counting game:', error);
    return false;
  }
}

async function handleLeveling(message, client) {
  try {
    const rateLimitKey = `xp-event:${message.guild.id}:${message.author.id}`;
    const canProcess = await checkRateLimit(rateLimitKey, MESSAGE_XP_RATE_LIMIT_ATTEMPTS, MESSAGE_XP_RATE_LIMIT_WINDOW_MS);
    if (!canProcess) {
      return;
    }

    const levelingConfig = await getLevelingConfig(client, message.guild.id);
    
    if (!levelingConfig?.enabled) {
      return;
    }

    if (levelingConfig.ignoredChannels?.includes(message.channel.id)) {
      return;
    }

    if (levelingConfig.ignoredRoles?.length > 0) {
      const member = await message.guild.members.fetch(message.author.id).catch(() => {
        return null;
      });
      if (member && member.roles.cache.some(role => levelingConfig.ignoredRoles.includes(role.id))) {
        return;
      }
    }

    if (levelingConfig.blacklistedUsers?.includes(message.author.id)) {
      return;
    }

    if (!message.content || message.content.trim().length === 0) {
      return;
    }

    const userData = await getUserLevelData(client, message.guild.id, message.author.id);

    const cooldownTime = levelingConfig.xpCooldown || 60;
    const now = Date.now();
    const timeSinceLastMessage = now - (userData.lastMessage || 0);

    if (timeSinceLastMessage < cooldownTime * 1000) {
      return;
    }

    const minXP = levelingConfig.xpRange?.min || levelingConfig.xpPerMessage?.min || 15;
    const maxXP = levelingConfig.xpRange?.max || levelingConfig.xpPerMessage?.max || 25;

    const safeMinXP = Math.max(1, minXP);
    const safeMaxXP = Math.max(safeMinXP, maxXP);

    const xpToGive = Math.floor(Math.random() * (safeMaxXP - safeMinXP + 1)) + safeMinXP;

    let finalXP = xpToGive;
    if (levelingConfig.xpMultiplier && levelingConfig.xpMultiplier > 1) {
      finalXP = Math.floor(finalXP * levelingConfig.xpMultiplier);
    }

    const result = await addXp(client, message.guild, message.member, finalXP);

    if (result?.leveledUp) {
      logger.info(
        `${message.author.tag} leveled up to level ${result.level} in ${message.guild.name}`
      );
    }
  } catch (error) {
    logger.error('Error handling leveling for message:', error);
  }
}