import { readFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
const defaults = [/(^|[/\\])\.git(?:[/\\]|$)/i, /(^|[/\\])(?:\.npmrc|\.netrc|\.pypirc|\.dockerconfigjson|config\.json)$/i, /(^|[/\\])\.env(?:\.[^/\\]*)?$/i, /(^|[/\\])(?:\.ssh|\.gnupg|\.aws|\.kube)(?:[/\\]|$)/i, /(^|[/\\])(?:id_rsa|id_ed25519|credentials|\.wakatime\.cfg)$/i, /\.(?:pem|key|p12|pfx)$/i];
const bool = (value, fallback = false) => {
    if (value === undefined || value === '')
        return fallback;
    if (/^(true|yes|1|on)$/i.test(value))
        return true;
    if (/^(false|no|0|off)$/i.test(value))
        return false;
    throw new Error('Invalid boolean in WakaTime configuration');
};
const patterns = (value) => {
    try {
        return (value ?? '').split(/\r?\n/).map(s => s.trim()).filter(Boolean).map(s => new RegExp(s));
    }
    catch {
        throw new Error('Invalid pattern in WakaTime configuration');
    }
};
const privacy = (value) => {
    if (!value || /^(false|no|0|off)$/i.test(value))
        return false;
    if (/^(true|yes|1|on)$/i.test(value))
        return true;
    return patterns(value);
};
async function parse(path, seen) {
    const absolute = resolve(path);
    if (seen.has(absolute) || seen.size >= 8)
        throw new Error('Invalid WakaTime configuration import');
    seen.add(absolute);
    let text;
    try {
        text = await readFile(absolute, 'utf8');
    }
    catch (e) {
        if (e.code === 'ENOENT' && seen.size === 1)
            return new Map();
        throw new Error('Unable to read WakaTime configuration');
    }
    const values = new Map();
    let section = '';
    let previous = '';
    let indentation = 0;
    for (const line of text.split(/\r?\n/)) {
        if (!line.trim() || /^\s*[#;]/.test(line))
            continue;
        const header = line.match(/^\s*\[([^\]]+)\]\s*$/);
        if (header) {
            section = header[1].toLowerCase();
            previous = '';
            continue;
        }
        const indent = line.match(/^\s*/)?.[0].length ?? 0;
        if (indent > indentation && previous) {
            values.set(previous, `${values.get(previous)}\n${line.trim()}`);
            continue;
        }
        const entry = line.match(/^\s*([^=:]+?)\s*[=:]\s*(.*)$/);
        if (!entry)
            throw new Error('Invalid WakaTime configuration');
        if (section === 'projectmap') {
            const current = values.get('projectmap') || '';
            values.set('projectmap', `${current}\n${entry[1].trim()}=${entry[2].trim()}`);
            previous = '';
            continue;
        }
        if (section !== 'settings') {
            previous = '';
            continue;
        }
        previous = entry[1].trim().toLowerCase();
        indentation = indent;
        values.set(previous, entry[2].trim());
    }
    const imported = values.get('import_cfg');
    if (imported) {
        const expanded = imported.replace(/^~(?=$|[/\\])/, homedir());
        const base = await parse(isAbsolute(expanded) ? expanded : resolve(dirname(absolute), expanded), seen);
        for (const [key, value] of values)
            base.set(key, value);
        return base;
    }
    return values;
}
const optionKeys = new Set(['api_key', 'api_url', 'hostname', 'heartbeat_frequency', 'offline', 'debug', 'subscription_plan', 'include', 'exclude', 'hide_file_names', 'hide_project_names', 'hide_branch_names', 'exclude_unknown_project', 'project_from_git_remote', 'projectmap']);
/** Plugin options use `.wakatime.cfg` setting names. Errors never include option values. */
function fromOptions(options) {
    const values = new Map();
    for (const [key, value] of Object.entries(options)) {
        if (!optionKeys.has(key))
            throw new Error(`Unsupported WakaCode plugin option: ${/^[\w.-]{1,64}$/.test(key) ? key : '(invalid name)'}`);
        if (value === undefined || value === null)
            continue;
        if (key === 'projectmap') {
            if (typeof value !== 'object' || Array.isArray(value) || Object.values(value).some(name => typeof name !== 'string'))
                throw new Error('Invalid WakaCode projectmap option');
            values.set(key, Object.entries(value).map(([pattern, name]) => `${pattern}=${name}`).join('\n'));
        }
        else if (Array.isArray(value) && ['include', 'exclude', 'hide_file_names', 'hide_project_names', 'hide_branch_names'].includes(key) && value.every(item => typeof item === 'string')) {
            values.set(key, value.join('\n'));
        }
        else if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) {
            values.set(key, String(value));
        }
        else
            throw new Error(`Invalid WakaCode plugin option: ${key}`);
    }
    if (!values.get('api_key')?.trim())
        throw new Error('WakaCode plugin options require api_key');
    return values;
}
/** Non-empty plugin options replace `.wakatime.cfg` and `WAKATIME_API_KEY` entirely. */
export async function loadConfig(options = {}) {
    const configured = Object.keys(options).length > 0;
    const seenPaths = new Set();
    const values = configured ? fromOptions(options) : await parse(join(process.env.WAKATIME_HOME || homedir(), '.wakatime.cfg'), seenPaths);
    const apiKey = ((configured ? undefined : process.env.WAKATIME_API_KEY) || values.get('api_key') || '').trim();
    if (!apiKey)
        return undefined;
    for (const key of ['include_only_with_project_file', 'exclude_git_submodules', 'hide_dependencies', 'hide_project_folder', 'entity_obfuscation']) {
        if (values.has(key) && !/^(false|no|0|off|)$/i.test(values.get(key)))
            throw new Error('Unsupported privacy setting in WakaTime configuration');
    }
    let apiUrl;
    try {
        const url = new URL(values.get('api_url') || 'https://api.wakatime.com/api/v1');
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
            throw new Error();
        if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
            throw new Error();
        url.pathname = url.pathname.replace(/\/+$/, '');
        if (!/\/api(?:\/v1)?$/i.test(url.pathname))
            url.pathname += '/api/v1';
        apiUrl = url.toString().replace(/\/$/, '');
    }
    catch {
        throw new Error('Invalid WakaTime API URL');
    }
    const minutes = Number(values.get('heartbeat_frequency') || '2');
    if (!Number.isFinite(minutes) || minutes < 0.1 || minutes > 60)
        throw new Error('Invalid WakaTime heartbeat frequency');
    const projectMap = [];
    for (const line of (values.get('projectmap') || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean)) {
        const split = line.indexOf('=');
        if (split < 1)
            throw new Error('Invalid WakaTime project map');
        try {
            projectMap.push([new RegExp(line.slice(0, split).trim()), line.slice(split + 1).trim()]);
        }
        catch {
            throw new Error('Invalid WakaTime project map');
        }
    }
    const importedPaths = [...seenPaths];
    const policy = { machine: values.get('hostname') || hostname(), include: patterns(values.get('include')), exclude: [...defaults, ...patterns(values.get('exclude')), ...importedPaths.map(path => new RegExp(`^${path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, process.platform === 'win32' ? 'i' : ''))],
        hideFileNames: privacy(values.get('hide_file_names')), hideProjectNames: privacy(values.get('hide_project_names')),
        hideBranchNames: privacy(values.get('hide_branch_names')), excludeUnknownProject: bool(values.get('exclude_unknown_project')),
        projectMap, projectFromGitRemote: bool(values.get('project_from_git_remote')) };
    const privacyFingerprint = createHash('sha256').update(JSON.stringify(policy, (_key, value) => value instanceof RegExp ? { source: value.source, flags: value.flags } : value)).digest('hex');
    return { apiKey, apiUrl, intervalMs: minutes * 60000, offline: bool(values.get('offline'), true), debug: bool(values.get('debug')), subscriptionPlan: values.get('subscription_plan') || undefined, ...policy, privacyFingerprint };
}
