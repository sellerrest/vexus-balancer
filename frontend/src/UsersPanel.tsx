import { useEffect, useState } from "react";
import {
  Copy,
  KeyRound,
  Plus,
  ShieldCheck,
  Trash2,
  UserRound,
  UsersRound,
  X,
} from "lucide-react";
import type { ChannelAccess, ChannelPolicy, State, TenantUser } from "./types";
import { channels, domains, algorithmOptions } from "./topology";
import GuiDialog from "./GuiDialog";

async function request<T = any>(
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
    const e = await r.json();
    throw new Error(
      typeof e.detail === "string"
        ? e.detail
        : Array.isArray(e.detail)
          ? e.detail.map((issue: { msg?: string }) => issue.msg || "Некорректное значение").join("; ")
          : `Ошибка запроса: HTTP ${r.status}`,
    );
  }
  return r.json();
}
const defaultPolicy = (): ChannelPolicy => ({
  allowed_sni: [],
  allow_no_sni: false,
  headers: [],
  require_header: true,
  allowed_alpn: ["h1"],
  allowed_schemes: ["http", "https"],
  algorithms: algorithmOptions.map((a) => a[0]),
  max_routes: 32,
  max_targets: 32,
  bandwidth_mbps: 0,
  allow_insecure_tls: false,
  allow_proxy_protocol: false,
  allow_private_targets: false,
});

export default function UsersPanel({
  state,
  onChanged,
}: {
  state: State;
  onChanged: () => void;
}) {
  const [users, setUsers] = useState<TenantUser[]>([]);
  const [grants, setGrants] = useState<ChannelAccess[]>([]);
  const [selected, setSelected] = useState("");
  const [creating, setCreating] = useState(false);
  const [credentials, setCredentials] = useState<{
    username: string;
    password: string;
  }>();
  const [editing, setEditing] = useState<ChannelAccess | null | undefined>();
  const [confirm, setConfirm] = useState<{
    title: string;
    description: string;
    run: () => Promise<void>;
  }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const load = async () => {
    try {
      const data = await request<{
        users: TenantUser[];
        grants: ChannelAccess[];
      }>("/users");
      setUsers(data.users);
      setGrants(data.grants);
      setSelected((id) =>
        data.users.some((u) => u.id === id) ? id : data.users[0]?.id || "",
      );
    } catch (e) {
      setError((e as Error).message);
    }
  };
  useEffect(() => {
    void load();
  }, []);
  const user = users.find((u) => u.id === selected);
  const available = channels(state);
  const act = async (run: () => Promise<void>) => {
    setBusy(true);
    setError("");
    try {
      await run();
      await load();
      onChanged();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="users-section">
      <div className="users-toolbar">
        <div>
          <h2>
            <UsersRound size={19} /> Клиенты и доступ
          </h2>
          <p>
            Один входящий канал выдаётся одному клиенту. Цели и правила других
            клиентов скрыты.
          </p>
        </div>
        <button
          className="domain-save"
          type="button"
          onClick={() => setCreating(true)}
        >
          <Plus size={16} />
          Создать клиента
        </button>
      </div>
      {error && (
        <div role="alert" className="domain-error">
          {error}
        </div>
      )}
      <div className="users-layout">
        <aside className="users-list">
          {users.map((u) => (
            <button
              type="button"
              key={u.id}
              aria-pressed={selected === u.id}
              onClick={() => setSelected(u.id)}
            >
              <span className="user-list-avatar">
                <UserRound size={18} />
              </span>
              <span>
                <strong>{u.username}</strong>
                <small>
                  {u.enabled ? "Доступ включён" : "Вход заблокирован"} ·{" "}
                  {grants.filter((g) => g.user_id === u.id).length} каналов
                </small>
              </span>
              <i className={`topology-dot ${u.enabled ? "up" : "paused"}`} />
            </button>
          ))}
          {!users.length && (
            <div className="channel-empty">
              <UsersRound size={25} />
              <strong>Клиентов пока нет</strong>
              <p>Создайте логин и пароль, затем выдайте входящий канал.</p>
            </div>
          )}
        </aside>
        <div className="user-workspace">
          {user ? (
            <>
              <header className="user-workspace-header">
                <div>
                  <span className="domain-eyebrow">КЛИЕНТ</span>
                  <h2>{user.username}</h2>
                  <p>
                    Создан{" "}
                    {new Date(user.created_at * 1000).toLocaleDateString("ru")}
                  </p>
                </div>
                <div className="user-actions">
                  <button
                    className="domain-add"
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      setConfirm({
                        title: "Сбросить пароль?",
                        description:
                          "Будет создан новый пароль. Все текущие входы клиента завершатся.",
                        run: async () => {
                          const result = await request(
                            `/users/${user.id}/reset-password`,
                            "POST",
                          );
                          setCredentials(result);
                          setCopied(false);
                        },
                      })
                    }
                  >
                    <KeyRound size={14} /> Новый пароль
                  </button>
                  <button
                    type="button"
                    className="domain-add"
                    disabled={busy}
                    onClick={() =>
                      void act(async () => {
                        await request(`/users/${user.id}`, "PUT", {
                          enabled: !user.enabled,
                        });
                      })
                    }
                  >
                    {user.enabled ? "Заблокировать вход" : "Разблокировать"}
                  </button>
                  <button
                    type="button"
                    className="topology-icon danger"
                    aria-label="Удалить клиента"
                    disabled={busy}
                    onClick={() =>
                      setConfirm({
                        title: "Удалить клиента?",
                        description:
                          "Логин и права будут удалены. Каналы останутся у владельца; существующие сетевые сессии не закрываются.",
                        run: async () => {
                          await request(`/users/${user.id}`, "DELETE");
                        },
                      })
                    }
                  >
                    <Trash2 size={17} />
                  </button>
                </div>
              </header>
              <div className="user-grants-head">
                <div>
                  <h3>Выданные каналы</h3>
                  <p>
                    Клиент меняет маршруты и цели. Входящий порт, режим и
                    сертификаты настраиваете вы.
                  </p>
                </div>
                <button
                  type="button"
                  className="domain-save"
                  onClick={() => setEditing(null)}
                  disabled={!available.length}
                >
                  <Plus size={15} />
                  Выдать канал
                </button>
              </div>
              {!available.length && (
                <p className="domain-help">
                  Сначала создайте входящий канал на главной странице.
                </p>
              )}
              {grants
                .filter((g) => g.user_id === user.id)
                .map((g) => {
                  const channel = available.find(
                    (c) =>
                      c.node.id === g.node_id &&
                      c.listener.id === g.listener_id,
                  );
                  return (
                    <article
                      className="user-grant"
                      key={g.node_id + "/" + g.listener_id}
                    >
                      <div>
                        <strong>
                          {channel?.listener.name || "Удалённый канал"}
                        </strong>
                        <small>
                          {channel?.node.name} · {channel?.listener.bind} ·{" "}
                          {channel?.listener.mode.toUpperCase()}
                        </small>
                        <p>
                          SNI:{" "}
                          {g.policy.allowed_sni.join(", ") || "не разрешены"}
                          {g.policy.allow_no_sni
                            ? " · HTTP без SNI разрешён"
                            : ""}
                        </p>
                        <p>
                          ALPN: {g.policy.allowed_alpn.join(", ")} · заголовки:{" "}
                          {g.policy.headers.map((h) => h.name).join(", ") ||
                            "не разрешены"}
                        </p>
                      </div>
                      <div className="user-grant-actions">
                        <button
                          type="button"
                          className="domain-add"
                          onClick={() => setEditing(g)}
                        >
                          Ограничения
                        </button>
                        <button
                          type="button"
                          className="domain-add danger"
                          onClick={() =>
                            setConfirm({
                              title: "Отозвать доступ к каналу?",
                              description:
                                "Клиент сразу потеряет право видеть и менять канал. Работающий трафик не останавливается.",
                              run: async () => {
                                await request(
                                  `/access/${g.node_id}/${g.listener_id}`,
                                  "DELETE",
                                );
                              },
                            })
                          }
                        >
                          Отозвать
                        </button>
                      </div>
                    </article>
                  );
                })}
              {!grants.some((g) => g.user_id === user.id) && (
                <div className="channel-empty">
                  <ShieldCheck size={27} />
                  <strong>Доступ пока не выдан</strong>
                  <p>
                    После назначения клиент увидит только выбранные каналы и их
                    цели.
                  </p>
                </div>
              )}
              <p className="user-access-note">
                Блокировка входа и отзыв доступа не останавливают сетевые
                сессии. Для отключения входящего порта удалите его канал.
              </p>
            </>
          ) : (
            <div className="channel-empty">
              <UserRound size={28} />
              <strong>Выберите клиента</strong>
            </div>
          )}
        </div>
      </div>
      {creating && (
        <CreateUser
          onClose={() => setCreating(false)}
          onCreated={async (result) => {
            setCreating(false);
            await load();
            setSelected(result.id);
            setCredentials(result);
            setCopied(false);
          }}
        />
      )}
      {credentials && (
        <GuiDialog
          title="Данные для входа"
          subtitle="Пароль показывается один раз. Передайте его клиенту защищённым способом."
          icon={KeyRound}
          onClose={() => setCredentials(undefined)}
          footer={
            <button
              className="domain-save"
              type="button"
              onClick={() => setCredentials(undefined)}
            >
              Готово
            </button>
          }
        >
          <div className="credentials">
            <label className="domain-field">
              Логин
              <input readOnly value={credentials.username} />
            </label>
            <label className="domain-field">
              Пароль
              <input readOnly value={credentials.password} autoComplete="off" />
            </label>
            <button
              className="domain-add"
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(
                    `${credentials.username}:${credentials.password}`,
                  );
                  setCopied(true);
                } catch {
                  setError("Скопируйте логин и пароль из полей вручную.");
                }
              }}
            >
              <Copy size={15} />
              {copied ? "Скопировано" : "Скопировать логин:пароль"}
            </button>
          </div>
        </GuiDialog>
      )}
      {editing !== undefined && user && (
        <PolicyEditor
          state={state}
          user={user}
          grants={grants}
          initial={editing}
          onClose={() => setEditing(undefined)}
          onSaved={async () => {
            setEditing(undefined);
            await load();
            onChanged();
          }}
        />
      )}
      {confirm && (
        <GuiDialog
          title={confirm.title}
          onClose={() => setConfirm(undefined)}
          busy={busy}
          onSave={async () => {
            const action = confirm;
            setConfirm(undefined);
            await act(action.run);
          }}
          saveLabel="Подтвердить"
        >
          <p className="domain-help">{confirm.description}</p>
        </GuiDialog>
      )}
    </section>
  );
}

function CreateUser({
  onClose,
  onCreated,
}: {
  onClose: () => void;
  onCreated: (result: {
    id: string;
    username: string;
    password: string;
  }) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  return (
    <GuiDialog
      title="Создать клиента"
      onClose={onClose}
      icon={UserRound}
      busy={busy}
      saveLabel="Создать логин и пароль"
      onSave={async () => {
        setBusy(true);
        setError("");
        try {
          await onCreated(
            await request("/users", "POST", {
              username: name,
              password: password || null,
            }),
          );
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <div className="credentials">
        <label className="domain-field">
          Логин клиента
          <input
            aria-label="Логин клиента"
            required
            minLength={3}
            maxLength={64}
            pattern="[a-zA-Z0-9][a-zA-Z0-9_.\-]{2,63}"
            autoComplete="off"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="client-01"
          />
        </label>
        <label className="domain-field">
          Пароль
          <input
            aria-label="Пароль клиента"
            type="password"
            autoComplete="new-password"
            minLength={12}
            maxLength={128}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="Оставьте пустым — создадим случайный"
          />
          <small>
            Не менее 12 символов. Случайный пароль будет показан один раз.
          </small>
        </label>
      </div>
      {error && (
        <div role="alert" className="domain-error">
          {error}
        </div>
      )}
    </GuiDialog>
  );
}

function PolicyEditor({
  state,
  user,
  grants,
  initial,
  onClose,
  onSaved,
}: {
  state: State;
  user: TenantUser;
  grants: ChannelAccess[];
  initial: ChannelAccess | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const available = channels(state).filter(
    (c) =>
      !grants.some(
        (g) =>
          g.node_id === c.node.id &&
          g.listener_id === c.listener.id &&
          g.user_id !== user.id,
      ),
  );
  const [id, setId] = useState(
    initial
      ? `${initial.node_id}/${initial.listener_id}`
      : available.find(
          (c) =>
            !grants.some(
              (g) => g.node_id === c.node.id && g.listener_id === c.listener.id,
            ),
        )?.id || "",
  );
  const [policy, setPolicy] = useState<ChannelPolicy>(() =>
    structuredClone(initial?.policy || defaultPolicy()),
  );
  const [sni, setSNI] = useState(initial?.policy.allowed_sni.join("\n") || "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const channel = available.find((c) => c.id === id);
  const set = (patch: Partial<ChannelPolicy>) =>
    setPolicy((p) => ({ ...p, ...patch }));
  const toggle = (
    key: "allowed_alpn" | "allowed_schemes" | "algorithms",
    value: string,
  ) =>
    set({
      [key]: policy[key].includes(value)
        ? policy[key].filter((v) => v !== value)
        : [...policy[key], value],
    });
  return (
    <GuiDialog
      title={initial ? "Ограничения канала" : "Выдать канал клиенту"}
      subtitle={`Клиент: ${user.username}`}
      wide
      icon={ShieldCheck}
      busy={busy}
      onClose={onClose}
      saveLabel="Сохранить доступ"
      onSave={async () => {
        if (!channel) return;
        setBusy(true);
        setError("");
        try {
          if (domains(sni).length > 4096) {
            throw new Error("Разрешено не более 4096 SNI. Сократите список доменов.");
          }
          await request(
            `/access/${channel.node.id}/${channel.listener.id}`,
            "PUT",
            {
              user_id: user.id,
              policy: { ...policy, allowed_sni: domains(sni) },
            },
          );
          await onSaved();
        } catch (e) {
          setError((e as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      <label className="domain-field">
        Входящий канал
        <select
          aria-label="Входящий канал для клиента"
          required
          value={id}
          disabled={!!initial || busy}
          onChange={(e) => {
            setId(e.target.value);
            const c = available.find((c) => c.id === e.target.value);
            if (c) {
              setSNI("");
              set({
                allow_no_sni: c.listener.mode === "l7-http" && !c.listener.tls,
              });
            }
          }}
        >
          <option value="">Выберите канал</option>
          {available.map((c) => (
            <option key={c.id} value={c.id}>
              {c.node.name} · {c.listener.bind} · {c.listener.name}
            </option>
          ))}
        </select>
      </label>
      {channel && (
        <fieldset className="domain-fieldset" disabled={busy}>
          <div className="policy-section">
            <h3>Что клиент может менять</h3>
            <p>
              Маршруты, IP целей, веса и разрешённые алгоритмы. Входящий
              IP/порт, режим и сертификаты остаются под вашим управлением.
            </p>
            <p>
              Клиент увидит только правила с разрешёнными SNI и условиями заголовков.
              Ваши правила вне этого списка останутся скрытыми и сохранятся на том же порту.
            </p>
          </div>
          {channel.listener.mode !== "l4-port" && (
            <div className="policy-section">
              <h3>Разрешённые SNI</h3>
              <label className="domain-field">
                Домены и шаблоны
                <textarea
                  aria-label="Разрешённые SNI"
                  value={sni}
                  onChange={(e) => setSNI(e.target.value)}
                  placeholder={"example.com\n*.example.net"}
                  rows={4}
                />
                <small>
                  Через запятую или с новой строки. Пустой список запрещает SNI.
                  * явно разрешает любые имена.
                </small>
                <small aria-live="polite">SNI: {domains(sni).length} / 4096</small>
              </label>
              {channel.listener.mode === "l7-http" && (
                <label className="domain-check">
                  <input
                    type="checkbox"
                    checked={policy.allow_no_sni}
                    onChange={(e) => set({ allow_no_sni: e.target.checked })}
                  />{" "}
                  Разрешить HTTP-маршруты без условия SNI
                </label>
              )}
            </div>
          )}
          {channel.listener.mode === "l7-http" && (
            <>
              <div className="policy-section">
                <h3>Разрешённые условия по заголовкам</h3>
                <label className="domain-check">
                  <input
                    type="checkbox"
                    checked={policy.require_header}
                    onChange={(e) => set({ require_header: e.target.checked })}
                  />{" "}
                  Каждый маршрут обязан иметь разрешённое условие по заголовку
                </label>
                {policy.headers.map((header, index) => (
                  <div className="policy-header-rule" key={index}>
                    <div className="domain-rule-fields">
                      <label className="domain-field">
                        Имя заголовка
                        <input
                          aria-label={`Разрешённый заголовок ${index + 1}`}
                          required
                          value={header.name}
                          onChange={(e) =>
                            set({
                              headers: policy.headers.map((h, i) =>
                                i === index
                                  ? { ...h, name: e.target.value }
                                  : h,
                              ),
                            })
                          }
                          placeholder="X-Vexus-Location"
                        />
                      </label>
                      <label className="domain-field">
                        Допустимые значения
                        <textarea
                          aria-label={`Значения заголовка ${index + 1}`}
                          disabled={header.any_value}
                          value={header.values.join("\n")}
                          onChange={(e) =>
                            set({
                              headers: policy.headers.map((h, i) =>
                                i === index
                                  ? { ...h, values: e.target.value.split("\n") }
                                  : h,
                              ),
                            })
                          }
                          placeholder={"eu\nus"}
                          rows={2}
                        />
                      </label>
                    </div>
                    <div className="policy-row">
                      <label className="domain-check">
                        <input
                          type="checkbox"
                          checked={header.any_value}
                          onChange={(e) =>
                            set({
                              headers: policy.headers.map((h, i) =>
                                i === index
                                  ? { ...h, any_value: e.target.checked }
                                  : h,
                              ),
                            })
                          }
                        />{" "}
                        Любое значение
                      </label>
                      <button
                        type="button"
                        className="topology-icon"
                        aria-label={`Удалить разрешение заголовка ${index + 1}`}
                        onClick={() =>
                          set({
                            headers: policy.headers.filter(
                              (_, i) => i !== index,
                            ),
                          })
                        }
                      >
                        <X size={16} />
                      </button>
                    </div>
                  </div>
                ))}
                <button
                  type="button"
                  className="domain-add"
                  onClick={() =>
                    set({
                      headers: [
                        ...policy.headers,
                        { name: "", values: [], any_value: false },
                      ],
                    })
                  }
                >
                  <Plus size={14} />
                  Разрешить заголовок
                </button>
              </div>
              <div className="policy-section">
                <h3>Исходящий протокол и ALPN</h3>
                <div className="policy-checks">
                  {["h1", "h2"].map((v) => (
                    <label key={v}>
                      <input
                        type="checkbox"
                        checked={policy.allowed_alpn.includes(v)}
                        onChange={() => toggle("allowed_alpn", v)}
                      />
                      {v === "h1" ? "h1 · HTTP/1.1" : "h2 · HTTP/2"}
                    </label>
                  ))}
                </div>
                <div className="policy-checks">
                  {["http", "https"].map((v) => (
                    <label key={v}>
                      <input
                        type="checkbox"
                        checked={policy.allowed_schemes.includes(v)}
                        onChange={() => toggle("allowed_schemes", v)}
                      />
                      {v.toUpperCase()}
                    </label>
                  ))}
                </div>
                <label className="domain-check">
                  <input
                    type="checkbox"
                    checked={policy.allow_insecure_tls}
                    onChange={(e) =>
                      set({ allow_insecure_tls: e.target.checked })
                    }
                  />{" "}
                  Разрешить отключать проверку сертификата backend
                </label>
                <p className="domain-help">
                  WebSocket требует разрешённого h1. Для применения политики L7
                  нужна нода v0.3.0.
                </p>
              </div>
            </>
          )}
          <div className="policy-section">
            <h3>Алгоритмы и лимиты</h3>
            <label className="domain-field">
              Скорость канала, Мбит/с
              <input aria-label="Лимит скорости канала, Мбит/с" type="number" min={0} max={1000000} step="any" required
                value={policy.bandwidth_mbps ?? 0} onChange={(e) => set({ bandwidth_mbps: Number(e.target.value) })} />
              <small>0 — без ограничения. Например, 20 даёт до 20 Мбит/с на приём и до 20 Мбит/с на отдачу независимо. Лимит общий для всех соединений клиента в этом канале. Требуется нода v0.4.0.</small>
            </label>
            <div className="policy-checks">
              {algorithmOptions.map(([v, label]) => (
                <label key={v}>
                  <input
                    type="checkbox"
                    checked={policy.algorithms.includes(v)}
                    onChange={() => toggle("algorithms", v)}
                  />
                  {label}
                </label>
              ))}
            </div>
            <div className="domain-rule-fields">
              <label className="domain-field">
                Максимум маршрутов
                <input
                  type="number"
                  min={1}
                  max={256}
                  required
                  value={policy.max_routes}
                  onChange={(e) => set({ max_routes: Number(e.target.value) })}
                />
              </label>
              <label className="domain-field">
                Максимум целей на канал
                <input
                  type="number"
                  min={1}
                  max={256}
                  required
                  value={policy.max_targets}
                  onChange={(e) => set({ max_targets: Number(e.target.value) })}
                />
              </label>
            </div>
            <label className="domain-check">
              <input
                type="checkbox"
                checked={policy.allow_proxy_protocol}
                onChange={(e) =>
                  set({ allow_proxy_protocol: e.target.checked })
                }
              />{" "}
              Разрешить PROXY protocol для L4 TCP
            </label>
            <label className="domain-check">
              <input
                type="checkbox"
                checked={policy.allow_private_targets}
                onChange={(e) =>
                  set({ allow_private_targets: e.target.checked })
                }
              />{" "}
              Разрешить частные и локальные IP целей
            </label>
            <p className="domain-help">
              Клиентские цели задаются IP-адресами. По умолчанию разрешены
              только публичные IP.
            </p>
          </div>
        </fieldset>
      )}
      {error && (
        <div role="alert" className="domain-error">
          {error}
        </div>
      )}
    </GuiDialog>
  );
}
