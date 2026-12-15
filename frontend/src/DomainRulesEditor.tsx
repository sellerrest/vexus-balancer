import { useEffect, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowUp,
  ChevronDown,
  GitBranch,
  Plus,
  ShieldCheck,
  Trash2,
  X,
} from "lucide-react";
import type { Backend, ChannelPolicy, Route, State, Target } from "./types";
import { saveRouting } from "./routing";
import {
  algorithmOptions,
  domainLabel,
  routeLabel,
  health,
  healthLabel,
  observation,
  splitAddress,
  targetAddress,
  type Channel,
} from "./topology";

type Draft = {
  key: string;
  route: Route;
  backend: Backend;
  original?: Backend;
};
const uid = () => crypto.randomUUID();
const newTarget = (): Target => ({
  id: uid(),
  address: ":443",
  weight: 1,
  enabled: true,
  load_url: "",
});
const newRoute = (backend_id: string): Route => ({
  sni: "",
  path: "",
  headers: {},
  backend_id,
  scheme: "http",
  alpn: "auto",
  tls_verify: true,
  tls_server_name: "",
});
export default function DomainRulesEditor({
  state,
  channel,
  selected,
  onClose,
  onSaved,
  onSettings,
}: {
  state: State;
  channel: Channel;
  selected: number;
  onClose: () => void;
  onSaved: () => void;
  onSettings: () => void;
}) {
  const owner = state.auth.role === "owner";
  const [access] = useState(() =>
    state.access.find(
      (a) =>
        a.node_id === channel.node.id && a.listener_id === channel.listener.id,
    ),
  );
  const policy = owner ? undefined : access?.policy;
  const [initial] = useState(() =>
    structuredClone({ core: channel.core, backends: state.backends }),
  );
  const [drafts, setDrafts] = useState<Draft[]>(() =>
    channel.listener.routes.map((route) => {
      const backend = state.backends.find((b) => b.id === route.backend_id) || {
        id: route.backend_id,
        name: "Новый пул",
        algorithm: "round-robin",
        hash_ttl: 3600,
        targets: [newTarget()],
      };
      return {
        key: uid(),
        route: structuredClone(route),
        backend: structuredClone(backend),
        original: structuredClone(backend),
      };
    }),
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [dirty, setDirty] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const selectedCard = useRef<HTMLElement>(null);
  const close = () => {
    if (busy) return;
    if (dirty && !confirmClose) {
      setConfirmClose(true);
      return;
    }
    onClose();
  };
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const old = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    selectedCard.current?.scrollIntoView({ block: "center" });
    return () => {
      element.close();
      document.body.style.overflow = old;
    };
  }, []);
  const patch = (key: string, value: Partial<Draft>) => {
    setError("");
    setDirty(true);
    setConfirmClose(false);
    setDrafts((items) =>
      items.map((d) => (d.key === key ? { ...d, ...value } : d)),
    );
  };
  const patchTarget = (draft: Draft, id: string, value: Partial<Target>) =>
    patch(draft.key, {
      backend: {
        ...draft.backend,
        targets: draft.backend.targets.map((t) =>
          t.id === id ? { ...t, ...value } : t,
        ),
      },
    });
  const usage = (id: string) =>
    state.cores.reduce(
      (sum, c) =>
        sum +
        c.listeners.reduce(
          (s, l) => s + l.routes.filter((r) => r.backend_id === id).length,
          0,
        ) *
          Math.max(1, state.nodes.filter((n) => n.core_id === c.id).length),
      0,
    );
  const liveNode =
    state.nodes.find((n) => n.id === channel.node.id) || channel.node;
  const targetCount = [
    ...new Map(drafts.map((d) => [d.backend.id, d.backend])).values(),
  ].reduce((sum, b) => sum + b.targets.length, 0);
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const updates = new Map<string, Backend>();
      const routes = drafts.map((d) => {
        const backend = structuredClone(d.backend);
        const changed = JSON.stringify(backend) !== JSON.stringify(d.original);
        if (d.original && changed && usage(d.original.id) > 1) {
          backend.id = uid();
          backend.name = domainLabel(d.route.sni).slice(0, 100);
        }
        if (
          updates.has(backend.id) &&
          JSON.stringify(updates.get(backend.id)) !== JSON.stringify(backend)
        )
          throw new Error(
            "Не удалось разделить цели маршрутов. Закройте редактор и откройте его заново.",
          );
        updates.set(backend.id, backend);
        return { ...d.route, backend_id: backend.id };
      });
      if (!owner) {
        const response = await fetch(
          `/api/channel-routes/${encodeURIComponent(channel.node.id)}/${encodeURIComponent(channel.listener.id)}`,
          {
            method: "PUT",
            headers: {
              "Content-Type": "application/json",
              "X-Vexus-Request": "panel",
            },
            body: JSON.stringify({
              revision: access?.revision,
              routes,
              backends: [...updates.values()],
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
      } else
        await saveRouting(
          channel.node,
          initial.core,
          initial.backends,
          initial.core.listeners.map((l) =>
            l.id === channel.listener.id ? { ...l, routes } : l,
          ),
          [...updates.values()],
        );
      onSaved();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <dialog
      className="domain-dialog"
      ref={dialog}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
      aria-labelledby="domain-editor-title"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void save();
        }}
      >
        <header className="domain-dialog-header">
          <div>
            <span className="domain-eyebrow">
              <GitBranch size={15} /> МАРШРУТИЗАЦИЯ
            </span>
            <h2 id="domain-editor-title">Домены и цели</h2>
            <p>
              {owner ? `${channel.node.name} · ${channel.listener.bind}` : channel.listener.name} ·{" "}
              {channel.listener.mode.toUpperCase()}
            </p>
          </div>
          <button
            type="button"
            className="topology-icon"
            aria-label="Закрыть редактор доменов"
            onClick={close}
            disabled={busy}
          >
            <X size={21} />
          </button>
        </header>
        <div className="domain-dialog-body">
          <div className="domain-scope">
            <span>
              {owner ? `Узел «${liveNode.name}». Изменения затрагивают только этот узел.` : "Вы видите и меняете только свои маршруты внутри выданного канала."}
              Порядок правил — сверху вниз.
            </span>
            {owner && (
              <button
                type="button"
                onClick={() => {
                  if (dirty) {
                    setError(
                      "Сохраните изменения или закройте редактор перед настройкой канала.",
                    );
                    return;
                  }
                  onSettings();
                }}
                disabled={busy}
              >
                Настройки канала ↗
              </button>
            )}
          </div>
          {policy && (
            <div className="tenant-policy">
              <strong>
                <ShieldCheck size={15} /> Ограничения канала
              </strong>
              <p>
                SNI: {policy.allowed_sni.join(", ") || "не разрешены"}
                {policy.allow_no_sni ? " · HTTP без SNI разрешён" : ""}
              </p>
              {channel.listener.mode === "l7-http" && (
                <>
                  <p>
                    ALPN: {policy.allowed_alpn.join(", ")} · протоколы:{" "}
                    {policy.allowed_schemes.join(", ")}
                  </p>
                  <p>
                    Заголовки:{" "}
                    {policy.headers
                      .map(
                        (h) =>
                          `${h.name}: ${h.any_value ? "любое непустое значение" : h.values.join(" / ")}`,
                      )
                      .join("; ") || "не разрешены"}
                    {policy.require_header ? " · условие обязательно" : ""}
                  </p>
                </>
              )}
              <small>
                До {policy.max_routes} маршрутов и {policy.max_targets} целей.
                Цели —{" "}
                {policy.allow_private_targets
                  ? "IP-адреса"
                  : "публичные IP-адреса"}
                .
              </small>
            </div>
          )}
          <fieldset disabled={busy} className="domain-fieldset">
            {drafts.map((draft, index) => {
              const route = draft.route,
                backend = draft.backend;
              const updateRoute = (value: Partial<Route>) =>
                patch(draft.key, { route: { ...route, ...value } });
              const updateBackend = (value: Partial<Backend>) =>
                patch(draft.key, { backend: { ...backend, ...value } });
              const count = usage(backend.id);
              return (
                <section
                  className="domain-rule-card"
                  key={draft.key}
                  ref={index === selected ? selectedCard : undefined}
                  aria-label={`Правило ${index + 1}`}
                >
                  <header>
                    <span className="domain-rule-number">
                      {String(index + 1).padStart(2, "0")}
                    </span>
                    <strong title={routeLabel(channel.listener, route)}>
                      {routeLabel(channel.listener, route)}
                    </strong>
                    <div className="domain-rule-actions">
                      <button
                        type="button"
                        className="topology-icon"
                        aria-label={`Поднять правило ${index + 1}`}
                        disabled={index === 0}
                        onClick={() => {
                          const copy = [...drafts];
                          [copy[index - 1], copy[index]] = [
                            copy[index],
                            copy[index - 1],
                          ];
                          setDrafts(copy);
                          setDirty(true);
                        }}
                      >
                        <ArrowUp size={15} />
                      </button>
                      <button
                        type="button"
                        className="topology-icon"
                        aria-label={`Опустить правило ${index + 1}`}
                        disabled={index === drafts.length - 1}
                        onClick={() => {
                          const copy = [...drafts];
                          [copy[index + 1], copy[index]] = [
                            copy[index],
                            copy[index + 1],
                          ];
                          setDrafts(copy);
                          setDirty(true);
                        }}
                      >
                        <ArrowDown size={15} />
                      </button>
                      <button
                        type="button"
                        className="topology-icon"
                        aria-label={`Удалить правило ${index + 1}`}
                        disabled={drafts.length === 1 && (owner || channel.listener.mode === "l4-port")}
                        onClick={() => {
                          setDrafts(drafts.filter((d) => d.key !== draft.key));
                          setDirty(true);
                        }}
                      >
                        <Trash2 size={17} />
                      </button>
                    </div>
                  </header>
                  <div className="domain-rule-fields">
                    {channel.listener.mode !== "l4-port" && (
                      <label className="domain-field">
                        Имена (SNI)
                        <textarea
                          aria-label={`Имена SNI правила ${index + 1}`}
                          value={route.sni}
                          onChange={(e) => updateRoute({ sni: e.target.value })}
                          placeholder="example.com, *.example.net"
                          rows={2}
                        />
                        <small>
                          Домены через запятую или с новой строки. * — любое
                          имя.
                        </small>
                      </label>
                    )}
                    <label className="domain-field">
                      Режим балансировки
                      <select
                        aria-label={`Балансировка правила ${index + 1}`}
                        value={backend.algorithm}
                        onChange={(e) =>
                          updateBackend({ algorithm: e.target.value })
                        }
                      >
                        {algorithmOptions
                          .filter(
                            ([value]) =>
                              !policy || policy.algorithms.includes(value),
                          )
                          .map(([value, label]) => (
                            <option value={value} key={value}>
                              {label}
                            </option>
                          ))}
                      </select>
                      <small>
                        {
                          algorithmOptions.find(
                            ([value]) => value === backend.algorithm,
                          )?.[2]
                        }
                      </small>
                    </label>
                  </div>
                  {backend.algorithm === "ip-hash" && (
                    <label className="domain-field">
                      Интервал закрепления IP, секунды
                      <input
                        type="number"
                        min={1}
                        max={2592000}
                        required
                        value={backend.hash_ttl}
                        onChange={(e) =>
                          updateBackend({ hash_ttl: Number(e.target.value) })
                        }
                      />
                    </label>
                  )}
                  {count > 1 && (
                    <p className="domain-help">
                      Эти цели используются и в других маршрутах. При изменении
                      они будут автоматически разделены.
                    </p>
                  )}
                  <h3>
                    Цели правила <span>{backend.targets.length}</span>
                  </h3>
                  {backend.targets.map((target, ti) => {
                    const [host, port] = splitAddress(target.address);
                    const observed = observation(liveNode, backend, target);
                    const status = health(
                      liveNode,
                      backend,
                      target,
                      channel.listener.protocol,
                    );
                    return (
                      <div key={target.id} className="domain-target">
                        <div
                          className={`domain-target-fields ${channel.listener.protocol === "tcp" && channel.listener.mode !== "l7-http" && (!policy || policy.allow_proxy_protocol) ? "with-proxy" : ""}`}
                        >
                          <label className="domain-field">
                            Адрес
                            <input
                              aria-label={`Адрес цели ${ti + 1} правила ${index + 1}`}
                              required
                              value={host}
                              onChange={(e) =>
                                patchTarget(draft, target.id, {
                                  address: targetAddress(e.target.value, port),
                                })
                              }
                              placeholder="IP или домен"
                            />
                          </label>
                          <label className="domain-field">
                            Порт
                            <input
                              aria-label={`Порт цели ${ti + 1} правила ${index + 1}`}
                              type="number"
                              required
                              min={1}
                              max={65535}
                              value={port}
                              onChange={(e) =>
                                patchTarget(draft, target.id, {
                                  address: targetAddress(host, e.target.value),
                                })
                              }
                            />
                          </label>
                          <label className="domain-field">
                            Вес
                            <input
                              aria-label={`Вес цели ${ti + 1} правила ${index + 1}`}
                              type="number"
                              required
                              min={1}
                              max={10000}
                              value={target.weight}
                              onChange={(e) =>
                                patchTarget(draft, target.id, {
                                  weight: Number(e.target.value),
                                })
                              }
                            />
                          </label>
                          {channel.listener.protocol === "tcp" &&
                            channel.listener.mode !== "l7-http" &&
                            (!policy || policy.allow_proxy_protocol) && (
                              <label className="domain-field domain-proxy">
                                PROXY protocol
                                <select
                                  aria-label={`PROXY цели ${ti + 1} правила ${index + 1}`}
                                  value={target.proxy_protocol || "none"}
                                  onChange={(e) =>
                                    patchTarget(draft, target.id, {
                                      proxy_protocol: e.target
                                        .value as Target["proxy_protocol"],
                                    })
                                  }
                                >
                                  <option value="none">без PROXY</option>
                                  <option value="v1">PROXY v1</option>
                                  <option value="v2">PROXY v2</option>
                                </select>
                              </label>
                            )}
                          <button
                            type="button"
                            className="topology-icon"
                            aria-label={`Удалить цель ${ti + 1} правила ${index + 1}`}
                            disabled={backend.targets.length === 1}
                            onClick={() =>
                              updateBackend({
                                targets: backend.targets.filter(
                                  (t) => t.id !== target.id,
                                ),
                              })
                            }
                          >
                            <Trash2 size={17} />
                          </button>
                        </div>
                        <div className="domain-target-status">
                          <span className={status}>
                            <i className="topology-dot" />
                            {status === "unknown" &&
                            channel.listener.protocol === "udp"
                              ? "UDP: проверка доступности не настроена"
                              : healthLabel[status]}
                            {observed?.probed && status === "up"
                              ? ` · ${Math.round(observed.ping_ms)} мс`
                              : ""}
                          </span>
                          <label>
                            <input
                              type="checkbox"
                              checked={target.enabled}
                              onChange={(e) =>
                                patchTarget(draft, target.id, {
                                  enabled: e.target.checked,
                                })
                              }
                            />{" "}
                            Включена
                          </label>
                        </div>
                        {owner && backend.algorithm === "least-load" && (
                          <label className="domain-field">
                            HTTP URL метрики нагрузки
                            <input
                              type="url"
                              value={target.load_url}
                              onChange={(e) =>
                                patchTarget(draft, target.id, {
                                  load_url: e.target.value,
                                })
                              }
                              placeholder="https://server/metrics/load"
                            />
                          </label>
                        )}
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    className="domain-add"
                    disabled={!!policy && targetCount >= policy.max_targets}
                    onClick={() =>
                      updateBackend({
                        targets: [...backend.targets, newTarget()],
                      })
                    }
                  >
                    <Plus size={16} /> Ещё цель
                  </button>
                  {channel.listener.mode === "l7-http" && (
                    <details className="domain-advanced">
                      <summary>
                        HTTP, TLS и условия маршрута <ChevronDown size={15} />
                      </summary>
                      <div className="domain-rule-fields">
                        <label className="domain-field">
                          Протокол backend
                          <select
                            value={route.scheme || "http"}
                            onChange={(e) =>
                              updateRoute({
                                scheme: e.target.value as Route["scheme"],
                              })
                            }
                          >
                            {(!policy ||
                              policy.allowed_schemes.includes("http")) && (
                              <option value="http">HTTP</option>
                            )}
                            {(!policy ||
                              policy.allowed_schemes.includes("https")) && (
                              <option value="https">HTTPS</option>
                            )}
                          </select>
                        </label>
                        <label className="domain-field">
                          ALPN backend
                          <select
                            value={route.alpn || "auto"}
                            onChange={(e) =>
                              updateRoute({
                                alpn: e.target.value as Route["alpn"],
                              })
                            }
                          >
                            {(!policy || policy.allowed_alpn.length > 1) && (
                              <option value="auto">Автоматически</option>
                            )}
                            {(!policy ||
                              policy.allowed_alpn.includes("h1")) && (
                              <option value="h1">h1 · HTTP/1.1</option>
                            )}
                            {(!policy ||
                              policy.allowed_alpn.includes("h2")) && (
                              <option value="h2">h2 · HTTP/2</option>
                            )}
                          </select>
                        </label>
                        <label className="domain-field">
                          Префикс пути
                          <input
                            value={route.path}
                            onChange={(e) =>
                              updateRoute({ path: e.target.value })
                            }
                            placeholder="/ws"
                          />
                        </label>
                        {route.scheme === "https" && (
                          <label className="domain-field">
                            TLS SNI backend
                            <input
                              value={route.tls_server_name}
                              onChange={(e) =>
                                updateRoute({ tls_server_name: e.target.value })
                              }
                              placeholder="origin.example.com"
                            />
                          </label>
                        )}
                      </div>
                      {route.scheme === "https" && (
                        <label className="domain-check">
                          <input
                            type="checkbox"
                            checked={route.tls_verify ?? true}
                            disabled={!!policy && !policy.allow_insecure_tls}
                            onChange={(e) =>
                              updateRoute({ tls_verify: e.target.checked })
                            }
                          />{" "}
                          Проверять сертификат backend
                        </label>
                      )}
                      <p className="domain-help">
                        {policy && !policy.allowed_alpn.includes("h1")
                          ? "WebSocket запрещён политикой: разрешён только h2."
                          : "WebSocket использует HTTP/1.1 автоматически."}
                      </p>
                      <Headers
                        permissions={policy?.headers}
                        value={route.headers}
                        onChange={(headers) => updateRoute({ headers })}
                      />
                    </details>
                  )}
                </section>
              );
            })}
            {!drafts.length && (
              <p className="domain-help">У вас пока нет маршрутов на этом порту. Нажмите «Добавить домен» и выберите разрешённый SNI.</p>
            )}
            {channel.listener.mode !== "l4-port" &&
              (!policy || drafts.length < policy.max_routes) && (
                <button
                  type="button"
                  className="domain-add domain-add-rule"
                  onClick={() => {
                    const backend: Backend = {
                      id: uid(),
                      name: "Новый домен",
                      algorithm: policy?.algorithms[0] || "round-robin",
                      hash_ttl: 3600,
                      targets: [newTarget()],
                    };
                    setDrafts([
                      ...drafts,
                      {
                        key: uid(),
                        route: {
                          ...newRoute(backend.id),
                          scheme: (policy?.allowed_schemes[0] ||
                            "http") as Route["scheme"],
                          alpn: (policy?.allowed_alpn[0] ||
                            "auto") as Route["alpn"],
                          sni: policy?.allowed_sni[0] || "",
                        },
                        backend,
                      },
                    ]);
                    setDirty(true);
                  }}
                >
                  <Plus size={17} /> Добавить домен
                </button>
              )}
          </fieldset>
        </div>
        <footer className="domain-dialog-footer">
          {error && (
            <div role="alert" className="domain-error">
              {error}
            </div>
          )}
          {confirmClose && (
            <div className="domain-error">
              Есть несохранённые изменения.{" "}
              <button type="button" onClick={onClose}>
                Закрыть без сохранения
              </button>
              <button type="button" onClick={() => setConfirmClose(false)}>
                Продолжить редактирование
              </button>
            </div>
          )}
          <div>
            <span>
              <ShieldCheck size={15} /> Действующие сессии продолжают работать
            </span>
            <button
              type="button"
              className="domain-add"
              disabled={busy}
              onClick={close}
            >
              Отмена
            </button>
            <button type="submit" className="domain-save" disabled={busy}>
              {busy ? "Сохранение…" : "Сохранить маршруты"}
            </button>
          </div>
        </footer>
      </form>
    </dialog>
  );
}

function Headers({
  value,
  onChange,
  permissions,
}: {
  value: Record<string, string>;
  onChange: (v: Record<string, string>) => void;
  permissions?: ChannelPolicy["headers"];
}) {
  const [rows, setRows] = useState(() =>
    Object.entries(value).map(([name, value]) => ({ id: uid(), name, value })),
  );
  const update = (next: typeof rows) => {
    setRows(next);
    onChange(
      Object.fromEntries(
        next.filter((r) => r.name.trim()).map((r) => [r.name.trim(), r.value]),
      ),
    );
  };
  return (
    <div className="domain-headers">
      <h3>Условия по заголовкам</h3>
      {rows.map((row, i) => (
        <div key={row.id}>
          {permissions ? (
            <select
              aria-label={`Заголовок ${i + 1}`}
              value={row.name.toLowerCase()}
              onChange={(e) => {
                const permission = permissions.find(
                  (p) => p.name === e.target.value,
                );
                update(
                  rows.map((r) =>
                    r.id === row.id
                      ? {
                          ...r,
                          name: e.target.value,
                          value: permission?.values[0] || "",
                        }
                      : r,
                  ),
                );
              }}
            >
              <option value="">Выберите заголовок</option>
              {permissions.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.name}
                </option>
              ))}
            </select>
          ) : (
            <input
              aria-label={`Заголовок ${i + 1}`}
              value={row.name}
              onChange={(e) =>
                update(
                  rows.map((r) =>
                    r.id === row.id ? { ...r, name: e.target.value } : r,
                  ),
                )
              }
              placeholder="X-Vexus-Location"
            />
          )}
          {permissions?.find(
            (p) => p.name === row.name.toLowerCase() && !p.any_value,
          ) ? (
            <select
              aria-label={`Значение заголовка ${i + 1}`}
              value={row.value}
              onChange={(e) =>
                update(
                  rows.map((r) =>
                    r.id === row.id ? { ...r, value: e.target.value } : r,
                  ),
                )
              }
            >
              <option value="">Выберите значение</option>
              {permissions
                .find((p) => p.name === row.name.toLowerCase())!
                .values.map((v) => (
                  <option key={v} value={v}>
                    {v}
                  </option>
                ))}
            </select>
          ) : (
            <input
              aria-label={`Значение заголовка ${i + 1}`}
              value={row.value}
              onChange={(e) =>
                update(
                  rows.map((r) =>
                    r.id === row.id ? { ...r, value: e.target.value } : r,
                  ),
                )
              }
              placeholder="Значение"
            />
          )}
          <button
            type="button"
            className="topology-icon"
            aria-label={`Удалить заголовок ${i + 1}`}
            onClick={() => update(rows.filter((r) => r.id !== row.id))}
          >
            <X size={16} />
          </button>
        </div>
      ))}
      <button
        type="button"
        className="domain-add"
        disabled={permissions?.length === 0}
        onClick={() => {
          const next = [
            ...rows,
            {
              id: uid(),
              name: permissions?.[0]?.name || "",
              value: permissions?.[0]?.values[0] || "",
            },
          ];
          if (permissions) update(next);
          else setRows(next);
        }}
      >
        <Plus size={14} /> Условие по заголовку
      </button>
    </div>
  );
}
