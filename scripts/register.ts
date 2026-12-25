export {};

const appId = process.env.DISCORD_APPLICATION_ID;
const botToken = process.env.DISCORD_BOT_TOKEN;
const guildId = process.env.DISCORD_GUILD_ID;

if (!appId || !botToken) {
  console.error("Missing DISCORD_APPLICATION_ID or DISCORD_BOT_TOKEN");
  process.exit(1);
}

const commands = [
  {
    name: "map",
    description: "Manage a MapleStory Classic grinding map queue in this channel",
    // contexts & integration_types are valid only on global application commands
    ...(guildId ? {} : { contexts: [0], integration_types: [0] }),
    options: [
      {
        type: 1, // SUB_COMMAND
        name: "open",
        description: "Open a live map queue board in this channel",
        options: [
          {
            type: 3, // STRING
            name: "map",
            description: "Map preset (autocomplete) or custom map name",
            required: true,
            autocomplete: true
          },
          {
            type: 4, // INTEGER
            name: "ch",
            description: "In-game channel number (1-40)",
            required: true,
            min_value: 1,
            max_value: 40
          },
          {
            type: 3, // STRING
            name: "world",
            description: "Classic World server (defaults to Windia)",
            required: false,
            choices: [
              { name: "Windia", value: "Windia" },
              { name: "Zenith", value: "Zenith" }
            ]
          },
          {
            type: 3, // STRING
            name: "platforms",
            description: "Optional comma-separated custom spots (1-8, e.g. Top, Mid, Bot, HS)",
            required: false
          }
        ]
      },
      {
        type: 1, // SUB_COMMAND
        name: "close",
        description: "End the active map queue in this channel"
      },
      {
        type: 1, // SUB_COMMAND
        name: "panel",
        description: "Post a permanent clickable Party Launcher card in this queue channel"
      },
      {
        type: 1, // SUB_COMMAND
        name: "attach",
        description: "Sync an existing MapleLounge web queue room into this Discord channel",
        options: [
          {
            type: 3, // STRING
            name: "code",
            description: "MapleLounge room code or link (e.g. ab12cd34)",
            required: true
          }
        ]
      },
      {
        type: 1, // SUB_COMMAND
        name: "ign",
        description: "Link your MapleStory Classic IGN to display your character avatar (leave blank to unlink)",
        options: [
          {
            type: 3, // STRING
            name: "name",
            description: "Exact in-game name on ClassicRank (leave blank to unlink)",
            required: false
          },
          {
            type: 3, // STRING
            name: "world",
            description: "Classic World server (defaults to Windia)",
            required: false,
            choices: [
              { name: "Windia", value: "Windia" },
              { name: "Zenith", value: "Zenith" }
            ]
          }
        ]
      },
      {
        type: 1, // SUB_COMMAND
        name: "verify",
        description: "Verify your linked IGN via an in-game speech bubble screenshot (locks IGN to you)",
        options: [
          {
            type: 11, // ATTACHMENT
            name: "screenshot",
            description: "Screenshot showing your character nameplate and speech bubble with the code",
            required: false
          }
        ]
      },
      {
        type: 1, // SUB_COMMAND
        name: "deletedata",
        description: "Delete your saved MapleQueue IGN profile in this server and release your verified IGN claims"
      }
    ]
  }
];

const endpoint = guildId
  ? `https://discord.com/api/v10/applications/${appId}/guilds/${guildId}/commands`
  : `https://discord.com/api/v10/applications/${appId}/commands`;

const res = await fetch(endpoint, {
  method: "PUT",
  headers: {
    Authorization: `Bot ${botToken}`,
    "Content-Type": "application/json",
    "User-Agent": "DiscordBot (https://github.com/maplequeue, 0.1.0)"
  },
  body: JSON.stringify(commands)
});

if (!res.ok) {
  console.error(`Register failed (${res.status}):`, await res.text());
  process.exit(1);
}

const scope = guildId ? `guild ${guildId}` : "global";
console.log(`Registered /map commands (${scope}).`);
