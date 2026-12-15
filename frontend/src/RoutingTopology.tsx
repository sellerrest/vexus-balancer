import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronRight,
  GitBranch,
  Maximize2,
  Minimize2,
  Network,
  Plus,
} from "lucide-react";
import type { State } from "./types";
import {
  channels,
  routeLabel,
  health,
  healthLabel,
  observation,
  splitAddress,
  type Channel,
  type Health,
} from "./topology";
import "./topology.css";

const formatBytes = (n: number) => {
  const unit = n > 1024 ** 3 ? 3 : n > 1024 ** 2 ? 2 : n > 1024 ? 1 : 0;
  return `${(n / 1024 ** unit).toFixed(unit ? 1 : 0)} ${["B", "KB", "MB", "GB"][unit]}`;
};
type Mode = "Состояние" | "Онлайн" | "Трафик";
export default function RoutingTopology({
  state,
  onEdit,
  onAdd,
}: {
  state: State;
  onEdit: (channel: Channel, route: number) => void;
  onAdd: () => void;
}) {
  const all = useMemo(() => channels(state), [state]);
  const [mode, setMode] = useState<Mode>("Состояние");
  const [filter, setFilter] = useState("all");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [full, setFull] = useState(false);
  const canvas = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(1180);
  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const observer = new ResizeObserver((entries) =>
      setWidth(entries[0].contentRect.width),
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, [all.length === 0]);
  useEffect(() => {
    if (!full) return;
    const close = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFull(false);
    };
    document.addEventListener("keydown", close);
    const old = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", close);
      document.body.style.overflow = old;
    };
  }, [full]);
  const options = [
    ...new Set(
      all.map(
        (c) => `${c.listener.protocol} :${splitAddress(c.listener.bind)[1]}`,
      ),
    ),
  ];
  const visible = all.filter(
    (c) =>
      filter === "all" ||
      `${c.listener.protocol} :${splitAddress(c.listener.bind)[1]}` === filter,
  );
  useEffect(() => {
    if (filter !== "all" && !options.includes(filter)) setFilter("all");
  }, [all, filter]);
  const rows: {
    channel: Channel;
    y: number;
    height: number;
    rules: { index: number; y: number; key: string }[];
    hidden: number;
  }[] = [];
  let cursor = 64;
  for (const channel of visible) {
    const count = expanded.has(channel.id)
      ? channel.listener.routes.length
      : Math.min(4, channel.listener.routes.length);
    const hidden = channel.listener.routes.length - count;
    const height = Math.max(100, (count + (hidden ? 1 : 0)) * 44 + 24);
    rows.push({
      channel,
      y: cursor + height / 2,
      height,
      hidden,
      rules: channel.listener.routes.slice(0, count).map((_, index) => ({
        index,
        y: cursor + 22 + index * 44,
        key: `${channel.id}/${index}`,
      })),
    });
    cursor += height + 24;
  }
  const serverMap = new Map<
    string,
    {
      channel: Channel;
      address: string;
      pools: Set<string>;
      observations: {
        channel: Channel;
        backend: State["backends"][number];
        target: State["backends"][number]["targets"][number];
      }[];
    }
  >();
  for (const channel of visible)
    for (const route of channel.listener.routes) {
      const backend = state.backends.find((b) => b.id === route.backend_id);
      if (!backend) continue;
      for (const target of backend.targets) {
        const key = `${channel.id}|${target.address}`;
        const item = serverMap.get(key) || {
          channel,
          address: target.address,
          pools: new Set<string>(),
          observations: [],
        };
        item.pools.add(backend.name);
        if (
          !item.observations.some(
            (o) =>
              o.channel.node.id === channel.node.id &&
              o.backend.id === backend.id &&
              o.target.id === target.id,
          )
        )
          item.observations.push({ channel, backend, target });
        serverMap.set(key, item);
      }
    }
  const groups = new Map<string, typeof servers>();
  const servers = [...serverMap.values()].map((item) => ({
    ...item,
    y: 0,
    status: "unknown" as Health,
  }));
  for (const server of servers) {
    const host = `${server.channel.id}|${splitAddress(server.address)[0]}`;
    groups.set(host, [...(groups.get(host) || []), server]);
    const statuses = server.observations.map((o) =>
      health(o.channel.node, o.backend, o.target, o.channel.listener.protocol),
    );
    server.status = statuses.includes("down")
      ? "down"
      : statuses.includes("up")
        ? "up"
        : statuses.every((s) => s === "paused")
          ? "paused"
          : "unknown";
  }
  let serverCursor = 64;
  const cards = [...groups].map(([host, items]) => {
    const y = serverCursor;
    items.forEach((s, i) => {
      s.y = y + 69 + i * 48;
    });
    const height = 44 + items.length * 48 + 16;
    serverCursor += height + 16;
    return {
      id: host,
      host: splitAddress(items[0].address)[0],
      channel: items[0].channel,
      items,
      y,
      height,
    };
  });
  const height = Math.max(390, cursor, serverCursor + 24);
  const right = width - 326;
  const curve = (x1: number, y1: number, x2: number, y2: number) =>
    `M${x1},${y1} C${x1 + (x2 - x1) * 0.45},${y1} ${x2 - (x2 - x1) * 0.45},${y2} ${x2},${y2}`;
  return (
    <section
      className={`topology ${full ? "topology-full" : ""}`}
      aria-label="Схема маршрутизации"
    >
      <header className="topology-toolbar">
        <div
          className="topology-tabs"
          role="group"
          aria-label="Показатели схемы"
        >
          {(["Состояние", "Онлайн", "Трафик"] as Mode[]).map((tab) => (
            <button
              key={tab}
              type="button"
              aria-pressed={mode === tab}
              onClick={() => setMode(tab)}
            >
              {tab}
            </button>
          ))}
        </div>
        {state.auth.role === "owner" && (
          <button
            type="button"
            className="domain-save topology-add"
            disabled={!state.nodes.length}
            onClick={onAdd}
          >
            <Plus size={16} />
            Добавить канал
          </button>
        )}
        <div className="topology-legend">
          {Object.entries(healthLabel).map(([key, label]) => (
            <span key={key}>
              <i className={`topology-line ${key}`} />
              {label}
            </span>
          ))}
        </div>
        <button
          className="topology-icon"
          type="button"
          aria-label={full ? "Свернуть схему" : "Развернуть схему"}
          onClick={() => setFull(!full)}
        >
          {full ? <Minimize2 size={17} /> : <Maximize2 size={17} />}
        </button>
      </header>
      <div className="topology-filter">
        <span>
          <Network size={15} /> Каналы · {visible.length}
        </span>
        <label>
          Слушатель{" "}
          <select
            aria-label="Фильтр слушателя"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          >
            <option value="all">Все порты</option>
            {options.map((o) => (
              <option key={o}>{o}</option>
            ))}
          </select>
        </label>
        <span>Серверы · {servers.length}</span>
      </div>
      {!all.length ? (
        <div className="topology-empty">
          <GitBranch size={28} />
          <strong>
            {state.auth.role === "owner"
              ? "Добавьте первый входящий канал"
              : "Нет выданных каналов"}
          </strong>
          <span>
            {state.auth.role === "tenant"
              ? "Обратитесь к владельцу за доступом к входящему каналу."
              : state.nodes.length
                ? "Нажмите «Добавить канал»: выберите узел, порт, режим и целевой сервер."
                : "Сначала подключите узел. Затем добавьте порт и маршруты прямо на этой схеме."}
          </span>
        </div>
      ) : (
        <div
          className="topology-scroll"
          tabIndex={0}
          aria-label="Каналы, домены и серверы; схема прокручивается"
        >
          <div className="topology-canvas" ref={canvas} style={{ height }}>
            <div className="topology-column-label" style={{ left: 22 }}>
              ВХОДЯЩИЕ КАНАЛЫ
            </div>
            <div className="topology-column-label" style={{ left: 328 }}>
              ДОМЕНЫ / SNI
            </div>
            <div className="topology-column-label" style={{ left: right }}>
              ЦЕЛЕВЫЕ СЕРВЕРЫ
            </div>
            <svg
              className="topology-connections"
              width={width}
              height={height}
              aria-hidden="true"
            >
              {rows.flatMap((row) =>
                row.rules.flatMap((rule) => {
                  const route = row.channel.listener.routes[rule.index];
                  const backend = state.backends.find(
                    (b) => b.id === route.backend_id,
                  );
                  return [
                    <path
                      key={`${rule.key}/in`}
                      d={curve(280, row.y, 328, rule.y)}
                      className="topology-wire unknown"
                    />,
                    ...(backend?.targets || []).map((target) => {
                      const server = servers.find(
                        (s) =>
                          s.address === target.address &&
                          s.channel.id === row.channel.id,
                      );
                      if (!server) return null;
                      return (
                        <path
                          key={`${rule.key}/${target.id}`}
                          d={curve(560, rule.y, right, server.y)}
                          className={`topology-wire ${health(row.channel.node, backend!, target, row.channel.listener.protocol)} ${selected && selected !== rule.key ? "faded" : ""}`}
                        />
                      );
                    }),
                  ];
                }),
              )}
            </svg>
            {rows.map((row) => (
              <div key={row.channel.id}>
                <button
                  type="button"
                  className={`topology-channel ${!row.channel.node.enabled ? "paused" : row.channel.node.status?.online ? "up" : "down"}`}
                  style={{ left: 22, top: row.y - 37 }}
                  onClick={() => onEdit(row.channel, 0)}
                >
                  <i className="topology-dot" />
                  <div>
                    <strong title={row.channel.node.name}>
                      {row.channel.listener.name}
                    </strong>
                    {state.auth.role === "owner" && <span>
                      {row.channel.node.address}:
                      {splitAddress(row.channel.listener.bind)[1]}
                    </span>}
                  </div>
                  <small>
                    {mode === "Онлайн"
                      ? `${row.channel.node.status?.active ?? "—"} соед.`
                      : mode === "Трафик"
                        ? row.channel.node.status?.online
                          ? formatBytes(
                              (row.channel.node.status.bytes_in || 0) +
                                (row.channel.node.status.bytes_out || 0),
                            )
                          : "—"
                        : !row.channel.node.enabled
                          ? "пауза"
                          : row.channel.node.status?.online
                            ? "работает"
                            : "нет связи"}
                  </small>
                </button>
                {row.rules.map((rule) => (
                  <button
                    type="button"
                    key={rule.key}
                    className={`topology-domain ${selected === rule.key ? "highlight" : ""}`}
                    style={{ left: 328, top: rule.y - 18 }}
                    title={`Настроить ${routeLabel(row.channel.listener, row.channel.listener.routes[rule.index])}`}
                    aria-label={`Настроить ${routeLabel(row.channel.listener, row.channel.listener.routes[rule.index])}`}
                    onMouseEnter={() => setSelected(rule.key)}
                    onMouseLeave={() => setSelected(null)}
                    onFocus={() => setSelected(rule.key)}
                    onBlur={() => setSelected(null)}
                    onClick={() => onEdit(row.channel, rule.index)}
                  >
                    <span>
                      {routeLabel(
                        row.channel.listener,
                        row.channel.listener.routes[rule.index],
                      )}
                    </span>
                    <small>
                      {state.backends.find(
                        (b) =>
                          b.id ===
                          row.channel.listener.routes[rule.index].backend_id,
                      )?.targets.length ?? 0}
                    </small>
                    <ChevronRight size={13} />
                  </button>
                ))}
                {row.hidden > 0 && (
                  <button
                    type="button"
                    className="topology-domain topology-more"
                    style={{ left: 328, top: row.rules.at(-1)!.y + 26 }}
                    onClick={() =>
                      setExpanded(new Set([...expanded, row.channel.id]))
                    }
                  >
                    ещё {row.hidden} правил <ChevronRight size={13} />
                  </button>
                )}
                {expanded.has(row.channel.id) && row.rules.length > 4 && (
                  <button
                    type="button"
                    className="topology-collapse"
                    style={{ left: 328, top: row.rules.at(-1)!.y + 22 }}
                    onClick={() =>
                      setExpanded(
                        new Set(
                          [...expanded].filter((id) => id !== row.channel.id),
                        ),
                      )
                    }
                  >
                    Свернуть правила
                  </button>
                )}
              </div>
            ))}
            {cards.map((card) => (
              <div
                key={card.id}
                className="topology-server"
                role="group"
                aria-label={`Цели ${card.channel.listener.name}`}
                style={{ left: right, top: card.y, height: card.height }}
              >
                <header>
                  <span className="topology-server-icon">
                    <Network size={14} />
                  </span>
                  <strong
                    title={`${card.channel.node.name} · ${card.channel.listener.name} · ${card.host}`}
                  >
                    {card.host}
                  </strong>
                  <small className="topology-port-label">
                    :{splitAddress(card.channel.listener.bind)[1]}
                  </small>
                </header>
                {card.items.map((server) => {
                  const metrics = server.observations
                    .filter((o) => o.channel.node.status?.online)
                    .map((o) =>
                      observation(o.channel.node, o.backend, o.target),
                    )
                    .filter((o) => !!o);
                  const active = metrics.every((o) => o.active !== undefined)
                    ? metrics.reduce((sum, o) => sum + (o.active || 0), 0)
                    : "—";
                  const ping = server.observations
                    .filter(
                      (o) =>
                        o.channel.listener.protocol === "tcp" &&
                        o.channel.node.status?.online,
                    )
                    .map((o) =>
                      observation(o.channel.node, o.backend, o.target),
                    )
                    .filter((o) => o?.probed && o.healthy)
                    .map((o) => o!.ping_ms);
                  return (
                    <div
                      key={server.address}
                      className={`topology-endpoint ${server.status}`}
                      title={`${[...server.pools].join(", ")} · ${healthLabel[server.status]}${server.observations.length > 1 ? " · проверки с разных узлов могут отличаться" : ""}`}
                    >
                      <i className="topology-dot" />
                      <strong>{server.address}</strong>
                      <span>
                        {mode === "Онлайн"
                          ? metrics.length
                            ? active
                            : "—"
                          : mode === "Трафик"
                            ? metrics.length &&
                              metrics.every(
                                (o) =>
                                  o.bytes_in !== undefined &&
                                  o.bytes_out !== undefined,
                              )
                              ? formatBytes(
                                  metrics.reduce(
                                    (sum, o) =>
                                      sum +
                                      (o.bytes_in || 0) +
                                      (o.bytes_out || 0),
                                    0,
                                  ),
                                )
                              : "—"
                            : ping.length
                              ? `${Math.round(Math.max(...ping))} мс`
                              : healthLabel[server.status]}
                      </span>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      )}
      <footer>
        <span>
          <i className="topology-dot up" /> Обновляется с нод
        </span>
        <span>
          {mode === "Трафик"
            ? "Приём + отдача с момента запуска ноды. L7-цели измеряются на исходящем соединении; для метрик целей нужна нода v0.2.0."
            : mode === "Онлайн"
              ? "Активные соединения пулов, не уникальные пользователи. Канал показывает все соединения ноды."
              : "Нажмите на домен, чтобы изменить маршруты и цели."}
        </span>
      </footer>
    </section>
  );
}
