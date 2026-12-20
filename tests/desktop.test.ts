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
test('Desktop sidebar and dialog share project activity and clear it on disconnect', async () => {
  const source = readFileSync('gui/init.tsx', 'utf8');
  const { outputText } = ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, jsx: ts.JsxEmit.React,
    jsxFactory: '__rune_jsx', esModuleInterop: true,
  }, fileName: 'init.tsx' });
  const display: helpers.DisplayStatus = {
    tracking: 'ready', delivery: 'synced', pending: 0, project: 'discord_sb_nf',
    lastSync: Date.now() - 60000, allTimeUpdatedAt: Date.now(), allTimeSeconds: 480,
    allTimeState: 'ready', models: [{ name: 'subq-savant-1.4-free', steps: 2 }],
  };
  let connected!: (live: boolean) => void;
  let routeChanged!: () => void;
  let routedChanged!: () => void;
  let directory = '/example';
  let routed = { directory, serverId: 'local' };
  let titlebarLabel = '';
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
        const output = options.directory === '/example' ? display : { ...display, project: 'next', allTimeSeconds: 3180 };
        if (holdRequest) await new Promise<void>(resolve => { completeRequest = resolve; });
        return { ok: true, json: { output } };
      } },
    Dialog: { Open: (id: string) => { open = id; }, Close: () => { open = ''; } },
  };
  type Contribution = { id: string; at?: string; render: (view: unknown, props: unknown) => unknown; run: () => void; show: () => { label: string } };
  const slots: Contribution[] = [], dialogs: Contribution[] = [], buttons: Contribution[] = [];
  const ctx = {
    GetService: (name: string) => services[name], CreateSignal: () => ({ Fire() {}, Version: () => 1 }),
    AddSlot: (slot: Contribution) => slots.push(slot), AddTitlebarItem: (item: Contribution) => {
      buttons.push(item);
      titlebarLabel = item.show().label;
      return { Refresh: () => { titlebarLabel = item.show().label; } };
    },
    AddDialog: (dialog: Contribution) => dialogs.push(dialog), AddCommand() {},
  };
  const sandbox = {
    exports: {}, require: (name: string) => {
      if (name === '@opencode/plugin') return { defineWindow: (setup: (context: unknown) => void) => setup(ctx) };
      if (name === './status-view') return helpers;
      throw new Error(`Unexpected import ${name}`);
    },
    task: { signal: new AbortController().signal, spawn: (fn: () => void) => fn(), wait: () => new Promise(() => {}) },
    __rune_jsx: (tag: unknown, props: unknown, ...children: unknown[]) => typeof tag === 'function' ? tag(props) : { tag, props, children },
  };
  runInNewContext(outputText, sandbox);
  await new Promise(resolve => setImmediate(resolve));
  const view = { Memo: (_key: string, _version: unknown, fn: () => unknown) => fn(), Handler: (fn: unknown) => fn };
  const sidebar = slots.find(s => s.at?.startsWith('sidebar.'));
  assert.ok(sidebar);
  const render = (item: Contribution) => JSON.stringify(item.render(view, { server: 'local', directory }) ?? null);
  assert.match(render(sidebar), /8m/);
  assert.match(titlebarLabel, /8m/);
  holdRequest = true;
  buttons[0]!.run();
  assert.equal(open, dialogs[0]!.id);
  const detail = render(dialogs[0]!);
  assert.match(detail, /discord_sb_nf/);
  assert.match(detail, /subq-savant-1.4-free/);
  assert.match(detail, /Last sync: 1m ago/);
  assert.doesNotMatch(detail, /\d{4}-\d\d-\d\dT|tokens/i);
  // The routed session changes first, while the route and server selection still point to the old project.
  routed = { directory: '/next', serverId: 'remote' };
  routedChanged();
  assert.doesNotMatch(titlebarLabel, /8m/);
  assert.doesNotMatch(render(sidebar), /discord_sb_nf|8m/);
  holdRequest = false;
  assert.ok(completeRequest);
  completeRequest();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(requests.at(-1)?.directory, '/next');
  assert.equal(requests.at(-1)?.server, 'remote');
  assert.match(titlebarLabel, /53m/);
  assert.match(render(dialogs[0]!), /53m/);
  directory = '/next';
  routeChanged();
  assert.match(JSON.stringify(sidebar.render(view, { server: 'remote', directory })), /53m/);
  live = false;
  connected(false);
  assert.doesNotMatch(titlebarLabel, /53m/);
  assert.doesNotMatch(render(dialogs[0]!), /53m/);
});
