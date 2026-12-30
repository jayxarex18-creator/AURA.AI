// messageAdapter.js

import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  InteractionCollector,
  InteractionType,
  MessageFlags,
} from 'discord.js';
import { mapArgumentsToOptions } from './prefixParser.js';
import { createEmbed } from './embeds.js';
import { handleInteractionError } from './errorHandler.js';
import { logger } from './logger.js';
import { InteractionHelper } from './interactionHelper.js';
import { getCommandPrefix } from '../config/bot.js';
import { ResponseCoordinator, buildPrefixUsage } from './responseCoordinator.js';
import { enforceDefaultCommandPermissions } from './permissionGuard.js';

export { buildPrefixUsage };

function getCommandJson(commandData) {
  return commandData?.toJSON ? commandData.toJSON() : commandData;
}

export function resolveSlashAccessKey(interaction) {
  const subcommandGroup = interaction.options.getSubcommandGroup(false);
  const subcommand = interaction.options.getSubcommand(false);

  if (subcommandGroup && subcommand) {
    return `${interaction.commandName} ${subcommandGroup} ${subcommand}`;
  }

  if (subcommand) {
    return `${interaction.commandName} ${subcommand}`;
  }

  return interaction.commandName;
}

export function resolvePrefixAccessKey(commandData, args) {
  const options = mapArgumentsToOptions(args, commandData);
  const subcommand = options.getSubcommand();
  const subcommandGroup = options.getSubcommandGroup();
  const commandName = getCommandJson(commandData)?.name;

  if (!commandName) {
    return null;
  }

  if (subcommandGroup && subcommand) {
    return `${commandName} ${subcommandGroup} ${subcommand}`;
  }

  if (subcommand) {
    return `${commandName} ${subcommand}`;
  }

  return commandName;
}

// Turns typed mentions, IDs and names into the objects slash commands receive.
async function resolveEntities(message, options) {
  const users = {};
  const members = {};
  const entities = {};
  const unknown = [];
  const byIdOrName = (cache, word) => {
    const id = word.match(/\d{17,20}/)?.[0];
    const name = word.replace(/^[#@]/, '').toLowerCase();
    return (id && cache.get(id)) || cache.find((item) => item.name.toLowerCase() === name) || null;
  };

  for (const def of options.defs) {
    const word = options.values[def.name];
    if (word === undefined || ![6, 7, 8].includes(def.type)) continue;

    let found = null;
    if (def.type === 6) {
      const id = word.match(/\d{17,20}/)[0];
      members[def.name] = await message.guild.members.fetch(id).catch(() => null);
      found = members[def.name]?.user ?? await message.client.users.fetch(id).catch(() => null);
      users[def.name] = found;
    } else if (def.type === 7) {
      const channel = byIdOrName(message.guild.channels.cache, word);
      found = !def.channel_types || def.channel_types.includes(channel?.type) ? channel : null;
    } else {
      found = byIdOrName(message.guild.roles.cache, word);
    }
    if (found) entities[def.name] = found;
    else unknown.push({ name: def.name, description: def.description, type: def.type });
  }

  return { users, members, entities, unknown };
}

// A message cannot open a form, so offer a button that does.
async function showModalFromButton(message, modal) {
  const button = new ButtonBuilder().setCustomId(`prefix_form_${message.id}`).setLabel('Open form').setStyle(ButtonStyle.Primary);
  const prompt = await message.channel.send({
    content: `<@${message.author.id}> press the button to fill in the form.`,
    components: [new ActionRowBuilder().addComponents(button)],
    allowedMentions: { users: [message.author.id] },
  });
  const collector = prompt.createMessageComponentCollector({ time: 5 * 60 * 1000 });
  collector.on('collect', async (press) => {
    if (press.user.id !== message.author.id) {
      await press.reply({ content: 'This form is not for you.', flags: MessageFlags.Ephemeral }).catch(() => {});
      return;
    }
    await press.showModal(modal).catch((error) => logger.warn(`Could not open form: ${error.message}`));
  });
  collector.on('end', () => prompt.delete().catch(() => {}));
}

function awaitModalSubmit(client, options) {
  return new Promise((resolve, reject) => {
    const collector = new InteractionCollector(client, { ...options, interactionType: InteractionType.ModalSubmit, max: 1 });
    collector.once('end', (collected, reason) => {
      if (collected.size) resolve(collected.first());
      else reject(new Error(`Form closed without an answer: ${reason}`));
    });
  });
}

export function createMockInteraction(message, commandData, args, resolved = null) {
  const options = mapArgumentsToOptions(args, commandData, message.content);
  const { users = {}, members = {}, entities = {}, unknown = [] } = resolved ?? {};
  const commandStartTime = Date.now();

  const mockInteraction = {
    user: message.author,
    member: message.member,
    get memberPermissions() {
      return message.member?.permissions ?? null;
    },

    channel: message.channel,
    channelId: message.channel?.id,
    guild: message.guild,
    guildId: message.guild?.id,
    inGuild: () => Boolean(message.guild),

    commandName: commandData?.name || null,
    commandId: message.id,
    id: message.id,

    options: {
      get: (name) => (options.get(name) === null ? null : { name, value: options.get(name) }),
      getString: (name) => options.getString(name),
      getInteger: (name) => options.getInteger(name),
      getNumber: (name) => options.getNumber(name),
      getBoolean: (name) => options.getBoolean(name),
      getUser: (name) => users[name] ?? null,
      getMember: (name) => members[name] ?? null,
      getChannel: (name) => entities[name] ?? null,
      getRole: (name) => entities[name] ?? null,
      getSubcommand: () => options.getSubcommand(),
      getSubcommandGroup: () => options.getSubcommandGroup(),
      validateRequired: () => {
        const validation = options.validateRequired();
        const missing = [...validation.missing, ...unknown];
        return { ...validation, missing, valid: missing.length === 0 };
      },
    },

    showModal: (modal) => showModalFromButton(message, modal),
    awaitModalSubmit: (modalOptions) => awaitModalSubmit(message.client, modalOptions),

    createdTimestamp: message.createdTimestamp,
    createdAt: message.createdAt,
    _commandStartTime: commandStartTime,
    _isPrefixCommand: true,

    client: message.client,

    deferred: false,
    replied: false,
    _replyMessage: null,

    deleteReply: async () => {
      const replyMessage = coordinator.getReplyMessage();
      if (replyMessage?.deletable) {
        return replyMessage.delete();
      }
      if (message.deletable) {
        return message.delete();
      }
    },

    fetchReply: async () => coordinator.getReplyMessage() || message,

    ephemeral: false,
    webhook: null,
  };

  const coordinator = ResponseCoordinator.attach(mockInteraction, { message });

  mockInteraction.reply = (payload) => coordinator.respond(payload);
  mockInteraction.editReply = (payload) => coordinator.edit(payload);
  mockInteraction.followUp = (payload) => coordinator.followUp(payload);
  mockInteraction.deferReply = () => coordinator.deferLocal();

  InteractionHelper.patchInteractionResponses(mockInteraction);

  return mockInteraction;
}

export async function executePrefixCommand(command, message, args, client, prefixOverride = null, guildConfig = null) {
  const parsed = mapArgumentsToOptions(args, command.data, message.content);
  const resolved = await resolveEntities(message, parsed);
  const mockInteraction = createMockInteraction(message, command.data, args, resolved);
  const coordinator = mockInteraction._responseCoordinator;
  const prefix = prefixOverride || getCommandPrefix();

  try {
    const permissionAllowed = await enforceDefaultCommandPermissions(mockInteraction, command, {
      source: 'messageAdapter.executePrefixCommand',
      guildConfig,
    });
    if (!permissionAllowed) {
      return;
    }

    const validation = mockInteraction.options.validateRequired();
    if (!validation.valid) {
      await coordinator.respondUsageFromCommand(prefix, command.data, validation);
      return;
    }

    if (command.prefixExecute) {
      await command.prefixExecute(mockInteraction, guildConfig, client);
    } else {
      await command.execute(mockInteraction, guildConfig, client);
    }
  } catch (error) {
    await handleInteractionError(mockInteraction, error, {
      type: 'prefix_command',
      command: command.data?.name,
      source: 'messageAdapter.executePrefixCommand',
    });
  }
}
