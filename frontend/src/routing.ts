import type { Backend, Core, Listener, Node, State } from "./types";
import type { Channel } from "./topology";

export const uid = () => crypto.randomUUID();
export const nodeCore = (state: State, node: Node) =>
  state.cores.find((c) => c.id === node.core_id) || null;
export function poolSnapshot(core: Core | null, backends: Backend[]) {
  const ids = new Set(
    core?.listeners.flatMap((l) => l.routes.map((r) => r.backend_id)) || [],
  );
  return backends.filter((b) => ids.has(b.id));
}
export async function saveRouting(
  node: Node,
  original: Core | null,
  backends: Backend[],
  listeners: Listener[],
  changes: Backend[] = [],
) {
  const pools = new Map(poolSnapshot(original, backends).map((b) => [b.id, b]));
  for (const b of changes) pools.set(b.id, b);
  const ids = new Set(
    listeners.flatMap((l) => l.routes.map((r) => r.backend_id)),
  );
  const response = await fetch(
    `/api/node-routing/${encodeURIComponent(node.id)}`,
    {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Vexus-Request": "panel",
      },
      body: JSON.stringify({
        original_core: original,
        original_backends: poolSnapshot(original, backends),
        listeners,
        backends: [...pools.values()].filter((b) => ids.has(b.id)),
      }),
    },
  );
  if (!response.ok) {
    const result = await response.json();
    throw new Error(
      typeof result.detail === "string"
        ? result.detail
        : JSON.stringify(result.detail),
    );
  }
  return (await response.json()) as { core: Core; backends: Backend[] };
}
export function channelFor(
  state: State,
  nodeID: string,
  listenerID: string,
): Channel | null {
  const node = state.nodes.find((n) => n.id === nodeID);
  const core = node && nodeCore(state, node);
  const listener = core?.listeners.find((l) => l.id === listenerID);
  return node && core && listener
    ? { id: `${node.id}/${listener.id}`, node, core, listener }
    : null;
}
