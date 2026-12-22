import React, { useEffect, useState, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity,
  ArrowDown,
  ArrowUp,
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
  UsersRound,
  X,
} from "lucide-react";
import type { Core, Listener, Node, Sample, State, Status } from "./types";
import "./style.css";
import { aggregateSamples, formatMbps, formatByteRate } from "./metrics";
import RoutingTopology from "./RoutingTopology";
import DomainRulesEditor from "./DomainRulesEditor";
import { domainLabel, type Channel } from "./topology";
import ChannelSettings from "./ChannelSettings";
import GuiDialog from "./GuiDialog";
import { channelFor } from "./routing";
import "./unified.css";
import UsersPanel from "./UsersPanel";
import AllowedSNI from "./AllowedSNI";
import "./users.css";

const uid = () =>
  crypto.randomUUID?.() ||
  `${Date.now()}-${Math.random().toString(16).slice(2)}`;
const bytes = (v = 0) => {
  if (!Number.isFinite(v) || v <= 0) return "0 B";
  const n = Math.max(0, Math.min(4, Math.floor(Math.log(v) / Math.log(1024))));
  return `${(v / 1024 ** n).toFixed(n || v < 1 ? 1 : 0)} ${["B", "KB", "MB", "GB", "TB"][n]}`;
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
function Modal(props: {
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
  return <GuiDialog {...props} />;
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
            {metric === "active" ? Math.ceil(max * n) : formatByteRate(max * n)}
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
            <stop offset="0%" stopColor="#60c6da" stopOpacity=".23" />
            <stop offset="100%" stopColor="#60c6da" stopOpacity="0" />
          </linearGradient>
        </defs>
        {[19, 91, 164].map((y) => (
          <line
            key={y}
            x1="0"
            y1={y}
            x2="1000"
            y2={y}
            stroke="#2b4650"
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
          stroke="#60c6da"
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
            : formatByteRate(selected.incoming) +
              " / " +
              formatByteRate(selected.outgoing)}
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
  onClose,
  onSaved,
  notify,
}: {
  initial: Node;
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
          await api("/nodes/" + n.id, "PUT", { ...n, core_id: undefined });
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
  const [editingChannels, setEditingChannels] = useState<{
    node?: Node;
    listener?: Listener;
    create?: boolean;
  } | null>(null);
  const [editingDomains, setEditingDomains] = useState<{
    channel: Channel;
    route: number;
  } | null>(null);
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
  const accountEpoch = useRef(0);
  const accountID = useRef<string | null>(null);
  const accessScope = useRef("");
  const accessEpoch = useRef(0);
  const resetView = () => {
    setEditingNode(null);
    setEditingChannels(null);
    setEditingDomains(null);
    setRemove(null);
    setGuide(false);
    setSamples([]);
    setToast(null);
    setPage("Главная");
    setFilterNode("");
    setQuery("");
    setMobile(false);
  };
  const clearSession = () => {
    accountEpoch.current++;
    accountID.current = null;
    resetView();
    setAuth(false);
    setState(null);
    setLoading(false);
  };
  const renderedAccount = accountEpoch.current;
  const notify = (text: string, error = false) => {
    if (renderedAccount !== accountEpoch.current) return;
    setToast({ text, error });
  };
  const load = async () => {
    const epoch = accountEpoch.current;
    try {
      const s = await api<State>("/state");
      if (epoch !== accountEpoch.current) return;
      if (accountID.current !== s.auth.id) {
        resetView();
        accountID.current = s.auth.id;
      }
      const scope = s.access
        .map((g) => g.node_id + "/" + g.listener_id + "/" + g.generation)
        .sort()
        .join("|");
      if (scope !== accessScope.current) {
        accessEpoch.current++;
        accessScope.current = scope;
        setSamples([]);
      }
      if (s.auth.role === "tenant") {
        setEditingDomains((open) =>
          open &&
          !s.access.some(
            (g) =>
              g.node_id === open.channel.node.id &&
              g.listener_id === open.channel.listener.id,
          )
            ? null
            : open,
        );
        setEditingChannels((open) =>
          open?.node && !s.nodes.some((n) => n.id === open.node!.id)
            ? null
            : open,
        );
      }
      setState(s);
      setAuth(true);
      return s;
    } catch (e) {
      if (epoch !== accountEpoch.current) return;
      if ((e as Error).message === "Требуется вход") clearSession();
      else notify("Не удалось обновить данные: " + (e as Error).message, true);
    } finally {
      if (epoch === accountEpoch.current) setLoading(false);
    }
  };
  const loadSamples = async () => {
    const epoch = accountEpoch.current;
    const scope = accessEpoch.current;
    try {
      const values = await api<Sample[]>(
        `/statistics?hours=${hours}&node_id=${filterNode}`,
      );
      if (epoch === accountEpoch.current && scope === accessEpoch.current)
        setSamples(values);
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
      core_id: "",
      interval: 5,
      timeout: 10,
      enabled: true,
    });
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
              accountEpoch.current++;
              resetView();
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
            Войдите, чтобы управлять своими каналами,
            <br />
            маршрутами и целевыми серверами.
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
            Логин и пароль выдаёт владелец сервиса.
          </div>
        </form>
        <span className="login-footer">
          Vexus Balancer · Control plane v0.4.0
        </span>
      </div>
    );
  const s = state!;
  const nodes = s.nodes.filter(
    (n) =>
      n.name.toLowerCase().includes(query.toLowerCase()) ||
      n.address.includes(query),
  );
  const owner = s.auth.role === "owner";
  const metricsKnown =
    owner ||
    (s.nodes.length > 0 &&
      s.nodes.every(
        (n) =>
          n.status?.active !== undefined &&
          n.status?.total !== undefined &&
          n.status?.bytes_in !== undefined &&
          n.status?.bytes_out !== undefined,
      ));
  const online = s.nodes.filter((n) => n.enabled && n.status?.online).length;
  const active = s.nodes.reduce((v, n) => v + (n.status?.active || 0), 0);
  const total = s.nodes.reduce((v, n) => v + (n.status?.total || 0), 0);
  const incoming = s.nodes.reduce((v, n) => v + (n.status?.bytes_in || 0), 0);
  const outgoing = s.nodes.reduce((v, n) => v + (n.status?.bytes_out || 0), 0);
  const liveNodes = s.nodes.filter((n) => n.enabled && n.status?.online);
  const ratesKnown = liveNodes.every((n) => n.status?.rx_mbps !== undefined && n.status?.tx_mbps !== undefined);
  const rxMbps = ratesKnown ? liveNodes.reduce((v, n) => v + n.status!.rx_mbps!, 0) : undefined;
  const txMbps = ratesKnown ? liveNodes.reduce((v, n) => v + n.status!.tx_mbps!, 0) : undefined;
  const listeners = s.nodes.reduce(
    (v, n) =>
      v + (s.cores.find((c) => c.id === n.core_id)?.listeners.length || 0),
    0,
  );
  const onlineChannels = s.nodes.reduce(
    (count, n) => count + (n.enabled && n.status?.online
      ? s.cores.find((c) => c.id === n.core_id)?.listeners.length || 0
      : 0),
    0,
  );
  const assignedCoreIDs = new Set(s.nodes.map((n) => n.core_id));
  const usedPools = new Set(
    s.cores
      .filter((c) => assignedCoreIDs.has(c.id))
      .flatMap((c) =>
        c.listeners.flatMap((l) => l.routes.map((r) => r.backend_id)),
      ),
  );
  const targetCount = new Set(
    s.backends
      .filter((b) => usedPools.has(b.id))
      .flatMap((b) => b.targets.map((t) => t.address)),
  ).size;
  const issues = s.nodes.filter(
    (n) => n.enabled && (!n.status?.online || n.status.sync_error),
  );
  const nav = [
    { name: "Главная", icon: LayoutDashboard },
    { name: "Статистика", icon: Activity },
    ...(owner ? [{ name: "Узлы", icon: Network, count: s.nodes.length }] : []),
    ...(owner ? [{ name: "Клиенты", icon: UsersRound }] : []),
    ...(!owner ? [{ name: "Разрешённые SNI", icon: ShieldCheck }] : []),
  ];
  const descriptions: Record<string, string> = {
    Главная: owner ? "Обзор инфраструктуры и состояния балансировки" : "Ваши каналы, маршруты и целевые серверы",
    Статистика: owner ? "Соединения и трафик ваших узлов" : "Соединения и трафик ваших каналов",
    Узлы: owner
      ? "Подключение и мониторинг серверов балансировки"
      : "Узлы с выданными вам каналами",
    Клиенты: "Учётные записи, доступ к каналам и разрешённые параметры",
    "Разрешённые SNI": "Домены и шаблоны, доступные для ваших маршрутов",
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
                VEXUS<span className="version">v0.4.0</span>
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
              <strong>{owner ? "Моя инфраструктура" : "Мои каналы"}</strong>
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
              {owner ? `${online} из ${s.nodes.length} узлов в сети` : `${onlineChannels} из ${listeners} каналов доступны`}
            </p>
            <div className="small-track">
              <i
                style={{
                  width: `${s.nodes.length ? (online / s.nodes.length) * 100 : 0}%`,
                }}
              />
            </div>
            <span>{owner ? "HTTPS · проверка сертификатов" : "Доступ только к выданным каналам"}</span>
          </div>
          <div className="sidebar-bottom">
            {owner && (
              <button onClick={() => setGuide(true)}>
                <CircleHelp size={17} /> Подключение узла{" "}
                <ExternalLink size={13} />
              </button>
            )}
            <div className="sidebar-divider" />
            <div className="user">
              <div className="avatar">{s.auth.username[0].toUpperCase()}</div>
              <div>
                <strong>{s.auth.username}</strong>
                <small>
                  {owner ? "Владелец" : "Клиент · только выданные каналы"}
                </small>
              </div>
              <button
                className="icon-btn"
                aria-label="Выйти"
                onClick={async () => {
                  try {
                    await api("/logout", "POST");
                  } finally {
                    clearSession();
                  }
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
              <div className="avatar small-avatar">
                {s.auth.username[0].toUpperCase()}
              </div>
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
                {owner && page !== "Клиенты" && (
                  <Button primary onClick={createNode}>
                    <Plus size={16} />
                    Добавить узел
                  </Button>
                )}
              </div>
            </div>
            {owner && page === "Клиенты" && (
              <UsersPanel state={s} onChanged={() => void load()} />
            )}
            {!owner && page === "Разрешённые SNI" && <AllowedSNI state={s} />}
            {(page === "Главная" || page === "Статистика") && (
              <>
                <div className="stats-grid">
                  <Metric
                    icon={Network}
                    label={owner ? "Узлы в сети" : "Мои каналы"}
                    value={
                      <>
                        {owner ? online : onlineChannels}
                        <span className="value-secondary">
                          {" "}
                          / {owner ? s.nodes.length : listeners}
                        </span>
                      </>
                    }
                    footer={
                      <>
                        <span className="status-dot" />{" "}
                        {owner
                          ? online === s.nodes.length && online ? "Все узлы доступны" : `${s.nodes.length - online} не в сети`
                          : onlineChannels === listeners && listeners ? "Все каналы доступны" : `${listeners - onlineChannels} каналов недоступны`}
                      </>
                    }
                    accent="green"
                  />
                  <Metric
                    icon={GitBranch}
                    label="Активные соединения"
                    value={metricsKnown ? active.toLocaleString("ru") : "—"}
                    footer={
                      <>
                        {metricsKnown ? (
                          <>
                            Всего обработано <b>{total.toLocaleString("ru")}</b>
                          </>
                        ) : (
                          "Ожидание метрик ваших каналов"
                        )}
                      </>
                    }
                  />
                  <Metric
                    icon={Waves}
                    label="Скорость трафика"
                    value={formatMbps(rxMbps === undefined || txMbps === undefined ? undefined : rxMbps + txMbps)}
                    footer={
                      ratesKnown ? (
                        <>
                          <span className="green-text">
                            <ArrowDown size={12} />
                            {formatMbps(rxMbps)}
                          </span>
                          <span className="blue-text">
                            <ArrowUp size={12} />
                            {formatMbps(txMbps)}
                          </span>
                        </>
                      ) : (
                        <>Ожидание метрик ваших каналов</>
                      )
                    }
                  />
                  <Metric
                    icon={Radio}
                    label="Каналы"
                    value={listeners}
                    footer={
                      <>
                        <span>
                          {owner
                            ? "Настройка портов на схеме"
                            : "Только выданные вам каналы"}
                        </span>
                        <Badge tone="blue">L4 / L7</Badge>
                      </>
                    }
                  />
                </div>
                {page === "Главная" && (
                  <RoutingTopology
                    state={s}
                    onAdd={() => setEditingChannels({ create: true })}
                    onEdit={(channel, route) =>
                      setEditingDomains({ channel, route })
                    }
                  />
                )}
                <div
                  className={`overview-grid ${!owner ? "tenant-overview" : ""}`}
                >
                  <section className="panel traffic-panel">
                    <div className="panel-head">
                      <div>
                        <h2>
                          <Activity size={17} />
                          {owner ? "Трафик узлов" : "Трафик моих каналов"}
                        </h2>
                        <p>Скорость передачи данных, Мбит/с</p>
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
                      <span>Объём с момента запуска: {bytes(incoming + outgoing)}</span>
                    </div>
                  </section>
                  {owner && s.system && (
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
                  )}
                </div>
              </>
            )}
            {page === "Главная" && (
              <>
                {owner && <section className="panel">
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
                    owner={owner}
                    onRoutes={(node) => setEditingChannels({ node })}
                    onEdit={setEditingNode}
                    onCheck={check}
                    onDelete={(n) =>
                      setRemove({ kind: "nodes", id: n.id, name: n.name })
                    }
                  />
                  {owner && !s.nodes.length && (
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
                </section>}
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
                          {owner ? "Пока нет событий. Здесь появится история работы узлов." : "Пока нет событий. Здесь появится история ваших изменений."}
                        </div>
                      )}
                    </div>
                  </section>
                  <section className="panel routing-summary">
                    <div className="panel-head">
                      <div>
                        <h2>
                          <Layers3 size={17} />
                          {owner ? "Конфигурация сети" : "Мои маршруты"}
                        </h2>
                        <p>От входящего соединения до сервера</p>
                      </div>
                    </div>
                    <div className="flow">
                      {owner && <div>
                        <Network size={21} />
                        <b>{s.nodes.length}</b>
                        <span>узлов</span>
                      </div>}
                      {owner && <ChevronRight size={16} />}
                      <div>
                        <Cpu size={21} />
                        <b>{listeners}</b>
                        <span>каналов</span>
                      </div>
                      <ChevronRight size={16} />
                      <div>
                        <Database size={21} />
                        <b>{targetCount}</b>
                        <span>целей</span>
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
                      <p>{owner ? "История нагрузки по выбранным узлам" : "История нагрузки ваших каналов"}</p>
                    </div>
                    {owner && <select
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
                    </select>}
                  </div>
                  <Chart samples={samples} metric="active" />
                </section>
                <section className="panel">
                  <div className="panel-head">
                    <div>
                      <h2>
                        <Database size={17} />
                        Целевые серверы
                      </h2>
                      <p>{owner ? "Проверки TCP connect и локальные счётчики нод" : "Доступность целей и счётчики ваших каналов"}</p>
                    </div>
                  </div>
                  <div className="table-wrap">
                    <table>
                      <thead>
                        <tr>
                          <th>{owner ? "Узел / маршруты" : "Мои маршруты"}</th>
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
                                {owner && <strong>{n.name}</strong>}
                                <small>
                                  {[
                                    ...new Set(
                                      s.cores
                                        .find((c) => c.id === n.core_id)
                                        ?.listeners.flatMap((l) =>
                                          l.routes
                                            .filter(
                                              (r) =>
                                                r.backend_id === t.backend_id,
                                            )
                                            .map((r) =>
                                              l.mode === "l4-port"
                                                ? `Порт ${l.bind.split(":").at(-1)}`
                                                : domainLabel(r.sni),
                                            ),
                                        ) || [],
                                    ),
                                  ].join(", ")}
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
                              <td>{t.active ?? "—"}</td>
                              <td>{t.total ?? "—"}</td>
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
                      text="Добавьте канал и цели на схеме. Метрики появятся после опроса узла."
                    />
                  )}
                </section>
              </>
            )}
            {owner && page === "Узлы" && (
              <>
                <div className="list-toolbar">
                  <div className="list-tabs">
                    <span className="selected">
                      Все узлы <Badge>{s.nodes.length}</Badge>
                    </span>
                  </div>
                  <div className="search">
                    <Search size={16} />
                    <input
                      aria-label="Поиск"
                      placeholder="Название или IP…"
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
                <section className="panel">
                  <NodeTable
                    nodes={nodes}
                    cores={s.cores}
                    owner={owner}
                    onEdit={setEditingNode}
                    onRoutes={(node) => setEditingChannels({ node })}
                    onCheck={check}
                    onDelete={(n) =>
                      setRemove({ kind: "nodes", id: n.id, name: n.name })
                    }
                  />
                  {!nodes.length && (
                    <Empty
                      title={query ? "Узлы не найдены" : "Добавьте первый узел"}
                      text={
                        query
                          ? "Измените поисковый запрос."
                          : "Подключите Go-ноду, затем добавьте каналы и домены на схеме."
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
                <div className="info-note">
                  <ShieldCheck size={17} />
                  <span>
                    «Маршруты» — каналы, домены и цели узла. Кнопка настроек —
                    его HTTPS-подключение к панели.
                  </span>
                </div>
              </>
            )}
            <footer className="page-footer">
              <span>
                <Waves size={13} /> Vexus Balancer{" "}
                <span className="muted">v0.4.0</span>
              </span>
              <span>
                <span className="status-dot" /> Панель подключена{" "}
              </span>
            </footer>
          </div>
        </main>
      </div>
      {owner && editingNode && (
        <NodeEditor
          initial={editingNode}
          onClose={() => setEditingNode(null)}
          onSaved={() => void load()}
          notify={notify}
        />
      )}
      {editingChannels && (
        <ChannelSettings
          state={s}
          initialNode={editingChannels.node}
          initialListener={editingChannels.listener}
          create={editingChannels.create}
          onClose={() => setEditingChannels(null)}
          onSaved={async (nodeID, listenerID) => {
            const latest = await load();
            if (latest && listenerID) {
              const channel = channelFor(latest, nodeID, listenerID);
              if (channel) setEditingDomains({ channel, route: 0 });
            }
          }}
          onDomains={(nodeID, listenerID) => {
            const channel = channelFor(s, nodeID, listenerID);
            if (channel) {
              setEditingChannels(null);
              setEditingDomains({ channel, route: 0 });
            }
          }}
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
            setEditingChannels({
              node: editingDomains.channel.node,
              listener: editingDomains.channel.listener,
            });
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
      {owner && guide && (
        <GuiDialog
          title="Подключение ноды"
          subtitle="Установите ноду на сервере и добавьте её в панель"
          icon={Server}
          onClose={() => setGuide(false)}
          footer={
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
          }
        >
          <div className="gui-guide">
            <h3>1. Установите ноду на сервере</h3>
            <p>
              Запустите от root. Установщик спросит порт API и дополнительные IP
              для сертификата.
            </p>
            <pre>
              {
                "bash <(curl -fsSL https://raw.githubusercontent.com/sellerrest/vexus-balancer/main/install-node.sh)"
              }
            </pre>
            <h3>2. Подключите узел</h3>
            <p>
              Скопируйте IP, порт HTTPS API, API-ключ и PEM-сертификат из вывода
              установщика в форму «Добавить узел».
            </p>
            <h3>3. Добавьте канал на схеме</h3>
            <p>
              Выберите входящий порт, режим и первую цель. Нажмите на домен для
              настройки дополнительных маршрутов, алгоритма и весов.
            </p>
          </div>
        </GuiDialog>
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
  onRoutes,
  onCheck,
  onDelete,
  owner = true,
}: {
  nodes: Node[];
  cores: Core[];
  onEdit: (n: Node) => void;
  onRoutes: (n: Node) => void;
  onCheck: (n: Node) => void;
  onDelete: (n: Node) => void;
  owner?: boolean;
}) {
  return (
    <div className="table-wrap">
      <table className="node-table">
        <thead>
          <tr>
            <th>Название / адрес</th>
            <th>Состояние</th>
            <th>Каналы</th>
            <th>Соединения</th>
            <th>Скорость трафика</th>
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
                      {owner ? (
                        <button
                          className="name-button"
                          onClick={() => onEdit(n)}
                        >
                          {n.name}
                        </button>
                      ) : (
                        <strong>{n.name}</strong>
                      )}
                      <small className="mono">
                        {n.address}
                        {owner ? `:${n.port}` : ""}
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
                  <button
                    type="button"
                    className="node-routes-button"
                    aria-label={"Маршруты " + n.name}
                    onClick={() => onRoutes(n)}
                  >
                    <GitBranch size={14} />
                    {cores.find((c) => c.id === n.core_id)?.listeners.length ||
                      0}{" "}
                    каналов <ChevronRight size={13} />
                  </button>
                  <small>{n.status?.listeners || 0} активных портов</small>
                </td>
                <td>
                  <strong className="tabular">
                    {n.status?.active === undefined
                      ? "—"
                      : n.status.active.toLocaleString("ru")}
                  </strong>
                  <small>
                    {n.status?.total === undefined
                      ? "—"
                      : n.status.total.toLocaleString("ru")}{" "}
                    за всё время
                  </small>
                </td>
                <td>
                  <strong className="tabular">
                    {formatMbps(n.status?.rx_mbps === undefined || n.status?.tx_mbps === undefined ? undefined : n.status.rx_mbps + n.status.tx_mbps)}
                  </strong>
                  {n.status?.bytes_in !== undefined &&
                    n.status?.bytes_out !== undefined && (
                      <small>
                        <span className="green-text">
                          ↓ {formatMbps(n.status?.rx_mbps)}
                        </span>{" "}
                        <span className="blue-text">
                          ↑ {formatMbps(n.status?.tx_mbps)}
                        </span>
                      </small>
                    )}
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
                  {owner && (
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
                  )}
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
