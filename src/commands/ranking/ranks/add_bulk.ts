import { Op } from 'sequelize';
import { Ajv } from 'ajv';
import { ChatInputCommandInteraction, Colors, GuildMember, MessageFlags, roleMention } from 'discord.js';
import { commandOptions } from '../../../cmdOptions.js';
import { Data } from '../../../data.js';
import { ErrorReplies, Errors } from '../../../types/errors.js';
import { defaultEmbed } from '../../../utils/discordUtils.js';
import { constructError, reportErrorToUser } from '../../../utils/errorsUtils.js';
import { hasPermissions, Permission } from '../../../utils/permissionsUtils.js';
import { getOption, reportErrorIfNotSetup } from '../../../utils/subcommandsUtils.js';
import { Logging } from '../../../utils/loggingUtils.js';
import { CacheUtils } from '../../../utils/cacheUtils.js';
import { RoleGroup } from '../../../models/roleGroup.js';
import { RequiredRolesType } from '../../../models/rank.js';

const ajv = new Ajv();

interface RankData {
	name?: string;
	points: number;
	limit?: number;
	role_id?: string;
	color?: string;
	stack?: boolean;
	show_in_ranking?: boolean;
	required_roles?: string;
	required_roles_type?: RequiredRolesType;
}

const schema = {
	type: 'array',
	items: {
		type: 'object',
		required: ['points'],
		properties: {
			name: {
				type: 'string',
				description: 'The name of the rank, constrained to 100 characters',
				maxLength: 100,
			},
			points: {
				type: 'integer',
				description: 'The number of points required to get this rank, required to be specified',
			},
			limit: {
				type: 'integer',
				description:
					'The maximum number of people who can have this rank, optional (will default to -1, no limit)',
			},
			role_id: {
				type: 'string',
				description: 'The ID of the role to use instead of creating a new one',
			},
			color: {
				type: 'string',
				description: 'Color of the role in hex format (e.g. #ff002b) or name (e.g. "Red")',
			},
			stack: {
				type: 'boolean',
				description: 'If true, the role will be kept even if the user reaches the next rank',
			},
			show_in_ranking: {
				type: 'boolean',
				description: 'If true, the rank will be shown in point leaderboards',
			},
			required_roles: {
				type: 'string',
				description: 'Name of the role group, the roles of which are required to earn this rank',
			},
			required_roles_type: {
				type: 'string',
				description:
					'If "any", any of the roles in the required_roles group are sufficient. If "all", all of them are required.',
				enum: ['any', 'all'],
			},
		},
		additionalProperties: false,
	},
} as const satisfies {
	type: 'array';
	items: {
		type: 'object';
		required: ['points'];
		properties: {
			[K in keyof RankData]: { type: string; description: string; maxLength?: number; enum?: string[] };
		};
		additionalProperties: false;
	};
};

export default async (interaction: ChatInputCommandInteraction, args: typeof commandOptions.ranking.ranks.add_bulk) => {
	if (!(await reportErrorIfNotSetup(interaction))) return;
	interaction.deferReply({ flags: MessageFlags.Ephemeral });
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
	if (!(await hasPermissions(member, guild, true, Permission.ManageRanks))) {
		await reportErrorToUser(
			interaction,
			constructError([ErrorReplies.PermissionsNeededSubstitute], Permission.ManageRanks),
			true,
		);
		return;
	}
	const file = getOption(interaction, args, 'data_file');
	const text = getOption(interaction, args, 'data_text');
	if (!file && !text) {
		await interaction.reply({
			embeds: [defaultEmbed().setTitle('Error').setDescription('You must provide either a file or text.')],
			flags: MessageFlags.Ephemeral,
		});
		return;
	}
	let json = [] as RankData[];
	let textToParse = text;
	if (file) {
		if (!file.contentType?.includes('application/json') && !file.contentType?.includes('text/plain')) {
			await reportErrorToUser(
				interaction,
				constructError([ErrorReplies.InvalidFileTypeSubstitute], '.json, .txt'),
				true,
			);
			return;
		}
		if (file.size > 2_000_000) {
			await reportErrorToUser(interaction, 'The file is too large. It must be less than 2MB in size.', true);
			return;
		}
		const data = await fetch(file.url);
		if (!data.ok) {
			await reportErrorToUser(interaction, constructError([ErrorReplies.CouldNotFetch]), true);
			return;
		}
		textToParse = await data.text();
	}
	if (!textToParse) {
		throw new Errors.ThirdPartyError('Failed to get text from file');
	}

	try {
		json = JSON.parse(textToParse);
	} catch (e) {
		if (!(e instanceof SyntaxError)) throw e;
		await reportErrorToUser(
			interaction,
			constructError([ErrorReplies.InvalidFileFormatSeeHelp, ErrorReplies.OnlySubstitute], e),
			true,
		);
		return;
	}

	if (!Array.isArray(json)) {
		await reportErrorToUser(
			interaction,
			constructError(
				[ErrorReplies.InvalidFileFormatSeeHelp, ErrorReplies.OnlySubstitute],
				'JSON provided is not an array.',
			),
			true,
		);
		return;
	}

	const validate = ajv.compile(schema);
	if (!validate(json)) {
		await reportErrorToUser(
			interaction,
			constructError(
				[ErrorReplies.InvalidFileFormatSeeHelp, ErrorReplies.PrefixWithError],
				validate.errors?.map((e) => e.message ?? '').join('\n'),
			),
			true,
		);
		return;
	}
	if (json.length === 0) {
		await reportErrorToUser(interaction, 'You must provide at least one rank.', true);
		return;
	} else if (json.length > 25) {
		await reportErrorToUser(interaction, 'You can only add up to 25 ranks at once.', true);
		return;
	}
	let replyStr = 'Added:\n';
	json.sort((a, b) => b.points - a.points);
	await Data.mainDb
		.transaction(async (transaction) => {
			for (const rank of json) {
				rank.limit ??= -1;
				const existingId = rank.role_id;
				const name = rank.name;
				const stackable = rank.stack ?? false;
				const color = rank.color as keyof typeof Colors | undefined | `#${string}`;
				const showInRanking = rank.show_in_ranking ?? true;
				const requiredRoleGroupName = rank.required_roles;
				const requiredRolesType = rank.required_roles_type;
				if (!existingId && !name) {
					await interaction.reply({
						embeds: [
							defaultEmbed()
								.setTitle('Error')
								.setDescription('You must provide either a role ID or a name.'),
						],
						flags: MessageFlags.Ephemeral,
					});
					throw new Errors.HandledError('Role ID nor name provided');
				}

				if (color && !(color in Colors || color.match(/#[0-9a-f]{6}/i))) {
					await reportErrorToUser(
						interaction,
						constructError([ErrorReplies.InvalidColorSubstitute, ErrorReplies.SeeHelp], color),
						true,
					);
					throw new Errors.HandledError('Invalid color');
				}
				if (existingId) {
					const existingInDb = await Data.models.Rank.findOne({
						where: { roleId: existingId },
						transaction,
					});
					if (existingInDb) {
						await reportErrorToUser(
							interaction,
							'A rank with this role ID already exists: ' +
								existingId +
								'\nIf you want to update it, use `/ranking ranks edit`.',
							true,
						);
						throw new Errors.HandledError('Role already exists');
					}
					const meUser = guild.members.me;
					if (!meUser) {
						await reportErrorToUser(
							interaction,
							constructError(
								[ErrorReplies.OnlySubstitute, ErrorReplies.ReportToOwner],
								"Could not find the bot's user in this guild.",
							),
							true,
						);
						throw new Errors.HandledError('Client user not found');
					}
					const role = guild.roles.cache.get(existingId) ?? (await guild.roles.fetch(existingId));
					if (!role) {
						await reportErrorToUser(
							interaction,
							constructError([ErrorReplies.RoleNotFoundSubstitute], existingId),
							true,
						);
						throw new Errors.HandledError('Role not found');
					}
					if (meUser.roles.highest.position < role.position) {
						await reportErrorToUser(
							interaction,
							constructError([ErrorReplies.RoleIsHigherThanClientSubstitute], roleMention(existingId)),
							true,
						);
						throw new Errors.HandledError("Role is higher than client's highest role");
					}
				}
				let role = existingId
					? guild.roles.cache.get(existingId)
					: await guild.roles.create({
							hoist: true,
							name: rank.name,
							permissions: [],
							reason: `Created by /ranking ranks add_bulk, by: ${interaction.user.id}`,

							color,
						});
				if (!role) {
					await reportErrorToUser(
						interaction,
						constructError([ErrorReplies.RoleNotFoundSubstitute], existingId),
						true,
					);
					throw new Errors.HandledError('Role not found');
				}
				if (color) {
					await guild.roles.edit(role, {
						color,
						reason: `Recolored by /ranking ranks add_bulk, supplied with a color, by: ${interaction.user.id}`,
					});
				}
				if (existingId && name) {
					await guild.roles.edit(existingId, {
						name,
						reason: `Renamed by /ranking ranks add_bulk, supplied with both an existing role and name, by: ${interaction.user.id}`,
					});
				}
				let roleGroup: RoleGroup | null = null;
				if (requiredRoleGroupName) {
					roleGroup = await Data.models.RoleGroup.findOne({
						where: { guildId: guild.id, name: requiredRoleGroupName },
						transaction,
					});
					if (!roleGroup) {
						await reportErrorToUser(
							interaction,
							constructError([ErrorReplies.RoleGroupNotFound], requiredRoleGroupName),
							true,
						);
						throw new Errors.HandledError('Role group not found');
					}
				}
				const newRank = await Data.models.Rank.create(
					{
						guildId: guild.id,
						name: name ?? role.name,
						pointsRequired: rank.points,
						userLimit: rank.limit,
						roleId: role.id,
						stackable,
						showInRanking,
						requiredRolesType: requiredRolesType ?? undefined,
					},
					{
						transaction,
					},
				);
				newRank.setRequiredRoles(roleGroup ?? undefined, { transaction });
				replyStr += `${roleMention(role.id)}: \`${rank.points}\` points, ${rank.limit !== -1 ? `limit: \`${rank.limit}\` users` : 'no limit'}${stackable ? ' (stacking)' : ''}\n`;
			}
			const minPointReq = Math.min(...json.map((rank) => rank.points));
			if (minPointReq < 0) {
				await reportErrorToUser(
					interaction,
					constructError([ErrorReplies.CannotHaveNegativePoints], String(minPointReq)),
					true,
				);
			}
			// All users with points >= minPointReq should be promoted to the next rank if they don't have one already
			if (minPointReq === 0) {
				const allMembers = await CacheUtils.fetchGuildMembers(guild);
				for (const [id, _] of allMembers) {
					const [user, created] = await Data.models.User.findCreateFind({
						where: { guildId: guild.id, userId: id },
						defaults: { guildId: guild.id, userId: id },
						transaction,
					});
					if (created || user.points >= minPointReq) {
						await Data.promoteUser(user, transaction);
					}
				}
			} else {
				const usersToPromote = await Data.models.User.findAll({
					where: {
						guildId: guild.id,
						[Op.or]: [
							{
								points: {
									[Op.gte]: minPointReq,
								},
							},
							{
								nextRankId: null,
							},
						],
					},
					transaction,
				});
				for (const user of usersToPromote) {
					await Data.promoteUser(user, transaction);
				}
			}
		})
		.catch(async (e) => {
			if (!(e instanceof Errors.HandledError)) throw e;
		});

	await interaction.followUp({
		embeds: [defaultEmbed().setTitle('Successfully added ranks').setDescription(replyStr).setColor('Green')],
	});
	Logging.quickInfo(interaction, replyStr);
};
