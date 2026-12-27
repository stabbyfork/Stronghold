import { ChatInputCommandInteraction, GuildMember, MessageFlags, roleMention, userMention } from 'discord.js';
import { commandOptions } from '../../../cmdOptions.js';
import { Data } from '../../../data.js';
import { ErrorReplies, Errors } from '../../../types/errors.js';
import { defaultEmbed } from '../../../utils/discordUtils.js';
import { constructError, reportErrorToUser } from '../../../utils/errorsUtils.js';
import { hasPermissions, Permission } from '../../../utils/permissionsUtils.js';
import { getOption, reportErrorIfNotSetup } from '../../../utils/subcommandsUtils.js';
import { Logging } from '../../../utils/loggingUtils.js';
import { Op } from 'sequelize';
import { RankAssociations, RequiredRolesType } from '../../../models/rank.js';
import { GuildFlag } from '../../../utils/guildFlagsUtils.js';
import { RoleGroup } from '../../../models/roleGroup.js';

export default async (interaction: ChatInputCommandInteraction, args: typeof commandOptions.ranking.ranks.edit) => {
	if (!(await reportErrorIfNotSetup(interaction))) return;
	const guild = interaction.guild;
	if (!guild) {
		await reportErrorToUser(interaction, constructError([ErrorReplies.InteractionHasNoGuild]), true);
		return;
	}
	const member = interaction.member as GuildMember | null;
	if (!member) {
		await reportErrorToUser(interaction, constructError([ErrorReplies.InteractionHasNoMember]), true);
		return;
	}
	if (!(await hasPermissions(member, guild, true, Permission.ManageRanks))) return;
	const name = getOption(interaction, args, 'name');
	const rank = await Data.models.Rank.findOne({
		where: { guildId: guild.id, name },
		include: [RankAssociations.SecondaryUsers],
	});
	if (!rank) {
		await reportErrorToUser(interaction, constructError([ErrorReplies.RankNotFoundSubstitute], name), true);
		return;
	}
	const newLimit = getOption(interaction, args, 'limit');
	const newName = getOption(interaction, args, 'new_name');
	const newPoints = getOption(interaction, args, 'points');
	const showInRanking = getOption(interaction, args, 'show_in_ranking');
	const stackable = getOption(interaction, args, 'stackable');
	const requiredRolesType = getOption(interaction, args, 'required_roles_type') as RequiredRolesType | null;
	const requiredRoleGroupName = getOption(interaction, args, 'required_roles');
	const usersInRank = (
		await Data.models.User.findAll({
			where: {
				guildId: guild.id,
				mainRankId: rank.rankId,
			},
		})
	).concat(rank.secondaryUsers ?? []);
	try {
		await Data.mainDb.transaction(async (transaction) => {
			if (newLimit) {
				if (usersInRank.length > newLimit) {
					await reportErrorToUser(
						interaction,
						`You cannot set a limit lower than the number of users in the rank (${usersInRank.length}).`,
						true,
					);
					throw new Errors.ExpectedError('Limit too low');
				}
			}
			if (stackable === false) {
				for (const dbUsr of usersInRank) {
					try {
						const usr = guild.members.cache.get(dbUsr.userId) ?? (await guild.members.fetch(dbUsr.userId));
						await usr.roles.remove(rank.roleId);
					} catch (e) {
						Logging.log({
							data: interaction,
							extents: [GuildFlag.LogErrors],
							logType: Logging.Type.Error,
							formatData: {
								msg: `Failed to find or remove role from user ${userMention(dbUsr.userId)} (${dbUsr.userId})`,
								action: `Editing rank ${rank.name}`,
								cause: e instanceof Error ? (e.stack ?? e.message) : String(e),
								userId: interaction.user.id,
							},
						});
					}
				}
			}
			let requiredRoleGroup: RoleGroup | null = null;
			if (requiredRoleGroupName) {
				requiredRoleGroup = await Data.models.RoleGroup.findOne({
					where: { guildId: guild.id, name: requiredRoleGroupName },
				});
				if (!requiredRoleGroup) {
					await reportErrorToUser(
						interaction,
						constructError([ErrorReplies.RoleGroupNotFound], requiredRoleGroupName),
						true,
					);
					throw new Errors.ExpectedError('Required role group not found');
				}
			}
			await rank.update(
				{
					name: newName ?? rank.name,
					pointsRequired: newPoints ?? rank.pointsRequired,
					userLimit: newLimit ?? rank.userLimit,
					showInRanking: showInRanking ?? rank.showInRanking,
					stackable: stackable ?? rank.stackable,
					requiredRolesType: requiredRolesType ?? rank.requiredRolesType,
				},
				{ transaction },
			);
			if (requiredRoleGroup) {
				await rank.setRequiredRoles(requiredRoleGroup, { transaction });
			}
			const role = guild.roles.cache.get(rank.roleId) ?? (await guild.roles.fetch(rank.roleId));
			if (role && newName) {
				await role.setName(newName, `Renamed by /ranking ranks edit, by: ${interaction.user.id}`);
			}
			const toPromote = usersInRank;
			if (stackable === true) {
				const usersWithPoints = await Data.models.User.findAll({
					where: {
						guildId: guild.id,
						points: {
							[Op.gte]: rank.pointsRequired,
						},
					},
				});
				toPromote.push(...usersWithPoints);
			}
			await Promise.all(
				toPromote.map(async (user) => {
					await Data.promoteUser(user, transaction);
				}),
			);
		});
	} catch (e) {
		if (e instanceof Errors.ExpectedError) return;
		else {
			for (const dbUsr of usersInRank) {
				const usr = guild.members.cache.get(dbUsr.userId);
				if (!usr) continue;
				await usr.roles.add(rank.roleId);
			}
			throw e;
		}
	}

	await interaction.reply({
		embeds: [
			defaultEmbed()
				.setTitle('Success')
				.setDescription(`Edited rank ${roleMention(rank.roleId)} successfully.`)
				.setColor('Green'),
		],
		flags: MessageFlags.Ephemeral,
	});
	Logging.quickInfo(interaction, `Edited rank ${roleMention(rank.roleId)}.`);
};
