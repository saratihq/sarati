/** THE DOOR to shared workspaces: whether a person may let an agent work in one. Opening it is this one change. */
export const TEAM_AGENTS_OPEN: boolean = false;

/** What asks whether the door is open is given it by this token, so that a test can open or shut it. */
export const TEAM_AGENTS = Symbol('TEAM_AGENTS');

export const teamAgentsProvider = { provide: TEAM_AGENTS, useValue: TEAM_AGENTS_OPEN };
