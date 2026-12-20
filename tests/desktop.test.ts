import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import * as helpers from '../gui/status-view.js';

test('relative timestamps represent elapsed time, including clock skew and missing data', () => {
  const now = 1_800_000_000_000;
  const cases = [[0, 'just now'], [59, 'just now'], [60, '1m ago'], [3599, '59m ago'], [3600, '1h ago'], [86400, '1d ago'], [-60, 'just now']] as const;
  for (const [seconds, label] of cases) assert.equal(helpers.relativeTime(now - seconds * 1000, now), label);
  assert.equal(helpers.relativeTime(null, now), 'Not yet');
});

// Execute the actual TSX contributions with a small host stub, without loading Desktop or a real account.
test('Desktop titlebar, sidebar and dialog follow the viewed project without interaction', async () => {
  const source = readFileSync('gui/init.tsx', 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, jsx: ts.JsxEmit.React,
    jsxFactory: '__rune_jsx', esModuleInterop: true,
  }, fileName: 'init.tsx' });
  const display: helpers.DisplayStatus = {
    tracking: 'ready', delivery: 'synced', pending: 0, project: 'discord_sb_nf',
    lastSync: Date.now() - 60000, allTimeUpdatedAt: Date.now(), allTimeSeconds: 480,
    allTimeState: 'ready', models: [{ name: 'subq-savant-1.4-free', provider: 'subq', steps: 2 }],
  };
  let connected!: (live: boolean) => void;
  let routeChanged!: () => void;
  let routedChanged!: () => void;
  let directory = '/example';
  let routed = { directory, serverId: 'local' };
  let completeRequest: (() => void) | undefined;
  let holdRequest = false;
  const requests: { directory?: string; server?: string }[] = [];
  let open = '';
  let live = true;
  const signal = { Connect() {} };
  const services: Record<string, unknown> = {
    App: { Route: () => ({ kind: 'session', directory }), RouteChanged: { Connect(fn: typeof routeChanged) { routeChanged = fn; } } },
    Servers: { Current: () => 'local', Changed: signal },
    Sessions: { Routed: () => routed, RoutedChanged: { Connect(fn: typeof routedChanged) { routedChanged = fn; } } },
    Server: { IsLive: () => live, Connected: { Connect(fn: typeof connected) { connected = fn; } },
      RpcAsync: async (_id: string, _method: string, _input: unknown, options: { directory?: string; server?: string }) => {
        requests.push(options);
        const output = options.directory === '/example' ? display : options.directory === '/multi' ? multiModelDisplay : { ...display, project: 'next', allTimeSeconds: 3180 };
        if (holdRequest) await new Promise<void>(resolve => { completeRequest = resolve; });
        return { ok: true, json: { output } };
      } },
    Dialog: { Open: (id: string) => { open = id; }, Close: () => { open = ''; } },
  };
  type Contribution = { id: string; at?: string; render: (view: unknown, props: unknown) => unknown };
  const slots: Contribution[] = [], dialogs: Contribution[] = [];
  let version = 0;
  const ctx = {
    GetService: (name: string) => services[name], CreateSignal: () => ({ Fire() { version++; }, Version: () => version }),
    AddSlot: (slot: Contribution) => { slots.push(slot); return { Refresh() {} }; },
    AddDialog: (dialog: Contribution) => dialogs.push(dialog), AddCommand() {},
  };
  const sandbox = {
    exports: {}, require: (name: string) => {
      if (name === '@opencode/plugin') return { defineWindow: (setup: (context: unknown) => void) => setup(ctx) };
      if (name === './status-view') return helpers;
      throw new Error(`Unexpected import ${name}`);
    },
    task: { signal: new AbortController().signal, spawn: (fn: () => void) => fn(), defer: (fn: () => void) => queueMicrotask(fn), wait: () => new Promise(() => {}) },
    __rune_jsx: (tag: unknown, props: unknown, ...children: unknown[]) => typeof tag === 'function' ? tag(props) : { tag, props, children },
  };
  runInNewContext(outputText, sandbox);
  await new Promise(resolve => setImmediate(resolve));
  const memo = new Map<string, { version: unknown; node: unknown }>();
  const view = { Memo: (key: string, v: unknown, fn: () => unknown) => {
    if (memo.has(key) && memo.get(key)?.version === v) return memo.get(key)?.node;
    const node = fn(); memo.set(key, { version: v, node }); return node;
  }, Handler: (fn: unknown) => fn };
  const sidebar = slots.find(s => s.at?.startsWith('sidebar.'));
  const titlebar = slots.find(s => s.at === 'titlebar.end');
  assert.ok(sidebar);
  assert.ok(titlebar);
  const props = () => ({ server: routed.serverId, directory: routed.directory });
  const render = (item: Contribution) => JSON.stringify(item.render(view, props()) ?? null);
  assert.match(render(sidebar), /8m/);
  assert.match(render(titlebar), /8m/);
  holdRequest = true;
  type Node = { props?: { onPress?: () => void }; children?: Node[] };
  const press = (node: Node): boolean => {
    if (node?.props?.onPress) { node.props.onPress(); return true; }
    return node?.children?.some(press) ?? false;
  };
  assert.ok(press(titlebar.render(view, props()) as Node));
  assert.equal(open, dialogs[0]!.id);
  const detail = render(dialogs[0]!);
  assert.match(detail, /discord_sb_nf/);
  assert.match(detail, /subq-savant-1\.4-free \(subq\)/);
  const parsed = helpers.parseStatus({ ...display, models: [{ name: 'gpt-5', provider: 'openai', steps: 4 }, { name: 'gpt-5', provider: 'azure', steps: 3 }, { name: 'legacy', steps: 2 }] });
  assert.ok(parsed);
  const ranked = helpers.allModels(parsed);
  assert.deepEqual(ranked.map((m: { name: string }) => m.name), ['gpt-5 (openai)', 'gpt-5 (azure)', 'legacy']);
  assert.equal(new Set(ranked.map((m: { key: string }) => m.key)).size, 3);
  assert.equal(helpers.parseStatus({ ...display, models: [{ name: 'gpt-5', provider: 'https://secret.invalid', steps: 1 }] }), undefined);
  assert.match(detail, /Last sync: 1m ago/);
  assert.doesNotMatch(detail, /\d{4}-\d\d-\d\dT|tokens/i);
  // The routed session changes first, while the route and server selection still point to the old project.
  routed = { directory: '/next', serverId: 'remote' };
  routedChanged();
  assert.doesNotMatch(render(titlebar), /8m/);
  assert.doesNotMatch(render(sidebar), /discord_sb_nf|8m/);
  holdRequest = false;
  assert.ok(completeRequest);
  completeRequest();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.at(-1)?.directory, '/next');
  assert.equal(requests.at(-1)?.server, 'remote');
  assert.match(render(titlebar), /53m/);
  assert.match(render(dialogs[0]!), /53m/);
  directory = '/next';
  routeChanged();
  assert.match(JSON.stringify(sidebar.render(view, { server: 'remote', directory })), /53m/);
  // The titlebar's rendered session can lead the route events. It must stay visible
  // with a loading label instead of either hiding or showing the previous project.
  const oldProps = { server: 'local', directory: '/example' };
  const duringSwitch = JSON.stringify(titlebar.render(view, oldProps));
  assert.match(duringSwitch, /WakaCode: Loading/);
  assert.doesNotMatch(duringSwitch, /53m/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.at(-1)?.directory, '/example');
  assert.match(JSON.stringify(titlebar.render(view, oldProps)), /8m/);
  assert.match(render(dialogs[0]!), /8m/);
  // Test scrolling list with > 5 models
  const multiModelDisplay: helpers.DisplayStatus = {
    ...display,
    project: 'multi-proj',
    models: [
      { name: 'model-a', provider: 'prov-a', steps: 10 },
      { name: 'model-b', provider: 'prov-b', steps: 9 },
      { name: 'model-c', provider: 'prov-c', steps: 8 },
      { name: 'model-d', provider: 'prov-d', steps: 7 },
      { name: 'model-e', provider: 'prov-e', steps: 6 },
      { name: 'model-f', provider: 'prov-f', steps: 5 },
    ],
  };
  directory = '/multi';
  routed = { directory, serverId: 'local' };
  routeChanged();
  await new Promise(resolve => setImmediate(resolve));
  const multiDetail = render(dialogs[0]!);
  assert.match(multiDetail, /"scrollY":true/);
  let previous = -1;
  for (const model of multiModelDisplay.models) {
    const index = multiDetail.indexOf(`${model.name} (${model.provider})`);
    assert.ok(index > previous);
    previous = index;
  }
  assert.equal(helpers.topModels(multiModelDisplay).length, 5);

  live = false;
  connected(false);
  assert.match(render(titlebar), /Unavailable/);
  assert.doesNotMatch(render(dialogs[0]!), /8m/);
});
