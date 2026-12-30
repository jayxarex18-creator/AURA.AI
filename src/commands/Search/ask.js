import { SlashCommandBuilder } from 'discord.js';
import { askAura } from '../../services/aiChatService.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';

async function answer(interaction, question) {
    await InteractionHelper.safeDefer(interaction);
    const content = await askAura({
        question,
        userId: interaction.user.id,
        channelId: interaction.channel?.id,
        guild: interaction.guild,
    });
    await InteractionHelper.safeEditReply(interaction, { content, allowedMentions: { parse: [] } });
}

export default {
    data: new SlashCommandBuilder()
        .setName('ask')
        .setDescription('Ask AURA.AI any question')
        .addStringOption(option =>
            option.setName('question')
                .setDescription('What would you like to know?')
                .setRequired(true)),

    async execute(interaction) {
        await answer(interaction, interaction.options.getString('question'));
    },

    // "!ask what is..." needs every word, not just the first argument.
    async prefixExecute(interaction) {
        await answer(interaction, interaction.options._hoistedOptions.map(option => option.value).join(' '));
    },
};
