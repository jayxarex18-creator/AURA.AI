import { SlashCommandBuilder } from 'discord.js';
import { successEmbed } from '../../utils/embeds.js';
import { logModerationAction } from '../../utils/moderation.js';
import { logger } from '../../utils/logger.js';
import { WarningService, canRemoveWarnings } from '../../services/moderation/warningService.js';
import { TitanBotError, ErrorTypes } from '../../utils/errorHandler.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

export default {
    data: new SlashCommandBuilder()
        .setName("unwarn")
        .setDescription("Remove a warning from a user")
        .addUserOption((o) =>
            o
                .setName("target")
                .setRequired(true)
                .setDescription("User to remove a warning from"),
        )
        .addIntegerOption((o) =>
            o
                .setName("number")
                .setMinValue(1)
                .setDescription("Warning number from /warnings (default: the latest)"),
        ),
    category: "moderation",

    async execute(interaction, config, client) {
        const deferSuccess = await InteractionHelper.safeDefer(interaction);
        if (!deferSuccess) {
            logger.warn(`Unwarn interaction defer failed`, {
                userId: interaction.user.id,
                guildId: interaction.guildId,
                commandName: 'unwarn'
            });
            return;
        }

        const target = interaction.options.getUser("target");
        const moderator = interaction.user;
        const guildId = interaction.guildId;

        if (!canRemoveWarnings(moderator.id)) {
            throw new TitanBotError(
                'Not allowed to remove warnings',
                ErrorTypes.PERMISSION,
                'You are not allowed to remove warnings.',
            );
        }

        const warnings = await WarningService.getWarnings(guildId, target.id);
        if (warnings.length === 0) {
            throw new TitanBotError(
                'No warnings to remove',
                ErrorTypes.USER_INPUT,
                `${target.tag} has no warnings.`,
            );
        }

        const number = interaction.options.getInteger("number") ?? warnings.length;
        const warning = warnings[number - 1];
        if (!warning) {
            throw new TitanBotError(
                'Unknown warning number',
                ErrorTypes.USER_INPUT,
                `${target.tag} has ${warnings.length} warning(s). Pick a number from 1 to ${warnings.length}.`,
            );
        }

        await WarningService.removeWarning(guildId, target.id, warning.id);
        const remaining = warnings.length - 1;

        await logModerationAction({
            client,
            guild: interaction.guild,
            event: {
                action: "Warning Removed",
                target: `${target.tag} (${target.id})`,
                executor: `${moderator.tag} (${moderator.id})`,
                reason: `Removed warning: ${warning.reason}`,
                metadata: {
                    userId: target.id,
                    moderatorId: moderator.id,
                    totalWarns: remaining,
                    warningId: warning.id
                }
            }
        });

        await InteractionHelper.safeEditReply(interaction, {
            embeds: [
                successEmbed(
                    `✅ **Removed warning #${number}** from ${target.tag}`,
                    `**Reason it was given:** ${warning.reason}\n**Warnings left:** ${remaining}`,
                ),
            ],
        });
    }
};
