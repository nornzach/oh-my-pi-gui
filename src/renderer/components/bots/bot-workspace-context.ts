import { createContext, useContext } from "react";

/**
 * Whether the warm-mounted Bots workspace is currently visible and active (#140).
 * Defaults to `true` so standalone unit tests mounting Bot child panels work unchanged.
 */
export const BotWorkspaceActiveContext = createContext(true);

export function useBotWorkspaceActive(): boolean {
	return useContext(BotWorkspaceActiveContext);
}
