import { safeProvider } from "./routed-model.js";
export function createStatus(fetcher = fetch) {
    const state = { tracking: 'starting', delivery: 'idle', pending: 0, lastSync: null };
    let config;
    let generation = 0;
    const cache = new Map();
    const controllers = new Set();
    const models = new Map();
    function safeName(value) {
        return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\\/\x00-\x1f]/.test(value) && (!config?.apiKey || !value.includes(config.apiKey));
    }
    function configure(value) {
        for (const controller of controllers)
            controller.abort();
        controllers.clear();
        config = value;
        generation++;
        cache.clear();
        models.clear();
    }
    function record(h, rawProvider) {
        const model = h.ai_model;
        if (!safeName(h.project) || typeof model !== 'string' || model.length > 200 || !/^[\w.-]+(?:\/[\w.-]+)?$/.test(model) || (config?.apiKey && model.includes(config.apiKey)) || !('ai_input_tokens' in h || 'ai_output_tokens' in h || 'ai_cached_input_tokens' in h))
            return;
        let project = models.get(h.project);
        if (!project) {
            if (models.size >= 100)
                return;
            models.set(h.project, project = new Map());
        }
        // An unsafe provider only loses its label; the raw model usage still counts.
        const safe = safeProvider(rawProvider);
        const provider = safe && !(config?.apiKey && safe.includes(config.apiKey)) ? safe : undefined;
        const id = JSON.stringify([model, provider ?? null]);
        const item = project.get(id);
        if (!item && project.size >= 50)
            return;
        if (item)
            item.steps++;
        else
            project.set(id, { name: model, ...(provider ? { provider } : {}), steps: 1 });
    }
    function isWakaTime(value) {
        try {
            return !!value && new URL(value.apiUrl).hostname.toLowerCase() === 'api.wakatime.com';
        }
        catch {
            return false;
        }
    }
    async function refresh(project) {
        if (!config)
            return;
        const waka = isWakaTime(config);
        const key = waka ? project : '';
        let entry = cache.get(key);
        if (!entry) {
            if (cache.size >= 100)
                return;
            cache.set(key, entry = { attempted: 0, updatedAt: null, state: 'loading' });
        }
        if (entry.active || (entry.attempted && Date.now() - entry.attempted < 60000))
            return entry.active;
        const current = config;
        const version = generation;
        entry.attempted = Date.now();
        const abort = new AbortController();
        controllers.add(abort);
        const target = entry;
        target.active = (async () => {
            try {
                const base = new URL(current.apiUrl);
                if (base.username || base.password || base.search || base.hash || (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))))
                    throw new Error();
                const root = base.pathname.replace(/\/+$/, '');
                const paths = [waka ? `${root}/users/current/all_time_since_today` : `${/\/api$/i.test(root) ? root + '/v1' : root}/users/current/stats/all_time`];
                for (const path of paths) {
                    if (abort.signal.aborted)
                        throw new Error();
                    const url = new URL(base);
                    url.pathname = path;
                    if (waka)
                        url.searchParams.set('project', project);
                    const response = await fetcher(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]), headers: { Authorization: `Basic ${Buffer.from(current.apiKey).toString('base64')}` } });
                    if (abort.signal.aborted) {
                        await response.body?.cancel().catch(() => { });
                        throw new Error();
                    }
                    if (!response.ok || response.status !== 200) {
                        await response.body?.cancel().catch(() => { });
                        if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400))
                            throw new Error();
                        continue;
                    }
                    if (Number(response.headers.get('content-length')) > 262144) {
                        await response.body?.cancel().catch(() => { });
                        throw new Error();
                    }
                    const reader = response.body?.getReader();
                    if (!reader)
                        continue;
                    const chunks = [];
                    let size = 0;
                    let done = false;
                    const cancel = () => { void reader.cancel().catch(() => { }); };
                    abort.signal.addEventListener('abort', cancel, { once: true });
                    try {
                        while (true) {
                            const part = await reader.read();
                            if (part.done) {
                                done = true;
                                break;
                            }
                            size += part.value.byteLength;
                            if (size > 262144 || abort.signal.aborted)
                                throw new Error();
                            chunks.push(part.value);
                        }
                    }
                    finally {
                        abort.signal.removeEventListener('abort', cancel);
                        if (!done)
                            await reader.cancel().catch(() => { });
                        reader.releaseLock();
                    }
                    if (abort.signal.aborted)
                        throw new Error();
                    let body;
                    try {
                        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                    }
                    catch {
                        continue;
                    }
                    if (body?.data?.is_up_to_date === false)
                        continue;
                    const parsed = new Map();
                    let valid = true;
                    if (waka) {
                        const value = body?.data?.total_seconds;
                        if (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
                            continue;
                        parsed.set(project, value);
                    }
                    else {
                        const projects = body?.data?.projects;
                        if (!Array.isArray(projects) || projects.length > 1000)
                            continue;
                        for (const item of projects) {
                            if (!item || typeof item.name !== 'string' || typeof item.total_seconds !== 'number' || !Number.isFinite(item.total_seconds) || item.total_seconds < 0 || parsed.has(item.name)) {
                                valid = false;
                                break;
                            }
                            parsed.set(item.name, item.total_seconds);
                        }
                    }
                    if (!valid)
                        continue;
                    if (generation === version) {
                        target.totals = parsed;
                        target.updatedAt = Date.now();
                        target.state = 'ready';
                    }
                    return;
                }
                throw new Error();
            }
            catch {
                if (generation === version)
                    target.state = target.totals ? 'stale' : 'unavailable';
            }
        })().finally(() => { controllers.delete(abort); if (generation === version)
            target.active = undefined; });
        return target.active;
    }
    function snapshot(project) {
        const name = safeName(project) ? project : null;
        if (name)
            void refresh(name);
        const waka = isWakaTime(config);
        const entry = name ? cache.get(waka ? name : '') : undefined;
        return { ...state, project: name, allTimeSeconds: name && entry?.totals ? entry.totals.get(name) ?? 0 : null,
            allTimeState: entry?.state ?? 'unavailable', allTimeUpdatedAt: entry?.updatedAt ?? null,
            models: name ? [...(models.get(name)?.values() ?? [])].map(item => ({ ...item })).sort((a, b) => b.steps - a.steps || a.name.localeCompare(b.name) || (a.provider ?? '').localeCompare(b.provider ?? '')) : [] };
    }
    return { state, configure, record, snapshot };
}
