"use client";

import React, { useMemo, useRef, useState } from "react";
import { Brain, Check, ChevronLeft, ChevronRight, Plus, Search } from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { providerInitials } from "./ModelsConfig-types";
import { costLine, modelIntelligence, type IntelligenceSource, type ModelOption } from "./ChatInput-model-options";
import type { ModelCost } from "@/lib/prompt-cache";

export interface ProviderModelGroup {
  provider: string;
  options: ModelOption[];
}

const providerCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

/** Providers A to Z, each holding its options in the order they came in (lib/model-order.ts). */
export function groupModelOptionsByProvider(options: ModelOption[]): ProviderModelGroup[] {
  const groups: ProviderModelGroup[] = [];
  const byProvider = new Map<string, ProviderModelGroup>();
  for (const option of options) {
    let group = byProvider.get(option.provider);
    if (!group) {
      group = { provider: option.provider, options: [] };
      byProvider.set(option.provider, group);
      groups.push(group);
    }
    group.options.push(option);
  }
  return groups.sort((a, b) => providerCollator.compare(a.provider, b.provider));
}

/** Current model's provider first so the picker opens on what you're already using. */
export function orderProviderGroups(groups: ProviderModelGroup[], currentProvider: string | null | undefined): ProviderModelGroup[] {
  if (!currentProvider) return groups;
  const index = groups.findIndex((g) => g.provider === currentProvider);
  if (index <= 0) return groups;
  const next = [...groups];
  const [active] = next.splice(index, 1);
  next.unshift(active);
  return next;
}

/**
 * Two rows of one provider that show the same name (a dated snapshot beside
 * the plain id) each get the part of their id that sets them apart — the
 * date tail usually, or the whole id when the other is a prefix of it.
 */
export function duplicateModelTails(options: ModelOption[]): Map<ModelOption, string> {
  const byName = new Map<string, ModelOption[]>();
  for (const option of options) {
    const key = `${option.provider}\n${option.name || option.modelId}`;
    const twins = byName.get(key);
    if (twins) twins.push(option);
    else byName.set(key, [option]);
  }
  const tails = new Map<ModelOption, string>();
  for (const twins of byName.values()) {
    if (twins.length < 2) continue;
    const first = twins[0].modelId;
    let shared = first.length;
    for (const twin of twins.slice(1)) {
      while (shared > 0 && !twin.modelId.startsWith(first.slice(0, shared))) shared -= 1;
    }
    for (const twin of twins) {
      tails.set(twin, twin.modelId.slice(shared).replace(/^[-_.:/]+/, "") || twin.modelId);
    }
  }
  return tails;
}

export function ProviderBadge({ id, size = 16 }: { id: string; size?: number }) {
  return (
    <span
      aria-hidden="true"
      style={{
        width: size,
        height: size,
        border: "1px solid var(--border)",
        borderRadius: 4,
        color: "var(--text-dim)",
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        flexShrink: 0,
        fontSize: Math.max(8, Math.floor(size * 0.42)),
        fontWeight: 700,
        lineHeight: 1,
      }}
    >
      {providerInitials(id)}
    </span>
  );
}

/**
 * One model score: small brain, number, its name in the tooltip. Artificial
 * Analysis's Intelligence Index is credited to it; omp's own catalog score is
 * named as such. Nothing to say when unknown.
 */
export function IntelligenceValue({ value, source, className }: { value: number; source: IntelligenceSource; className?: string }) {
  const { t } = useI18n();
  const label = source === "aa" ? t("chatInput.intelligenceIndexValue", { value }) : t("chatInput.catalogScoreValue", { value });
  const title = source === "aa" ? t("chatInput.intelligenceIndex") : t("chatInput.catalogScore");
  return (
    <span
      className={className}
      role="img"
      aria-label={label}
      title={title}
      style={{ display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0, fontVariantNumeric: "tabular-nums" }}
    >
      <Brain size={11} strokeWidth={1.8} aria-hidden="true" style={{ flexShrink: 0 }} />
      <span aria-hidden="true">{value}</span>
    </span>
  );
}

export interface ModelPickerPanelProps {
  /** All visible options (already filtered by composer-picker visibility), newest first (lib/model-order.ts). */
  modelOptions: ModelOption[];
  /** Options matching the current search query, best match first (searchModelOptions). */
  filteredModelOptions: ModelOption[];
  currentModel?: { provider: string; modelId: string } | null;
  modelSearchQuery: string;
  onSearchQueryChange: (query: string) => void;
  searchInputRef?: React.RefObject<HTMLInputElement | null>;
  showModelsLoading?: boolean;
  isMobile?: boolean;
  /** What each model costs in this chat (`compareModelCosts`), keyed `provider:modelId`; null without an answer in the chat. */
  modelCosts?: ReadonlyMap<string, ModelCost> | null;
  onSelectModel: (provider: string, modelId: string) => void;
  onOpenProviders?: () => void;
  onClose?: () => void;
}

/**
 * Codex-style nested model picker: providers on the right rail, that
 * provider's models on the left. Search flattens across providers.
 */
export function ModelPickerPanel({
  modelOptions,
  filteredModelOptions,
  currentModel,
  modelSearchQuery,
  onSearchQueryChange,
  searchInputRef,
  showModelsLoading,
  isMobile,
  modelCosts,
  onSelectModel,
  onOpenProviders,
  onClose,
}: ModelPickerPanelProps) {
  const { t } = useI18n();
  const searching = modelSearchQuery.trim().length > 0;
  const groups = useMemo(
    () => orderProviderGroups(groupModelOptionsByProvider(modelOptions), currentModel?.provider),
    [modelOptions, currentModel?.provider],
  );

  // Provider selection is explicit. Hover-driven pane changes make the list
  // flicker while the pointer crosses the picker.
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const selectedProviderAvailable = groups.some((group) => group.provider === selectedProvider);
  const currentProviderAvailable = groups.some((group) => group.provider === currentModel?.provider);
  const activeProvider = selectedProviderAvailable
    ? selectedProvider
    : currentProviderAvailable
      ? currentModel?.provider ?? null
      : groups[0]?.provider ?? null;

  const leftModels = useMemo(
    () => (searching ? filteredModelOptions : (groups.find((group) => group.provider === activeProvider)?.options ?? [])),
    [searching, filteredModelOptions, groups, activeProvider],
  );
  const tails = useMemo(() => duplicateModelTails(leftModels), [leftModels]);

  const showProviderRail = !searching && (!isMobile || selectedProvider === null);
  const showModelPane = searching || !isMobile || selectedProvider !== null;
  const creditsIntelligence = modelOptions.some((option) => option.intelligenceByLevel !== undefined);
  // Said once for the list, when any row shows a cost.
  const showsCosts = modelOptions.some((option) => modelCosts?.get(`${option.provider}:${option.modelId}`)?.first != null);

  const selectModel = (opt: ModelOption) => {
    onSelectModel(opt.provider, opt.modelId);
  };

  const listRef = useRef<HTMLDivElement>(null);
  const panes = () => Array.from(listRef.current?.querySelectorAll<HTMLElement>("[role='group']") ?? []);
  /** The row a pane opens on: its checked model or active provider, else the first. */
  const focusPane = (pane: HTMLElement | undefined) => {
    (pane?.querySelector<HTMLElement>("[data-active='true']") ?? pane?.querySelector<HTMLElement>("button"))?.focus();
  };
  // Up/Down walk one pane, Left/Right change panes, Up from the first row
  // returns to the search box.
  const onListKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    const pane = (event.target as HTMLElement).closest<HTMLElement>("[role='group']");
    if (!pane || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const rows = Array.from(pane.querySelectorAll<HTMLElement>("button"));
    const index = rows.indexOf(document.activeElement as HTMLElement);
    if (index < 0) return;
    switch (event.key) {
      case "ArrowDown": rows[Math.min(index + 1, rows.length - 1)].focus(); break;
      case "ArrowUp": (index === 0 ? searchInputRef?.current : rows[index - 1])?.focus(); break;
      case "Home": rows[0].focus(); break;
      case "End": rows[rows.length - 1].focus(); break;
      case "ArrowLeft":
      case "ArrowRight": {
        const target = panes()[panes().indexOf(pane) + (event.key === "ArrowRight" ? 1 : -1)];
        if (!target) return;
        focusPane(target);
        break;
      }
      default: return;
    }
    event.preventDefault();
  };

  const renderModelRow = (opt: ModelOption, opts?: { showProvider?: boolean }) => {
    const isActive = Boolean(currentModel)
      && opt.modelId === currentModel?.modelId
      && opt.provider === currentModel?.provider;
    const tail = tails.get(opt);
    const intelligence = modelIntelligence(opt);
    // Part of the row, so it is part of its name.
    const line = costLine(t, modelCosts?.get(`${opt.provider}:${opt.modelId}`), isActive);
    return (
      <button
        className="picker-row"
        data-active={isActive}
        type="button"
        key={`${opt.provider}:${opt.modelId}`}
        role="menuitemradio"
        aria-checked={isActive}
        onClick={() => selectModel(opt)}
      >
        <span className="picker-check">{isActive && <Check size={11} strokeWidth={2.4} aria-hidden="true" />}</span>
        <span className="picker-row-main">
          <span
            style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            title={tail ? opt.modelId : undefined}
          >
            {opt.name || opt.modelId}
            {tail && <span style={{ color: "var(--text-dim)" }}> · {tail}</span>}
          </span>
          {/* The space keeps the line apart in the row's name; nothing shows it. */}
          {" "}
          {line && <span className="picker-row-cost">{line}</span>}
        </span>
        {(opts?.showProvider || intelligence !== null) && (
          <span className="picker-row-meta" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
            {opts?.showProvider && <span>{opt.provider}</span>}
            {intelligence !== null && <IntelligenceValue value={intelligence.value} source={intelligence.source} />}
          </span>
        )}
      </button>
    );
  };

  return (
    <>
      <label className="picker-search">
        <Search size={13} strokeWidth={1.8} color="var(--text-dim)" aria-hidden="true" />
        <input
          ref={searchInputRef}
          type="search"
          autoComplete="off"
          spellCheck={false}
          value={modelSearchQuery}
          onChange={(e) => onSearchQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "Escape") {
              e.preventDefault();
              onClose?.();
            } else if (e.key === "ArrowDown") {
              e.preventDefault();
              if (searching) listRef.current?.querySelector("button")?.focus();
              else focusPane(panes().at(-1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              if (searching && leftModels[0]) selectModel(leftModels[0]);
            }
          }}
          placeholder={t("chatInput.searchModels")}
          aria-label={t("chatInput.searchModels")}
        />
      </label>

      <div ref={listRef} className="picker-nested" data-searching={searching ? "true" : "false"} onKeyDown={onListKeyDown}>
        {showProviderRail && (
          <div className="picker-nested-providers" role="group" aria-label={t("chatInput.providersLabel")}>
            {groups.length === 0 ? (
              <div className="picker-empty">
                {showModelsLoading ? t("chatInput.loadingModels") : t("chatInput.noAvailableModels")}
              </div>
            ) : groups.map((group) => {
              const isCurrent = currentModel?.provider === group.provider;
              const isActive = activeProvider === group.provider;
              return (
                <button
                  key={group.provider}
                  type="button"
                  className="picker-row picker-provider-row"
                  data-active={isActive}
                  data-current={isCurrent}
                  onClick={() => setSelectedProvider(group.provider)}
                  aria-current={isCurrent ? "true" : undefined}
                  aria-controls="model-picker-options"
                >
                  <ProviderBadge id={group.provider} size={15} />
                  <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {group.provider}
                  </span>
                  <ChevronRight size={12} strokeWidth={1.8} style={{ marginLeft: "auto", flexShrink: 0, opacity: 0.55 }} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        )}
        {showModelPane && (
          <div id="model-picker-options" className="picker-nested-models" role="group" aria-label={t("chatInput.modelsLabel")}>
            {isMobile && !searching && selectedProvider !== null && (
              <button
                type="button"
                className="picker-row"
                onClick={() => setSelectedProvider(null)}
                style={{ color: "var(--text-muted)" }}
              >
                <ChevronLeft size={13} strokeWidth={1.8} aria-hidden="true" />
                <span>{activeProvider}</span>
              </button>
            )}
            {searching ? (
              // Flat, across providers: the best match ranks first (searchModelOptions),
              // so each row names its provider.
              leftModels.length > 0 ? (
                leftModels.map((opt) => renderModelRow(opt, { showProvider: true }))
              ) : (
                <div className="picker-empty">
                  {showModelsLoading ? t("chatInput.loadingModels") : t("chatInput.noMatchingModels")}
                </div>
              )
            ) : leftModels.length === 0 ? (
              <div className="picker-empty">
                {showModelsLoading ? t("chatInput.loadingModels") : t("chatInput.noAvailableModels")}
              </div>
            ) : (
              leftModels.map((opt) => renderModelRow(opt))
            )}
          </div>
        )}
      </div>

      {onOpenProviders && (
        <button
          type="button"
          className="picker-row picker-add-providers"
          onClick={() => {
            onOpenProviders();
          }}
        >
          <Plus size={13} strokeWidth={1.8} aria-hidden="true" />
          <span>{t("chatInput.addProviders")}</span>
        </button>
      )}

      {(creditsIntelligence || showsCosts) && (
        <div className="picker-panel-footer">
          {creditsIntelligence && (
            <span>
              {t("chatInput.intelligenceCredit")}{" "}
              <a href="https://artificialanalysis.ai/" target="_blank" rel="noopener noreferrer" style={{ color: "inherit", textDecoration: "underline" }}>
                Artificial Analysis
              </a>
            </span>
          )}
          {showsCosts && <span>{t("promptCache.pickerNote")}</span>}
        </div>
      )}
    </>
  );
}
