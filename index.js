'use strict';

const http = require('node:http');
const {
  Client,
  Events,
  GatewayIntentBits,
  PermissionsBitField,
  ChannelType,
  SlashCommandBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
} = require('discord.js');

const TOKEN = process.env.DISCORD_TOKEN;
const GUILD_ID = process.env.GUILD_ID || '';
const ENV_WIPE_CHANNELS = (process.env.DELETE_CHANNELS ?? 'true') !== 'false';
const ENV_WIPE_ROLES = (process.env.DELETE_ROLES ?? 'true') !== 'false';

const CONFIRM_TIMEOUT_MS = 60_000;
const CHUNK_SIZE = 5;
const CHUNK_DELAY_MS = 900;
const DELETE_REASON = 'nuke';

if (!TOKEN) {
  console.error('[fatal] DISCORD_TOKEN is not set in the environment.');
  process.exit(1);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pending = new Map();

const nukeCommand = new SlashCommandBuilder()
  .setName('nuke')
  .setDescription('Delete every channel and role. Creates nothing, pings nobody.')
  .setDMPermission(false)
  .addBooleanOption((option) =>
    option.setName('channels').setDescription('Also delete every channel, including the one you run this in'),
  )
  .addBooleanOption((option) =>
    option.setName('roles').setDescription('Also delete every role that can be deleted'),
  );

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.once(Events.ClientReady, async (readyClient) => {
  console.log(`[ready] logged in as ${readyClient.user.tag}`);
  try {
    if (GUILD_ID) {
      const guild = await readyClient.guilds.fetch(GUILD_ID);
      await guild.commands.set([nukeCommand.toJSON()]);
      console.log(`[ready] /nuke registered in ${guild.name} (${guild.id})`);
    } else {
      await readyClient.application.commands.set([nukeCommand.toJSON()]);
      console.log('[ready] /nuke registered globally - it can take up to an hour to show up');
    }
  } catch (error) {
    console.error('[ready] could not register /nuke:', error);
  }
});

client.on(Events.InteractionCreate, async (interaction) => {
  try {
    if (interaction.isChatInputCommand() && interaction.commandName === 'nuke') {
      await handleNuke(interaction);
      return;
    }
    if (interaction.isButton() && interaction.customId === 'nuke:confirm') {
      await runNuke(interaction);
      return;
    }
    if (interaction.isButton() && interaction.customId === 'nuke:cancel') {
      pending.delete(interaction.user.id);
      await interaction.update({ content: 'Cancelled. Nothing was deleted.', components: [] });
    }
  } catch (error) {
    console.error('[interaction]', error);
    try {
      if (interaction.deferred || interaction.replied) {
        await interaction.editReply({ content: 'Something broke - check the bot logs.', components: [] });
      } else {
        await interaction.reply({ content: 'Something broke - check the bot logs.', ephemeral: true });
      }
    } catch {
      // the channel may already be deleted
    }
  }
});

client.on(Events.Error, (error) => console.error('[client]', error));
process.on('unhandledRejection', (error) => console.error('[unhandledRejection]', error));

async function handleNuke(interaction) {
  const guild = interaction.guild;
  if (!guild) {
    await interaction.reply({ content: 'Run this inside a server.', ephemeral: true });
    return;
  }

  const wipeChannels = interaction.options.getBoolean('channels') ?? ENV_WIPE_CHANNELS;
  const wipeRoles = interaction.options.getBoolean('roles') ?? ENV_WIPE_ROLES;

  if (!wipeChannels && !wipeRoles) {
    await interaction.reply({ content: 'Nothing selected - both `channels` and `roles` are off.', ephemeral: true });
    return;
  }

  const me = await guild.members.fetchMe();
  const isAdmin = me.permissions.has(PermissionsBitField.Flags.Administrator);
  const missing = [];
  if (!isAdmin && wipeChannels && !me.permissions.has(PermissionsBitField.Flags.ManageChannels)) {
    missing.push('Manage Channels');
  }
  if (!isAdmin && wipeRoles && !me.permissions.has(PermissionsBitField.Flags.ManageRoles)) {
    missing.push('Manage Roles');
  }
  if (missing.length > 0) {
    await interaction.reply({
      content: `I'm missing **${missing.join('**, **')}**. Give me Administrator and try again.`,
      ephemeral: true,
    });
    return;
  }

  const channelCount = guild.channels.cache.size;
  const deletableRoles = [...guild.roles.cache.values()].filter(
    (role) => role.id !== guild.id && !role.managed && role.position < me.roles.highest.position,
  ).length;
  const untouchableRoles = guild.roles.cache.size - 1 - deletableRoles;

  const lines = [`**Nuke ${guild.name}?**`, ''];
  if (wipeChannels) {
    lines.push(`- ${channelCount} channel${channelCount === 1 ? '' : 's'}, including the one you're typing in`);
  }
  if (wipeRoles) {
    lines.push(`- ${deletableRoles} role${deletableRoles === 1 ? '' : 's'}`);
  }
  lines.push('', 'Nothing is created afterwards and nobody gets pinged.');
  if (wipeRoles && untouchableRoles > 0) {
    lines.push(`Roles above my highest role and managed roles (${untouchableRoles}) will survive.`);
  }

  const row = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('nuke:confirm').setLabel('Nuke it').setStyle(ButtonStyle.Danger),
    new ButtonBuilder().setCustomId('nuke:cancel').setLabel('Cancel').setStyle(ButtonStyle.Secondary),
  );

  pending.set(interaction.user.id, { wipeChannels, wipeRoles, channelId: interaction.channelId });
  setTimeout(() => pending.delete(interaction.user.id), CONFIRM_TIMEOUT_MS).unref?.();

  await interaction.reply({ content: lines.join('\n'), components: [row], ephemeral: true });
}

async function runNuke(interaction) {
  const job = pending.get(interaction.user.id);
  if (!job) {
    await interaction.update({ content: 'That confirmation expired. Run `/nuke` again.', components: [] });
    return;
  }
  pending.delete(interaction.user.id);

  const guild = interaction.guild;
  const me = await guild.members.fetchMe();
  const report = { channels: 0, roles: 0, failed: 0 };

  await interaction.update({ content: 'Nuking...', components: [] });

  const lastChannels = [];

  if (job.wipeChannels) {
    const channels = await fetchAllChannels(guild);
    const current = guild.channels.cache.get(job.channelId) ?? null;
    const keepForLast = new Set();
    if (current) {
      keepForLast.add(current.id);
      if (current.parentId) keepForLast.add(current.parentId);
    }

    const queue = [...channels.values()].filter((channel) => !keepForLast.has(channel.id));
    queue.sort((a, b) => channelRank(a) - channelRank(b));
    await deleteChannels(queue, report);

    if (current) {
      lastChannels.push(current);
      const parent = current.parentId ? guild.channels.cache.get(current.parentId) : null;
      if (parent) lastChannels.push(parent);
    }
  }

  if (job.wipeRoles) {
    const roles = [...(await guild.roles.fetch()).values()]
      .filter((role) => role.id !== guild.id && !role.managed && role.position < me.roles.highest.position)
      .sort((a, b) => b.position - a.position);
    await deleteRoles(roles, report);
  }

  for (const channel of lastChannels) {
    try {
      await channel.delete(DELETE_REASON);
      report.channels += 1;
    } catch (error) {
      report.failed += 1;
      console.error('[delete final channel]', error?.message ?? error);
    }
    await sleep(300);
  }

  const summary = [
    `**Nuke finished** in ${guild.name}`,
    `Channels deleted: **${report.channels}**`,
    `Roles deleted: **${report.roles}**`,
    ...(report.failed > 0
      ? [`Failed: **${report.failed}** - roles above my highest role and managed roles can't be deleted`]
      : []),
    ...(job.wipeChannels ? ['', 'Create a channel to talk again.'] : []),
  ].join('\n');

  try {
    await interaction.user.send(summary);
  } catch {
    // DMs closed
  }
  try {
    await interaction.editReply({ content: summary, components: [] });
  } catch {
    // channel is gone
  }
}

function channelRank(channel) {
  if (channel.isThread?.()) return 0;
  if (channel.type === ChannelType.GuildCategory) return 2;
  return 1;
}

async function fetchAllChannels(guild) {
  const map = new Map();
  try {
    const channels = await guild.channels.fetch();
    for (const channel of channels.values()) {
      if (channel) map.set(channel.id, channel);
    }
  } catch (error) {
    console.error('[fetch] channel fetch failed:', error?.message ?? error);
  }
  try {
    const active = await guild.channels.fetchActiveThreads();
    for (const thread of active.threads.values()) {
      if (!map.has(thread.id)) map.set(thread.id, thread);
    }
  } catch {
    // no access to active threads, ignore
  }
  return map;
}

async function deleteChannels(channels, report) {
  for (let index = 0; index < channels.length; index += CHUNK_SIZE) {
    const slice = channels.slice(index, index + CHUNK_SIZE);
    const results = await Promise.allSettled(slice.map((channel) => channel.delete(DELETE_REASON)));
    for (const result of results) {
      if (result.status === 'fulfilled') {
        report.channels += 1;
      } else {
        report.failed += 1;
        console.error('[delete channel]', result.reason?.message ?? result.reason);
      }
    }
    if (index + CHUNK_SIZE < channels.length) await sleep(CHUNK_DELAY_MS);
  }
}

async function deleteRoles(roles, report) {
  for (let index = 0; index < roles.length; index += CHUNK_SIZE) {
    const slice = roles.slice(index, index + CHUNK_SIZE);
    const results = await Promise.allSettled(slice.map((role) => role.delete(DELETE_REASON)));
    for (const result of results) {
      if (result.status === 'fulfilled') {
        report.roles += 1;
      } else {
        report.failed += 1;
        console.error('[delete role]', result.reason?.message ?? result.reason);
      }
    }
    if (index + CHUNK_SIZE < roles.length) await sleep(CHUNK_DELAY_MS);
  }
}

client.login(TOKEN).catch((error) => {
  console.error('[fatal] login failed:', error);
  process.exit(1);
});

if (process.env.PORT) {
  const port = Number(process.env.PORT);
  http
    .createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    })
    .listen(port, () => console.log(`[web] health endpoint on :${port}`));
  }
