import { useMemo, useState } from "react";
import { CheckCheck, Copy, ShieldCheck } from "lucide-react";
import type { State } from "./types";
import { channels } from "./topology";
import "./allowed-sni.css";

export default function AllowedSNI({ state }: { state: State }) {
  const [selected, setSelected] = useState("");
  const [query, setQuery] = useState("");
  const [copied, setCopied] = useState("");
  const [error, setError] = useState("");
  const available = useMemo(
    () =>
      channels(state).flatMap((channel) => {
        const grant = state.access.find(
          (g) =>
            g.node_id === channel.node.id &&
            g.listener_id === channel.listener.id,
        );
        return grant ? [{ channel, grant }] : [];
      }),
    [state],
  );
  const current =
    available.find(({ channel }) => channel.id === selected) || available[0];
  const names = useMemo(
    () => [...new Set(current?.grant.policy.allowed_sni || [])].sort(),
    [current?.grant.policy.allowed_sni],
  );
  const filtered = names.filter((name) =>
    name.toLowerCase().includes(query.trim().toLowerCase()),
  );
  const content = names.join("\n");
  const isCopied = !!content && copied === content;

  return (
    <section
      className="panel allowed-sni-panel"
      aria-label="Список разрешённых SNI"
    >
      <div className="panel-head">
        <div>
          <h2>
            <ShieldCheck size={17} /> Доступные домены{" "}
            <span className="badge">{names.length}</span>
          </h2>
          <p>
            Разрешения относятся к выбранному каналу. Список задаёт владелец.
          </p>
        </div>
      </div>
      {current ? (
        <>
          <div className="allowed-sni-toolbar">
            <label className="domain-field">
              Канал
              <select
                aria-label="Канал для разрешённых SNI"
                value={current.channel.id}
                onChange={(e) => {
                  setSelected(e.target.value);
                  setQuery("");
                  setError("");
                }}
              >
                {available.map(({ channel }) => (
                  <option key={channel.id} value={channel.id}>
                    {channel.listener.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="domain-field">
              Поиск по списку
              <input
                type="search"
                aria-label="Поиск разрешённых SNI"
                placeholder="Например, yandex.ru"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </label>
            <button
              type="button"
              className="btn"
              disabled={!names.length}
              onClick={async () => {
                setError("");
                try {
                  await navigator.clipboard.writeText(content);
                  setCopied(content);
                } catch {
                  setError(
                    "Не удалось скопировать список. Можно выделить и скопировать домены вручную.",
                  );
                }
              }}
            >
              {isCopied ? <CheckCheck size={16} /> : <Copy size={16} />}
              {isCopied ? "Скопировано" : "Скопировать все"}
            </button>
          </div>
          {error && (
            <p className="allowed-sni-message" role="alert">
              {error}
            </p>
          )}
          {current.channel.listener.mode === "l4-port" ? (
            <div className="allowed-sni-empty">
              Этот канал работает в режиме прямого проброса. SNI для него не
              используется.
            </div>
          ) : (
            <>
              <p className="allowed-sni-count" role="status">
                Показано: {filtered.length} из {names.length}
              </p>
              {!!filtered.length ? (
                <ul
                  className="allowed-sni-list"
                  aria-label="Разрешённые домены"
                  tabIndex={0}
                >
                  {filtered.map((name) => (
                    <li key={name}>
                      <code>{name}</code>
                      {name === "*" && <small>Любой SNI</small>}
                    </li>
                  ))}
                </ul>
              ) : (
                <div className="allowed-sni-empty">
                  {names.length
                    ? "По вашему запросу ничего не найдено."
                    : "Для этого канала SNI не разрешены. Обратитесь к владельцу для изменения доступа."}
                </div>
              )}
              {current.channel.listener.mode === "l7-http" &&
                current.grant.policy.allow_no_sni && (
                  <p className="allowed-sni-message">
                    В этом канале также разрешены HTTP-маршруты без условия SNI.
                  </p>
                )}
            </>
          )}
        </>
      ) : (
        <div className="allowed-sni-empty">
          Каналы пока не выданы. Обратитесь к владельцу за доступом.
        </div>
      )}
    </section>
  );
}
