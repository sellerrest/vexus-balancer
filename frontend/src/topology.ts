import type {
  Backend,
  Core,
  Listener,
  Node,
  State,
  Target,
  TargetStatus,
} from "./types";

export type Channel = {
  id: string;
  node: Node;
  core: Core;
  listener: Listener;
};
export type Health = "up" | "down" | "paused" | "unknown";
export const domains = (sni: string) => sni.split(/[\s,;]+/).filter(Boolean);
export const domainLabel = (sni: string) =>
  domains(sni)
    .map((d) => (d === "*" ? "Любой SNI" : d))
    .join(", ") || "Любой SNI";
export const routeLabel = (
  listener: Listener,
  route: Listener["routes"][number],
) =>
  listener.mode === "l4-port"
    ? `Прямой ${listener.protocol.toUpperCase()}`
    : domainLabel(route.sni);
export function splitAddress(address: string): [string, string] {
  const i = address.lastIndexOf(":");
  return i < 0
    ? [address, ""]
    : [address.slice(0, i).replace(/^\[|\]$/g, ""), address.slice(i + 1)];
}
export function targetAddress(host: string, port: string) {
  host = host.trim().replace(/^\[|\]$/g, "");
  return `${host.includes(":") ? `[${host}]` : host}:${port.trim()}`;
}
export function channels(state: State): Channel[] {
  return state.nodes.flatMap((node) => {
    const core = state.cores.find((c) => c.id === node.core_id);
    return core
      ? core.listeners.map((listener) => ({
          id: `${node.id}/${listener.id}`,
          node,
          core,
          listener,
        }))
      : [];
  });
}
export function observation(
  node: Node,
  backend: Backend,
  target: Target,
): TargetStatus | undefined {
  return node.status?.targets?.[`${backend.id}|${target.id}|${target.address}`];
}
export function health(
  node: Node,
  backend: Backend,
  target: Target,
  protocol = "tcp",
): Health {
  if (!node.enabled || !target.enabled) return "paused";
  if (!node.status?.online) return "unknown";
  // TCP probes cannot establish UDP reachability.
  if (protocol === "udp") return "unknown";
  const status = observation(node, backend, target);
  return !status?.probed ? "unknown" : status.healthy ? "up" : "down";
}
export const healthLabel: Record<Health, string> = {
  up: "работает",
  down: "не отвечает",
  paused: "приостановлен",
  unknown: "нет данных",
};
export const algorithmOptions = [
  [
    "round-robin",
    "По кругу",
    "Соединения по очереди между доступными серверами, с учётом весов",
  ],
  [
    "least-con",
    "Менее загруженная",
    "На сервер с наименьшим числом активных соединений с учётом веса",
  ],
  [
    "first-alive",
    "Первая доступная",
    "Первый доступный сервер в списке; остальные — резервные",
  ],
  [
    "ip-hash",
    "По абоненту",
    "Закрепление IP клиента за сервером на заданный интервал",
  ],
  [
    "least-ping",
    "Меньше задержка",
    "На сервер с минимальным измеренным временем ответа с учётом веса",
  ],
  [
    "least-load",
    "Меньше нагрузка",
    "По HTTP-метрике нагрузки; без метрик — по числу соединений",
  ],
] as const;
