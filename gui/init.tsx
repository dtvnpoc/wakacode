import plugin from '@opencode/plugin';
import { parseStatus, title, allTime, lastSync, topModels, type DisplayStatus } from './status-view';

export default plugin.defineWindow(ctx => {
  const Server = ctx.GetService('Server');
  const Servers = ctx.GetService('Servers');
  const App = ctx.GetService('App');
  const Dialog = ctx.GetService('Dialog');
  const changed = ctx.CreateSignal();
  let data: DisplayStatus | undefined;
  let unavailable = false;
  let request = false;
  let generation = 0;
  const scope = () => ({ server: Servers.Current() ?? undefined, directory: App.Route().directory });
  let current = JSON.stringify(scope());

  async function refresh() {
    const options = scope();
    const key = JSON.stringify(options);
    if (key !== current) { current = key; generation++; data = undefined; unavailable = false; changed.Fire(); }
    if (request || task.signal.aborted) return;
    if (!Server.IsLive()) { data = undefined; unavailable = true; changed.Fire(); return; }
    request = true;
    const version = generation;
    try {
      const response = await Server.RpcAsync<unknown>('wakacode', 'status', {}, { ...options, timeout: 8 });
      if (task.signal.aborted || version !== generation || JSON.stringify(scope()) !== key) return;
      const payload = response.json;
      // The HTTP RPC endpoint wraps the method result in { output }.
      const output = payload && typeof payload === 'object' && 'output' in payload ? payload.output : payload;
      data = response.ok ? parseStatus(output) : undefined;
      unavailable = !data;
    } catch {
      if (version === generation) { data = undefined; unavailable = true; }
    } finally {
      request = false;
      if (!task.signal.aborted) changed.Fire();
    }
  }
  const scopeChanged = () => {
    const key = JSON.stringify(scope());
    if (key !== current) { current = key; generation++; data = undefined; unavailable = false; changed.Fire(); void refresh(); }
  };
  Servers.Changed.Connect(scopeChanged);
  App.RouteChanged.Connect(scopeChanged);
  Server.Connected.Connect(connected => {
    generation++; data = undefined; unavailable = !connected; changed.Fire();
    if (connected) void refresh();
  });
  task.spawn(async () => {
    while (!task.signal.aborted) { await refresh(); await task.wait(15); }
  });

  const open = () => { Dialog.Open('status'); void refresh(); };
  ctx.AddTitlebarItem({ id: 'status', alwaysInTitlebar: true, show: () => ({ label: title(data, unavailable), icon: 'clock', title: 'WakaCode activity' }), run: open });
  ctx.AddCommand({ id: 'activity', title: 'WakaCode: Activity', slash: { name: 'wakacode' }, run: open });
  ctx.AddDialog({ id: 'status', title: 'WakaCode', size: 'normal', render: view => {
    const s = data;
    return view.Memo('status', changed.Version(), () => (
      <col w="full" gap={14} pad={4}>
        {!s ? <text color="text-weak">{unavailable ? 'Tracking unavailable on this server.' : 'Loading tracking status…'}</text> : <col gap={12}>
          <text color="text-weak">{`Tracking: ${s.tracking} · Delivery: ${s.delivery}`}</text>
          <frame direction="col" pad={12} gap={5} fill="surface-1" border="border-weak" borderWidth={1}>
            <text color="text-weak" size={12}>{s.project ? `${s.project.slice(0,48)} · all-time` : 'Project code time all-time'}</text>
            <text size={24} weight="semibold">{allTime(s)}</text>
            <text color="text-weak" size={12}>{s.allTimeUpdatedAt === null ? 'WakaTime / Wakapi' : `Updated ${new Date(s.allTimeUpdatedAt).toLocaleTimeString()}`}</text>
          </frame>
          <col gap={5}>
            <text weight="semibold">Top models</text>
            <text color="text-weak" size={12}>Completed steps since tracker started</text>
            {s.models.length ? topModels(s).map(model => <row key={model.name} justify="between" gap={8}><text>{model.name}</text><text color="text-weak">{model.steps.toLocaleString()}</text></row>) : <text color="text-weak">No model activity yet</text>}
          </col>
          <divider />
          <row justify="between"><text color="text-weak">Queued heartbeats</text><text>{s.pending.toLocaleString()}</text></row>
          <text color="text-weak" size={12}>{`Last sync: ${lastSync(s)}`}</text>
        </col>}
        <row justify="end"><button text="Close" onPress={view.Handler(() => Dialog.Close())} /></row>
      </col>
    ));
  } });
});
