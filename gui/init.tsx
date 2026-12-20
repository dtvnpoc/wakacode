import plugin from '@opencode/plugin';
import { parseStatus, allTime, lastSync, allModels, relativeTime, type DisplayStatus } from './status-view';

function trackingLabel(s: DisplayStatus | undefined, unavailable: boolean): string {
  if (unavailable) return 'Unavailable';
  if (!s || s.tracking === 'starting') return 'Loading…';
  if (s.tracking === 'disabled') return 'Off';
  if (s.tracking === 'error') return 'Error';
  if (s.delivery === 'retrying') return 'Retrying';
  if (s.delivery === 'syncing') return 'Syncing';
  return 'Active';
}

export default plugin.defineWindow(ctx => {
  const Server = ctx.GetService('Server');
  const Servers = ctx.GetService('Servers');
  const App = ctx.GetService('App');
  const Sessions = ctx.GetService('Sessions');
  const Dialog = ctx.GetService('Dialog');
  const changed = ctx.CreateSignal();
  let data: DisplayStatus | undefined;
  let unavailable = false;
  let request = false;
  let generation = 0;
  const routeScope = () => {
    const route = App.Route();
    const session = route.kind === 'session' ? Sessions.Routed() : null;
    return {
      server: session?.serverId ?? route.server ?? Servers.Current() ?? undefined,
      directory: session?.directory ?? route.directory,
    };
  };
  type Scope = ReturnType<typeof routeScope>;
  let active = routeScope();
  let current = JSON.stringify(active);
  const notify = () => changed.Fire();
  const selectScope = (next: Scope) => {
    const key = JSON.stringify(next);
    if (key === current) return;
    active = next; current = key; generation++;
    data = undefined; unavailable = false; notify();
    void refresh();
  };

  async function refresh() {
    const options = active;
    const key = current;
    if (request || task.signal.aborted) return;
    if (!options.directory || !Server.IsLive()) { data = undefined; unavailable = true; notify(); return; }
    request = true;
    const version = generation;
    try {
      const response = await Server.RpcAsync<unknown>('wakacode', 'status', {}, { ...options, timeout: 8 });
      if (task.signal.aborted || version !== generation || current !== key) return;
      const payload = response.json;
      const output = payload && typeof payload === 'object' && 'output' in payload ? payload.output : payload;
      data = response.ok ? parseStatus(output) : undefined;
      unavailable = !data;
    } catch {
      if (version === generation) { data = undefined; unavailable = true; }
    } finally {
      request = false;
      if (!task.signal.aborted) {
        if (version !== generation || current !== key) void refresh();
        else notify();
      }
    }
  }
  const scopeChanged = () => selectScope(routeScope());
  const open = () => { Dialog.Open('status'); void refresh(); };
  ctx.AddSlot({
    id: 'wakacode.titlebar',
    at: 'titlebar.end',
    render: (view, props) => {
      const route = routeScope();
      const next = { server: props.server ?? route.server, directory: props.directory ?? route.directory };
      const key = JSON.stringify(next);
      const matches = key === current;
      if (!matches) task.defer(() => selectScope(next));
      const label = matches ? allTime(data, unavailable) : 'Loading…';
      return view.Memo('titlebar', `${changed.Version()}:${key}`, () => (
        <row align="center" gap={6} px={6} onPress={view.Handler(open)}>
          <icon size={13} color="accent">clock</icon>
          <text weight="semibold" size={12}>{`WakaCode: ${label}`}</text>
        </row>
      ));
    }
  });
  Servers.Changed.Connect(scopeChanged);
  App.RouteChanged.Connect(scopeChanged);
  Sessions.RoutedChanged.Connect(scopeChanged);
  Server.Connected.Connect(connected => {
    generation++; data = undefined; unavailable = !connected; notify();
    if (connected) void refresh();
  });
  task.spawn(async () => {
    while (!task.signal.aborted) { await refresh(); await task.wait(15); }
  });
  ctx.AddCommand({ id: 'activity', title: 'WakaCode: Activity', slash: { name: 'wakacode' }, run: open });

  ctx.AddSlot({
    id: 'wakacode.sidebar',
    at: 'sidebar.footer',
    render: (view, props) => {
      if ((props.server && props.server !== active.server) || (props.directory && props.directory !== active.directory)) {
        return null;
      }
      const s = data;
      const labelText = trackingLabel(s, unavailable);

      return view.Memo('sidebar', changed.Version(), () => (
        <col w="full" pad={8} gap={2}>
          <row justify="between" align="center" onPress={view.Handler(open)}>
            <row align="center" gap={6}>
              <icon size={13} color="accent">clock</icon>
              <text weight="semibold" size={12}>WakaCode</text>
            </row>
            <text color="text-weak" size={11}>{labelText}</text>
          </row>
          {s && s.project ? (
            <row justify="between" align="center" onPress={view.Handler(open)}>
              <text color="text-weak" size={11}>{s.project.length > 22 ? s.project.slice(0, 21) + '…' : s.project}</text>
              <text weight="semibold" size={11}>{allTime(s)}</text>
            </row>
          ) : null}
        </col>
      ));
    }
  });

  ctx.AddDialog({
    id: 'status',
    title: 'WakaCode Activity',
    size: 'normal',
    render: view => {
      const s = data;
      return view.Memo('status', changed.Version(), () => {
        const models = s ? allModels(s) : [];
        const maxSteps = models.length ? Math.max(...models.map(m => m.steps), 1) : 1;
        const statusLabel = trackingLabel(s, unavailable);

        return (
          <col w="full" gap={12} pad={16}>
            {/* Header banner */}
            <row justify="between" align="center">
              <row align="center" gap={8}>
                <icon size={16} color="accent">clock</icon>
                <text weight="semibold" size={14}>
                  {s?.project ? s.project : 'WakaCode Activity'}
                </text>
              </row>
              <text color="text-weak" size={11} weight="semibold">
                {statusLabel}
              </text>
            </row>

            {!s ? (
              <col pad={24} align="center" gap={8}>
                <text color="text-weak">{unavailable ? 'Tracking unavailable on this server or project scope.' : 'Loading active tracking status & code times…'}</text>
              </col>
            ) : (
              <col gap={12}>
                <col pad={14} gap={4} fill="surface-1">
                  <text color="text-weak" size={12}>All-time coding time</text>
                  <text size={28} weight="semibold">{allTime(s)}</text>
                  {s.allTimeUpdatedAt !== null ? <text color="text-weak" size={11}>{`Updated ${relativeTime(s.allTimeUpdatedAt)}`}</text> : null}
                </col>

                {/* Model rankings */}
                <col gap={6}>
                  <row justify="between" align="center">
                    <text weight="semibold" size={12}>Models</text>
                    <text color="text-weak" size={11}>Steps</text>
                  </row>
                  {models.length ? (
                    <col maxH={184} scrollY w="full">
                      <col gap={4}>
                        {models.map(model => {
                          const pct = Math.round((model.steps / maxSteps) * 100);
                          return (
                            <col key={model.key} pad={6} fill="surface-1" gap={3}>
                              <row justify="between" align="center">
                                <text weight="medium" size={11}>{model.name}</text>
                                <text color="text-weak" size={11}>{model.steps.toLocaleString()}</text>
                              </row>
                              {models.length > 1 ? (
                                <row h={3} w="full" fill="surface-2">
                                  <row h={3} w={`${pct}%`} fill="accent" />
                                </row>
                              ) : null}
                            </col>
                          );
                        })}
                      </col>
                    </col>
                  ) : (
                    <text color="text-weak" size={12}>No model completion activity recorded yet.</text>
                  )}
                </col>

                {/* Footer sync & queue */}
                <row justify="between" align="center" pad={8} fill="surface-1">
                  <text color="text-weak" size={11}>{`Last sync: ${lastSync(s)}`}</text>
                  <text color="text-weak" size={11}>{s.pending === 0 ? 'Queue empty' : `${s.pending} queued`}</text>
                </row>
              </col>
            )}

            <row justify="end" gap={8}>
              <button text="Close" onPress={view.Handler(() => Dialog.Close())} />
            </row>
          </col>
        );
      });
    }
  });
});
