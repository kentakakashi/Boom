'use strict';

const { SlashCommandBuilder } = require('discord.js');

const NUKE_COMMAND_NAME = 'nuke';

const nukeCommand = new SlashCommandBuilder()
  .setName(NUKE_COMMAND_NAME)
  .setDescription('Delete every channel and role. Creates nothing, pings nobody.')
  .setDMPermission(false)
  .addBooleanOption((option) =>
    option.setName('channels').setDescription('Also delete every channel, including the one you run this in'),
  )
  .addBooleanOption((option) =>
    option.setName('roles').setDescription('Also delete every role that can be deleted'),
  );

module.exports = { nukeCommand, NUKE_COMMAND_NAME };
