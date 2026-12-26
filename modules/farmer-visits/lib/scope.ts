// Officers are limited to their own farmers, management sees the whole org.
export type Scope = { orgId: string; officerId?: string };

/**
 * Applies a requested officer filter to a scope. It can only narrow: the org never changes,
 * and a scope that is already pinned to an officer (officer mode) keeps its own officerId,
 * whatever is asked.
 */
export const narrowScopeToOfficer = (scope: Scope, officerId?: string | null): Scope =>
    scope.officerId || !officerId ? scope : { ...scope, officerId };
