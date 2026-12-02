import description from "./omp-bot-routines.md" with { type: "text" };

export default function (pi) {
	const { Type } = pi.typebox;
	const parameters = Type.Object({
		action: Type.Unsafe({
			type: "string",
			enum: ["list", "create", "update", "pause", "resume", "delete", "run_now"],
			description: "list reads routines and the current time; the other actions create a confirmation proposal.",
		}),
		routine_id: Type.Optional(Type.String({ maxLength: 128, description: "Existing routine id from action=list." })),
		routine_name: Type.Optional(
			Type.String({ maxLength: 80, description: "Existing routine name when an id is not known." }),
		),
		name: Type.Optional(Type.String({ maxLength: 80, description: "Short routine name." })),
		instructions: Type.Optional(
			Type.String({ maxLength: 20_000, description: "Complete standalone instructions for each run." }),
		),
		schedule_type: Type.Optional(
			Type.Unsafe({
				type: "string",
				enum: ["once", "interval", "cron", "weekly", "daily"],
				description: "The schedule shape extracted from the person's request.",
			}),
		),
		at: Type.Optional(Type.String({ maxLength: 64, description: "once: future ISO date-time with offset." })),
		every_minutes: Type.Optional(Type.Number({ minimum: 5, maximum: 1_440, description: "interval: 5 to 1440." })),
		anchor_at: Type.Optional(Type.String({ maxLength: 64, description: "interval: optional ISO start time." })),
		expression: Type.Optional(Type.String({ maxLength: 256, description: "cron: five-field expression." })),
		timezone: Type.Optional(Type.String({ maxLength: 128, description: "IANA timezone, for example Asia/Kolkata." })),
		time: Type.Optional(Type.String({ maxLength: 5, description: "weekly or daily: local HH:MM." })),
		weekdays: Type.Optional(
			Type.Array(Type.String({ maxLength: 9 }), { maxItems: 7, description: "weekly: weekday names." }),
		),
		enabled: Type.Optional(Type.Boolean({ description: "Create or update: whether the routine is enabled." })),
	});

	pi.registerTool({
		name: "bot_routine",
		label: "Manage routines",
		description,
		parameters,
		loadMode: "essential",
		approval: "read",
		async execute(_toolCallId, params, signal) {
			const token = process.env.OMP_BOT_ROUTINE_TOKEN;
			const hostUrl = process.env.OMP_BOT_HOST_URL;
			if (!token || !hostUrl) {
				return {
					content: [{ type: "text", text: "Routine support is not configured for this bot." }],
					isError: true,
				};
			}
			const payload = { ...params };
			if (
				payload.action === "list" ||
				payload.schedule_type === "daily" ||
				payload.schedule_type === "weekly" ||
				payload.schedule_type === "cron"
			) {
				payload.timezone ||= Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
			}
			try {
				const response = await fetch(`${hostUrl.replace(/\/+$/, "")}/internal/routine-requests`, {
					method: "POST",
					headers: {
						authorization: `Bearer ${token}`,
						"content-type": "application/json",
					},
					body: JSON.stringify(payload),
					signal,
				});
				const body = await response.json();
				if (!response.ok) {
					return {
						content: [
							{ type: "text", text: typeof body.error === "string" ? body.error : "Routine request failed." },
						],
						isError: true,
					};
				}
				return {
					content: [
						{ type: "text", text: typeof body.message === "string" ? body.message : JSON.stringify(body) },
					],
					details: body,
				};
			} catch (error) {
				return {
					content: [
						{
							type: "text",
							text: `Could not reach Bot Host: ${error instanceof Error ? error.message : String(error)}`,
						},
					],
					isError: true,
				};
			}
		},
	});
}
