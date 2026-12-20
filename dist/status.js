export function createStatus(fetcher = fetch) {
    const state = { tracking: 'starting', delivery: 'idle', pending: 0, lastSync: null };
    let config;
    let attempted = 0;
    let active;
    let generation = 0;
    let controller;
    let totals;
    let updatedAt = null;
    let todayState = 'loading';
    const models = new Map();
    function safeName(value) {
        return typeof value === 'string' && value.length > 0 && value.length <= 200 && !/[\\/\x00-\x1f]/.test(value) && (!config?.apiKey || !value.includes(config.apiKey));
    }
    function configure(value) {
        controller?.abort();
        controller = undefined;
        config = value;
        generation++;
        attempted = 0;
        active = undefined;
        totals = undefined;
        updatedAt = null;
        todayState = value ? 'loading' : 'unavailable';
        models.clear();
    }
    function record(h) {
        const model = h.ai_model;
        if (!safeName(h.project) || typeof model !== 'string' || model.length > 200 || !/^[\w.-]+(?:\/[\w.-]+)?$/.test(model) || (config?.apiKey && model.includes(config.apiKey)) || !('ai_input_tokens' in h || 'ai_output_tokens' in h || 'ai_cached_input_tokens' in h))
            return;
        let project = models.get(h.project);
        if (!project) {
            if (models.size >= 100)
                return;
            models.set(h.project, project = new Map());
        }
        if (!project.has(model) && project.size >= 50)
            return;
        project.set(model, (project.get(model) ?? 0) + 1);
    }
    async function refresh() {
        if (!config || active || (attempted && Date.now() - attempted < 60000))
            return active;
        const current = config;
        const version = generation;
        attempted = Date.now();
        const abort = controller = new AbortController();
        active = (async () => {
            try {
                const base = new URL(current.apiUrl);
                if (base.username || base.password || base.search || base.hash || (base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))))
                    throw new Error();
                const root = base.pathname.replace(/\/+$/, '');
                const paths = base.hostname.toLowerCase() === 'api.wakatime.com' ? [`${root}/users/current/status_bar/today`, `${root}/users/current/stats/today`] : [`${root}/users/current/statusbar/today`, `${root}/users/current/status_bar/today`, `${/\/api$/i.test(root) ? root + '/v1' : root}/users/current/stats/today`];
                for (const path of paths) {
                    if (abort.signal.aborted)
                        throw new Error();
                    const url = new URL(base);
                    url.pathname = path;
                    const response = await fetcher(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.any([abort.signal, AbortSignal.timeout(10000)]), headers: { Authorization: `Basic ${Buffer.from(current.apiKey).toString('base64')}` } });
                    if (abort.signal.aborted) {
                        await response.body?.cancel().catch(() => { });
                        throw new Error();
                    }
                    if (!response.ok) {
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
                    const projects = body?.data?.projects;
                    if (!Array.isArray(projects) || projects.length > 1000)
                        continue;
                    const parsed = new Map();
                    let valid = true;
                    for (const item of projects) {
                        if (!item || typeof item.name !== 'string' || typeof item.total_seconds !== 'number' || !Number.isFinite(item.total_seconds) || item.total_seconds < 0 || parsed.has(item.name)) {
                            valid = false;
                            break;
                        }
                        parsed.set(item.name, item.total_seconds);
                    }
                    if (!valid)
                        continue;
                    if (generation === version) {
                        totals = parsed;
                        updatedAt = Date.now();
                        todayState = 'ready';
                    }
                    return;
                }
                throw new Error();
            }
            catch {
                if (generation === version)
                    todayState = totals ? 'stale' : 'unavailable';
            }
        })().finally(() => { if (generation === version) {
            active = undefined;
            controller = undefined;
        } });
        return active;
    }
    function snapshot(project) {
        const name = safeName(project) ? project : null;
        if (name)
            void refresh();
        return { ...state, project: name, todaySeconds: name && totals ? totals.get(name) ?? 0 : null,
            todayState: name ? todayState : 'unavailable', todayUpdatedAt: name ? updatedAt : null,
            models: name ? [...(models.get(name) ?? new Map())].map(([name, steps]) => ({ name, steps })).sort((a, b) => b.steps - a.steps || a.name.localeCompare(b.name)) : [] };
    }
    return { state, configure, record, snapshot };
}
