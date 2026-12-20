import { open, realpath, stat, lstat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { arch, platform, release } from 'node:os';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
const MAX_READ = 1024 * 1024;
const matches = (patterns, value) => patterns.some(p => { p.lastIndex = 0; return p.test(value); });
const hidden = (rule, paths) => rule === true || (Array.isArray(rule) && paths.some(path => matches(rule, path)));
const inside = (root, path) => { const rel = relative(root, path); return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel); };
async function small(path, max = 16384, boundary) {
    let handle;
    try {
        if (boundary && !inside(await realpath(boundary), await realpath(path)))
            return undefined;
        handle = await open(path, constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOFOLLOW || 0));
        const info = await handle.stat();
        if (!info.isFile() || info.size > max)
            return undefined;
        const buffer = Buffer.alloc(max + 1);
        let used = 0;
        while (used < buffer.length) {
            const result = await handle.read(buffer, used, buffer.length - used, used);
            if (!result.bytesRead)
                break;
            used += result.bytesRead;
        }
        return used > max ? undefined : buffer.subarray(0, used).toString('utf8');
    }
    catch {
        return undefined;
    }
    finally {
        await handle?.close();
    }
}
/** Resolve existing ancestors for deleted files; dangling links and non-ENOENT failures are rejected. */
async function resolvedFile(path, root) {
    const actualRoot = await realpath(root);
    let current = path;
    const missing = [];
    for (;;) {
        try {
            const info = await lstat(current);
            const actual = await realpath(current);
            if (!inside(actualRoot, actual))
                return undefined;
            if (missing.length && !(await stat(actual)).isDirectory())
                return undefined;
            if (!missing.length && !info.isSymbolicLink() && !info.isFile())
                return undefined;
            if (!missing.length && !(await stat(actual)).isFile())
                return undefined;
            return { path: resolve(actual, ...missing.reverse()), exists: missing.length === 0 };
        }
        catch (error) {
            if (error.code !== 'ENOENT')
                return undefined;
            // A dangling symlink is not a deleted path.
            try {
                await lstat(current);
                return undefined;
            }
            catch (e) {
                if (e.code !== 'ENOENT')
                    return undefined;
            }
            if (current === root || dirname(current) === current)
                return undefined;
            missing.push(basename(current));
            current = dirname(current);
        }
    }
}
async function projectInfo(directory, remote) {
    let current = resolve(directory);
    for (;;) {
        const parts = (await small(join(current, '.wakatime-project')))?.split(/\r?\n/);
        const named = parts?.[0]?.trim();
        const git = join(current, '.git');
        let gitDir;
        try {
            const info = await stat(git);
            if (info.isDirectory())
                gitDir = git;
            else if (info.isFile()) {
                const text = await small(git);
                const match = text?.match(/^gitdir:\s*(.+)\s*$/m);
                if (match)
                    gitDir = resolve(current, match[1].trim());
            }
        }
        catch { /* no git here */ }
        if (named || gitDir) {
            let project = named || basename(current);
            let branch = parts?.[1]?.trim() || undefined;
            if (gitDir) {
                const head = await small(join(gitDir, 'HEAD'));
                branch ||= head?.match(/^ref: refs\/heads\/(.+)$/m)?.[1]?.trim();
                if (remote && !named) {
                    const config = await small(join(gitDir, 'config'));
                    const url = config?.match(/\[remote\s+"origin"\][\s\S]*?\burl\s*=\s*([^\r\n]+)/)?.[1]?.trim();
                    if (url)
                        project = url.replace(/\/+$/, '').split(/[/:]/).pop()?.replace(/\.git$/, '') || project;
                }
            }
            return { project, branch };
        }
        const parent = dirname(current);
        if (parent === current)
            return {};
        current = parent;
    }
}
const languages = { '.ts': 'TypeScript', '.tsx': 'TypeScript', '.js': 'JavaScript', '.jsx': 'JavaScript', '.py': 'Python', '.rs': 'Rust', '.go': 'Go', '.json': 'JSON', '.md': 'Markdown', '.html': 'HTML', '.css': 'CSS', '.java': 'Java', '.c': 'C', '.cpp': 'C++' };
function dependencies(content) {
    const result = new Set();
    // Only bare package identifiers; never include relative paths or arbitrary string literals.
    const re = /(?:\bfrom\s*|\bimport\s*|\brequire\s*\(\s*|\bimport\s*\(\s*)['"](@[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+|[a-zA-Z0-9_-][a-zA-Z0-9._-]*)(?:\/[a-zA-Z0-9._/-]+)?['"]/g;
    for (const match of content.matchAll(re)) {
        if (match[1])
            result.add(match[1]);
        if (result.size >= 100)
            break;
    }
    return [...result];
}
export async function metadata(config, directory, file) {
    const root = resolve(directory);
    let actualRoot;
    try {
        actualRoot = await realpath(root);
        if (!(await stat(actualRoot)).isDirectory())
            return undefined;
    }
    catch {
        return undefined;
    }
    let raw = root;
    let actual = actualRoot;
    let exists = true;
    const type = file === undefined ? 'app' : 'file';
    if (file !== undefined) {
        if (!file || file.includes('\0') || /^[a-z]+:\/\//i.test(file))
            return undefined;
        raw = isAbsolute(file) ? resolve(file) : resolve(root, file);
        if (!inside(root, raw))
            return undefined;
        const resolved = await resolvedFile(raw, root);
        if (!resolved)
            return undefined;
        actual = resolved.path;
        exists = resolved.exists;
    }
    const paths = [raw, actual];
    if (paths.some(path => matches(config.exclude, path)))
        return undefined;
    if (config.include.length && !paths.some(path => matches(config.include, path)))
        return undefined;
    const info = await projectInfo(type === 'file' ? dirname(actual) : actualRoot, config.projectFromGitRemote);
    let project = info.project;
    let branch = info.branch;
    if (!project && config.excludeUnknownProject)
        return undefined;
    project ||= basename(actualRoot);
    for (const [pattern, replacement] of config.projectMap) {
        const path = paths.find(value => matches([pattern], value));
        if (path) {
            project = replacement;
            break;
        }
    }
    if (hidden(config.hideProjectNames, paths))
        project = 'HIDDEN';
    if (branch && hidden(config.hideBranchNames, paths))
        branch = 'HIDDEN';
    let entity = type === 'file' ? actual : 'OpenCode';
    const language = type === 'file' ? languages[extname(actual).toLowerCase()] : undefined;
    let lines;
    let deps;
    if (type === 'file' && exists) {
        const content = await small(actual, MAX_READ, root);
        if (content !== undefined) {
            lines = content ? content.split('\n').length : 0;
            if (language === 'TypeScript' || language === 'JavaScript') {
                const found = dependencies(content);
                if (found.length)
                    deps = found;
            }
        }
    }
    if (type === 'file' && hidden(config.hideFileNames, paths)) {
        entity = 'HIDDEN';
        deps = undefined;
    }
    return { entity, type, ...(project ? { project } : {}), ...(branch ? { branch } : {}), ...(language ? { language } : {}), ...(lines !== undefined ? { lines } : {}), ...(deps ? { dependencies: deps } : {}) };
}
export function userAgent(hostVersion, model) {
    const safe = (s) => s.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100);
    const id = model?.split('/').at(-1);
    const modelToken = id && /^[a-zA-Z][a-zA-Z0-9._-]{0,99}$/.test(id) ? safe(id).replace(/-([0-9])/, '/$1') : '';
    const os = platform() === 'win32' ? 'Windows' : platform() === 'darwin' ? 'Darwin' : platform() === 'linux' ? 'Linux' : platform();
    return `wakatime/1.0 (${safe(os)}-${safe(release())}-${safe(arch())}) node/${safe(process.versions.node)}${modelToken ? ` ${modelToken.includes('/') ? modelToken : `${modelToken}/unknown`}` : ''} opencode-cli/${safe(hostVersion)} wakacode-wakatime/0.1.0`;
}
