'use strict';

const { REST, Routes } = require('discord.js');
const { nukeCommand } = require('./command');

const TOKEN = process.env.DISCORD_TOKEN;
const GUILD_ID = process.env.GUILD_ID || '';
const CLEAR = process.argv.includes('--clear');

function decodeClientId(token) {
  try {
    return Buffer.from(token.split('.')[0], 'base64url').toString('utf8');
  } catch {
    return '';
  }
}

const CLIENT_ID = process.env.CLIENT_ID || (TOKEN ? decodeClientId(TOKEN) : '');

if (!TOKEN) {
  console.error('[deploy] DISCORD_TOKEN is not set in the environment.');
  process.exit(1);
}

if (!CLIENT_ID) {
  console.error('[deploy] could not determine the application ID. Set CLIENT_ID.');
  process.exit(1);
}

const rest = new REST({ version: '10' }).setToken(TOKEN);

(async () => {
  const body = CLEAR ? [] : [nukeCommand.toJSON()];
  const action = CLEAR ? 'cleared' : 'registered';

  try {
    if (GUILD_ID) {
      await rest.put(Routes.applicationGuildCommands(CLIENT_ID, GUILD_ID), { body });
      console.log(`[deploy] ${action} /nuke in guild ${GUILD_ID}`);
    } else {
      await rest.put(Routes.applicationCommands(CLIENT_ID), { body });
      console.log(`[deploy] ${action} /nuke globally - it can take up to an hour to show up`);
    }
  } catch (error) {
    console.error('[deploy] failed:', error);
    process.exit(1);
  }
})();
