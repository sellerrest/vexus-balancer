import { useEffect, useRef, type ReactNode } from "react";
import { ShieldCheck, X, Settings2, type LucideIcon } from "lucide-react";

export default function GuiDialog({
  title,
  subtitle,
  children,
  onClose,
  onSave,
  busy = false,
  saveLabel = "Сохранить",
  icon: Icon = Settings2,
  wide = false,
  footer,
}: {
  title: string;
  subtitle?: string;
  children: ReactNode;
  onClose: () => void;
  onSave?: () => Promise<void>;
  busy?: boolean;
  saveLabel?: string;
  icon?: LucideIcon;
  wide?: boolean;
  footer?: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    const old = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      element.close();
      document.body.style.overflow = old;
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className={`gui-dialog ${wide ? "wide" : ""}`}
      aria-label={title}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && onSave) void onSave();
        }}
      >
        <header className="gui-dialog-header">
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
            disabled={busy}
            aria-label="Закрыть"
            onClick={onClose}
          >
            <X size={20} />
          </button>
        </header>
        <div className="gui-dialog-body">{children}</div>
        <footer className="gui-dialog-footer">
          {footer || (
            <>
              <span className="gui-save-note">
                <ShieldCheck size={14} /> Применение без разрыва сессий
              </span>
              <button
                type="button"
                className="domain-add"
                disabled={busy}
                onClick={onClose}
              >
                Отмена
              </button>
              {onSave && (
                <button type="submit" className="domain-save" disabled={busy}>
                  {busy ? "Сохранение…" : saveLabel}
                </button>
              )}
            </>
          )}
        </footer>
      </form>
    </dialog>
  );
}
