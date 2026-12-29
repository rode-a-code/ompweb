"use client";

import { createContext, use, useCallback, useEffect, useState, type HTMLAttributes, type KeyboardEvent } from "react";
import { ArrowDown, ArrowUp, Check, Plus, Trash2 } from "lucide-react";
import { useSessionCategoryList } from "@/hooks/useSessionCategories";
import { useI18n } from "@/lib/i18n";
import {
  CATEGORY_COLORS,
  isCategoryLetter,
  isCategoryName,
  MAX_CATEGORY_NAME,
  MAX_SESSION_CATEGORIES,
  type CategoryChange,
  type SessionCategories,
  type SessionCategory,
} from "@/lib/session-categories";
import { changeSessionCategories, fetchSessionCategories } from "@/lib/session-category-store";
import { ConfirmDialog } from "./ui/field";
import { Dialog, DialogContent, DialogTitle, ThemedSelect } from "./ui/primitives";
import { toast } from "./ui/toast";

/** For a menu that may outgrow the screen (the list can hold many categories). */
export const SCROLLING_MENU_STYLE = { maxHeight: "calc(100dvh / var(--ui-scale, 1) - 16px)", overflowY: "auto" } as const;

/** Opens the category editor from a session's menu (provided by the sidebar). */
export const EditSessionCategoriesContext = createContext<() => void>(() => {});

/** The letter badge of a category. */
export function CategoryBadge({ category }: { category: SessionCategory }) {
  const { t } = useI18n();
  return (
    <span role="img" className="category-badge" data-category-color={category.color} title={category.name} aria-label={t("sessionCategories.badge", { name: category.name })}>
      {category.letter}
    </span>
  );
}

/** A session's category choice, as menu items: every category, None, and the editor. */
export function CategoryMenuItems({ current, onChoose }: { current: string | undefined; onChoose: (categoryId: string | null) => void }) {
  const { t } = useI18n();
  const categories = useSessionCategoryList();
  const editCategories = use(EditSessionCategoriesContext);
  const choice = (id: string | null, label: string, color?: string) => {
    const checked = (current ?? null) === id;
    return (
      <button
        key={id ?? ""}
        type="button"
        role="menuitemradio"
        aria-checked={checked}
        className="sidebar-menu-item sidebar-category-item"
        onClick={() => onChoose(id)}
      >
        <span aria-hidden="true" className="category-dot" data-category-color={color} />
        <span className="sidebar-category-label">{label}</span>
        <Check size={12} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, visibility: checked ? "visible" : "hidden" }} />
      </button>
    );
  };
  return (
    <div role="group" aria-label={t("sessionCategories.category")} className="sidebar-menu-group">
      <div aria-hidden="true" className="sidebar-menu-heading">{t("sessionCategories.category")}</div>
      {categories.map((category) => choice(category.id, category.name, category.color))}
      {choice(null, t("sessionCategories.none"))}
      <button type="button" role="menuitem" className="sidebar-menu-item sidebar-category-item" onClick={editCategories}>
        <span aria-hidden="true" className="category-dot" />
        <span className="sidebar-category-label">{t("sessionCategories.edit")}</span>
      </button>
    </div>
  );
}

/** A name or letter field: saved on leaving it or Enter; an invalid value is put back. */
function CategoryField({ value, label, className, maxLength, isValid, onCommit, onInvalid }: {
  value: string;
  label: string;
  className: string;
  maxLength: number;
  isValid: (next: string) => boolean;
  onCommit: (next: string) => void;
  onInvalid: (invalid: boolean) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const commit = () => {
    if (draft === null) return;
    const next = draft.trim();
    setDraft(null);
    const invalid = next !== value && !isValid(next);
    onInvalid(invalid);
    if (!invalid && next !== value) onCommit(next);
  };
  const handleKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter") commit();
    if (event.key === "Escape" && draft !== null) {
      // The first Escape only drops the edit, not the dialog around it.
      event.preventDefault();
      event.stopPropagation();
      setDraft(null);
    }
  };
  return (
    <input className={className} aria-label={label} value={draft ?? value} maxLength={maxLength} onChange={(event) => setDraft(event.target.value)} onBlur={commit} onKeyDown={handleKey} />
  );
}

/** Rename, reorder, recolor, add and delete categories; every change is saved at once. */
export function SessionCategoryEditor({ className, ...group }: HTMLAttributes<HTMLDivElement>) {
  const { t } = useI18n();
  const categories = useSessionCategoryList();
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState<{ category: SessionCategory; count: number } | null>(null);

  const load = useCallback(async () => {
    setStatus("loading");
    try {
      await fetchSessionCategories();
      setStatus("ready");
    } catch {
      setStatus("failed");
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  const ready = status === "ready";
  const save = async (change: CategoryChange) => {
    if (await changeSessionCategories(change)) return;
    toast.error(t("sessionCategories.saveFailed"));
    // Refused often means this list is behind (deleted or filled on another device).
    void load();
  };
  const change = (id: string, patch: Partial<Pick<SessionCategory, "name" | "letter" | "color">>) => void save({ op: "update", id, ...patch });
  const move = (id: string, delta: -1 | 1) => void save({ op: "move", id, delta });
  const remove = (id: string) => void save({ op: "delete", id });
  // Counted from a fresh read: sessions may have been marked on another device,
  // and the sidebar's list may not have loaded here.
  const requestRemove = async (category: SessionCategory) => {
    let data: SessionCategories;
    try {
      data = await fetchSessionCategories();
    } catch {
      toast.error(t("sessionCategories.saveFailed"));
      return;
    }
    const count = Object.values(data.sessions).filter((id) => id === category.id).length;
    if (count > 0) setDeleting({ category, count });
    else remove(category.id);
  };
  const add = () => {
    const color = CATEGORY_COLORS.find((candidate) => !categories.some((entry) => entry.color === candidate)) ?? "gray";
    // Not crypto.randomUUID: it is missing when ompweb is opened over plain http.
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const name = t("sessionCategories.newName").slice(0, MAX_CATEGORY_NAME);
    void save({ op: "add", category: { id, name, letter: "N", color } });
  };

  return (
    <div {...group} role="group" className={`settings-card-block session-category-editor${className ? ` ${className}` : ""}`}>
      {status === "failed" && (
        <div role="alert" className="session-category-error">
          <span>{t("sessionCategories.loadFailed")}</span>
          <button type="button" className="session-category-add" onClick={() => void load()}>{t("sessionCategories.retry")}</button>
        </div>
      )}
      {categories.map((category, index) => (
        <div key={category.id} className="session-category-row">
          <CategoryBadge category={category} />
          <fieldset disabled={!ready} className="session-category-fields">
            <CategoryField
              className="session-category-name"
              value={category.name}
              label={t("sessionCategories.name")}
              maxLength={MAX_CATEGORY_NAME}
              isValid={isCategoryName}
              onCommit={(name) => change(category.id, { name })}
              onInvalid={(invalid) => setError(invalid ? t("sessionCategories.nameInvalid") : null)}
            />
            <CategoryField
              className="session-category-letter"
              value={category.letter}
              label={t("sessionCategories.letter")}
              maxLength={16}
              isValid={isCategoryLetter}
              onCommit={(letter) => change(category.id, { letter })}
              onInvalid={(invalid) => setError(invalid ? t("sessionCategories.letterInvalid") : null)}
            />
            <span className="session-category-controls">
              <ThemedSelect
                aria-label={t("sessionCategories.color")}
                disabled={!ready}
                value={category.color}
                onChange={(color) => change(category.id, { color })}
                options={CATEGORY_COLORS.map((color) => ({
                  value: color,
                  label: (
                    <span className="session-category-swatch">
                      <span aria-hidden="true" className="category-dot" data-category-color={color} />
                      {t(`sessionCategories.colorName.${color}`)}
                    </span>
                  ),
                }))}
              />
              <button type="button" className="session-category-action" disabled={index === 0} aria-label={t("sessionCategories.moveUp", { name: category.name })} title={t("sessionCategories.moveUp", { name: category.name })} onClick={() => move(category.id, -1)}>
                <ArrowUp size={14} aria-hidden="true" />
              </button>
              <button type="button" className="session-category-action" disabled={index === categories.length - 1} aria-label={t("sessionCategories.moveDown", { name: category.name })} title={t("sessionCategories.moveDown", { name: category.name })} onClick={() => move(category.id, 1)}>
                <ArrowDown size={14} aria-hidden="true" />
              </button>
              <button type="button" className="session-category-action" aria-label={t("sessionCategories.delete", { name: category.name })} title={t("sessionCategories.delete", { name: category.name })} onClick={() => void requestRemove(category)}>
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </span>
          </fieldset>
        </div>
      ))}
      {error && <div role="alert" className="session-category-error">{error}</div>}
      <button type="button" className="session-category-add" disabled={!ready || categories.length >= MAX_SESSION_CATEGORIES} onClick={add}>
        <Plus size={14} aria-hidden="true" />
        {t("sessionCategories.add")}
      </button>
      <ConfirmDialog
        open={deleting !== null}
        onOpenChange={(open) => { if (!open) setDeleting(null); }}
        title={t("sessionCategories.deleteTitle", { name: deleting?.category.name ?? "" })}
        description={t("sessionCategories.deleteBody", { count: deleting?.count ?? 0 })}
        confirmLabel={t("sessionCategories.deleteConfirm")}
        cancelLabel={t("sessionCategories.cancel")}
        danger
        onConfirm={() => {
          if (deleting) remove(deleting.category.id);
          setDeleting(null);
        }}
      />
    </div>
  );
}

/** The editor on its own, for "Edit categories…" in a session's menu. */
export function SessionCategoryEditorDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useI18n();
  const title = t("sessionCategories.editorTitle");
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent ariaLabel={title} style={{ width: 520, maxWidth: "min(94vw, 520px)", padding: 18 }}>
        <DialogTitle>{title}</DialogTitle>
        <SessionCategoryEditor aria-label={title} />
        <div className="dialog-actions" style={{ display: "flex", justifyContent: "flex-end", paddingTop: 12 }}>
          <button type="button" className="dialog-action session-category-add" onClick={() => onOpenChange(false)}>{t("sessionCategories.done")}</button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
