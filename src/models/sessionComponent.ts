import { Model, InferAttributes, InferCreationAttributes, CreationOptional, DataTypes, Sequelize } from 'sequelize';
import { GuildSession } from './session.js';

export const SessionComponents = {
	/** A single image */
	Image: 'image',
	/** A message with multiple images */
	MessageLink: 'message_link',
	Text: 'text',
	ParticipantList: 'participant_list',
} as const satisfies Record<string, string>;

export type SessionComponentType = (typeof SessionComponents)[keyof typeof SessionComponents];

export enum SessionComponentAssociations {
	Session = 'session',
}

export class SessionComponent extends Model<
	InferAttributes<SessionComponent>,
	InferCreationAttributes<SessionComponent>
> {
	declare id: CreationOptional<number>;
	/** Associated in {@link GuildSession} */
	declare sessionId: string;

	declare type: SessionComponentType[];
}

export function initSessionComponentModel(sequelize: Sequelize) {
	SessionComponent.init(
		{
			id: { type: DataTypes.INTEGER.UNSIGNED, autoIncrement: true, primaryKey: true },
			sessionId: { type: DataTypes.STRING(20), allowNull: false },
			type: { type: DataTypes.JSON, allowNull: false },
		},
		{ sequelize, modelName: 'SessionComponent', tableName: 'session_components', timestamps: false },
	);
	return () => {
		SessionComponent.belongsTo(GuildSession, { foreignKey: 'sessionId', as: 'session' });
	};
}
