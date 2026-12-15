import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity,
  ArrowDown,
  ArrowUp,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  CircleHelp,
  Clock3,
  Cpu,
  Database,
  ExternalLink,
  FileKey2,
  GitBranch,
  HardDrive,
  KeyRound,
  Layers3,
  LayoutDashboard,
  LogOut,
  Menu,
  Network,
  Plus,
  Radio,
  RefreshCw,
  Search,
  Server,
  Settings2,
  ShieldCheck,
  Trash2,
  Waves,
  X,
} from "lucide-react";
import type {
  Backend,
  Core,
  Listener,
  Node,
  Route,
  Sample,
  State,
  Status,
  Target,
} from "./types";
import "./style.css";
import { aggregateSamples } from "./metrics";
import RoutingTopology from "./RoutingTopology";
import DomainRulesEditor from "./DomainRulesEditor";
import type { Channel } from "./topology";

const uid = () =>
  crypto.randomUUID?.() ||
  `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const modes: Record<string, string> = {
  "l4-port": "L4 Port",
  "l4-sni": "L4 TCP · SNI",
  "l7-http": "L7 HTTP",
};
const algorithms: Record<string, string> = {
  "first-alive": "Первая доступная",
  "round-robin": "Round-Robin",
  "least-ping": "Least-Ping",
  "least-load": "Least-Load",
  "ip-hash": "IP Hash",
  "least-con": "Least-Connections",
};
const bytes = (v = 0) => {
  if (!v) return "0 B";
  const n = Math.min(4, Math.floor(Math.log(v) / Math.log(1024)));
  return `${(v / 1024 ** n).toFixed(n ? 1 : 0)} ${["B", "KB", "MB", "GB", "TB"][n]}`;
};
const ago = (s = 0) =>
  s < 60
    ? `${Math.floor(s)} сек`
    : s < 3600
      ? `${Math.floor(s / 60)} мин`
      : `${Math.floor(s / 3600)} ч ${Math.floor((s % 3600) / 60)} мин`;
async function api<T = unknown>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<T> {
  const r = await fetch("/api" + path, {
    method,
    headers: { "Content-Type": "application/json", "X-Vexus-Request": "panel" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  if (!r.ok) {
    const e = await r.json().catch(() => ({ detail: `HTTP ${r.status}` }));
    throw new Error(
      typeof e.detail === "string" ? e.detail : JSON.stringify(e.detail),
    );
  }
  return r.json();
}
function Button({
  children,
  onClick,
  primary = false,
  small = false,
  type = "button",
  disabled = false,
  className = "",
}: {
  children: React.ReactNode;
  onClick?: () => void;
  primary?: boolean;
  small?: boolean;
  type?: "button" | "submit";
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type={type}
      onClick={onClick}
      disabled={disabled}
      className={`btn ${primary ? "primary" : ""} ${small ? "small" : ""} ${className}`}
    >
      {children}
    </button>
  );
}
function Badge({
  children,
  tone = "neutral",
}: {
  children: React.ReactNode;
  tone?: string;
}) {
  return <span className={`badge ${tone}`}>{children}</span>;
}
function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  );
}
function Toggle({
  value,
  onChange,
  label,
}: {
  value: boolean;
  onChange: (b: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      className={`toggle-row ${value ? "on" : ""}`}
      role="switch"
      aria-checked={value}
      onClick={() => onChange(!value)}
    >
      <span className="switch">
        <i />
      </span>
      <span>{label}</span>
    </button>
  );
}
function Empty({
  icon: Icon = Network,
  title,
  text,
  action,
}: {
  icon?: typeof Network;
  title: string;
  text: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="empty">
      <div className="empty-icon">
        <Icon size={28} />
      </div>
      <h3>{title}</h3>
      <p>{text}</p>
      {action}
    </div>
  );
}
function Modal({
  title,
  subtitle,
  icon: Icon = Settings2,
  onClose,
  children,
  onSave,
  busy,
  wide = false,
  saveLabel = "Сохранить",
}: {
  title: string;
  subtitle?: string;
  icon?: typeof Network;
  onClose: () => void;
  children: React.ReactNode;
  onSave: () => Promise<void>;
  busy: boolean;
  wide?: boolean;
  saveLabel?: string;
}) {
  useEffect(() => {
    const f = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) onClose();
    };
    document.addEventListener("keydown", f);
    const old = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.removeEventListener("keydown", f);
      document.body.style.overflow = old;
    };
  }, [busy, onClose]);
  return (
    <div
      className="overlay"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <form
        className={`modal ${wide ? "wide" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        onSubmit={(e) => {
          e.preventDefault();
          void onSave();
        }}
      >
        <header className="modal-header">
          <div className="title-icon">
            <Icon size={21} />
            <div>
              <h2>{title}</h2>
              {subtitle && <p>{subtitle}</p>}
            </div>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label="Закрыть"
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </header>
        <div className="modal-content">{children}</div>
        <footer>
          <span className="muted footer-hint">
            <ShieldCheck size={14} /> Применение без разрыва сессий
          </span>
          <Button onClick={onClose} disabled={busy}>
            Отмена
          </Button>
          <Button primary type="submit" disabled={busy}>
            {busy ? (
              <RefreshCw className="spin" size={15} />
            ) : (
              <Check size={15} />
            )}{" "}
            {saveLabel}
          </Button>
        </footer>
      </form>
    </div>
  );
}

function Chart({
  samples,
  metric = "traffic",
}: {
  samples: Sample[];
  metric?: "traffic" | "active";
}) {
  const [hover, setHover] = useState<number | null>(null);
  const rows = aggregateSamples(samples);
  if (rows.length < 2)
    return (
      <div className="chart-empty">
        <Activity size={26} />
        <span>Собираем историю</span>
        <small>График появится после нескольких опросов узла</small>
      </div>
    );
  const max = Math.max(
    1,
    ...rows.map((r) =>
      metric === "active" ? r.active : Math.max(r.incoming, r.outgoing),
    ),
  );
  const pts = (key: "incoming" | "outgoing" | "active") =>
    rows
      .map(
        (r, i) =>
          `${(i / (rows.length - 1)) * 1000},${164 - (r[key] / max) * 145}`,
      )
      .join(" ");
  const selected = hover === null ? null : rows[hover];
  return (
    <div className="chart">
      <div className="chart-scale">
        {[1, 0.5, 0].map((n) => (
          <span key={n}>
            {metric === "active" ? Math.ceil(max * n) : bytes(max * n) + "/s"}
          </span>
        ))}
      </div>
      <svg
        viewBox="0 0 1000 185"
        preserveAspectRatio="none"
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          setHover(
            Math.round(
              ((e.clientX - rect.left) / rect.width) * (rows.length - 1),
            ),
          );
        }}
        onMouseLeave={() => setHover(null)}
      >
        <defs>
          <linearGradient id={"area-" + metric} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor="#6397ed" stopOpacity=".23" />
            <stop offset="100%" stopColor="#6397ed" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[19, 91, 164].map((y) => (
          <line
            key={y}
            x1="0"
            y1={y}
            x2="1000"
            y2={y}
            stroke="#303036"
            strokeDasharray="4 5"
          />
        ))}
        <polygon
          points={`0,185 ${pts(metric === "active" ? "active" : "outgoing")} 1000,185`}
          fill={`url(#area-${metric})`}
        />
        <polyline
          points={pts(metric === "active" ? "active" : "outgoing")}
          fill="none"
          stroke="#6397ed"
          strokeWidth="2.5"
          vectorEffect="non-scaling-stroke"
        />
        {metric === "traffic" && (
          <polyline
            points={pts("incoming")}
            fill="none"
            stroke="#52c49a"
            strokeWidth="2"
            vectorEffect="non-scaling-stroke"
          />
        )}
        {hover !== null && (
          <line
            x1={(hover / (rows.length - 1)) * 1000}
            x2={(hover / (rows.length - 1)) * 1000}
            y1="0"
            y2="185"
            stroke="#aaa"
            strokeDasharray="3 3"
          />
        )}
      </svg>
      {selected && (
        <div className="chart-tooltip">
          {new Date(selected.ts * 1000).toLocaleTimeString("ru")}:{" "}
          {metric === "active"
            ? selected.active
            : bytes(selected.incoming) +
              " / " +
              bytes(selected.outgoing) +
              "/s"}
        </div>
      )}
      <div className="chart-times">
        {[
          rows[0],
          rows[Math.floor(rows.length / 2)],
          rows[rows.length - 1],
        ].map((r, i) => (
          <span key={i}>
            {new Date(r.ts * 1000).toLocaleTimeString("ru", {
              hour: "2-digit",
              minute: "2-digit",
            })}
          </span>
        ))}
      </div>
    </div>
  );
}

function NodeEditor({
  initial,
  cores,
  onClose,
  onSaved,
  notify,
}: {
  initial: Node;
  cores: Core[];
  onClose: () => void;
  onSaved: () => void;
  notify: (s: string, error?: boolean) => void;
}) {
  const [n, setN] = useState<Node>(structuredClone(initial));
  const [busy, setBusy] = useState(false);
  const [checking, setChecking] = useState(false);
  const [advanced, setAdvanced] = useState(true);
  const set = <K extends keyof Node>(k: K, v: Node[K]) =>
    setN((p) => ({ ...p, [k]: v }));
  return (
    <Modal
      title={initial.certificate ? "Редактировать узел" : "Добавить узел"}
      subtitle="Защищённое подключение по HTTPS"
      icon={Server}
      onClose={onClose}
      busy={busy}
      wide
      onSave={async () => {
        setBusy(true);
        try {
          await api("/nodes/" + n.id, "PUT", n);
          onSaved();
          onClose();
          notify("Узел сохранён. Проверяем подключение…");
        } catch (e) {
          notify((e as Error).message, true);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="node-status-row">
        <Badge tone={initial.status?.online ? "green" : "neutral"}>
          <i className="dot" />
          {initial.status?.online
            ? "Подключён"
            : initial.certificate
              ? "Нет подключения"
              : "Новый узел"}
        </Badge>
        {initial.certificate && (
          <Button
            small
            disabled={checking}
            onClick={async () => {
              setChecking(true);
              try {
                const s = await api<Status>(
                  "/nodes/" + initial.id + "/check",
                  "POST",
                );
                notify(
                  s.error ||
                    s.sync_error ||
                    `Узел доступен · ${s.latency_ms} мс`,
                  !!(s.error || s.sync_error),
                );
                onSaved();
              } catch (e) {
                notify((e as Error).message, true);
              } finally {
                setChecking(false);
              }
            }}
          >
            <RefreshCw size={13} className={checking ? "spin" : ""} />
            Проверить статус
          </Button>
        )}
      </div>
      <div className="node-form-grid">
        <div className="form-stack">
          <Field label="Название узла">
            <input
              required
              value={n.name}
              onChange={(e) => set("name", e.target.value)}
              placeholder="Например, Frankfurt · 01"
            />
          </Field>
          <div className="two-col">
            <Field label="IP-адрес узла">
              <input
                required
                value={n.address}
                onChange={(e) => set("address", e.target.value)}
                placeholder="203.0.113.10"
              />
            </Field>
            <Field label="Порт HTTPS API">
              <input
                required
                type="number"
                min="1"
                max="65535"
                value={n.port}
                onChange={(e) => set("port", +e.target.value)}
              />
            </Field>
          </div>
          <Field label="Конфигурация ядра">
            <select
              value={n.core_id}
              onChange={(e) => set("core_id", e.target.value)}
            >
              <option value="">Без правил</option>
              {cores.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>
          <Field
            label="API-ключ"
            hint="Ключ находится в data/api-token.txt на узле"
          >
            <div className="input-action">
              <input
                type="password"
                required={!initial.certificate}
                value={n.api_key}
                onChange={(e) => set("api_key", e.target.value)}
                placeholder={
                  initial.certificate
                    ? "Сохранён · оставьте пустым, чтобы не менять"
                    : "Вставьте API-ключ узла"
                }
              />
              <KeyRound size={15} />
            </div>
          </Field>
          <div className="advanced">
            <button
              type="button"
              className="advanced-head"
              onClick={() => setAdvanced(!advanced)}
            >
              <Settings2 size={16} /> Расширенные настройки{" "}
              <ChevronDown size={16} className={advanced ? "rotated" : ""} />
            </button>
            {advanced && (
              <div className="advanced-body">
                <div className="two-col">
                  <Field label="Интервал опроса, сек">
                    <input
                      type="number"
                      min="1"
                      max="3600"
                      required
                      value={n.interval}
                      onChange={(e) => set("interval", +e.target.value)}
                    />
                  </Field>
                  <Field label="Тайм-аут, сек">
                    <input
                      type="number"
                      min="1"
                      max="120"
                      required
                      value={n.timeout}
                      onChange={(e) => set("timeout", +e.target.value)}
                    />
                  </Field>
                </div>
                <Field label="Тип подключения">
                  <select value="https" disabled>
                    <option>HTTPS · HTTP/1.1 + TLS</option>
                  </select>
                </Field>
                <Toggle
                  value={n.enabled}
                  onChange={(v) => set("enabled", v)}
                  label="Автоматический опрос узла"
                />
                <div className="info-note">
                  <ShieldCheck size={17} />
                  <span>
                    Проверяем сертификат и IP в SAN. Приватный ключ API остаётся
                    на узле.
                  </span>
                </div>
              </div>
            )}
          </div>
        </div>
        <div className="cert-field">
          <Field
            label="Сертификат узла · PEM"
            hint="Скопируйте содержимое data/api-cert.pem с узла"
          >
            <textarea
              className="certificate"
              required
              value={n.certificate}
              onChange={(e) => set("certificate", e.target.value)}
              placeholder={
                "-----BEGIN CERTIFICATE-----\nВставьте самоподписанный сертификат\nс IP-адресом сервера в SAN\n-----END CERTIFICATE-----"
              }
            />
          </Field>
          <div className="cert-label">
            <FileKey2 size={14} /> TLS 1.2+ · проверка сертификата включена
          </div>
        </div>
      </div>
    </Modal>
  );
}

function BackendEditor({
  initial,
  onClose,
  onSaved,
  notify,
}: {
  initial: Backend;
  onClose: () => void;
  onSaved: () => void;
  notify: (s: string, error?: boolean) => void;
}) {
  const [b, setB] = useState<Backend>(structuredClone(initial));
  const [busy, setBusy] = useState(false);
  const setTarget = (i: number, patch: Partial<Target>) =>
    setB((p) => ({
      ...p,
      targets: p.targets.map((t, j) => (i === j ? { ...t, ...patch } : t)),
    }));
  return (
    <Modal
      title={initial.name ? "Редактировать backend" : "Создать backend"}
      subtitle="Группа серверов и распределение соединений"
      icon={Database}
      onClose={onClose}
      busy={busy}
      wide
      onSave={async () => {
        setBusy(true);
        try {
          await api("/backends/" + b.id, "PUT", b);
          onSaved();
          onClose();
          notify("Backend сохранён");
        } catch (e) {
          notify((e as Error).message, true);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="two-col">
        <Field label="Название backend">
          <input
            required
            value={b.name}
            onChange={(e) => setB({ ...b, name: e.target.value })}
            placeholder="Например, Web production"
          />
        </Field>
        <Field label="Алгоритм балансировки">
          <select
            value={b.algorithm}
            onChange={(e) => setB({ ...b, algorithm: e.target.value })}
          >
            {Object.entries(algorithms).map(([v, s]) => (
              <option key={v} value={v}>
                {s}
              </option>
            ))}
          </select>
        </Field>
      </div>
      {b.algorithm === "ip-hash" && (
        <Field
          label="Период привязки IP, сек"
          hint="В течение периода один IP попадает на один сервер; изменение состава пула может изменить выбор."
        >
          <input
            type="number"
            required
            min="1"
            max="2592000"
            value={b.hash_ttl}
            onChange={(e) => setB({ ...b, hash_ttl: +e.target.value })}
          />
        </Field>
      )}
      <div className="section-label">
        <div>
          <h3>
            Исходящие серверы <Badge>{b.targets.length}</Badge>
          </h3>
          <p>Вес определяет долю трафика или приоритет выбора.</p>
        </div>
        <Button
          small
          onClick={() =>
            setB({
              ...b,
              targets: [
                ...b.targets,
                {
                  id: uid(),
                  address: "",
                  weight: 1,
                  enabled: true,
                  load_url: "",
                },
              ],
            })
          }
        >
          <Plus size={14} />
          Добавить сервер
        </Button>
      </div>
      <div className="target-list">
        {b.targets.map((t, i) => (
          <div className="target-row" key={t.id}>
            <div className="target-num">
              <Server size={17} />
            </div>
            <Field label="Адрес сервера">
              <input
                required
                placeholder="10.0.0.1:8080"
                value={t.address}
                onChange={(e) => setTarget(i, { address: e.target.value })}
              />
            </Field>
            <Field label="Вес">
              <input
                required
                type="number"
                min="1"
                max="10000"
                value={t.weight}
                onChange={(e) => setTarget(i, { weight: +e.target.value })}
              />
            </Field>
            <Toggle
              value={t.enabled}
              onChange={(v) => setTarget(i, { enabled: v })}
              label="Включён"
            />
            <button
              type="button"
              className="icon-btn danger"
              aria-label="Удалить сервер"
              disabled={b.targets.length === 1}
              onClick={() =>
                setB({ ...b, targets: b.targets.filter((_, j) => i !== j) })
              }
            >
              <Trash2 size={16} />
            </button>
            {b.algorithm === "least-load" && (
              <div className="load-url">
                <Field
                  label="URL метрики нагрузки (опционально)"
                  hint={
                    'GET → {"load": 0.42}. Без метрики: активные сессии / вес.'
                  }
                >
                  <input
                    type="url"
                    placeholder="http://10.0.0.1:9100/load"
                    value={t.load_url}
                    onChange={(e) => setTarget(i, { load_url: e.target.value })}
                  />
                </Field>
              </div>
            )}
          </div>
        ))}
      </div>
      <div className="info-note">
        <Activity size={17} />
        <span>
          {b.algorithm === "least-ping"
            ? "Least-Ping использует время TCP connect, а не ICMP. Для UDP TCP-проверка не исключает сервер из пула."
            : b.algorithm === "least-con"
              ? "Выбирается сервер с наименьшим числом активных сессий с учётом веса. Счётчики локальны для каждой ноды."
              : "Проверка TCP-серверов каждые 5 секунд. Уже открытые соединения сохраняют выбранный сервер при изменении пула."}
        </span>
      </div>
    </Modal>
  );
}

function HeaderConditions({
  headers,
  onChange,
}: {
  headers: Record<string, string>;
  onChange: (h: Record<string, string>) => void;
}) {
  const [rows, setRows] = useState(() =>
    Object.entries(headers).map(([key, value]) => ({ id: uid(), key, value })),
  );
  useEffect(() => {
    const committed = Object.fromEntries(
      rows.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value]),
    );
    if (JSON.stringify(committed) !== JSON.stringify(headers))
      setRows(
        Object.entries(headers).map(([key, value]) => ({
          id: uid(),
          key,
          value,
        })),
      );
  }, [headers]);
  const update = (next: typeof rows) => {
    setRows(next);
    onChange(
      Object.fromEntries(
        next.filter((r) => r.key.trim()).map((r) => [r.key.trim(), r.value]),
      ),
    );
  };
  return (
    <div className="headers-editor">
      {rows.map((row, i) => (
        <div key={row.id} className="header-row">
          <input
            aria-label="Имя заголовка"
            placeholder="Referer"
            required
            value={row.key}
            onChange={(e) =>
              update(
                rows.map((r, j) =>
                  i === j ? { ...r, key: e.target.value } : r,
                ),
              )
            }
          />
          <input
            aria-label="Значение заголовка"
            placeholder="https://google.com/"
            value={row.value}
            onChange={(e) =>
              update(
                rows.map((r, j) =>
                  i === j ? { ...r, value: e.target.value } : r,
                ),
              )
            }
          />
          <button
            type="button"
            className="icon-btn"
            aria-label="Удалить заголовок"
            onClick={() => update(rows.filter((_, j) => i !== j))}
          >
            <X size={15} />
          </button>
        </div>
      ))}
      <button
        type="button"
        className="text-button"
        onClick={() => setRows([...rows, { id: uid(), key: "", value: "" }])}
      >
        <Plus size={13} /> Условие по заголовку
      </button>
    </div>
  );
}

function CoreEditor({
  initial,
  initialListener,
  backends,
  onClose,
  onSaved,
  notify,
}: {
  initial: Core;
  initialListener?: string;
  backends: Backend[];
  onClose: () => void;
  onSaved: () => void;
  notify: (s: string, error?: boolean) => void;
}) {
  const [c, setC] = useState<Core>(() => ({
    ...structuredClone(initial),
    listeners: initial.listeners.map((l) => ({
      ...structuredClone(l),
      alpn: l.alpn || ["http/1.1"],
      routes: l.routes.map((r) => ({
        sni: r.sni,
        path: r.path,
        headers: { ...r.headers },
        backend_id: r.backend_id,
        scheme: r.scheme || "http",
        alpn: r.alpn || "auto",
        tls_verify: r.tls_verify ?? true,
        tls_server_name: r.tls_server_name || "",
      })),
    })),
  }));
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState(
    Math.max(
      0,
      initial.listeners.findIndex((l) => l.id === initialListener),
    ),
  );
  const l = c.listeners[selected];
  const setListener = (patch: Partial<Listener>) =>
    setC((p) => ({
      ...p,
      listeners: p.listeners.map((item, i) =>
        i === selected ? { ...item, ...patch } : item,
      ),
    }));
  const route = (): Route => ({
    sni: "",
    path: "",
    headers: {},
    backend_id: backends[0]?.id || "",
    scheme: "http",
    alpn: "auto",
    tls_verify: true,
    tls_server_name: "",
  });
  const add = () => {
    setSelected(c.listeners.length);
    setC({
      ...c,
      listeners: [
        ...c.listeners,
        {
          id: uid(),
          name: `Слушатель ${c.listeners.length + 1}`,
          bind: `0.0.0.0:${1060 + c.listeners.length}`,
          mode: "l4-port",
          protocol: "tcp",
          tls: false,
          alpn: ["http/1.1"],
          cert_location: "node",
          cert_file: "",
          key_file: "",
          routes: [route()],
        },
      ],
    });
  };
  const setRoute = (i: number, patch: Partial<Route>) =>
    setListener({
      routes: l.routes.map((r, j) => (i === j ? { ...r, ...patch } : r)),
    });
  return (
    <Modal
      title={initial.name ? "Настроить ядро" : "Создать ядро"}
      subtitle="Слушатели, маршруты и TLS-терминация"
      icon={Cpu}
      onClose={onClose}
      busy={busy}
      wide
      onSave={async () => {
        setBusy(true);
        try {
          await api("/cores/" + c.id, "PUT", c);
          onSaved();
          onClose();
          notify("Ядро сохранено. Настройки передаются узлам");
        } catch (e) {
          notify((e as Error).message, true);
        } finally {
          setBusy(false);
        }
      }}
    >
      <Field label="Название конфигурации">
        <input
          required
          value={c.name}
          onChange={(e) => setC({ ...c, name: e.target.value })}
          placeholder="Например, Production gateway"
        />
      </Field>
      <div className="core-layout">
        <aside className="listeners-side">
          <div className="section-label">
            <h3>
              Слушатели <Badge>{c.listeners.length}</Badge>
            </h3>
            <button
              type="button"
              className="icon-btn"
              onClick={add}
              aria-label="Добавить слушатель"
            >
              <Plus size={17} />
            </button>
          </div>
          {c.listeners.map((item, i) => (
            <button
              type="button"
              className={`listener-tab ${i === selected ? "selected" : ""}`}
              key={item.id}
              onClick={() => setSelected(i)}
            >
              <Radio size={16} />
              <div>
                <strong>{item.name}</strong>
                <small>
                  {item.bind} · {item.protocol.toUpperCase()}
                </small>
              </div>
              <ChevronRight size={14} />
            </button>
          ))}
          {c.listeners.length === 0 && (
            <Button small onClick={add}>
              <Plus size={14} />
              Добавить
            </Button>
          )}
          <div className="side-tip">
            <ShieldCheck size={16} />
            <p>Открытые сессии продолжают работать со своей конфигурацией.</p>
          </div>
        </aside>
        <div className="listener-content">
          {!l ? (
            <Empty
              icon={Radio}
              title="Добавьте слушатель"
              text="Укажите порт, режим и backend для входящего трафика."
              action={
                <Button small onClick={add}>
                  <Plus size={14} />
                  Создать слушатель
                </Button>
              }
            />
          ) : (
            <>
              <div className="section-label">
                <h3>
                  <Radio size={16} /> Настройки слушателя
                </h3>
                <button
                  type="button"
                  className="icon-btn danger"
                  aria-label="Удалить слушатель"
                  onClick={() => {
                    setC({
                      ...c,
                      listeners: c.listeners.filter((_, i) => i !== selected),
                    });
                    setSelected(Math.max(0, selected - 1));
                  }}
                >
                  <Trash2 size={16} />
                </button>
              </div>
              <div className="two-col">
                <Field label="Название">
                  <input
                    required
                    value={l.name}
                    onChange={(e) => setListener({ name: e.target.value })}
                  />
                </Field>
                <Field label="Адрес прослушивания">
                  <input
                    required
                    value={l.bind}
                    onChange={(e) => setListener({ bind: e.target.value })}
                    placeholder="0.0.0.0:1060"
                  />
                </Field>
                <Field label="Режим">
                  <select
                    value={l.mode}
                    onChange={(e) => {
                      const mode = e.target.value;
                      setListener({
                        mode,
                        protocol: mode === "l4-port" ? l.protocol : "tcp",
                        tls: mode === "l7-http" && l.tls,
                        routes:
                          mode === "l4-port"
                            ? [
                                {
                                  ...route(),
                                  backend_id: l.routes[0]?.backend_id || "",
                                },
                              ]
                            : l.routes.map((r) => ({
                                ...r,
                                path: "",
                                headers: {},
                                scheme: "http",
                                alpn: "auto",
                                tls_verify: true,
                                tls_server_name: "",
                              })),
                      });
                    }}
                  >
                    {Object.entries(modes).map(([v, s]) => (
                      <option key={v} value={v}>
                        {s}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Протокол">
                  <select
                    value={l.protocol}
                    onChange={(e) => setListener({ protocol: e.target.value })}
                  >
                    <option value="tcp">TCP</option>
                    {l.mode === "l4-port" && <option value="udp">UDP</option>}
                  </select>
                </Field>
              </div>
              {l.mode === "l7-http" && (
                <div className="tls-box">
                  <Toggle
                    value={l.tls}
                    onChange={(v) => setListener({ tls: v })}
                    label="Расшифровывать TLS-трафик"
                  />
                  {l.tls && (
                    <>
                      <Field
                        label="ALPN клиента"
                        hint="Для WebSocket включите h1. При выборе обоих HTTP/2 имеет приоритет."
                      >
                        <select
                          value={
                            l.alpn.length === 2
                              ? "both"
                              : l.alpn[0] === "h2"
                                ? "h2"
                                : "h1"
                          }
                          onChange={(e) =>
                            setListener({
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
                      </Field>
                      <div className="segmented">
                        <button
                          type="button"
                          className={
                            l.cert_location === "node" ? "selected" : ""
                          }
                          onClick={() => setListener({ cert_location: "node" })}
                        >
                          <Server size={14} />
                          Сертификат на ноде
                        </button>
                        <button
                          type="button"
                          className={
                            l.cert_location === "panel" ? "selected" : ""
                          }
                          onClick={() =>
                            setListener({ cert_location: "panel" })
                          }
                        >
                          <LayoutDashboard size={14} />
                          На панели
                        </button>
                      </div>
                      <Field label="Путь до сертификата (PEM)">
                        <input
                          required
                          value={l.cert_file}
                          onChange={(e) =>
                            setListener({ cert_file: e.target.value })
                          }
                          placeholder="/etc/letsencrypt/live/example.com/fullchain.pem"
                        />
                      </Field>
                      <Field label="Путь до приватного ключа">
                        <input
                          required
                          value={l.key_file}
                          onChange={(e) =>
                            setListener({ key_file: e.target.value })
                          }
                          placeholder="/etc/letsencrypt/live/example.com/privkey.pem"
                        />
                      </Field>
                      <small>
                        При выборе панели PEM и ключ передаются ноде по
                        защищённому API.
                      </small>
                    </>
                  )}
                </div>
              )}
              <div className="section-label">
                <div>
                  <h3>
                    Маршруты <Badge>{l.routes.length}</Badge>
                  </h3>
                  <p>
                    Проверяются сверху вниз. Пустое условие — любое значение.
                  </p>
                </div>
                {l.mode !== "l4-port" && (
                  <Button
                    small
                    onClick={() =>
                      setListener({ routes: [...l.routes, route()] })
                    }
                  >
                    <Plus size={13} />
                    Маршрут
                  </Button>
                )}
              </div>
              {l.routes.map((r, i) => (
                <div className="route-card" key={`${l.id}-${i}`}>
                  <div className="route-head">
                    <span>
                      <GitBranch size={14} /> Маршрут {i + 1}
                    </span>
                    <div>
                      {i > 0 && (
                        <button
                          type="button"
                          className="text-button"
                          onClick={() => {
                            const routes = [...l.routes];
                            [routes[i - 1], routes[i]] = [
                              routes[i],
                              routes[i - 1],
                            ];
                            setListener({ routes });
                          }}
                        >
                          Выше
                        </button>
                      )}
                      {l.routes.length > 1 && (
                        <button
                          type="button"
                          className="icon-btn danger"
                          aria-label="Удалить маршрут"
                          onClick={() =>
                            setListener({
                              routes: l.routes.filter((_, j) => i !== j),
                            })
                          }
                        >
                          <X size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                  <div className="two-col">
                    {l.mode !== "l4-port" && (
                      <Field label="TLS SNI">
                        <input
                          value={r.sni}
                          onChange={(e) => setRoute(i, { sni: e.target.value })}
                          placeholder="example.com или *.example.com"
                        />
                      </Field>
                    )}
                    <Field label="Backend">
                      <select
                        required
                        value={r.backend_id}
                        onChange={(e) =>
                          setRoute(i, { backend_id: e.target.value })
                        }
                      >
                        <option value="" disabled>
                          Выберите backend
                        </option>
                        {backends.map((b) => (
                          <option key={b.id} value={b.id}>
                            {b.name}
                          </option>
                        ))}
                      </select>
                    </Field>
                    {l.mode === "l7-http" && (
                      <>
                        <Field label="Префикс пути">
                          <input
                            value={r.path}
                            onChange={(e) =>
                              setRoute(i, { path: e.target.value })
                            }
                            placeholder="/api/"
                          />
                        </Field>
                        <Field label="Протокол backend">
                          <select
                            value={r.scheme}
                            onChange={(e) =>
                              setRoute(i, {
                                scheme: e.target.value as Route["scheme"],
                              })
                            }
                          >
                            <option value="http">HTTP</option>
                            <option value="https">HTTPS</option>
                          </select>
                        </Field>
                        <Field
                          label="ALPN backend"
                          hint="WebSocket автоматически использует h1. HTTP + h2 означает h2c."
                        >
                          <select
                            value={r.alpn}
                            onChange={(e) =>
                              setRoute(i, {
                                alpn: e.target.value as Route["alpn"],
                              })
                            }
                          >
                            <option value="auto">Авто</option>
                            <option value="h1">h1 · HTTP/1.1</option>
                            <option value="h2">h2 · HTTP/2</option>
                          </select>
                        </Field>
                        {r.scheme === "https" && (
                          <Field
                            label="TLS SNI backend"
                            hint="Необязательно. По умолчанию — имя или IP исходящего сервера."
                          >
                            <input
                              value={r.tls_server_name}
                              onChange={(e) =>
                                setRoute(i, { tls_server_name: e.target.value })
                              }
                              placeholder="origin.example.com"
                            />
                          </Field>
                        )}
                      </>
                    )}
                  </div>
                  {l.mode === "l7-http" && r.scheme === "https" && (
                    <div className="route-tls-verify">
                      <Toggle
                        value={r.tls_verify}
                        onChange={(value) => setRoute(i, { tls_verify: value })}
                        label="Проверять сертификат backend"
                      />
                    </div>
                  )}
                  {l.mode === "l7-http" && (
                    <HeaderConditions
                      key={`${l.id}-${i}`}
                      headers={r.headers}
                      onChange={(headers) => setRoute(i, { headers })}
                    />
                  )}
                </div>
              ))}
              {!backends.length && (
                <div className="info-note warning">
                  <CircleHelp size={17} />
                  <span>Сначала создайте backend во вкладке «Бекенды».</span>
                </div>
              )}
            </>
          )}
        </div>
      </div>
    </Modal>
  );
}

function App() {
  const [auth, setAuth] = useState(false);
  const [loading, setLoading] = useState(true);
  const [state, setState] = useState<State | null>(null);
  const [page, setPage] = useState("Главная");
  const [samples, setSamples] = useState<Sample[]>([]);
  const [hours, setHours] = useState(1);
  const [filterNode, setFilterNode] = useState("");
  const [query, setQuery] = useState("");
  const [toast, setToast] = useState<{ text: string; error: boolean } | null>(
    null,
  );
  const [editingNode, setEditingNode] = useState<Node | null>(null);
  const [editingBackend, setEditingBackend] = useState<Backend | null>(null);
  const [editingCore, setEditingCore] = useState<Core | null>(null);
  const [editingDomains, setEditingDomains] = useState<{
    channel: Channel;
    route: number;
  } | null>(null);
  const [coreListener, setCoreListener] = useState<string>();
  const [remove, setRemove] = useState<{
    kind: string;
    id: string;
    name: string;
  } | null>(null);
  const [removing, setRemoving] = useState(false);
  const [forceDetach, setForceDetach] = useState(false);
  const [mobile, setMobile] = useState(false);
  const [guide, setGuide] = useState(false);
  const [refresh, setRefresh] = useState(false);
  const [loginError, setLoginError] = useState("");
  const [loginBusy, setLoginBusy] = useState(false);
  const notify = (text: string, error = false) => {
    setToast({ text, error });
  };
  const load = async () => {
    try {
      const s = await api<State>("/state");
      setState(s);
      setAuth(true);
    } catch (e) {
      if ((e as Error).message === "Требуется вход") setAuth(false);
      else notify("Не удалось обновить данные: " + (e as Error).message, true);
    } finally {
      setLoading(false);
    }
  };
  const loadSamples = async () => {
    try {
      setSamples(
        await api<Sample[]>(`/statistics?hours=${hours}&node_id=${filterNode}`),
      );
    } catch {}
  };
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 3000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    if (!auth) return;
    void loadSamples();
    const t = setInterval(() => void loadSamples(), 5000);
    return () => clearInterval(t);
  }, [auth, hours, filterNode]);
  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), toast.error ? 12000 : 4500);
    return () => clearTimeout(t);
  }, [toast]);
  const createNode = () =>
    setEditingNode({
      id: uid(),
      name: "",
      address: "",
      port: 9443,
      api_key: "",
      certificate: "",
      core_id: state?.cores[0]?.id || "",
      interval: 5,
      timeout: 10,
      enabled: true,
    });
  const createBackend = () =>
    setEditingBackend({
      id: uid(),
      name: "",
      algorithm: "round-robin",
      hash_ttl: 3600,
      targets: [
        { id: uid(), address: "", weight: 1, enabled: true, load_url: "" },
      ],
    });
  const createCore = () =>
    setEditingCore({ id: uid(), name: "", listeners: [] });
  const check = async (n: Node) => {
    try {
      const s = await api<Status>("/nodes/" + n.id + "/check", "POST");
      notify(
        s.error || s.sync_error || `${n.name}: подключён · ${s.latency_ms} мс`,
        !!(s.error || s.sync_error),
      );
      void load();
    } catch (e) {
      notify((e as Error).message, true);
    }
  };
  if (loading)
    return (
      <div className="loading">
        <div className="brand-mark">
          <Waves />
        </div>
        <span>VEXUS</span>
        <RefreshCw size={18} className="spin" />
      </div>
    );
  if (!auth)
    return (
      <div className="login-page">
        <div className="login-glow" />
        <form
          className="login-card"
          onSubmit={async (e) => {
            e.preventDefault();
            const data = new FormData(e.currentTarget);
            setLoginBusy(true);
            try {
              await api("/login", "POST", Object.fromEntries(data));
              await load();
            } catch (err) {
              setLoginError((err as Error).message);
            } finally {
              setLoginBusy(false);
            }
          }}
        >
          <div className="login-brand">
            <div className="brand-mark">
              <Waves size={26} />
            </div>
            <span>
              VEXUS<span className="brand-suffix"> / BALANCER</span>
            </span>
          </div>
          <Badge tone="blue">
            <ShieldCheck size={12} /> Защищённая панель
          </Badge>
          <h1>
            Управление трафиком.
            <br />
            <span>Под вашим контролем.</span>
          </h1>
          <p>
            Войдите, чтобы управлять узлами, маршрутами
            <br />и распределением нагрузки.
          </p>
          <Field label="Имя пользователя">
            <input
              name="username"
              defaultValue="admin"
              required
              autoComplete="username"
            />
          </Field>
          <Field label="Пароль">
            <input
              name="password"
              type="password"
              required
              autoComplete="current-password"
              autoFocus
              placeholder="Введите пароль администратора"
            />
          </Field>
          {loginError && <div className="form-error">{loginError}</div>}
          <Button type="submit" primary disabled={loginBusy}>
            {loginBusy ? (
              <RefreshCw size={16} className="spin" />
            ) : (
              <KeyRound size={16} />
            )}
            Войти в панель
          </Button>
          <div className="login-note">
            Пароль первого входа: <code>data/admin-password.txt</code>
          </div>
        </form>
        <span className="login-footer">
          Vexus Balancer · Control plane v0.2.0
        </span>
      </div>
    );
  const s = state!;
  const nodes = s.nodes.filter(
    (n) =>
      n.name.toLowerCase().includes(query.toLowerCase()) ||
      n.address.includes(query),
  );
  const backends = s.backends.filter((b) =>
    b.name.toLowerCase().includes(query.toLowerCase()),
  );
  const cores = s.cores.filter((c) =>
    c.name.toLowerCase().includes(query.toLowerCase()),
  );
  const online = s.nodes.filter((n) => n.enabled && n.status?.online).length;
  const active = s.nodes.reduce((v, n) => v + (n.status?.active || 0), 0);
  const total = s.nodes.reduce((v, n) => v + (n.status?.total || 0), 0);
  const incoming = s.nodes.reduce((v, n) => v + (n.status?.bytes_in || 0), 0);
  const outgoing = s.nodes.reduce((v, n) => v + (n.status?.bytes_out || 0), 0);
  const listeners = s.cores.reduce((v, c) => v + c.listeners.length, 0);
  const issues = s.nodes.filter(
    (n) => n.enabled && (!n.status?.online || n.status.sync_error),
  );
  const nav = [
    { name: "Главная", icon: LayoutDashboard },
    { name: "Статистика", icon: Activity },
    { name: "Узлы", icon: Network, count: s.nodes.length },
    { name: "Ядра (Правила)", icon: Cpu, count: s.cores.length },
    { name: "Бекенды", icon: Database, count: s.backends.length },
  ];
  const descriptions: Record<string, string> = {
    Главная: "Обзор инфраструктуры и состояния балансировки",
    Статистика: "Соединения и трафик ваших узлов",
    Узлы: "Подключение и мониторинг серверов балансировки",
    "Ядра (Правила)": "Конфигурации слушателей и маршрутизации",
    Бекенды: "Серверные пулы и алгоритмы распределения",
  };
  return (
    <>
      <div className="app-shell">
        <aside className={`sidebar ${mobile ? "visible" : ""}`}>
          <a
            className="brand"
            href="#"
            onClick={(e) => {
              e.preventDefault();
              setPage("Главная");
            }}
          >
            <div className="brand-mark">
              <Waves size={23} />
            </div>
            <div>
              <strong>
                VEXUS<span className="version">v0.1</span>
              </strong>
              <small>BALANCER CONTROL</small>
            </div>
            <button
              type="button"
              className="icon-btn mobile-close"
              aria-label="Закрыть меню"
              onClick={(e) => {
                e.preventDefault();
                setMobile(false);
              }}
            >
              <X size={17} />
            </button>
          </a>
          <div className="workspace">
            <div className="workspace-icon">
              <Layers3 size={17} />
            </div>
            <div>
              <strong>Моя инфраструктура</strong>
              <small>Рабочее пространство</small>
            </div>
            <ChevronDown size={14} />
          </div>
          <div className="nav-label">ПЛАТФОРМА</div>
          <nav>
            {nav.map(({ name, icon: Icon, count }) => (
              <button
                key={name}
                className={page === name ? "active" : ""}
                onClick={() => {
                  setPage(name);
                  setQuery("");
                  setMobile(false);
                }}
              >
                <Icon size={18} />
                <span>{name}</span>
                {count !== undefined && (
                  <span className="nav-count">{count}</span>
                )}
              </button>
            ))}
          </nav>
          <div className="sidebar-status">
            <div className="status-heading">
              <span className={`status-dot ${issues.length ? "amber" : ""}`} />
              <strong>
                {!s.nodes.length
                  ? "Готово к подключению"
                  : issues.length
                    ? "Требуется внимание"
                    : "Система работает"}
              </strong>
            </div>
            <p>
              {online} из {s.nodes.length} узлов в сети
            </p>
            <div className="small-track">
              <i
                style={{
                  width: `${s.nodes.length ? (online / s.nodes.length) * 100 : 0}%`,
                }}
              />
            </div>
            <span>HTTPS · проверка сертификатов</span>
          </div>
          <div className="sidebar-bottom">
            <button onClick={() => setGuide(true)}>
              <CircleHelp size={17} /> Подключение узла{" "}
              <ExternalLink size={13} />
            </button>
            <div className="sidebar-divider" />
            <div className="user">
              <div className="avatar">A</div>
              <div>
                <strong>Администратор</strong>
                <small>Полный доступ</small>
              </div>
              <button
                className="icon-btn"
                aria-label="Выйти"
                onClick={async () => {
                  await api("/logout", "POST");
                  setAuth(false);
                }}
              >
                <LogOut size={16} />
              </button>
            </div>
          </div>
        </aside>
        {mobile && (
          <div className="sidebar-backdrop" onClick={() => setMobile(false)} />
        )}
        <main>
          <header className="topbar">
            <div className="breadcrumbs">
              <button
                className="icon-btn mobile-menu"
                onClick={() => setMobile(true)}
                aria-label="Открыть меню"
              >
                <Menu size={19} />
              </button>
              <span>Рабочее пространство</span>
              <ChevronRight size={13} />
              <strong>{page}</strong>
            </div>
            <div className="topbar-right">
              <span className="live-indicator">
                <span className="status-dot" /> Live
              </span>
              <span className="top-separator" />
              <span className="top-time">
                {new Date().toLocaleDateString("ru", {
                  day: "numeric",
                  month: "long",
                })}
              </span>
              <div className="avatar small-avatar">A</div>
            </div>
          </header>
          <div className="page-content">
            <div className="page-heading">
              <div>
                <div className="eyebrow">VEXUS / CONTROL PLANE</div>
                <h1>
                  {page === "Главная" ? "Панель управления" : page}
                  <span className="page-info" title={descriptions[page]}>
                    <CircleHelp size={16} />
                  </span>
                </h1>
                <p>{descriptions[page]}</p>
              </div>
              <div className="heading-actions">
                <Button
                  onClick={async () => {
                    setRefresh(true);
                    await Promise.all([load(), loadSamples()]);
                    setRefresh(false);
                  }}
                >
                  <RefreshCw size={15} className={refresh ? "spin" : ""} />
                  <span className="refresh-label">Обновить</span>
                </Button>
                <Button
                  primary
                  onClick={
                    page === "Бекенды"
                      ? createBackend
                      : page === "Ядра (Правила)"
                        ? createCore
                        : createNode
                  }
                >
                  <Plus size={16} />
                  {page === "Бекенды"
                    ? "Создать backend"
                    : page === "Ядра (Правила)"
                      ? "Создать ядро"
                      : "Добавить узел"}
                </Button>
              </div>
            </div>
            {(page === "Главная" || page === "Статистика") && (
              <>
                <div className="stats-grid">
                  <Metric
                    icon={Network}
                    label="Узлы в сети"
                    value={
                      <>
                        {online}
                        <span className="value-secondary">
                          {" "}
                          / {s.nodes.length}
                        </span>
                      </>
                    }
                    footer={
                      <>
                        <span className="status-dot" />{" "}
                        {online === s.nodes.length && online
                          ? "Все узлы доступны"
                          : `${s.nodes.length - online} не в сети`}
                      </>
                    }
                    accent="green"
                  />
                  <Metric
                    icon={GitBranch}
                    label="Активные соединения"
                    value={active.toLocaleString("ru")}
                    footer={
                      <>
                        Всего обработано <b>{total.toLocaleString("ru")}</b>
                      </>
                    }
                  />
                  <Metric
                    icon={Waves}
                    label="Общий трафик"
                    value={bytes(incoming + outgoing)}
                    footer={
                      <>
                        <span className="green-text">
                          <ArrowDown size={12} />
                          {bytes(incoming)}
                        </span>
                        <span className="blue-text">
                          <ArrowUp size={12} />
                          {bytes(outgoing)}
                        </span>
                      </>
                    }
                  />
                  <Metric
                    icon={Radio}
                    label="Слушатели"
                    value={listeners}
                    footer={
                      <>
                        <span>{s.cores.length} конфигураций</span>
                        <Badge tone="blue">L4 / L7</Badge>
                      </>
                    }
                  />
                </div>
                {page === "Главная" && (
                  <RoutingTopology
                    state={s}
                    onEdit={(channel, route) =>
                      setEditingDomains({ channel, route })
                    }
                  />
                )}
                <div className="overview-grid">
                  <section className="panel traffic-panel">
                    <div className="panel-head">
                      <div>
                        <h2>
                          <Activity size={17} />
                          Трафик узлов
                        </h2>
                        <p>Скорость передачи данных, байт/сек</p>
                      </div>
                      <div className="chart-controls">
                        <span className="legend">
                          <i className="green-bg" />
                          Входящий <i className="blue-bg" />
                          Исходящий
                        </span>
                        <select
                          aria-label="Период статистики"
                          value={hours}
                          onChange={(e) => setHours(+e.target.value)}
                        >
                          <option value="1">За час</option>
                          <option value="6">За 6 часов</option>
                          <option value="24">За сутки</option>
                          <option value="168">За неделю</option>
                        </select>
                      </div>
                    </div>
                    <Chart samples={samples} />
                    <div className="chart-bottom">
                      <span>
                        <Clock3 size={12} /> Обновление каждые 5 секунд
                      </span>
                      <span>Данные с момента запуска нод</span>
                    </div>
                  </section>
                  <section className="panel resources-panel">
                    <div className="panel-head">
                      <div>
                        <h2>
                          <Cpu size={17} />
                          Ресурсы панели
                        </h2>
                        <p>Сервер управляющей панели</p>
                      </div>
                      <Badge>LIVE</Badge>
                    </div>
                    <Resource
                      icon={Cpu}
                      label="Процессор"
                      text={`${s.system.cpu.toFixed(1)}%`}
                      pct={s.system.cpu}
                      sub={`${s.system.cores} логических ядер`}
                    />
                    <Resource
                      icon={Database}
                      label="Оперативная память"
                      text={`${bytes(s.system.ram_used)} / ${bytes(s.system.ram_total)}`}
                      pct={(s.system.ram_used / s.system.ram_total) * 100}
                    />
                    <Resource
                      icon={HardDrive}
                      label="Дисковое пространство"
                      text={`${bytes(s.system.disk_used)} / ${bytes(s.system.disk_total)}`}
                      pct={(s.system.disk_used / s.system.disk_total) * 100}
                    />
                    <div className="uptime">
                      <Clock3 size={14} />
                      <span>Время работы панели</span>
                      <strong>{ago(s.system.uptime)}</strong>
                    </div>
                  </section>
                </div>
              </>
            )}
            {page === "Главная" && (
              <>
                <section className="panel">
                  <div className="panel-head">
                    <div>
                      <h2>
                        <Network size={17} />
                        Состояние узлов <Badge>{s.nodes.length}</Badge>
                      </h2>
                      <p>Доступность и текущая нагрузка инфраструктуры</p>
                    </div>
                    <button
                      className="text-button"
                      onClick={() => setPage("Узлы")}
                    >
                      Все узлы <ChevronRight size={14} />
                    </button>
                  </div>
                  <NodeTable
                    nodes={s.nodes}
                    cores={s.cores}
                    onEdit={setEditingNode}
                    onCheck={check}
                    onDelete={(n) =>
                      setRemove({ kind: "nodes", id: n.id, name: n.name })
                    }
                  />
                  {!s.nodes.length && (
                    <Empty
                      title="Подключите первый узел"
                      text="Запустите Go-ноду и добавьте её IP-адрес, API-ключ и сертификат."
                      action={
                        <Button small primary onClick={createNode}>
                          <Plus size={14} />
                          Добавить узел
                        </Button>
                      }
                    />
                  )}
                </section>
                <div className="bottom-grid">
                  <section className="panel">
                    <div className="panel-head">
                      <div>
                        <h2>
                          <Clock3 size={17} />
                          Последние события
                        </h2>
                        <p>Подключения и изменения конфигурации</p>
                      </div>
                      <Badge>{s.events.length}</Badge>
                    </div>
                    <div className="events">
                      {s.events.slice(0, 5).map((e) => (
                        <div className="event" key={e.id}>
                          <div
                            className={`event-icon ${e.level === "error" ? "err" : ""}`}
                          >
                            {e.level === "error" ? (
                              <Activity size={15} />
                            ) : (
                              <CheckCheck size={15} />
                            )}
                          </div>
                          <div>
                            <span>{e.text}</span>
                            <small>
                              {new Date(e.ts * 1000).toLocaleString("ru")}
                            </small>
                          </div>
                          <Badge tone={e.level === "error" ? "red" : "green"}>
                            {e.level === "error" ? "Ошибка" : "Успешно"}
                          </Badge>
                        </div>
                      ))}
                      {!s.events.length && (
                        <div className="muted no-events">
                          Пока нет событий. Здесь появится история работы узлов.
                        </div>
                      )}
                    </div>
                  </section>
                  <section className="panel routing-summary">
                    <div className="panel-head">
                      <div>
                        <h2>
                          <Layers3 size={17} />
                          Конфигурация сети
                        </h2>
                        <p>От входящего соединения до сервера</p>
                      </div>
                    </div>
                    <div className="flow">
                      <div>
                        <Network size={21} />
                        <b>{s.nodes.length}</b>
                        <span>узлов</span>
                      </div>
                      <ChevronRight size={16} />
                      <div>
                        <Cpu size={21} />
                        <b>{s.cores.length}</b>
                        <span>ядер</span>
                      </div>
                      <ChevronRight size={16} />
                      <div>
                        <Database size={21} />
                        <b>{s.backends.length}</b>
                        <span>бекендов</span>
                      </div>
                    </div>
                    <div className="summary-note">
                      <ShieldCheck size={16} />
                      <div>
                        <strong>Плавное применение настроек</strong>
                        <p>
                          Новые соединения используют актуальные правила.
                          <br />
                          Открытые сессии продолжают работать.
                        </p>
                      </div>
                    </div>
                  </section>
                </div>
              </>
            )}
            {page === "Статистика" && (
              <>
                <section className="panel">
                  <div className="panel-head">
                    <div>
                      <h2>
                        <GitBranch size={17} />
                        Активные соединения
                      </h2>
                      <p>История нагрузки по выбранным узлам</p>
                    </div>
                    <select
                      aria-label="Фильтр по узлу"
                      value={filterNode}
                      onChange={(e) => setFilterNode(e.target.value)}
                    >
                      <option value="">Все узлы</option>
                      {s.nodes.map((n) => (
                        <option key={n.id} value={n.id}>
                          {n.name}
                        </option>
                      ))}
                    </select>
                  </div>
                  <Chart samples={samples} metric="active" />
                </section>
                <section className="panel">
                  <div className="panel-head">
                    <div>
                      <h2>
                        <Database size={17} />
                        Серверы backend
                      </h2>
                      <p>Проверки TCP connect и локальные счётчики нод</p>
                    </div>
                  </div>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>Узел / backend</th>
                          <th>Сервер</th>
                          <th>TCP-проверка</th>
                          <th>Задержка</th>
                          <th>Активных</th>
                          <th>Всего сессий</th>
                          <th>Нагрузка</th>
                        </tr>
                      </thead>
                      <tbody>
                        {s.nodes.flatMap((n) =>
                          Object.values(n.status?.targets || {}).map((t) => (
                            <tr key={n.id + t.backend_id + t.target_id}>
                              <td>
                                <strong>{n.name}</strong>
                                <small>
                                  {
                                    s.backends.find(
                                      (b) => b.id === t.backend_id,
                                    )?.name
                                  }
                                </small>
                              </td>
                              <td className="mono">{t.address}</td>
                              <td>
                                <Badge
                                  tone={
                                    t.probed
                                      ? t.healthy
                                        ? "green"
                                        : "red"
                                      : "neutral"
                                  }
                                >
                                  {!t.probed
                                    ? "Ожидает"
                                    : t.healthy
                                      ? "Доступен"
                                      : "Недоступен"}
                                </Badge>
                              </td>
                              <td>{t.ping_ms.toFixed(1)} мс</td>
                              <td>{t.active}</td>
                              <td>{t.total}</td>
                              <td>
                                {t.load_valid
                                  ? t.load.toFixed(2)
                                  : "По сессиям"}
                              </td>
                            </tr>
                          )),
                        )}
                      </tbody>
                    </table>
                  </div>
                  {!s.nodes.some(
                    (n) => Object.keys(n.status?.targets || {}).length,
                  ) && (
                    <Empty
                      icon={Activity}
                      title="Нет метрик серверов"
                      text="Назначьте узлу ядро с backend и дождитесь опроса."
                    />
                  )}
                </section>
              </>
            )}
            {["Узлы", "Ядра (Правила)", "Бекенды"].includes(page) && (
              <>
                <div className="list-toolbar">
                  <div className="list-tabs">
                    <span className="selected">
                      {page === "Узлы"
                        ? "Все узлы"
                        : page === "Бекенды"
                          ? "Все бекенды"
                          : "Все конфигурации"}
                      <Badge>
                        {page === "Узлы"
                          ? s.nodes.length
                          : page === "Бекенды"
                            ? s.backends.length
                            : s.cores.length}
                      </Badge>
                    </span>
                  </div>
                  <div className="search">
                    <Search size={16} />
                    <input
                      aria-label="Поиск"
                      placeholder="Поиск по названию…"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                    />
                    {query && (
                      <button
                        className="icon-btn"
                        aria-label="Очистить поиск"
                        onClick={() => setQuery("")}
                      >
                        <X size={13} />
                      </button>
                    )}
                  </div>
                </div>
                {page === "Узлы" && (
                  <section className="panel">
                    <NodeTable
                      nodes={nodes}
                      cores={s.cores}
                      onEdit={setEditingNode}
                      onCheck={check}
                      onDelete={(n) =>
                        setRemove({ kind: "nodes", id: n.id, name: n.name })
                      }
                    />
                    {!nodes.length && (
                      <Empty
                        title={
                          query
                            ? "Узлы не найдены"
                            : "Ваша сеть начинается с узла"
                        }
                        text={
                          query
                            ? "Попробуйте изменить поисковый запрос."
                            : "Добавьте сервер балансировки. Связь с панелью защищена сертификатом TLS."
                        }
                        action={
                          !query && (
                            <Button primary onClick={createNode}>
                              <Plus size={14} />
                              Добавить узел
                            </Button>
                          )
                        }
                      />
                    )}
                  </section>
                )}
                {page === "Бекенды" && (
                  <div className="cards-grid">
                    {backends.map((b) => (
                      <section className="panel entity-card" key={b.id}>
                        <div className="entity-head">
                          <div className="entity-icon">
                            <Database size={21} />
                          </div>
                          <div>
                            <h2>{b.name}</h2>
                            <span className="muted">
                              {b.targets.length} исходящих серверов
                            </span>
                          </div>
                          <Badge tone="blue">{algorithms[b.algorithm]}</Badge>
                        </div>
                        <div className="backend-targets">
                          {b.targets.slice(0, 4).map((t) => (
                            <div key={t.id}>
                              <span
                                className={`status-dot ${!t.enabled ? "gray" : ""}`}
                              />
                              <code>{t.address}</code>
                              <span>
                                вес <b>{t.weight}</b>
                              </span>
                            </div>
                          ))}
                          {b.targets.length > 4 && (
                            <small>Ещё {b.targets.length - 4} серверов</small>
                          )}
                        </div>
                        <div className="entity-footer">
                          <span className="muted">
                            <GitBranch size={13} />
                            {s.cores.reduce(
                              (v, c) =>
                                v +
                                c.listeners.filter((l) =>
                                  l.routes.some((r) => r.backend_id === b.id),
                                ).length,
                              0,
                            )}{" "}
                            слушателей
                          </span>
                          <button
                            className="icon-btn danger"
                            aria-label={"Удалить " + b.name}
                            onClick={() =>
                              setRemove({
                                kind: "backends",
                                id: b.id,
                                name: b.name,
                              })
                            }
                          >
                            <Trash2 size={15} />
                          </button>
                          <Button small onClick={() => setEditingBackend(b)}>
                            <Settings2 size={13} />
                            Настроить
                          </Button>
                        </div>
                      </section>
                    ))}
                    {!backends.length && (
                      <section className="panel full-width">
                        <Empty
                          icon={Database}
                          title={
                            query
                              ? "Бекенды не найдены"
                              : "Создайте первый backend"
                          }
                          text="Объедините серверы в пул и выберите алгоритм распределения нагрузки."
                          action={
                            <Button primary onClick={createBackend}>
                              <Plus size={14} />
                              Создать backend
                            </Button>
                          }
                        />
                      </section>
                    )}
                  </div>
                )}
                {page === "Ядра (Правила)" && (
                  <div className="cards-grid">
                    {cores.map((c) => (
                      <section className="panel entity-card" key={c.id}>
                        <div className="entity-head">
                          <div className="entity-icon">
                            <Cpu size={21} />
                          </div>
                          <div>
                            <h2>{c.name}</h2>
                            <span className="muted">
                              {c.listeners.length} слушателей ·{" "}
                              {s.nodes.filter((n) => n.core_id === c.id).length}{" "}
                              узлов
                            </span>
                          </div>
                          <Badge>
                            {c.listeners.length ? "Настроено" : "Пустое"}
                          </Badge>
                        </div>
                        <div className="core-listeners">
                          {c.listeners.slice(0, 4).map((l) => (
                            <div key={l.id}>
                              <Radio size={14} />
                              <div>
                                <strong>{l.name}</strong>
                                <code>{l.bind}</code>
                              </div>
                              <Badge tone="blue">{modes[l.mode]}</Badge>
                              <Badge>{l.protocol.toUpperCase()}</Badge>
                            </div>
                          ))}
                          {!c.listeners.length && (
                            <p className="muted">
                              Добавьте слушатели в настройках ядра.
                            </p>
                          )}
                          {c.listeners.length > 4 && (
                            <small>
                              Ещё {c.listeners.length - 4} слушателей
                            </small>
                          )}
                        </div>
                        <div className="entity-footer">
                          <span className="muted">
                            <ShieldCheck size={13} />
                            Плавное обновление
                          </span>
                          <button
                            className="icon-btn danger"
                            aria-label={"Удалить " + c.name}
                            onClick={() =>
                              setRemove({
                                kind: "cores",
                                id: c.id,
                                name: c.name,
                              })
                            }
                          >
                            <Trash2 size={15} />
                          </button>
                          <Button small onClick={() => setEditingCore(c)}>
                            <Settings2 size={13} />
                            Настроить
                          </Button>
                        </div>
                      </section>
                    ))}
                    {!cores.length && (
                      <section className="panel full-width">
                        <Empty
                          icon={Cpu}
                          title={
                            query
                              ? "Конфигурации не найдены"
                              : "Создайте конфигурацию ядра"
                          }
                          text="Настройте слушатели TCP / UDP, SNI-маршрутизацию и правила HTTP."
                          action={
                            <Button primary onClick={createCore}>
                              <Plus size={14} />
                              Создать ядро
                            </Button>
                          }
                        />
                      </section>
                    )}
                  </div>
                )}
                <div className="info-note">
                  <ShieldCheck size={17} />
                  <span>
                    {page === "Узлы"
                      ? "Панель опрашивает каждый узел с заданным интервалом. Соединения защищены HTTPS и проверкой IP в сертификате."
                      : page === "Бекенды"
                        ? "Изменение пула серверов применяется к новым сессиям. Открытые соединения сохраняют выбранный сервер."
                        : "Назначьте конфигурацию узлу в его настройках. Несколько SNI- или L7-правил могут использовать один порт."}
                  </span>
                </div>
              </>
            )}
            <footer className="page-footer">
              <span>
                <Waves size={13} /> Vexus Balancer{" "}
                <span className="muted">v0.2.0</span>
              </span>
              <span>
                <span className="status-dot" /> Панель подключена{" "}
                <span className="footer-sep">/</span> FastAPI + Go
              </span>
            </footer>
          </div>
        </main>
      </div>
      {editingNode && (
        <NodeEditor
          initial={editingNode}
          cores={s.cores}
          onClose={() => setEditingNode(null)}
          onSaved={() => void load()}
          notify={notify}
        />
      )}
      {editingBackend && (
        <BackendEditor
          initial={editingBackend}
          onClose={() => setEditingBackend(null)}
          onSaved={() => void load()}
          notify={notify}
        />
      )}
      {editingCore && (
        <CoreEditor
          initial={editingCore}
          initialListener={coreListener}
          backends={s.backends}
          onClose={() => {
            setEditingCore(null);
            setCoreListener(undefined);
          }}
          onSaved={() => void load()}
          notify={notify}
        />
      )}
      {editingDomains && (
        <DomainRulesEditor
          state={s}
          channel={editingDomains.channel}
          selected={editingDomains.route}
          onClose={() => setEditingDomains(null)}
          onSaved={() => {
            void load();
            notify("Домены и цели сохранены");
          }}
          onSettings={() => {
            setEditingCore(editingDomains.channel.core);
            setCoreListener(editingDomains.channel.listener.id);
            setEditingDomains(null);
          }}
        />
      )}
      {remove && (
        <Modal
          title="Удалить объект?"
          saveLabel="Удалить"
          icon={Trash2}
          onClose={() => {
            setRemove(null);
            setForceDetach(false);
          }}
          busy={removing}
          onSave={async () => {
            setRemoving(true);
            try {
              await api(
                `/${remove.kind}/${remove.id}?force=${forceDetach}`,
                "DELETE",
              );
              setRemove(null);
              setForceDetach(false);
              void load();
              notify("Объект удалён");
            } catch (e) {
              notify((e as Error).message, true);
            } finally {
              setRemoving(false);
            }
          }}
        >
          <p>Удалить «{remove.name}»?</p>
          <p className="muted">
            {remove.kind === "nodes"
              ? "Панель сначала отключит слушатели узла. Уже открытые сессии завершатся естественным образом."
              : "Объект можно удалить, только если он не используется другими настройками."}
          </p>
          {remove.kind === "nodes" && (
            <>
              <Toggle
                value={forceDetach}
                onChange={setForceDetach}
                label="Удалить только запись из панели"
              />
              {forceDetach && (
                <div className="info-note warning">
                  <CircleHelp size={17} />
                  <span>
                    Панель не будет связываться с узлом. Его слушатели продолжат
                    работать; остановите ноду отдельно.
                  </span>
                </div>
              )}
            </>
          )}
        </Modal>
      )}
      {guide && (
        <div
          className="overlay"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setGuide(false);
          }}
        >
          <div className="modal guide-modal">
            <header className="modal-header">
              <h2>
                <Server size={20} />
                Подключение Go-ноды
              </h2>
              <button
                className="icon-btn"
                aria-label="Закрыть"
                onClick={() => setGuide(false)}
              >
                <X size={18} />
              </button>
            </header>
            <div className="modal-content">
              <p>1. Соберите ноду на сервере с установленным Go:</p>
              <pre>cd node{"\n"}go build -o vexus-node .</pre>
              <p>2. Запустите с публичным IP сервера:</p>
              <pre>./vexus-node --ip 203.0.113.10 --listen 0.0.0.0:9443</pre>
              <p>
                3. Нода создаст файлы в папке <code>data/</code>:
              </p>
              <ul>
                <li>
                  <code>api-cert.pem</code> — сертификат для панели
                </li>
                <li>
                  <code>api-token.txt</code> — API-ключ
                </li>
                <li>
                  <code>api-key.pem</code> — приватный ключ, хранится на ноде
                </li>
              </ul>
              <p>
                4. Добавьте узел: укажите IP, порт 9443, API-ключ и
                PEM-сертификат. Назначьте ядро с правилами.
              </p>
              <div className="info-note">
                <ShieldCheck size={17} />
                <span>
                  Откройте порт API только для IP панели. Порты слушателей
                  открываются отдельно под ваши правила.
                </span>
              </div>
            </div>
            <footer>
              <Button
                primary
                onClick={() => {
                  setGuide(false);
                  createNode();
                }}
              >
                <Plus size={15} />
                Добавить узел
              </Button>
            </footer>
          </div>
        </div>
      )}
      {toast && (
        <div role="status" className={`toast ${toast.error ? "error" : ""}`}>
          {toast.error ? <CircleHelp size={18} /> : <CheckCheck size={18} />}
          <span>{toast.text}</span>
          <button
            className="icon-btn"
            aria-label="Закрыть уведомление"
            onClick={() => setToast(null)}
          >
            <X size={16} />
          </button>
        </div>
      )}
    </>
  );
}

function Metric({
  icon: Icon,
  label,
  value,
  footer,
  accent = "blue",
}: {
  icon: typeof Network;
  label: string;
  value: React.ReactNode;
  footer: React.ReactNode;
  accent?: string;
}) {
  return (
    <section className="panel metric">
      <div className="metric-top">
        <span>{label}</span>
        <div className={`metric-icon ${accent}`}>
          <Icon size={18} />
        </div>
      </div>
      <div className="metric-value">{value}</div>
      <div className="metric-footer">{footer}</div>
    </section>
  );
}
function Resource({
  icon: Icon,
  label,
  text,
  pct,
  sub,
}: {
  icon: typeof Cpu;
  label: string;
  text: string;
  pct: number;
  sub?: string;
}) {
  return (
    <div className="resource">
      <div className="resource-title">
        <span>
          <Icon size={14} />
          {label}
        </span>
        <strong>{text}</strong>
      </div>
      <div className="small-track">
        <i style={{ width: `${Math.min(100, pct)}%` }} />
      </div>
      {sub && <small>{sub}</small>}
    </div>
  );
}
function NodeTable({
  nodes,
  cores,
  onEdit,
  onCheck,
  onDelete,
}: {
  nodes: Node[];
  cores: Core[];
  onEdit: (n: Node) => void;
  onCheck: (n: Node) => void;
  onDelete: (n: Node) => void;
}) {
  return (
    <div className="table-wrap">
      <table className="node-table">
        <thead>
          <tr>
            <th>Название / адрес</th>
            <th>Состояние</th>
            <th>Конфигурация</th>
            <th>Соединения</th>
            <th>Трафик</th>
            <th>Опрос</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {nodes.map((n) => (
            <React.Fragment key={n.id}>
              <tr>
                <td>
                  <div className="node-name">
                    <div className="node-icon">
                      <Server size={18} />
                    </div>
                    <div>
                      <button className="name-button" onClick={() => onEdit(n)}>
                        {n.name}
                      </button>
                      <small className="mono">
                        {n.address}:{n.port}
                      </small>
                    </div>
                  </div>
                </td>
                <td>
                  <Badge
                    tone={
                      !n.enabled
                        ? "neutral"
                        : n.status?.online
                          ? "green"
                          : "red"
                    }
                  >
                    <i className="dot" />
                    {!n.enabled
                      ? "Приостановлен"
                      : n.status?.online
                        ? "Подключён"
                        : n.status?.checked_at
                          ? "Недоступен"
                          : "Ожидание"}
                  </Badge>
                  {n.status?.sync_error && (
                    <small className="red-text">Ошибка конфигурации</small>
                  )}
                </td>
                <td>
                  <span className="core-name">
                    <Cpu size={13} />
                    {cores.find((c) => c.id === n.core_id)?.name ||
                      "Не назначена"}
                  </span>
                  <small>{n.status?.listeners || 0} активных портов</small>
                </td>
                <td>
                  <strong className="tabular">
                    {(n.status?.active || 0).toLocaleString("ru")}
                  </strong>
                  <small>
                    {(n.status?.total || 0).toLocaleString("ru")} за всё время
                  </small>
                </td>
                <td>
                  <strong className="tabular">
                    {bytes(
                      (n.status?.bytes_in || 0) + (n.status?.bytes_out || 0),
                    )}
                  </strong>
                  <small>
                    <span className="green-text">
                      ↓ {bytes(n.status?.bytes_in)}
                    </span>{" "}
                    <span className="blue-text">
                      ↑ {bytes(n.status?.bytes_out)}
                    </span>
                  </small>
                </td>
                <td>
                  <span className="poll-cell">
                    <span
                      className={`status-dot ${!n.status?.online ? "gray" : ""}`}
                    />
                    {n.interval} сек
                  </span>
                  <small>
                    {n.status?.online ? `${n.status.latency_ms} мс` : "—"}
                  </small>
                </td>
                <td>
                  <div className="row-actions">
                    <button
                      className="icon-btn"
                      title="Проверить статус"
                      aria-label={"Проверить " + n.name}
                      onClick={() => onCheck(n)}
                    >
                      <RefreshCw size={15} />
                    </button>
                    <button
                      className="icon-btn"
                      title="Настройки"
                      aria-label={"Настроить " + n.name}
                      onClick={() => onEdit(n)}
                    >
                      <Settings2 size={15} />
                    </button>
                    <button
                      className="icon-btn danger"
                      title="Удалить"
                      aria-label={"Удалить " + n.name}
                      onClick={() => onDelete(n)}
                    >
                      <Trash2 size={15} />
                    </button>
                  </div>
                </td>
              </tr>
              {(n.status?.sync_error || n.status?.error) && (
                <tr className="node-error-row">
                  <td colSpan={7}>
                    <CircleHelp size={13} />
                    {n.status.sync_error || n.status.error}
                  </td>
                </tr>
              )}
            </React.Fragment>
          ))}
        </tbody>
      </table>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<App />);
