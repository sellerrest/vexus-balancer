import { useState } from "react";
import {
  ArrowLeft,
  ChevronRight,
  GitBranch,
  Network,
  Plus,
  Settings2,
  Trash2,
} from "lucide-react";
import type { Backend, Listener, Node, State } from "./types";
import { domainLabel, splitAddress, targetAddress } from "./topology";
import { nodeCore, saveRouting, uid } from "./routing";
import GuiDialog from "./GuiDialog";

const modeNames: Record<string, string> = {
  "l4-port": "L4 Port · прямой TCP / UDP",
  "l4-sni": "L4 TCP · маршрутизация по SNI",
  "l7-http": "L7 HTTP · правила и расшифровка TLS",
};
export default function ChannelSettings({
  state,
  initialNode,
  initialListener,
  create = false,
  onClose,
  onSaved,
  onDomains,
}: {
  state: State;
  initialNode?: Node;
  initialListener?: Listener;
  create?: boolean;
  onClose: () => void;
  onSaved: (nodeID: string, listenerID?: string) => Promise<void>;
  onDomains: (nodeID: string, listenerID: string) => void;
}) {
  const [nodeID, setNodeID] = useState(
    initialNode?.id || state.nodes[0]?.id || "",
  );
  const [editing, setEditing] = useState<Listener | null | undefined>(
    initialListener || (create ? null : undefined),
  );
  const [pendingDelete, setPendingDelete] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const owner = state.auth.role === "owner";
  const node = state.nodes.find((n) => n.id === nodeID);
  const core = node ? nodeCore(state, node) : null;
  const activeListener = editing
    ? core?.listeners.find((l) => l.id === editing.id)
    : editing;
  const remove = async (id: string) => {
    if (!node || !core) return;
    setBusy(true);
    setError("");
    try {
      await saveRouting(
        node,
        core,
        state.backends,
        core.listeners.filter((l) => l.id !== id),
      );
      setPendingDelete(undefined);
      await onSaved(node.id);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (owner && editing !== undefined && node && activeListener !== undefined)
    return (
      <ListenerForm
        key={node.id + "/" + (editing?.id || "new")}
        state={state}
        node={node}
        initial={activeListener}
        onClose={onClose}
        onBack={() => setEditing(undefined)}
        onSaved={onSaved}
        onNodeChange={setNodeID}
      />
    );
  return (
    <GuiDialog
      title="Каналы узла"
      subtitle="Порты, домены и целевые серверы"
      icon={Network}
      wide
      onClose={onClose}
      busy={busy}
      footer={
        <button
          type="button"
          className="domain-add"
          onClick={onClose}
          disabled={busy}
        >
          Готово
        </button>
      }
    >
      <label className="domain-field">
        Узел
        <select
          aria-label="Узел для настройки каналов"
          value={nodeID}
          onChange={(e) => {
            setNodeID(e.target.value);
            setPendingDelete(undefined);
            setError("");
          }}
          disabled={busy}
        >
          {state.nodes.map((n) => (
            <option key={n.id} value={n.id}>
              {n.name} · {n.address}
            </option>
          ))}
        </select>
      </label>
      <div className="channel-list-toolbar">
        <div>
          <h3>
            Входящие каналы <span>{core?.listeners.length || 0}</span>
          </h3>
          <p>Один канал — входящий порт и его маршруты.</p>
        </div>
        {owner && (
          <button
            type="button"
            className="domain-save"
            disabled={!node || busy}
            onClick={() => setEditing(null)}
          >
            <Plus size={16} /> Добавить канал
          </button>
        )}
      </div>
      <div className="channel-list">
        {core?.listeners.map((listener) => (
          <section className="channel-list-card" key={listener.id}>
            <button
              className="channel-list-main"
              type="button"
              aria-label={`Маршруты ${listener.name}`}
              onClick={() => onDomains(nodeID, listener.id)}
              disabled={busy}
            >
              <span className="channel-list-icon">
                <GitBranch size={21} />
              </span>
              <div>
                <strong>{listener.name}</strong>
                <span>
                  {listener.bind} · {listener.protocol.toUpperCase()} ·{" "}
                  {listener.mode.toUpperCase()}
                </span>
                <small>
                  {listener.routes
                    .map((r) =>
                      listener.mode === "l4-port"
                        ? "Прямой проброс"
                        : domainLabel(r.sni),
                    )
                    .join(" · ")}
                </small>
              </div>
              <ChevronRight size={17} />
            </button>
            {owner && (
              <div className="channel-list-actions">
                <button
                  type="button"
                  className="domain-add"
                  onClick={() => setEditing(listener)}
                  disabled={busy}
                  aria-label={`Настройки канала ${listener.name}`}
                >
                  <Settings2 size={15} /> Настройки
                </button>
                <button
                  type="button"
                  className="topology-icon danger"
                  aria-label={`Удалить канал ${listener.name}`}
                  disabled={busy}
                  onClick={() => setPendingDelete(listener.id)}
                >
                  <Trash2 size={17} />
                </button>
              </div>
            )}
            {pendingDelete === listener.id && (
              <div className="channel-delete-confirm">
                <p>
                  Удалить канал? Новые соединения на этом порту приниматься не
                  будут. Открытые сессии завершатся естественным образом.
                </p>
                <button
                  type="button"
                  className="domain-add"
                  disabled={busy}
                  onClick={() => setPendingDelete(undefined)}
                >
                  Оставить
                </button>
                <button
                  type="button"
                  className="domain-add danger"
                  disabled={busy}
                  onClick={() => void remove(listener.id)}
                >
                  Удалить канал
                </button>
              </div>
            )}
          </section>
        ))}
      </div>
      {!core?.listeners.length && (
        <div className="channel-empty">
          <Network size={30} />
          <strong>У узла пока нет каналов</strong>
          <p>
            Добавьте входящий порт, выберите режим и укажите первую цель. Затем
            настройте домены на схеме.
          </p>
        </div>
      )}
      {error && (
        <div role="alert" className="domain-error">
          {error}
        </div>
      )}
    </GuiDialog>
  );
}

function ListenerForm({
  state,
  node,
  initial,
  onClose,
  onBack,
  onSaved,
  onNodeChange,
}: {
  state: State;
  node: Node;
  initial: Listener | null;
  onClose: () => void;
  onBack: () => void;
  onSaved: (nodeID: string, listenerID?: string) => Promise<void>;
  onNodeChange: (id: string) => void;
}) {
  const [baseline] = useState(() =>
    structuredClone({ core: nodeCore(state, node), backends: state.backends }),
  );
  const [listener, setListener] = useState<Listener>(() =>
    structuredClone(
      initial || {
        id: uid(),
        name: "",
        bind: "0.0.0.0:443",
        mode: "l4-sni",
        protocol: "tcp",
        tls: false,
        alpn: ["http/1.1"],
        cert_location: "node",
        cert_file: "",
        key_file: "",
        routes: [],
      },
    ),
  );
  const [target, setTarget] = useState({ host: "", port: "443" });
  const [sni, setSNI] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [discard, setDiscard] = useState(false);
  const set = (patch: Partial<Listener>) => {
    setDirty(true);
    setListener({ ...listener, ...patch });
  };
  const [bindHost, bindPort] = splitAddress(listener.bind);
  const close = () => {
    if (dirty) {
      setDiscard(true);
      return;
    }
    onClose();
  };
  const save = async () => {
    setBusy(true);
    setError("");
    try {
      const current = structuredClone(listener);
      const pools: Backend[] = [];
      if (!initial) {
        const backend: Backend = {
          id: uid(),
          name: current.name,
          algorithm: "round-robin",
          hash_ttl: 3600,
          targets: [
            {
              id: uid(),
              address: targetAddress(target.host, target.port),
              weight: 1,
              enabled: true,
              load_url: "",
              proxy_protocol: "none",
            },
          ],
        };
        pools.push(backend);
        current.routes = [
          {
            sni: current.mode === "l4-port" ? "" : sni,
            path: "",
            headers: {},
            backend_id: backend.id,
            scheme: "http",
            alpn: "auto",
            tls_verify: true,
            tls_server_name: "",
          },
        ];
      }
      const listeners = initial
        ? baseline.core!.listeners.map((l) =>
            l.id === initial.id ? current : l,
          )
        : [...(baseline.core?.listeners || []), current];
      await saveRouting(
        node,
        baseline.core,
        baseline.backends,
        listeners,
        pools,
      );
      await onSaved(node.id, current.id);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <GuiDialog
      title={initial ? "Настройки канала" : "Новый канал"}
      subtitle={`${node.name} · ${node.address}`}
      icon={GitBranch}
      wide
      onClose={close}
      onSave={save}
      saveLabel={initial ? "Сохранить канал" : "Создать и настроить маршруты"}
      busy={busy}
    >
      {!dirty && (
        <button type="button" className="channel-back" onClick={onBack}>
          <ArrowLeft size={14} /> Все каналы узла
        </button>
      )}
      <fieldset className="domain-fieldset" disabled={busy}>
        {!initial && (
          <label className="domain-field channel-node-select">
            Узел
            <select
              aria-label="Узел канала"
              value={node.id}
              onChange={(e) => onNodeChange(e.target.value)}
            >
              {state.nodes.map((n) => (
                <option key={n.id} value={n.id}>
                  {n.name} · {n.address}
                </option>
              ))}
            </select>
          </label>
        )}
        <div className="domain-rule-card">
          <div className="domain-rule-fields">
            <label className="domain-field">
              Название канала
              <input
                aria-label="Название канала"
                required
                maxLength={100}
                value={listener.name}
                onChange={(e) => set({ name: e.target.value })}
                placeholder="Например, Основной TLS"
              />
            </label>
            <label className="domain-field">
              Режим
              <select
                aria-label="Режим канала"
                value={listener.mode}
                disabled={!!initial}
                onChange={(e) =>
                  set({ mode: e.target.value, protocol: "tcp", tls: false })
                }
              >
                {Object.entries(modeNames).map(([v, label]) => (
                  <option value={v} key={v}>
                    {label}
                  </option>
                ))}
              </select>
              {initial && (
                <small>Для другого режима создайте отдельный канал.</small>
              )}
            </label>
            <label className="domain-field">
              Слушать на адресе
              <input
                aria-label="Адрес слушателя"
                required
                value={bindHost}
                onChange={(e) =>
                  set({ bind: targetAddress(e.target.value, bindPort) })
                }
                placeholder="0.0.0.0 или ::"
              />
            </label>
            <label className="domain-field">
              Входящий порт
              <input
                aria-label="Входящий порт"
                type="number"
                required
                min={1}
                max={65535}
                value={bindPort}
                onChange={(e) =>
                  set({ bind: targetAddress(bindHost, e.target.value) })
                }
              />
            </label>
            {listener.mode === "l4-port" && (
              <label className="domain-field">
                Протокол
                <select
                  aria-label="Протокол канала"
                  value={listener.protocol}
                  disabled={!!initial}
                  onChange={(e) => set({ protocol: e.target.value })}
                >
                  <option value="tcp">TCP</option>
                  <option value="udp">UDP</option>
                </select>
              </label>
            )}
          </div>
        </div>
        {listener.mode === "l7-http" && (
          <div className="domain-rule-card">
            <h3>Входящий TLS</h3>
            <label className="domain-check">
              <input
                aria-label="Расшифровывать TLS"
                type="checkbox"
                checked={listener.tls}
                onChange={(e) => set({ tls: e.target.checked })}
                disabled={!!initial}
              />{" "}
              Расшифровывать TLS на ноде
            </label>
            {initial && (
              <p className="domain-help">
                Чтобы включить или выключить TLS, создайте новый канал на другом
                порту.
              </p>
            )}
            {listener.tls && (
              <>
                <div className="domain-rule-fields">
                  <label className="domain-field">
                    Расположение сертификата
                    <select
                      aria-label="Расположение сертификата"
                      value={listener.cert_location}
                      onChange={(e) => set({ cert_location: e.target.value })}
                    >
                      <option value="node">На ноде</option>
                      <option value="panel">На сервере панели</option>
                    </select>
                  </label>
                  <label className="domain-field">
                    Входящий ALPN
                    <select
                      aria-label="Входящий ALPN"
                      value={
                        listener.alpn.length > 1
                          ? "both"
                          : listener.alpn[0] === "h2"
                            ? "h2"
                            : "h1"
                      }
                      onChange={(e) =>
                        set({
                          alpn:
                            e.target.value === "both"
                              ? ["h2", "http/1.1"]
                              : e.target.value === "h2"
                                ? ["h2"]
                                : ["http/1.1"],
                        })
                      }
                    >
                      <option value="h1">h1 · HTTP/1.1</option>
                      <option value="h2">h2 · HTTP/2</option>
                      <option value="both">h2 + h1</option>
                    </select>
                  </label>
                  <label className="domain-field">
                    Путь к сертификату
                    <input
                      aria-label="Путь к сертификату"
                      required
                      value={listener.cert_file}
                      onChange={(e) => set({ cert_file: e.target.value })}
                      placeholder="/etc/letsencrypt/live/example.com/fullchain.pem"
                    />
                  </label>
                  <label className="domain-field">
                    Путь к приватному ключу
                    <input
                      aria-label="Путь к приватному ключу"
                      required
                      value={listener.key_file}
                      onChange={(e) => set({ key_file: e.target.value })}
                      placeholder="/etc/letsencrypt/live/example.com/privkey.pem"
                    />
                  </label>
                </div>
                <p className="domain-help">
                  Пути читаются на выбранном сервере. Для файлов Certbot у
                  сервиса должны быть права чтения.
                </p>
              </>
            )}
          </div>
        )}
        {!initial && (
          <div className="domain-rule-card">
            <h3>Первый маршрут</h3>
            {listener.mode !== "l4-port" && (
              <label className="domain-field">
                Домены SNI
                <input
                  aria-label="Первый домен SNI"
                  value={sni}
                  onChange={(e) => {
                    setSNI(e.target.value);
                    setDirty(true);
                  }}
                  placeholder="example.com, *.example.net или *"
                />
                <small>
                  Дополнительные домены, цели и алгоритмы настраиваются после
                  создания.
                </small>
              </label>
            )}
            <div className="domain-rule-fields">
              <label className="domain-field">
                Адрес цели
                <input
                  aria-label="Адрес первой цели"
                  required
                  value={target.host}
                  onChange={(e) => {
                    setTarget({ ...target, host: e.target.value });
                    setDirty(true);
                  }}
                  placeholder="IP или домен сервера"
                />
              </label>
              <label className="domain-field">
                Порт цели
                <input
                  aria-label="Порт первой цели"
                  type="number"
                  required
                  min={1}
                  max={65535}
                  value={target.port}
                  onChange={(e) => {
                    setTarget({ ...target, port: e.target.value });
                    setDirty(true);
                  }}
                />
              </label>
            </div>
          </div>
        )}
      </fieldset>
      {discard && (
        <div className="domain-error">
          Изменения не сохранены.{" "}
          <button type="button" disabled={busy} onClick={onClose}>
            Закрыть без сохранения
          </button>
          <button type="button" onClick={() => setDiscard(false)}>
            Продолжить
          </button>
        </div>
      )}
      {error && (
        <div role="alert" className="domain-error">
          {error}
        </div>
      )}
    </GuiDialog>
  );
}
