import { Plugin } from '@opencode/plugin/tui';
import { createSignal, Show } from 'solid-js';
import { WakaCode } from './rpc.ts';
import { parseStatus, title, allTime, lastSync, topModels, type DisplayStatus } from '../gui/status-view.ts';

export default Plugin.define({
  id: 'wakacode.tui',
  setup(context) {
    const rpc = context.client.rpc(WakaCode);
    const [data, setData] = createSignal<DisplayStatus>();
    const [unavailable, setUnavailable] = createSignal(false);
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let request: AbortController | undefined;

    async function refresh() {
      if (stopped || request) return;
      clearTimeout(timer);
      const controller = new AbortController();
      request = controller;
      const timeout = setTimeout(() => controller.abort(), 8000);
      try {
        const location = context.location ?? context.data.location.default();
        const value = parseStatus(await rpc.status({}, { location, signal: controller.signal }));
        if (!stopped) { setData(value); setUnavailable(!value); }
      } catch {
        if (!stopped) { setData(undefined); setUnavailable(true); }
      } finally {
        clearTimeout(timeout);
        request = undefined;
        if (!stopped) { timer = setTimeout(() => void refresh(), 15000); timer.unref?.(); }
      }
    }
    const Indicator = () => <text fg={context.theme.text.muted}>{title(data(), unavailable())}</text>;
    const Detail = () => (
      <box flexDirection="column" gap={1} padding={1}>
        <text fg={context.theme.text.base}>WakaCode</text>
        <Show when={data()} fallback={<text fg={context.theme.text.muted}>{unavailable() ? 'Tracking unavailable on this server.' : 'Loading tracking status…'}</text>}>
          {s => <box flexDirection="column" gap={1}>
            <text fg={context.theme.text.muted}>{`Tracking: ${s().tracking} · Delivery: ${s().delivery}`}</text>
            <box flexDirection="column">
              <text fg={context.theme.text.muted}>{s().project ? `${s().project!.slice(0,40)} · all-time` : 'Project code time all-time'}</text>
              <text fg={context.theme.text.base}>{allTime(s())}</text>
            </box>
            <box flexDirection="column">
              <text fg={context.theme.text.base}>Top models</text>
              <text fg={context.theme.text.muted}>Completed steps since tracker started</text>
              <Show when={s().models.length} fallback={<text fg={context.theme.text.muted}>No model activity yet</text>}>
                {topModels(s()).map(model => <box flexDirection="row" justifyContent="space-between" gap={1}><text flexShrink={1} minWidth={0} wrapMode="word" fg={context.theme.text.base}>{model.name}</text><text flexShrink={0} fg={context.theme.text.muted}>{model.steps.toLocaleString()}</text></box>)}
              </Show>
            </box>
            <box flexDirection="column">
              <text fg={context.theme.text.base}>{`Queued heartbeats: ${s().pending.toLocaleString()}`}</text>
              <text fg={context.theme.text.muted}>{`Last sync: ${lastSync(s())}`}</text>
            </box>
          </box>}
        </Show>
      </box>
    );
    const slots = [
      context.ui.slot({ append: 'home.footer.status', render: () => <Indicator /> }),
      context.ui.slot({ append: 'prompt.footer.status', render: () => <Indicator /> }),
      context.ui.slot({ append: 'sidebar.content', render: () => <Detail /> })
    ];
    context.keymap.layer(() => ({ mode: 'global', commands: [{ id: 'wakacode.activity', title: 'WakaCode: Activity', group: 'WakaCode', palette: true, slash: { name: 'wakacode' }, run: () => { context.ui.dialog.show(() => <Detail />); context.ui.dialog.set({ size: 'medium' }); void refresh(); } }] }));
    void refresh();
    return () => { stopped = true; clearTimeout(timer); request?.abort(); for (const dispose of slots) dispose(); };
  },
});
