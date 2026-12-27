import { Events, userMention } from 'discord.js';
import { createEvent } from '../types/eventTypes.js';
import { Prefix } from '../utils/prefixUtils.js';
import { Data } from '../data.js';
import { Errors } from '../types/errors.js';
import { Logging } from '../utils/loggingUtils.js';
import { GuildFlag } from '../utils/guildFlagsUtils.js';

export default createEvent({
	name: Events.GuildMemberUpdate,
	once: false,
	async execute(oldMember, newMember) {
		if (oldMember.roles.cache.size === newMember.roles.cache.size /*|| newMember.user.bot*/) {
			// Roles have not changed or member is a bot
			return;
		}
		const guild = newMember.guild;
		const user = newMember.user;
		const dbUser = await Data.models.User.findOne({ where: { guildId: guild.id, userId: user.id } });
		if (dbUser) {
			await Data.promoteUser(dbUser).catch((e) => {
				Logging.log({
					extents: [GuildFlag.LogWarnings],
					logType: Logging.Type.Warning,
					data: {
						guildId: guild.id,
					},
					formatData: {
						msg: `Failed to promote user ${user.displayName} (${userMention(user.id)}) after role update.`,
						action: 'Role update event promotion',
						cause: e instanceof Error ? e.message : String(e),
						userId: user.id,
					},
				});
			});
		}
		let prefixCache = Prefix.rolePrefixCache.get(guild.id) ?? (await Prefix.loadGuildPrefixes(guild.id));
		if (prefixCache.size === 0) {
			// No prefixes set up for this guild
			return;
		}
		const newRoles = newMember.roles.cache.sorted((a, b) => b.position - a.position);
		const prevPrefix = await Prefix.getMemberPrefix(newMember, oldMember.roles.cache);
		for (const role of newRoles.values()) {
			const prefix = prefixCache.get(role.id);
			if (prefix) {
				if (prevPrefix === prefix) {
					// Prefix is the same as before, no need to update
					return;
				}
				await Prefix.updateMemberPrefix(newMember, prevPrefix, prefix);
				return;
			}
		}
		if (prevPrefix) {
			await Prefix.updateMemberPrefix(newMember, prevPrefix, undefined);
			return;
		}
	},
});
