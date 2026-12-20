const key = Symbol.for('opencode.resolved-models.v1');
export const safeProvider = (value) => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value) ? value : undefined;
/** Optional provider-owned metadata. Never inspect provider requests or responses here. */
export function resolveModel(location, step) {
    if (!location?.directory)
        return;
    try {
        const registry = globalThis[key];
        const resolvers = registry?.get(JSON.stringify([step.model.providerID, location.directory, location.workspaceID ?? null]));
        if (resolvers?.size !== 1)
            return;
        const route = resolvers.values().next().value?.(step);
        if (!route || typeof route.model !== 'string' || route.model.length > 200 || !/^[\w.-]+(?:\/[\w.-]+)?$/.test(route.model))
            return;
        const provider = safeProvider(route.provider);
        return { model: route.model, ...(provider ? { provider } : {}) };
    }
    catch { /* Missing or incompatible provider integration must not interrupt tracking. */ }
}
