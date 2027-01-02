"use client";

import { memo, useEffect, useLayoutEffect, useState, useCallback, useRef, useMemo, useDeferredValue } from "react";
import type { ExitedRpcSession, ManagedProject, ProjectLaunchConfig, SessionInfo } from "@/lib/types";
import type { RunningRpcSession } from "@/lib/rpc-manager";
import { useI18n } from "@/lib/i18n";
import { formatApiError } from "@/lib/i18n/api-error";
import { DirectoryPicker } from "./DirectoryPicker";
import { ProjectLaunchConfigDialog } from "./ProjectLaunchConfigDialog";
import { ProviderUsageBar } from "./ProviderUsageBar";
import { HostResourcesBar, type RunningSession } from "./HostResources";
import { Tooltip } from "./ui/primitives";
import { toast } from "./ui/toast";
import { workspaceKeyOf } from "@/lib/workspace-memory";
import { LOCAL_HOST_ID, foldedHostProjectKey, groupProjectsByHost, groupSessionsByProject, hostProjectKey, manualOrderWithUnpinned, projectIdentity, projectTargetId, nextPinOrder, orderProjects, projectActivityCounts, remoteHostId, type ProjectSortMode } from "@/lib/project-ordering";
import { isLinkUp } from "@/lib/hosts/host";
import { useHostRows } from "@/hooks/useHostRows";
import { HOST_STATUS_COLOR, hostName, hostStatusText } from "./host-status";
import { partitionPinnedSessions, pinBeforeForDrop, restoreSessionPin, withSessionPinned, withSessionPinPlaced } from "@/lib/session-pins";
import { NO_WORKER_MARKS, partitionWorkerSessions, restoreSessionWorkerMark, sessionWorkerMarksEqual, workerSessionIds, withSessionWorkerMarked, type SessionWorkerMark, type SessionWorkerMarks } from "@/lib/session-workers";
import { comparableProjectPath } from "@/lib/comparable-path";
import type { WorktreeCleanup } from "@/lib/workspace-types";
import { initialSessionMatches } from "@/lib/initial-navigation";
import { getCachedList, getCachedProjects, handlePasswordRequired, putCachedList, putCachedProjects, withTimeout, type CachedListAnswer, type CachedSessionList } from "@/lib/session-cache";
import { markLoad } from "@/lib/load-timing-client";
import { publishSessionList, readSessionList } from "@/lib/session-list-store";
import { useJobsFailedDot } from "@/lib/jobs/client";
import { applyLockFrame, isHidden, isHiddenFolder, isHiddenPlace, lockEpoch, matchLockAnswer, readLock, rereadLockedList, useLock } from "@/lib/lock-store";
import type { LockStatus, LockSummary } from "@/lib/session-lock-types";
import { LockButton } from "./LockButton";
import type { SearchMatchTarget } from "./SessionSearchMatches";
import { compileSearchQuery, scoreSearchFields, searchField, TITLE_WEIGHT } from "@/lib/session-search";
import { Archive, ArrowDownUp, ArrowLeft, ArrowRight, CalendarClock, Check, ChevronRight, FileUp, Loader2, Plus, RefreshCw, Search, Settings2, SlidersHorizontal, X } from "lucide-react";
import { publishSessionsChanged } from "@/lib/session-change-bus";
import { openEventStream } from "@/lib/event-stream";
import {
  loadRecentRuns,
  recordCompletedRun,
  removeActiveFromCompleted,
  saveRecentRuns,
  seedRecentRuns,
  type RecentRunEntry,
} from "@/lib/recent-runs";
import { useRecentRunsLimit } from "@/hooks/useRecentRunsLimit";
import {
  EMPTY_PROJECT_SET,
  INITIAL_RESTORE_MAX_ATTEMPTS,
  INITIAL_RESTORE_RETRY_MS,
  MAX_PROJECT_SESSIONS,
  UNREAD_SESSIONS_STORAGE_KEY,
  buildSessionTree,
  livePlace,
  loadCategoryFilter,
  loadExpandedProjects,
  loadPinnedSessionsCollapsed,
  loadProjectSortMode,
  loadSidebarView,
  loadUnreadSessionIds,
  loadWorkersOpen,
  normalizeProjectKey,
  projectLabel,
  saveCategoryFilter,
  saveExpandedProjects,
  savePinnedSessionsCollapsed,
  saveProjectSortMode,
  saveSidebarView,
  saveUnreadSessionIds,
  saveWorkersOpen,
  type LivePlace,
  type SidebarView,
  type WorktreeContext,
  type WorktreeEntry,
  type WorktreeState,
  hostsCameOnline,
} from "./SessionSidebar-helpers";
import { OmpWebTitle, SIDEBAR_BUTTON_TRANSITION, SidebarIconButton, SidebarPortalMenu } from "./SessionSidebar-chrome";
import { HostGroup, isSessionDrag, PinnedSessionsGroup, ProjectRow, RecentSessionsList, SubagentRowsContext, WorkersGroup, type HostNodeLabel, type SubagentRowsProps } from "./SessionSidebar-rows";
import { sessionNeverUsed } from "@/lib/session-never-used";
import { firstMessageLabel } from "@/lib/session-title";
import { EditSessionCategoriesContext, SCROLLING_MENU_STYLE, SessionCategoryEditorDialog } from "./SessionCategories";
import { useSessionCategories } from "@/hooks/useSessionCategories";
import { activeCategoryFilter, filterByCategory, UNCATEGORIZED, type SessionCategory } from "@/lib/session-categories";
import { publishServerSessionCategories, sessionCategoriesRevision, readSessionCategories } from "@/lib/session-category-store";
import { notificationLevelsRevision, publishServerNotificationLevels } from "@/lib/notification-level-store";
import type { NotificationLevels } from "@/lib/notification-levels";

/** Deadline for one /api/sessions fetch. A wedged-but-listening server never
 * answers; without this the initial spinner would pend forever. */
const SESSIONS_FETCH_TIMEOUT_MS = 15_000;
/** How long the first list request waits for the stored list, whose validator it sends. */
const SAVED_LIST_WAIT_MS = 250;
/** Until the first sessions and workspaces arrived, a failed request is repeated: the server may still be connecting. */
const FIRST_LOAD_RETRY_MS = 3_000;
/** Stable empty list: sort modes that ignore sessions keep their memo inputs fixed. */
const NO_SESSIONS: SessionInfo[] = [];
const NO_IDS: ReadonlySet<string> = new Set();

/** Applies `update` to the runs on screen only: those of sessions the lock hides stay, outside the limit. */
function sparingLockedRuns(runs: RecentRunEntry[], update: (shown: RecentRunEntry[]) => RecentRunEntry[]): RecentRunEntry[] {
  const { locked, ids } = readLock();
  if (!locked) return update(runs);
  const shown = runs.filter((run) => !ids.has(run.sessionId));
  const next = update(shown);
  if (next === shown) return runs;
  return [...next, ...runs.filter((run) => ids.has(run.sessionId))].sort((a, b) => b.completedAt - a.completedAt);
}

/** The runs under way as the sidebar lists them, for its Host resources section: each running session of the list in
 * list order (a run whose file is not on disk yet is its placeholder row, named after its workspace), the ones waiting
 * for an answer first. A session the lock hides is left out. */
function runningRows(sessions: SessionInfo[], running: ReadonlySet<string>, waiting: ReadonlySet<string>, locked: ReadonlySet<string>, hosts: ReadonlyArray<{ id: string; label: string }> | null): RunningSession[] {
  const rows: RunningSession[] = [];
  for (const session of sessions) {
    if (!running.has(session.id) || locked.has(session.id)) continue;
    const workspace = projectLabel(session.projectRoot || session.cwd);
    // Listed rows are named as SessionItem names them; a placeholder has no first message yet.
    const title = session.name || (session.path ? firstMessageLabel(session.firstMessage).slice(0, 50) : "") || workspace || session.id.slice(0, 12);
    const hostId = remoteHostId(session.hostId);
    rows.push({ id: session.id, title, workspace, host: hostId ? hosts?.find((row) => row.id === hostId)?.label || hostId : null, awaitingInput: waiting.has(session.id), session });
  }
  return rows.sort((a, b) => Number(b.awaitingInput) - Number(a.awaitingInput));
}

/** Whether two running lists say the same (the same sessions, placed alike): an unchanged one keeps its identity, so
 * the section does not render again for a frame that moved nothing. */
function sameRunningRows(a: RunningSession[], b: RunningSession[]): boolean {
  return a === b || (a.length === b.length && a.every((row, index) => {
    const other = b[index];
    return row.id === other.id && row.title === other.title && row.workspace === other.workspace && row.host === other.host && row.awaitingInput === other.awaitingInput
      && row.session.cwd === other.session.cwd && row.session.projectRoot === other.session.projectRoot && row.session.hostId === other.session.hostId
      && row.session.poolId === other.session.poolId && row.session.projectId === other.session.projectId && row.session.projectKey === other.session.projectKey;
  }));
}

declare global {
  interface Window {
    piDesktop?: {
      selectDirectory: () => Promise<string | null>;
    };
  }
}

interface Props extends SubagentRowsProps {
  selectedSessionId: string | null;
  /** The active session can exist in memory before its JSONL file is flushed. */
  optimisticSession?: SessionInfo | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean) => void;
  onNewSession?: (sessionId: string, cwd: string | null, hostId?: string, project?: ManagedProject) => void;
  initialSessionId?: string | null;
  initialSessionHostId?: string;
  skipInitialProjectSelection?: boolean;
  /** The restore target was not in the list; `live` says whether the server's own list (not cached rows) lacked it. */
  onInitialRestoreDone?: (outcome: { live: boolean }) => void;
  refreshKey?: number;
  onSessionDeleted?: (sessionId: string) => void;
  selectedCwd?: string | null;
  /** Host `selectedCwd` lives on (this machine when absent). */
  selectedHostId?: string | null;
  selectedLogicalProjectKey?: string | null;
  onCwdChange?: (cwd: string | null, projectRoot: string | null, hostId: string, project?: ManagedProject) => void;
  /** `settled`: the server answered for the workspaces; until then an empty list means "loading". */
  onWorkspaceOptionsChange?: (projects: ManagedProject[], selectedProject: string | null, cwd: string | null, hostId: string, settled: boolean) => void;
  /** The active Git workspace's worktrees and actions (null when the active
   *  workspace is not a Git top-level repo); rendered by the file panel. */
  onWorktreeContextChange?: (ctx: WorktreeContext | null) => void;
  addProjectOpen: boolean;
  /** Host the open add-workspace picker is for (this machine when absent). */
  addProjectHostId?: string;
  setAddProjectOpen: (open: boolean, hostId?: string) => void;
  hostResourcesVisible?: boolean;
  /** Shows the provider usage bar above Settings; toggle lives in Settings. */
  usageVisible?: boolean;
  /** Opens the app settings (pinned sidebar footer row). */
  onOpenSettings?: () => void;
  /** True when an omp/ompweb update is available — shows a badge on the gear. */
  updateAvailable?: boolean;
  /** Opens the archived sessions browser. */
  onOpenArchive?: () => void;
  /** In-app back/forward over visited chat views (sidebar header buttons). */
  navigation?: {
    canBack: boolean;
    canForward: boolean;
    onBack: () => void;
    onForward: () => void;
    /** Platform shortcut label for the tooltip, e.g. "⌘[" / "Alt+←". */
    backShortcut: string;
    forwardShortcut: string;
  };
  /** True when settings full-page view is currently open. */
  settingsOpen?: boolean;
  /** True when the Scheduled page is open. */
  scheduledOpen?: boolean;
  /** The Scheduled footer row. */
  onToggleScheduled?: () => void;
  /** Mobile full-screen drawer only: shows a top-left close control. */
  onClose?: () => void;
  /** The trimmed search query ("" while no search runs): the chat highlights its hits. */
  onSearchQueryChange?: (query: string) => void;
  /** A hit picked from a session's match list; the session is opened too. */
  onOpenSearchMatch?: (target: SearchMatchTarget) => void;
}






/** The host a project or session belongs to: this machine unless it says otherwise. */
const hostOf = (item: { hostId?: string }): string => item.hostId ?? LOCAL_HOST_ID;
const projectRequestTarget = (project: ManagedProject) => project.poolId && project.projectId
  ? { poolId: project.poolId, projectId: project.projectId }
  : { cwd: project.path, hostId: remoteHostId(project.hostId) };
const THIS_MACHINE = { id: LOCAL_HOST_ID, label: "" };
const COLLAPSED_HOSTS_STORAGE_KEY = "omp-web:collapsed-hosts";

function loadCollapsedHosts(): Set<string> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(COLLAPSED_HOSTS_STORAGE_KEY) ?? "[]");
    return new Set(Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

/** A pinned row at the foot of the sidebar. */
function FooterRow({ className, label, active, onClick, icon, trailing }: {
  className: string;
  label: string;
  active: boolean;
  onClick?: () => void;
  icon: React.ReactNode;
  trailing?: React.ReactNode;
}) {
  return (
    <button
      type="button"
      className={className}
      data-active={active}
      onClick={onClick}
      title={label}
      aria-label={label}
      style={{
        width: "100%",
        height: 36,
        boxSizing: "border-box",
        display: "flex",
        alignItems: "center",
        gap: 9,
        padding: "0 12px",
        background: active ? "var(--bg-selected)" : "none",
        border: "none",
        color: active ? "var(--text)" : "var(--text-muted)",
        cursor: "pointer",
        textAlign: "left",
        transition: SIDEBAR_BUTTON_TRANSITION,
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = active ? "var(--bg-selected)" : "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = active ? "var(--bg-selected)" : "none"; e.currentTarget.style.color = active ? "var(--text)" : "var(--text-muted)"; }}
    >
      <span style={{ position: "relative", display: "inline-flex", flexShrink: 0, color: "var(--accent)" }}>{icon}</span>
      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 12, fontWeight: 500 }}>
        {label}
      </span>
      {trailing}
      <ChevronRight size={13} strokeWidth={2} style={{ flexShrink: 0, color: "var(--text-dim)" }} aria-hidden="true" />
    </button>
  );
}

export const SessionSidebar = memo(function SessionSidebar({ selectedSessionId, subagent, onSelectSubagent, optimisticSession, onSelectSession, onNewSession, initialSessionId, initialSessionHostId, skipInitialProjectSelection, onInitialRestoreDone, refreshKey, onSessionDeleted, selectedCwd: selectedCwdProp, selectedHostId: selectedHostIdProp, selectedLogicalProjectKey, onCwdChange, onWorkspaceOptionsChange, onWorktreeContextChange, addProjectOpen, addProjectHostId = LOCAL_HOST_ID, setAddProjectOpen, hostResourcesVisible = true, usageVisible = true, onOpenSettings, onOpenArchive, navigation, updateAvailable, settingsOpen = false, scheduledOpen = false, onToggleScheduled, onClose, onSearchQueryChange, onOpenSearchMatch }: Props) {
  const subagentRows = useMemo(() => ({ subagent, onSelectSubagent }), [subagent, onSelectSubagent]);
  const viewedSessionId = subagent ? null : selectedSessionId;
  const { t } = useI18n();
  const jobFailed = useJobsFailedDot();
  const [allSessions, setAllSessions] = useState<SessionInfo[]>([]);
  // Pinned session ids in sidebar order (server-side, shared by every device).
  // The ref mirrors every write so the optimistic toggle can read the current
  // list outside a state updater; write only through commitPinnedSessionIds.
  const [pinnedSessionIds, setPinnedSessionIds] = useState<readonly string[]>([]);
  const pinnedSessionIdsRef = useRef<readonly string[]>([]);
  const commitPinnedSessionIds = useCallback((next: readonly string[]) => {
    pinnedSessionIdsRef.current = next;
    setPinnedSessionIds(next);
  }, []);
  // Worker marks (server-side like pins): which sessions the user marked as
  // workers or as not ones, on top of the detection from the first message.
  // Committed the same way, so an optimistic mark reads the current set.
  const [workerMarks, setWorkerMarks] = useState<SessionWorkerMarks>(NO_WORKER_MARKS);
  const workerMarksRef = useRef<SessionWorkerMarks>(NO_WORKER_MARKS);
  const commitWorkerMarks = useCallback((next: SessionWorkerMarks) => {
    workerMarksRef.current = next;
    setWorkerMarks(next);
  }, []);
  const [loading, setLoading] = useState(true);
  // True while the rows on screen are this browser's cached copy and the first
  // live answer has not settled; the initial restore waits it out.
  const [cachedRowsPending, setCachedRowsPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  // Host of selectedCwd: the same path can be a workspace on several hosts.
  const [selectedHostId, setSelectedHostId] = useState<string>(LOCAL_HOST_ID);
  const [selectedPoolKey, setSelectedPoolKey] = useState<string | null>(null);
  const { hosts, pools, poolsLoaded, poolsFailed } = useHostRows();
  const hostList = useMemo(() => {
    // Physical groups keep existing owner-bound work visible; only creation controls filter members.
    return [...(hosts ?? [THIS_MACHINE]), ...pools.map((pool) => ({ id: `pool:${pool.id}`, label: pool.label }))];
  }, [hosts, pools]);
  const selectedWorkspaceRef = useRef("");
  selectedWorkspaceRef.current = hostProjectKey(selectedHostId, selectedCwd ?? "");
  const selectedFoldedRef = useRef("");
  selectedFoldedRef.current = foldedHostProjectKey(selectedHostId, selectedCwd ?? "");
  // Host group headers only exist once a remote host is linked.
  const showHostGroups = hostList.some((host) => host.id !== LOCAL_HOST_ID);
  // The server renders no groups; collapse state is read after mount.
  const [collapsedHosts, setCollapsedHosts] = useState<Set<string>>(() => new Set());
  useEffect(() => setCollapsedHosts(loadCollapsedHosts()), []);
  const toggleHostCollapsed = useCallback((hostId: string) => {
    setCollapsedHosts((prev) => {
      const next = new Set(prev);
      if (!next.delete(hostId)) next.add(hostId);
      try {
        window.localStorage.setItem(COLLAPSED_HOSTS_STORAGE_KEY, JSON.stringify([...next]));
      } catch {
        // Collapse state is a convenience; ignore storage errors.
      }
      return next;
    });
  }, []);
  // Why nothing can be started or changed on a host right now (null when it can); its saved chats still open.
  const hostUnavailableReason = useCallback((hostId: string): string | null => {
    const row = hosts?.find((host) => host.id === hostId);
    if (!row || isLinkUp(row.status)) return null;
    return t("hosts.unavailableReason", { host: hostName(t, row), status: hostStatusText(t, row) });
  }, [hosts, t]);
  // Managed + session-discovered projects (server-merged, hidden excluded).
  const [projects, setProjects] = useState<ManagedProject[]>([]);
  const selectedPoolProject = projects.find((project) => project.poolId && projectIdentity(project) === selectedPoolKey);
  const [draggedProject, setDraggedProject] = useState<ManagedProject | null>(null);
  // A session row is being dragged: an empty Pinned group shows as a drop zone.
  // Set a tick after dragstart (DOM changes inside dragstart can abort the
  // drag in Chrome); the ref lets a drag that ended first cancel it.
  const [sessionDragActive, setSessionDragActive] = useState(false);
  const sessionDragRef = useRef(false);
  const [projectsError, setProjectsError] = useState<string | null>(null);
  // Add-project picker state.
  const [addProjectBusy, setAddProjectBusy] = useState(false);
  const [addProjectError, setAddProjectError] = useState<string | null>(null);
  // Per-project expansion, persisted to localStorage (null = nothing stored).
  const [expandedProjects, setExpandedProjects] = useState<Set<string> | null>(() => loadExpandedProjects());
  // Project currently being removed (hide) — serializes remove requests.
  const [removeProjectKey, setRemoveProjectKey] = useState<string | null>(null);
  const [launchConfigProject, setLaunchConfigProject] = useState<ManagedProject | null>(null);
  // Worktree/branch/Git state is scoped per repository. It is cached in a
  // map keyed by the normalized repository root so switching workspaces never
  // leaks one project's branch/worktree data into another's UI (each project
  // keeps its own loaded Git state; a late async response for a previous repo
  // only updates that repo's entry, never the active one).
  const [worktreeStateByProject, setWorktreeStateByProject] = useState<Record<string, WorktreeState>>({});
  const [sessionRefreshDone, setSessionRefreshDone] = useState(false);
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  const [runningSessionPlaces, setRunningSessionPlaces] = useState<Record<string, LivePlace>>({});
  const [exitedSessions, setExitedSessions] = useState<Map<string, ExitedRpcSession>>(() => new Map());
  const awaitingInputIds = useMemo(() => new Set(Object.keys(runningSessionPlaces).filter((id) => runningSessionPlaces[id].awaitingInput)), [runningSessionPlaces]);
  const knownRunningPlacesRef = useRef<Map<string, LivePlace>>(new Map());
  const { limit: recentRunsLimit } = useRecentRunsLimit();
  const lock = useLock();
  /** Sessions the lock keeps off the screen. The marks kept for them (unread, recent runs, expansion) stay. */
  const lockedIds = lock.locked ? lock.ids : NO_IDS;
  const [unreadSessionIds, setUnreadSessionIds] = useState<Set<string>>(() => loadUnreadSessionIds());
  const [recentCompletedRuns, setRecentCompletedRuns] = useState<RecentRunEntry[]>(() => loadRecentRuns());
  const effectiveRecentCompletedSet = useMemo(() => {
    const timestampMap = new Map<string, number>();

    // 1. Live and persisted recent completed runs
    for (const r of recentCompletedRuns) {
      if (!runningSessionIds.has(r.sessionId) && !lockedIds.has(r.sessionId)) {
        timestampMap.set(r.sessionId, r.completedAt);
      }
    }

    // 2. On-disk active sessions (fallback & recency backfill)
    for (const s of allSessions) {
      if (runningSessionIds.has(s.id)) continue;
      const isValid = (s.firstMessage && s.firstMessage !== "(no messages)") || s.messageCount > 0 || Boolean(s.name);
      if (!isValid) continue;
      const ts = new Date(s.modified).getTime();
      const existing = timestampMap.get(s.id);
      if (existing === undefined || ts > existing) {
        timestampMap.set(s.id, ts);
      }
    }

    // Sort by latest timestamp descending, pick top dynamic limit
    const sorted = [...timestampMap.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, recentRunsLimit);

    return new Set(sorted.map(([id]) => id));
  }, [recentCompletedRuns, allSessions, runningSessionIds, recentRunsLimit, lockedIds]);
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  /** Protected sessions that were running when the lock hid them: settled once unlocked. */
  const heldRunningRef = useRef<Set<string>>(new Set());
  /** The lock epoch the running set on screen arrived in. */
  const runningEpochRef = useRef(lockEpoch());
  // Relative session times must age while the sidebar stays open; one shared
  // minute clock avoids a timer per session row.
  const [relativeTimeNow, setRelativeTimeNow] = useState(() => Date.now());
  // Client-side workspace/session filtering (Workspaces header controls).
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [runningOnly, setRunningOnly] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  // Session categories (server-side, shared with the tabs and settings) and
  // the ones the list is filtered to (per browser, read after mount).
  const categoryData = useSessionCategories();
  const [categoryFilter, setCategoryFilter] = useState<string[]>([]);
  useEffect(() => setCategoryFilter(loadCategoryFilter()), []);
  const toggleCategoryFilter = (id: string) => {
    const next = categoryFilter.includes(id) ? categoryFilter.filter((chosen) => chosen !== id) : [...categoryFilter, id];
    setCategoryFilter(next);
    saveCategoryFilter(next);
  };
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);
  const filterButtonRef = useRef<HTMLButtonElement>(null);
  const closeFilterMenu = useCallback(() => setFilterMenuOpen(false), []);
  const [categoryEditorOpen, setCategoryEditorOpen] = useState(false);
  const openCategoryEditor = useCallback(() => setCategoryEditorOpen(true), []);
  // Workspace sort (per browser). Pinned projects lead in every mode.
  // The sidebar is server-rendered: start at "none" and read storage after mount.
  const [projectSortMode, setProjectSortMode] = useState<ProjectSortMode>("none");
  useEffect(() => setProjectSortMode(loadProjectSortMode()), []);
  const [view, setView] = useState<SidebarView>("workspaces");
  useEffect(() => setView(loadSidebarView()), []);
  const chooseView = (next: SidebarView) => {
    setView(next);
    saveSidebarView(next);
  };
  const [pinnedCollapsed, setPinnedCollapsed] = useState(false);
  useEffect(() => setPinnedCollapsed(loadPinnedSessionsCollapsed()), []);
  const [workersOpen, setWorkersOpen] = useState(false);
  useEffect(() => setWorkersOpen(loadWorkersOpen()), []);
  const [sortMenuOpen, setSortMenuOpen] = useState(false);
  const sortButtonRef = useRef<HTMLButtonElement>(null);
  const closeSortMenu = useCallback(() => setSortMenuOpen(false), []);
  const sortActive = projectSortMode !== "none";

  // Once the SSE stream has delivered a frame it is the source of truth for
  // running state; late /api/sessions responses must not overwrite it.
  const sseAuthoritativeRef = useRef(false);
  const sessionRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const sessionsEtagRef = useRef<string | null>(null);
  const sessionsAbortRef = useRef<AbortController | null>(null);
  // Set once the first /api/sessions fetch settles (success OR failure) so the
  // initial-restore effect can stop waiting on a load that never yields rows.
  const initialLoadedRef = useRef(false);
  // Set once the server's rows arrived: cached rows must never replace them,
  // not even an empty live list (the cache could still name deleted sessions).
  const liveRowsRef = useRef(false);
  /** The stored list, read once: the first paint and the first request's validator come from the same copy. */
  const savedListRef = useRef<Promise<CachedSessionList | null> | null>(null);
  const readSavedList = useCallback(() => (savedListRef.current ??= getCachedList()), []);
  /** The validator was cleared: the stored one is of that older state too. */
  const savedAnswerVoidRef = useRef(false);
  const forgetSessionsEtag = useCallback(() => {
    sessionsEtagRef.current = null;
    savedAnswerVoidRef.current = true;
  }, []);
  /** Set once the first /api/projects fetch succeeds: cached projects must not
   *  replace live ones, and only live ones may prune expansion keys. */
  const projectsLoadedRef = useRef(false);
  const [projectsSettled, setProjectsSettled] = useState(false);
  const refreshQueuedRef = useRef(false);
  const [failedFirstLoads, setFailedFirstLoads] = useState(0);
  const loadSessions = useCallback(async function loadSessions(showLoading = false, background = false): Promise<void> {
    // Repeated activity can otherwise cancel every download before its body arrives.
    // Explicit refreshes and mutations still supersede an in-flight read.
    if (background && sessionsAbortRef.current) {
      refreshQueuedRef.current = true;
      return;
    }
    refreshQueuedRef.current = false;
    sessionsAbortRef.current?.abort();
    const controller = new AbortController();
    sessionsAbortRef.current = controller;
    // A wedged-but-listening server (the long-idle failure mode) accepts the
    // TCP connection and never answers: without a deadline the fetch pends
    // forever and the sidebar shows its initial spinner indefinitely. Abort
    // with a TimeoutError so the catch surfaces an error and the
    // visibility/online recovery below can retry later.
    const timeout = setTimeout(() => controller.abort(new DOMException("Session list request timed out", "TimeoutError")), SESSIONS_FETCH_TIMEOUT_MS);
    try {
      if (showLoading) setLoading(true);
      // Until the server's rows are on screen, the stored answer's validator stands in: a 304 to it says that text is
      // still the list.
      let saved: CachedListAnswer | undefined;
      if (!liveRowsRef.current && !savedAnswerVoidRef.current) {
        saved = (await withTimeout(readSavedList(), SAVED_LIST_WAIT_MS, null))?.answer;
        controller.signal.throwIfAborted();
        if (savedAnswerVoidRef.current) saved = undefined;
      }
      const headers: Record<string, string> = {};
      const validator = sessionsEtagRef.current ?? saved?.etag;
      if (validator) headers["If-None-Match"] = validator;
      const categoriesAt = sessionCategoriesRevision();
      const levelsAt = notificationLevelsRevision();
      const epoch = lockEpoch();
      const res = await fetch("/api/sessions", { headers, signal: controller.signal });
      controller.signal.throwIfAborted();
      let text: string;
      let etag: string | null;
      if (res.status === 304) {
        // Without a stored answer, the list on screen is current.
        if (!saved || savedAnswerVoidRef.current) {
          setError(null);
          return;
        }
        ({ body: text, etag } = saved);
      } else {
        if (res.status === 401 && await handlePasswordRequired(res)) return;
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        etag = res.headers.get("ETag");
        text = await res.text();
      }
      const data = JSON.parse(text) as { sessions: SessionInfo[]; runningSessionIds?: string[]; runningSessions?: RunningRpcSession[]; pinnedSessionIds?: string[]; workerSessionIds?: string[]; notWorkerSessionIds?: string[]; categories?: SessionCategory[]; sessionCategories?: Record<string, string>; notificationLevels?: NotificationLevels; wakeupsPaused?: true; lock?: LockSummary };
      controller.signal.throwIfAborted();
      if (!matchLockAnswer(data.lock, epoch)) {
        rereadLockedList("sessions", epoch, () => void loadSessions(false, true));
        return;
      }
      // A truncated body must not leave a validator for rows we never received.
      sessionsEtagRef.current = etag;
      if (!liveRowsRef.current) markLoad("list-live");
      liveRowsRef.current = true;
      setAllSessions(data.sessions);
      // A category changed here during the read may be missing from it: keep
      // ours, and read the next list in full.
      if (!publishServerSessionCategories({ categories: data.categories ?? [], sessions: data.sessionCategories ?? {} }, categoriesAt)) sessionsEtagRef.current = null;
      // A level changed here during the read may be missing from it: keep ours, and read the next list in full.
      if (!publishServerNotificationLevels(data.notificationLevels ?? { sessions: {}, workspaces: {} }, levelsAt)) sessionsEtagRef.current = null;
      // With a validator worth keeping, the answer is stored as received; painting it still takes only rows, pins and
      // categories (a cached "running" would read as a run that finished once the server says otherwise).
      void putCachedList({
        sessions: data.sessions, pinnedSessionIds: data.pinnedSessionIds ?? [], categories: readSessionCategories(),
        ...(sessionsEtagRef.current ? { answer: { body: text, etag: sessionsEtagRef.current } } : {}),
      });
      // The tabs and the command palette read this instead of polling. Once
      // the running channel is live it owns the running state, as below.
      publishSessionList(sseAuthoritativeRef.current
        ? { sessions: data.sessions, source: "live", wakeupsPaused: data.wakeupsPaused === true }
        : { sessions: data.sessions, runningSessionIds: data.runningSessionIds ?? [], runningSessions: data.runningSessions ?? [], source: "live", wakeupsPaused: data.wakeupsPaused === true });
      const pins = data.pinnedSessionIds ?? [];
      const currentPins = pinnedSessionIdsRef.current;
      if (currentPins.length !== pins.length || currentPins.some((id, index) => id !== pins[index])) commitPinnedSessionIds(pins);
      const marks: SessionWorkerMarks = { workers: data.workerSessionIds ?? [], notWorkers: data.notWorkerSessionIds ?? [] };
      if (!sessionWorkerMarksEqual(workerMarksRef.current, marks)) commitWorkerMarks(marks);
      if (data.runningSessions) {
        for (const rs of data.runningSessions) {
          if (rs.id && rs.cwd) knownRunningPlacesRef.current.set(rs.id, rs);
        }
      }
      // Treat the fetched running set as an initial fallback only. Once SSE is
      // live it owns this state, so a slow fetch can't revive a stale snapshot.
      if (!sseAuthoritativeRef.current) {
        runningEpochRef.current = lockEpoch();
        setRunningSessionIds(new Set(data.runningSessionIds ?? []));
        if (data.runningSessions) {
          const nextPlaces: Record<string, LivePlace> = {};
          for (const rs of data.runningSessions) {
            if (rs.id && rs.cwd) nextPlaces[rs.id] = rs;
          }
          setRunningSessionPlaces(nextPlaces);
        }
      }
      // A queued update may include a session that finished after this snapshot.
      if (!refreshQueuedRef.current) {
        const existingIds = new Set(data.sessions.map((s) => s.id));
        // A protected session missing from a locked list still exists.
        const protectedIds = readLock().ids;
        setUnreadSessionIds((prev) => {
          if (prev.size === 0) return prev;
          const next = new Set([...prev].filter((id) => existingIds.has(id) || protectedIds.has(id)));
          return next.size === prev.size ? prev : next;
        });
      }
      setError(null);
      if (!showLoading) {
        setSessionRefreshDone(true);
        if (sessionRefreshTimerRef.current) clearTimeout(sessionRefreshTimerRef.current);
        sessionRefreshTimerRef.current = setTimeout(() => setSessionRefreshDone(false), 2000);
      }
    } catch (e) {
      if (sessionsAbortRef.current !== controller || (e as Error)?.name === "AbortError") return;
      setError(t("sessionSidebar.loadFailed", { detail: e instanceof Error ? e.message : String(e) }));
      if (!liveRowsRef.current) setFailedFirstLoads((count) => count + 1);
    } finally {
      clearTimeout(timeout);
      if (sessionsAbortRef.current === controller) {
        sessionsAbortRef.current = null;
        initialLoadedRef.current = true;
        setCachedRowsPending(false);
        setLoading(false);
        if (refreshQueuedRef.current) void loadSessions(false, true);
      }
    }
  }, [t, commitPinnedSessionIds, commitWorkerMarks, readSavedList]);

  useEffect(() => () => {
    sessionsAbortRef.current?.abort();
    sessionsAbortRef.current = null;
  }, []);

  const initialLoadDone = useRef(false);
  useEffect(() => {
    const isFirst = !initialLoadDone.current;
    initialLoadDone.current = true;
    loadSessions(isFirst);
  }, [loadSessions, refreshKey]);

  // Rows this browser cached paint at once; the first live answer replaces
  // them, and a failed first load leaves them under the error banner. Running
  // state is never painted from the cache.
  useEffect(() => {
    let cancelled = false;
    void readSavedList().then((cached) => {
      if (cancelled || !cached || liveRowsRef.current) return;
      setAllSessions(cached.sessions);
      if (cached.pinnedSessionIds.length > 0) commitPinnedSessionIds(cached.pinnedSessionIds);
      if (cached.categories.categories.length > 0) publishServerSessionCategories(cached.categories, sessionCategoriesRevision());
      if (!initialLoadedRef.current) setCachedRowsPending(true);
      // A remounted sidebar must not turn the shared list from live back into cache.
      if (readSessionList().source === "none") publishSessionList({ sessions: cached.sessions, source: "cache", fetchedAt: cached.savedAt });
      markLoad("list-cached");
    });
    // The workspaces those rows group under: /api/projects waits for the
    // server's whole session list. Cached ones leave projectsLoadedRef unset,
    // so no expansion key is pruned and an auto-selected project stays provisional.
    void getCachedProjects().then((cached) => {
      if (cancelled || !cached || projectsLoadedRef.current) return;
      setProjects(cached);
      markLoad("projects-cached");
    });
    return () => { cancelled = true; };
  }, [commitPinnedSessionIds, readSavedList]);

  const projectsLoadSeqRef = useRef(0);
  const projectsLoadingRef = useRef(false);
  /** The lock epoch of the workspaces on screen: a locked list must never prune what an unlocked one has. */
  const projectsEpochRef = useRef(lockEpoch());
  const loadProjects = useCallback(async function loadProjects(): Promise<void> {
    const seq = ++projectsLoadSeqRef.current;
    projectsLoadingRef.current = true;
    const epoch = lockEpoch();
    try {
      const res = await fetch("/api/projects");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json() as { projects?: ManagedProject[]; lock?: LockSummary };
      // A newer request superseded this one — drop the stale response.
      if (seq !== projectsLoadSeqRef.current) return;
      if (!matchLockAnswer(data.lock, epoch)) {
        rereadLockedList("projects", epoch, () => {
          if (seq === projectsLoadSeqRef.current) void loadProjects();
        });
        return;
      }
      projectsEpochRef.current = lockEpoch();
      const live = data.projects ?? [];
      if (!projectsLoadedRef.current) markLoad("projects-live");
      projectsLoadedRef.current = true;
      setProjects(live);
      setProjectsError(null);
      setProjectsSettled(true);
      void putCachedProjects(live);
    } catch (e) {
      if (seq !== projectsLoadSeqRef.current) return;
      setProjectsError(t("projects.loadFailed", { detail: e instanceof Error ? e.message : String(e) }));
      if (!projectsLoadedRef.current) setFailedFirstLoads((count) => count + 1);
    } finally {
      if (seq === projectsLoadSeqRef.current) projectsLoadingRef.current = false;
    }
  }, [t]);

  useEffect(() => {
    void loadProjects();
  }, [loadProjects, refreshKey]);

  useEffect(() => {
    if (failedFirstLoads === 0) return;
    const timer = setTimeout(() => {
      if (!liveRowsRef.current) void loadSessions(false, true);
      if (!projectsLoadedRef.current && !projectsLoadingRef.current) void loadProjects();
    }, FIRST_LOAD_RETRY_MS);
    return () => clearTimeout(timer);
  }, [failedFirstLoads, loadSessions, loadProjects]);

  useEffect(() => {
    const interval = setInterval(() => setRelativeTimeNow(Date.now()), 60_000);
    return () => clearInterval(interval);
  }, []);

  // Persist expansion state; null means nothing was stored yet.
  useEffect(() => {
    if (expandedProjects === null) return;
    saveExpandedProjects(expandedProjects);
  }, [expandedProjects]);

  // Persist unread markers so they survive a browser refresh before the user
  // has actually opened the completed session.
  useEffect(() => {
    saveUnreadSessionIds(unreadSessionIds);
  }, [unreadSessionIds]);
  useEffect(() => {
    const kept = recentCompletedRuns.filter((run) => lockedIds.has(run.sessionId)).length;
    saveRecentRuns(recentCompletedRuns, undefined, recentRunsLimit + kept);
  }, [recentCompletedRuns, recentRunsLimit, lockedIds]);

  useEffect(() => {
    if (allSessions.length === 0) return;
    setRecentCompletedRuns((prev) => sparingLockedRuns(prev, (shown) => {
      const seeded = seedRecentRuns(allSessions, recentRunsLimit);
      if (shown.length === 0) return seeded;
      const newestPrev = Math.max(...shown.map((p) => p.completedAt), 0);
      const newestSeeded = Math.max(...seeded.map((s) => s.completedAt), 0);
      if (newestSeeded > newestPrev) {
        return seeded;
      }
      return shown;
    }));
  }, [allSessions, recentRunsLimit]);


  // Debounce refresh bursts (agent_start + session_info_update + file-appear signal can fire within 250ms)
  const pendingRefreshRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scheduleRefresh = useCallback(() => {
    if (pendingRefreshRef.current) return;
    pendingRefreshRef.current = setTimeout(() => {
      pendingRefreshRef.current = null;
      void loadSessions(false, true);
    }, 300);
  }, [loadSessions]);
  useEffect(() => () => {
    if (sessionRefreshTimerRef.current) {
      clearTimeout(sessionRefreshTimerRef.current);
      sessionRefreshTimerRef.current = null;
    }
  }, []);

  // A host's sessions and workspaces only exist server-side once its link is
  // up, and nothing else tells the list so: refetch both when a host comes online.
  const prevHostsRef = useRef<typeof hosts>(null);
  useEffect(() => {
    if (hosts && hostsCameOnline(prevHostsRef.current, hosts)) {
      scheduleRefresh();
      void loadProjects();
    }
    if (hosts) prevHostsRef.current = hosts;
  }, [hosts, loadProjects, scheduleRefresh]);

  // A join or leave changes which projects the server lists and which project its sessions belong to (it tags them
  // with the bindings when they are fetched), not only their grouping. Frames repeat unchanged pools, and the first
  // load fetches on its own: refetch both only when the loaded content changes.
  const loadedPoolsRef = useRef<string | null>(null);
  useEffect(() => {
    if (!poolsLoaded) return;
    const loaded = JSON.stringify(pools);
    if (loadedPoolsRef.current !== null && loadedPoolsRef.current !== loaded) {
      void loadSessions(false);
      void loadProjects();
    }
    loadedPoolsRef.current = loaded;
  }, [pools, poolsLoaded, loadProjects, loadSessions]);

  useEffect(() => {
    // Live running status and session-list invalidations arrive on the shared
    // event stream; the sidebar never has to poll while an agent is working.
    const source = openEventStream({ kind: "running" });

    source.onmessage = (e) => {
      try {
        const data = JSON.parse(e.data) as {
          type?: string;
          runningSessionIds?: string[];
          runningSessions?: RunningRpcSession[];
          exitedSessions?: ExitedRpcSession[];
          refreshSessionList?: boolean;
          refreshProjects?: boolean;
          sessionIds?: string[];
        };
        // The lock frame comes before the running frame it filtered.
        if (data.type === "lock") {
          applyLockFrame(data as unknown as LockStatus);
        } else if (data.type === "running") {
          sseAuthoritativeRef.current = true;
          runningEpochRef.current = lockEpoch();
          setRunningSessionIds(new Set(data.runningSessionIds ?? []));
          publishSessionList({ runningSessionIds: data.runningSessionIds ?? [], ...(data.runningSessions ? { runningSessions: data.runningSessions } : {}) });
          setExitedSessions(new Map((data.exitedSessions ?? []).map((session) => [session.id, session])));
          if (data.runningSessions) {
            const nextPlaces: Record<string, LivePlace> = {};
            for (const rs of data.runningSessions) {
              if (rs.id && rs.cwd) {
                knownRunningPlacesRef.current.set(rs.id, rs);
                nextPlaces[rs.id] = rs;
              }
            }
            setRunningSessionPlaces(nextPlaces);
          }
          if (data.refreshSessionList) scheduleRefresh();
        } else if (data.type === "sessions-changed") {
          if (data.refreshSessionList) scheduleRefresh();
          if (data.refreshProjects) void loadProjects();
          publishSessionsChanged(data.sessionIds ?? []);
        }
      } catch {
        // ignore malformed frames
      }
    };

    source.onerror = () => {
      // The stream reconnects on its own; until a fresh frame arrives, let the
      // polled /api/sessions fallback own running state again.
      sseAuthoritativeRef.current = false;
    };
    return () => {
      if (pendingRefreshRef.current) clearTimeout(pendingRefreshRef.current);
      source.close();
    };
  }, [loadSessions, loadProjects, scheduleRefresh]);
  // Long-idle recovery: while the tab is hidden the SSE connection can die
  // (laptop sleep, network change, tab freeze) and its EventSource reconnect
  // carries no list invalidation. Refresh whenever the user actually comes
  // back or the network returns, so the list is never left stale/empty.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState === "visible") void loadSessions(false, true);
    };
    const onOnline = () => void loadSessions(false, true);
    document.addEventListener("visibilitychange", onVisible);
    window.addEventListener("online", onOnline);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      window.removeEventListener("online", onOnline);
    };
  }, [loadSessions]);

  // The green check ("finished in the background, not opened yet") comes from
  // this running-to-idle comparison, per browser. Two known boundaries:
  // - A run that starts and finishes while every tab of this browser is closed
  //   is never seen leaving the running set, so it gets no check.
  // - When omp moves a running conversation to a new session id, the running
  //   channel lists only the new id, so (by reading the code) the old id can
  //   read as finished here and its preserved file get a check. Telling a move
  //   from a finish needs the channel to carry the move, which it does not.
  useEffect(() => {
    let previous = previousRunningSessionIdsRef.current;
    let running = runningSessionIds;
    // A locked server no longer lists protected runs, which says nothing about their end: they leave the comparison
    // and return to it with the first running set received unlocked again.
    const { locked, ids, epoch } = readLock();
    const held = heldRunningRef.current;
    if (locked) {
      for (const id of previous) if (ids.has(id)) held.add(id);
      previous = new Set([...previous].filter((id) => !ids.has(id)));
      running = new Set([...running].filter((id) => !ids.has(id)));
    } else if (held.size > 0 && runningEpochRef.current === epoch) {
      previous = new Set([...previous, ...held]);
      held.clear();
    }
    const allCompleted = [...previous].filter((id) => !running.has(id));
    const completedInBackground = allCompleted.filter((id) => id !== viewedSessionId);
    const newlyRunning = [...running].filter((id) => !previous.has(id));

    if (allCompleted.length > 0 || newlyRunning.length > 0) {
      setRecentCompletedRuns((prev) => {
        let updated = prev;
        if (newlyRunning.length > 0) {
          updated = removeActiveFromCompleted(updated, running);
        }
        if (allCompleted.length > 0) {
          updated = sparingLockedRuns(updated, (shown) => allCompleted.reduce((runs, id) => recordCompletedRun(runs, id, undefined, recentRunsLimit), shown));
        }
        return updated;
      });
    }

    if (completedInBackground.length > 0 || newlyRunning.length > 0) {
      setUnreadSessionIds((prev) => {
        const next = new Set(prev);
        newlyRunning.forEach((id) => next.delete(id));
        completedInBackground.forEach((id) => next.add(id));
        return next;
      });
    }
    // A brand-new session's JSONL does not exist until the first assistant
    // turn makes progress — but its running badge must show immediately
    // via the optimistic row. Once any session completes (or a new session
    // appears on disk), reload so it replaces the optimistic placeholder
    // without waiting for another refresh trigger.
    if (completedInBackground.length > 0 || newlyRunning.length > 0) {
      loadSessions(false, true);
    }

    previousRunningSessionIdsRef.current = running;
  }, [runningSessionIds, viewedSessionId, loadSessions, recentRunsLimit, lockedIds]);

  useEffect(() => {
    if (!viewedSessionId) return;
    setUnreadSessionIds((prev) => {
      if (!prev.has(viewedSessionId)) return prev;
      const next = new Set(prev);
      next.delete(viewedSessionId);
      return next;
    });
  }, [viewedSessionId]);
  // Keep this browser's other tabs in step: opening a finished session in one
  // tab clears its check everywhere. The session open in this tab counts as
  // seen, so it never adopts a check (dropping it is written back).
  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key !== null && event.key !== UNREAD_SESSIONS_STORAGE_KEY) return;
      const stored = loadUnreadSessionIds();
      // Write the drop back here: when this tab's set already equals the rest,
      // no state change would reach the persistence effect.
      if (viewedSessionId && stored.delete(viewedSessionId)) saveUnreadSessionIds(stored);
      setUnreadSessionIds((prev) => (prev.size === stored.size && [...stored].every((id) => prev.has(id)) ? prev : stored));
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [viewedSessionId]);


  const restoredRef = useRef(false);

  /** Resolve the project root for a cwd from the freshest data available.
   *  The worktree/branch cache is keyed per repository, so this lookup is
   *  scoped: a worktree belongs to the repository whose cached GitState lists
   *  it — never to a different repository's state. */
  const projectRootFor = useCallback((cwd: string | null, hostId: string = LOCAL_HOST_ID): string | null => {
    if (!cwd) return null;
    for (const state of Object.values(worktreeStateByProject)) {
      if (state.hostId === hostId && state.worktrees.some((w) => normalizeProjectKey(w.path) === normalizeProjectKey(cwd))) return state.projectRoot;
    }
    // Fall back to the project registry, then to session cwd→root matches, so
    // a session whose projectKey was normalized server-side still resolves to
    // the registry's case-preserved path — the caller gets a canonical value.
    const registered = projects.find((p) => !p.poolId && hostOf(p) === hostId && comparableProjectPath(p.path) === comparableProjectPath(cwd));
    if (registered) return registered.path;
    const foldedCwd = comparableProjectPath(cwd);
    const match = allSessions.find((s) => hostOf(s) === hostId && comparableProjectPath(s.cwd) === foldedCwd);
    return match?.projectRoot ?? cwd;
  }, [worktreeStateByProject, allSessions, projects]);

  // ---- Expansion (used by the sync/notify effects below, so declared first) --
  // Keys are stored in comparableProjectPath form so case-variant spellings of
  // the same Windows path map to one entry (the server lowercases projectKey
  // on win32, while project.path preserves registry casing).
  const expandProject = useCallback((path: string, hostId: string = LOCAL_HOST_ID) => {
    const key = foldedHostProjectKey(hostId, path);
    setExpandedProjects((prev) => {
      if (prev?.has(key)) return prev;
      const next = new Set(prev ?? []);
      next.add(key);
      return next;
    });
  }, []);

  const collapseProject = useCallback((path: string, hostId: string = LOCAL_HOST_ID) => {
    const key = foldedHostProjectKey(hostId, path);
    setExpandedProjects((prev) => {
      if (!prev?.has(key)) return prev;
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  }, []);

  const toggleProjectExpanded = useCallback((project: ManagedProject) => {
    const key = foldedHostProjectKey(project.hostId, workspaceKeyOf(project));
    setExpandedProjects((prev) => {
      const next = new Set(prev ?? []);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);


  /** Activate a project (effective cwd = its root) and expand it, without
   *  opening a session. */
  const activateProject = useCallback((project: ManagedProject) => {
    provisionalSelectionRef.current = false;
    setSelectedPoolKey(project.poolId ? projectIdentity(project) : null);
    setSelectedCwd(project.poolId ? null : project.path);
    setSelectedHostId(projectTargetId(project));
    expandProject(workspaceKeyOf(project), projectTargetId(project));
  }, [expandProject]);

  // Notify parent only when the effective cwd actually changes (not when
  // projectRootFor identity changes due to session/worktree refreshes).
  const lastNotifiedCwdRef = useRef<string | null>(null);
  useEffect(() => {
    const notifyKey = selectedPoolKey ?? (selectedCwd === null ? null : hostProjectKey(selectedHostId, selectedCwd));
    if (lastNotifiedCwdRef.current === notifyKey) return;
    if (selectedPoolKey && !selectedPoolProject) return;
    lastNotifiedCwdRef.current = notifyKey;
    onCwdChange?.(selectedPoolProject ? null : selectedCwd, selectedPoolProject ? selectedPoolKey : projectRootFor(selectedCwd, selectedHostId), selectedHostId, selectedPoolProject);
  }, [selectedCwd, selectedHostId, selectedPoolKey, selectedPoolProject, onCwdChange, projectRootFor]);

  // Sync the worktree switcher to the selected session's cwd. Sessions of all
  // worktrees in a project share one list, so clicking a session from another
  // worktree should move the effective cwd there. Only fires when the prop
  // value changes, so a manual switcher change is not snapped back. Sessions
  // picked outside the sidebar (URL restore, command palette) also expand
  // their containing project.
  const lastSyncedCwdPropRef = useRef<string | null>(null);
  useEffect(() => {
    if (selectedLogicalProjectKey?.startsWith("pool:")) {
      if (lastSyncedCwdPropRef.current !== selectedLogicalProjectKey) {
        lastSyncedCwdPropRef.current = selectedLogicalProjectKey;
        setSelectedPoolKey(selectedLogicalProjectKey);
        if (selectedCwdProp) setSelectedCwd(selectedCwdProp);
        setSelectedHostId(selectedHostIdProp ?? LOCAL_HOST_ID);
        expandProject(selectedLogicalProjectKey);
      }
      return;
    }
    // A withdrawn command must not swallow the next one: without this reset,
    // re-commanding a cwd the sidebar already synced (A -> sidebar B -> A)
    // stays stuck on B.
    if (!selectedCwdProp) {
      lastSyncedCwdPropRef.current = null;
      return;
    }
    const hostId = selectedHostIdProp ?? LOCAL_HOST_ID;
    const syncKey = hostProjectKey(hostId, selectedCwdProp);
    if (syncKey !== lastSyncedCwdPropRef.current) {
      provisionalSelectionRef.current = false;
      lastSyncedCwdPropRef.current = syncKey;
      setSelectedCwd(selectedCwdProp);
      setSelectedPoolKey(null);
      setSelectedHostId(hostId);
      const project = projectRootFor(selectedCwdProp, hostId);
      if (project) expandProject(project, hostId);
    }
  }, [selectedCwdProp, selectedHostIdProp, selectedLogicalProjectKey, projectRootFor, expandProject]);

  // Load worktrees/branch data for the repository containing the current
  // effective cwd. Results are cached in worktreeStateByProject keyed by the
  // normalized repository root, so each workspace keeps its own Git context:
  //  • switching to another repo leaves this repo's cached state intact, and
  //  • a late response for the previously-selected repo writes only that
  //    repo's entry (never the active repo's, so it can't overwrite the UI).
  const [wtRefreshKey, setWtRefreshKey] = useState(0);
  const storeWorktreeState = useCallback((requestedCwd: string, hostId: string, d: { projectRoot?: string; isGit?: boolean; isTopLevel?: boolean; worktrees?: WorktreeEntry[]; error?: string; code?: string }) => {
    if (!d.projectRoot && !d.error) return;
    setWorktreeStateByProject((prev) => {
      const prior = Object.values(prev).find((state) => state.hostId === hostId && (
        normalizeProjectKey(state.forCwd) === normalizeProjectKey(requestedCwd)
        || state.worktrees.some((tree) => normalizeProjectKey(tree.path) === normalizeProjectKey(requestedCwd))));
      const projectRoot = d.projectRoot ?? prior?.projectRoot ?? requestedCwd;
      const entry: WorktreeState = {
        hostId, forCwd: requestedCwd, projectRoot,
        isGit: d.isGit ?? prior?.isGit ?? false,
        isTopLevel: d.isTopLevel ?? prior?.isTopLevel ?? false,
        worktrees: d.worktrees ?? prior?.worktrees ?? [],
        error: d.error ? formatApiError(d) : undefined,
      };
      return { ...prev, [hostProjectKey(hostId, normalizeProjectKey(projectRoot))]: entry };
    });
  }, []);
  useLayoutEffect(() => {
    if (!selectedCwd || selectedPoolKey) return;
    let cancelled = false;
    const requestedCwd = selectedCwd;
    const requestedHost = selectedHostId;
    fetch(`/api/worktrees?${new URLSearchParams({ cwd: requestedCwd, hostId: requestedHost })}`)
      .then((r) => r.json())
      .then((d) => { if (!cancelled) storeWorktreeState(requestedCwd, requestedHost, d); })
      .catch((error: unknown) => { if (!cancelled) storeWorktreeState(requestedCwd, requestedHost, { error: error instanceof Error ? error.message : String(error) }); });
    return () => { cancelled = true; };
  }, [selectedCwd, selectedHostId, selectedPoolKey, wtRefreshKey, refreshKey, storeWorktreeState]);

  // Keep a just-created session and its project visible while omp is still
  // flushing the JSONL file. The server list remains authoritative once it
  // contains the same id.
  // IMPORTANT: derive synchronously — the previous projectRootFor(cwd) needs
  // the async /api/worktrees git lookup, so the optimistic row would park in
  // cwd-bucket then jump to repo bucket. Use registered-project match first.
  const optimisticProjectRoot = (() => {
    if (!optimisticSession) return null;
    if (optimisticSession.projectRoot) return optimisticSession.projectRoot;
    if (optimisticSession.projectKey && !optimisticSession.poolId) return optimisticSession.projectKey;
    const cw = optimisticSession.cwd ?? "";
    if (!cw) return null;
    const reg = projects.find((p) => hostOf(p) === hostOf(optimisticSession) && comparableProjectPath(p.path) === comparableProjectPath(cw));
    if (reg) return reg.path;
    return cw;
  })();
  // Stable placeholder timestamps: Date.now() inside the memo would churn every refresh and bust downstream memos.
  const placeholderTsRef = useRef<Map<string, string>>(new Map());
  useEffect(() => {
    if (optimisticSession?.id && optimisticSession.cwd) {
      const { id, cwd, hostId, poolId, projectId, projectKey } = optimisticSession;
      const place = { cwd, hostId, poolId, projectId, projectKey };
      knownRunningPlacesRef.current.set(id, place);
      setRunningSessionPlaces((prev) => ({ ...prev, [id]: place }));
    }
  }, [optimisticSession]);
  const visibleSessions = useMemo(() => {
    // Sessions omp opened but nobody wrote in (a launch that was closed again) are left out once they are old.
    let base = allSessions.filter((session) => !lockedIds.has(session.id) && (!sessionNeverUsed(session, relativeTimeNow)
      || session.id === selectedSessionId || pinnedSessionIds.includes(session.id) || runningSessionIds.has(session.id)));
    if (optimisticSession && !lockedIds.has(optimisticSession.id) && !base.some((session) => session.id === optimisticSession.id)) {
      const stableRoot = optimisticProjectRoot ?? optimisticSession.cwd;
      const stableKey = optimisticSession.poolId ? workspaceKeyOf(optimisticSession) : stableRoot ? comparableProjectPath(stableRoot) : undefined;
      base = [...base, { ...optimisticSession, projectRoot: stableRoot ?? optimisticSession.cwd, ...(stableKey ? { projectKey: stableKey } : {}) }];
    }
    // A running session's JSONL may not exist yet (first turn still
    // streaming). Keep it in the list so navigating away never hides it
    // until the file lands and the next refresh replaces the placeholder.
    const known = new Set(base.map((s) => s.id));
    const placeholders: SessionInfo[] = [];
    const visibleLiveIds = new Set(runningSessionIds);
    for (const id of exitedSessions.keys()) visibleLiveIds.add(id);
    for (const id of visibleLiveIds) {
      if (known.has(id) || lockedIds.has(id)) continue;
      let ts = placeholderTsRef.current.get(id);
      if (!ts) {
        ts = new Date().toISOString();
        placeholderTsRef.current.set(id, ts);
      }
      const isOptimistic = optimisticSession?.id === id;
      const place = livePlace(id, optimisticSession, runningSessionPlaces, exitedSessions, knownRunningPlacesRef.current, { cwd: selectedCwd ?? "", hostId: selectedHostId });
      const hostId = remoteHostId(place.hostId);
      const resolvedRoot = isOptimistic
        ? (optimisticProjectRoot ?? optimisticSession.projectRoot ?? optimisticSession.cwd)
        : (projectRootFor(place.cwd, hostOf(place)) ?? place.cwd);
      const phRoot = resolvedRoot ?? "";
      const phKey = phRoot ? comparableProjectPath(phRoot) : undefined;
      placeholders.push({
        id,
        path: "",
        cwd: place.cwd,
        name: undefined,
        created: ts,
        modified: ts,
        messageCount: 1,
        firstMessage: "",
        projectRoot: phRoot,
        ...(place.poolId && place.projectId ? { poolId: place.poolId, projectId: place.projectId, projectKey: workspaceKeyOf(place) } : phKey ? { projectKey: phKey } : {}),
        ...(hostId ? { hostId } : {}),
      });
    }
    // Prune timestamps and known cwds for ids that are now materialized or no longer live.
    if (placeholderTsRef.current.size > placeholders.length) {
      for (const key of [...placeholderTsRef.current.keys()]) {
        if (!visibleLiveIds.has(key) || known.has(key)) placeholderTsRef.current.delete(key);
      }
    }
    if (knownRunningPlacesRef.current.size > visibleLiveIds.size + (optimisticSession ? 1 : 0)) {
      if (optimisticSession) visibleLiveIds.add(optimisticSession.id);
      for (const key of [...knownRunningPlacesRef.current.keys()]) {
        if (!visibleLiveIds.has(key) && known.has(key)) knownRunningPlacesRef.current.delete(key);
      }
    }
    return placeholders.length ? [...base, ...placeholders] : base;
  }, [allSessions, optimisticSession, optimisticProjectRoot, runningSessionIds, runningSessionPlaces, exitedSessions, projectRootFor, selectedCwd, selectedHostId, relativeTimeNow, selectedSessionId, pinnedSessionIds, lockedIds]);
  // What the Host resources section counts and lists: the live running set as it stands on screen (never the
  // section's own poll), handed over as one array that changes only when a row on it does.
  const runningCandidates = useMemo(
    () => runningRows(visibleSessions, runningSessionIds, awaitingInputIds, lockedIds, hosts),
    [visibleSessions, runningSessionIds, awaitingInputIds, lockedIds, hosts],
  );
  const runningSeenRef = useRef<RunningSession[]>(runningCandidates);
  const runningSessions = sameRunningRows(runningSeenRef.current, runningCandidates) ? runningSeenRef.current : runningCandidates;
  runningSeenRef.current = runningSessions;
  const visibleProjects = useMemo(() => {
    // Until the locked list arrives, the workspaces on screen may still hold protected ones.
    let base = lock.locked ? projects.filter((project) => !isHiddenPlace(project)) : projects;
    const hasOpt = optimisticSession ? base.some((p) => projectIdentity(p) === hostProjectKey(optimisticSession.hostId, workspaceKeyOf(optimisticSession))) : false;
    if (optimisticProjectRoot && !hasOpt && !optimisticSession?.poolId && !(optimisticSession && lockedIds.has(optimisticSession.id)) && !isHiddenFolder(optimisticSession?.hostId, optimisticProjectRoot)) {
      base = [...base, { path: optimisticProjectRoot, ...(optimisticSession?.hostId ? { hostId: optimisticSession.hostId } : {}) }];
    }
    // Running placeholders may belong to a project not yet in the managed list
    // (new session's cwd wasn't registered as a project). Keep that workspace
    // visible so the placeholder row has a bucket to render in.
    const knownFolded = new Set(base.map((p) => foldedHostProjectKey(p.hostId, workspaceKeyOf(p))));
    const visibleLiveIds = new Set(runningSessionIds);
    for (const id of exitedSessions.keys()) visibleLiveIds.add(id);
    for (const id of visibleLiveIds) {
      if (lockedIds.has(id) || allSessions.some((s) => s.id === id)) continue;
      const isOptimistic = optimisticSession?.id === id;
      const place = livePlace(id, optimisticSession, runningSessionPlaces, exitedSessions, knownRunningPlacesRef.current, { cwd: selectedCwd ?? "", hostId: selectedHostId });
      if (place.poolId) continue;
      const hostId = remoteHostId(place.hostId);
      const resolvedRoot = isOptimistic
        ? (optimisticProjectRoot ?? optimisticSession.projectRoot ?? optimisticSession.cwd)
        : (projectRootFor(place.cwd, hostOf(place)) ?? place.cwd);
      const phPath = resolvedRoot ?? "";
      // Only the running session's own cwd is known; it stays under its own host.
      if (phPath && !knownFolded.has(foldedHostProjectKey(hostId, phPath))) {
        base = [...base, { path: phPath, ...(hostId ? { hostId } : {}) }];
        knownFolded.add(foldedHostProjectKey(hostId, phPath));
      }
    }
    return base;
  }, [optimisticProjectRoot, projects, runningSessionIds, runningSessionPlaces, exitedSessions, allSessions, optimisticSession, projectRootFor, selectedCwd, selectedHostId, lock.locked, lockedIds]);

  // ---- Derived project list ---------------------------------------------------
  const selectedProject = useMemo(() => selectedPoolKey ?? projectRootFor(selectedCwd, selectedHostId), [selectedPoolKey, projectRootFor, selectedCwd, selectedHostId]);
  // While a fresh optimistic/placeholder is pending (JSONL not yet on disk),
  // freeze ordering so the new project row does not flicker optimistic ->
  // confirmed position. New projects are allowed to append at the end. A
  // user ordering action (sort mode, pin, manual order) ends the freeze, and
  // frozen rows still show the fresh project data.
  const hasPendingNewSession = Boolean(
    optimisticSession
    || [...runningSessionIds, ...exitedSessions.keys()].some((id) => !lockedIds.has(id) && !allSessions.some((session) => session.id === id)),
  );
  // Only "Last updated" reads sessions; other modes must not re-sort on every session refresh.
  const orderingSessions = projectSortMode === "updated" ? visibleSessions : NO_SESSIONS;
  const sortedProjectsBase = useMemo(
    () => orderProjects(visibleProjects, projectSortMode, orderingSessions, (project) => project.alias ?? project.name ?? projectLabel(project.path)),
    [visibleProjects, projectSortMode, orderingSessions],
  );
  // A lock or unlock ends the freeze: a frozen order would keep drawing a workspace the lock hid.
  const orderingKey = useMemo(
    () => [lock.epoch, projectSortMode, ...projects.map((p) => `${projectIdentity(p)}\t${p.sortOrder ?? ""}\t${p.pinOrder ?? ""}`)].join("\n"),
    [lock.epoch, projectSortMode, projects],
  );
  const sortedProjectsRef = useRef<{ key: string; list: ManagedProject[] } | null>(null);
  const sortedProjects = useMemo(() => {
    const prev = sortedProjectsRef.current;
    if (hasPendingNewSession && prev && prev.key === orderingKey) {
      const fresh = new Map(sortedProjectsBase.map((p) => [projectIdentity(p), p]));
      const next = prev.list.map((p) => fresh.get(projectIdentity(p)) ?? p);
      const prevKeys = new Set(prev.list.map(projectIdentity));
      for (const p of sortedProjectsBase) if (!prevKeys.has(projectIdentity(p))) next.push(p);
      return next;
    }
    return sortedProjectsBase;
  }, [sortedProjectsBase, hasPendingNewSession, orderingKey]);
  // Snapshot only committed orders; render work React discards must not leak into the freeze.
  useEffect(() => {
    const prev = sortedProjectsRef.current;
    if (!hasPendingNewSession || !prev || prev.key !== orderingKey) {
      sortedProjectsRef.current = { key: orderingKey, list: sortedProjectsBase };
    }
  }, [hasPendingNewSession, orderingKey, sortedProjectsBase]);
  useEffect(() => {
    onWorkspaceOptionsChange?.(sortedProjects, selectedProject, selectedCwd, selectedHostId, projectsSettled);
  }, [onWorkspaceOptionsChange, sortedProjects, selectedProject, selectedCwd, selectedHostId, projectsSettled]);
  // Client-side filtering (Workspaces header: search + "running only").
  // While a filter is active, workspaces with no matching sessions are hidden
  // so the list reads as a genuine result set; at rest every workspace stays.
  // Deferred search: typing stays responsive (input updates immediately) while the heavy
  // visibleProjectEntries filter runs at lower priority. Combines with the 200ms ETag loadSessions
  // debounce already in place — keystrokes never block the main thread on large session lists.
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const trimmedSearchQuery = deferredSearchQuery.trim();
  const filtersActive = searchOpen || runningOnly || trimmedSearchQuery.length > 0;
  // At rest, pinned sessions leave their workspace for the Pinned group; while
  // filtering they stay in place so results read as one ranked list.
  const pinnedSessionSet = useMemo(() => new Set(pinnedSessionIds), [pinnedSessionIds]);
  const parentSessionIds = useMemo(
    () => new Set(visibleSessions.flatMap((session) => (session.parentSessionId ? [session.parentSessionId] : []))),
    [visibleSessions],
  );
  // A category filter narrows every list, the Pinned group and the Workers rows
  // included; unlike a search it keeps them apart, being a view one stays in.
  const activeCategories = useMemo(() => activeCategoryFilter(categoryFilter, categoryData.categories), [categoryFilter, categoryData.categories]);
  // What the list is narrowed to, named for the line under the header and the
  // filter button's tooltip; empty when nothing is.
  const filterNames = [
    ...(runningOnly ? [t("projects.running")] : []),
    ...(activeCategories
      ? [...categoryData.categories, null].filter((category) => activeCategories.has(category?.id ?? UNCATEGORIZED)).map((category) => category?.name ?? t("sessionCategories.noCategory"))
      : []),
  ].join(", ");
  const showAllSessions = () => {
    setRunningOnly(false);
    setCategoryFilter([]);
    saveCategoryFilter([]);
  };
  const categorySessions = useMemo(
    () => (activeCategories ? filterByCategory(visibleSessions, categoryData, activeCategories, selectedSessionId) : visibleSessions),
    [activeCategories, visibleSessions, categoryData, selectedSessionId],
  );
  const { pinned: pinnedSessions, rest: workspaceSessions } = useMemo(
    () => (filtersActive ? { pinned: NO_SESSIONS, rest: categorySessions } : partitionPinnedSessions(categorySessions, pinnedSessionIds)),
    [filtersActive, categorySessions, pinnedSessionIds],
  );
  // Worker sessions (an orchestrator's: marked, or recognised by their first
  // message) leave the list for a Workers row. While a filter is active they
  // stay in place, so a search finds them. One waiting for the user's answer
  // stays listed; the open one is never hidden because its row opens.
  const workerIds = useMemo(() => workerSessionIds(visibleSessions, workerMarks), [visibleSessions, workerMarks]);
  const { workers: workerSessions, rest: listedSessions } = useMemo(
    () => (filtersActive ? { workers: NO_SESSIONS, rest: workspaceSessions } : partitionWorkerSessions(workspaceSessions, workerIds, awaitingInputIds)),
    [filtersActive, workspaceSessions, workerIds, awaitingInputIds],
  );
  // Selecting a worker session opens the row once (the open session is never
  // hidden); from then on the toggle decides, also while that session stays open.
  const openedForWorkerRef = useRef<string | null>(null);
  useEffect(() => {
    if (selectedSessionId === null || !workerIds.has(selectedSessionId)) {
      openedForWorkerRef.current = null;
      return;
    }
    if (openedForWorkerRef.current === selectedSessionId) return;
    openedForWorkerRef.current = selectedSessionId;
    setWorkersOpen(true);
  }, [selectedSessionId, workerIds]);
  // The Pinned group sits above the host groups, so with a remote host linked
  // each pinned row names the host its session lives on (and dims while that
  // host cannot be used), like a cluster member's project row.
  const pinnedHostNodes = useMemo(() => {
    const nodes = new Map<string, HostNodeLabel>();
    if (!showHostGroups) return nodes;
    for (const session of pinnedSessions) {
      const host = hosts?.find((candidate) => candidate.id === hostOf(session));
      if (!host) continue;
      const unavailable = hostUnavailableReason(host.id);
      nodes.set(session.id, { label: hostName(t, host), statusText: unavailable ? hostStatusText(t, host) : null, unavailableReason: unavailable });
    }
    return nodes;
  }, [showHostGroups, pinnedSessions, hosts, hostUnavailableReason, t]);
  const sessionsByProject = useMemo(
    () => groupSessionsByProject(sortedProjects, listedSessions),
    [sortedProjects, listedSessions],
  );
  // Each workspace's Workers row holds its own; the workspace's activity still counts them.
  const workersByProject = useMemo(
    () => groupSessionsByProject(sortedProjects, workerSessions),
    [sortedProjects, workerSessions],
  );
  const projectActivity = useMemo(
    () => projectActivityCounts(workspaceSessions, runningSessionIds, unreadSessionIds, exitedSessions.keys()),
    [workspaceSessions, runningSessionIds, unreadSessionIds, exitedSessions],
  );

  // Transcript matches stream from the server; title matches are scored locally
  // so results appear on the first keystroke and never wait on a full scan.
  // Stop (or a new query) aborts the stream; hits found so far stay.
  const [transcriptSearch, setTranscriptSearch] = useState<{ query: string; scores: Record<string, number>; status: "running" | "done" | "stopped" } | null>(null);
  const transcriptSearchAbortRef = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!trimmedSearchQuery) return;
    const query = trimmedSearchQuery;
    const controller = new AbortController();
    transcriptSearchAbortRef.current = controller;
    // A newer query (or closing the search) aborts too, but is not a user Stop.
    let superseded = false;
    const timer = setTimeout(async () => {
      setTranscriptSearch({ query, scores: {}, status: "running" });
      let status: "done" | "stopped" = "stopped";
      // Each merge re-ranks every session; merge streamed batches at most every 200ms.
      let pending: Record<string, number> = {};
      let lastFlush = 0;
      const flush = () => {
        if (Object.keys(pending).length === 0) return;
        const batch = pending;
        pending = {};
        lastFlush = Date.now();
        setTranscriptSearch((prev) => (prev?.query === query ? { ...prev, scores: { ...prev.scores, ...batch } } : prev));
      };
      try {
        const res = await fetch(`/api/sessions/search?q=${encodeURIComponent(query)}`, { signal: controller.signal });
        if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
        const reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buffered = "";
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          buffered += decoder.decode(value, { stream: true });
          const lines = buffered.split("\n");
          buffered = lines.pop() ?? "";
          for (const line of lines) {
            const parsed: unknown = line ? JSON.parse(line) : null;
            if (!parsed || typeof parsed !== "object" || !("scores" in parsed) || !parsed.scores || typeof parsed.scores !== "object") continue;
            for (const [id, score] of Object.entries(parsed.scores)) if (typeof score === "number") pending[id] = score;
          }
          if (Date.now() - lastFlush >= 200) flush();
        }
        status = "done";
      } catch {
        // Stopped, superseded or failed: the title matches and hits so far stay.
      }
      if (superseded) return;
      flush();
      setTranscriptSearch((prev) => (prev?.query === query ? { ...prev, status } : prev));
    }, 250);
    return () => {
      superseded = true;
      clearTimeout(timer);
      controller.abort();
    };
  }, [trimmedSearchQuery]);
  const currentTranscriptSearch = transcriptSearch?.query === trimmedSearchQuery ? transcriptSearch : null;
  useEffect(() => {
    onSearchQueryChange?.(trimmedSearchQuery);
  }, [trimmedSearchQuery, onSearchQueryChange]);
  const visibleProjectEntries = useMemo(() => {
    const query = compileSearchQuery(trimmedSearchQuery);
    const serverScores = currentTranscriptSearch?.scores;
    const entries: { project: ManagedProject; hostId?: string; sessions: SessionInfo[]; scores?: Map<string, number>; rank: number }[] = [];
    for (const project of sortedProjects) {
      let list = sessionsByProject.get(projectIdentity(project)) ?? [];
      if (runningOnly) list = list.filter((s) => runningSessionIds.has(s.id) || effectiveRecentCompletedSet.has(s.id));
      if (!query) {
        if (list.length === 0 && (runningOnly || (activeCategories && !workersByProject.get(projectIdentity(project))?.length))) continue;
        entries.push({ project, hostId: projectTargetId(project), sessions: list, rank: 0 });
        continue;
      }
      const scores = new Map<string, number>();
      for (const s of list) {
        // Server scores cover the title plus the active transcript; a session
        // newer than the server's answer falls back to its title.
        const score = serverScores?.[s.id]
          ?? scoreSearchFields([searchField(s.name ?? "", TITLE_WEIGHT)], query);
        if (score !== null) scores.set(s.id, score);
      }
      list = list.filter((s) => scores.has(s.id));
      // Label/alias-only matches surface as empty workspaces; without this
      // a custom workspace name would be unfindable by search.
      const labelScore = scoreSearchFields([searchField(project.name ?? projectLabel(project.path), TITLE_WEIGHT), searchField(project.alias ?? "", TITLE_WEIGHT)], query);
      if (list.length === 0 && (runningOnly || activeCategories || labelScore === null)) continue;
      entries.push({ project, hostId: projectTargetId(project), sessions: list, scores, rank: Math.max(labelScore ?? 0, ...scores.values()) });
    }
    // Best match first; ties keep the workspace order (stable sort).
    if (query) entries.sort((a, b) => b.rank - a.rank);
    return entries;
  }, [sortedProjects, sessionsByProject, workersByProject, activeCategories, runningOnly, trimmedSearchQuery, currentTranscriptSearch, runningSessionIds, effectiveRecentCompletedSet]);

  // The Sessions view: the same matches in one list, best match first while searching, else last run first.
  const recentSessions = useMemo(() => {
    if (view !== "sessions") return NO_SESSIONS;
    const scoreOf = new Map(visibleProjectEntries.flatMap(({ scores }) => [...scores ?? []]));
    return visibleProjectEntries.flatMap(({ sessions }) => sessions)
      .sort((a, b) => (scoreOf.get(b.id) ?? 0) - (scoreOf.get(a.id) ?? 0) || Date.parse(b.modified) - Date.parse(a.modified));
  }, [view, visibleProjectEntries]);
  // Its Workers row lists them last run first.
  const recentWorkers = useMemo(
    () => (view === "sessions" ? [...workerSessions].sort((a, b) => Date.parse(b.modified) - Date.parse(a.modified)) : NO_SESSIONS),
    [view, workerSessions],
  );
  // Its rows, pinned ones too, name their workspace, and with a remote host linked the host as well.
  const recentSessionNodes = useMemo(() => {
    const nodes = new Map<string, HostNodeLabel>();
    if (view !== "sessions") return nodes;
    const byProject = groupSessionsByProject(sortedProjects, visibleSessions);
    for (const project of sortedProjects) {
      const name = project.alias ?? project.name ?? projectLabel(project.path);
      for (const session of byProject.get(projectIdentity(project)) ?? []) {
        const host = showHostGroups ? hosts?.find((candidate) => candidate.id === hostOf(session)) : undefined;
        const unavailable = host ? hostUnavailableReason(host.id) : null;
        const label = host ? `${name} · ${hostName(t, host)}` : name;
        nodes.set(session.id, { label, title: t("sessionSidebar.inWorkspace", { name: label }), statusText: host && unavailable ? hostStatusText(t, host) : null, unavailableReason: unavailable });
      }
    }
    return nodes;
  }, [view, sortedProjects, visibleSessions, showHostGroups, hosts, hostUnavailableReason, t]);

  const treesByProject = useMemo(() => {
    const m = new Map<string, ReturnType<typeof buildSessionTree>>();
    for (const { project, sessions, scores } of visibleProjectEntries) m.set(projectIdentity(project), buildSessionTree(sessions, scores));
    return m;
  }, [visibleProjectEntries]);

  // A lock or unlock: what the lock hides leaves the screen, and the lists are read again.
  const seenLockEpochRef = useRef(lock.epoch);
  useEffect(() => {
    if (seenLockEpochRef.current === lock.epoch) return;
    seenLockEpochRef.current = lock.epoch;
    // The validator and any read in flight belong to the other state.
    forgetSessionsEtag();
    sessionsAbortRef.current?.abort();
    sessionsAbortRef.current = null;
    if (lock.locked) {
      setSearchOpen(false);
      setSearchQuery("");
      setTranscriptSearch(null);
      // Dialogs of the sidebar's own that show a workspace or folder. Row confirmations leave with their rows.
      setLaunchConfigProject(null);
      setAddProjectOpen(false);
      setAddProjectError(null);
      const shownRoots = projects.filter((project) => hostOf(project) === selectedHostId && !isHiddenPlace(project)).map((project) => project.path);
      if (selectedPoolProject ? isHiddenPlace(selectedPoolProject) : isHiddenFolder(selectedHostId, selectedCwd, shownRoots)) {
        setSelectedCwd(null);
        setSelectedPoolKey(null);
        setSelectedHostId(LOCAL_HOST_ID);
        // The restore effect picks the top workspace that is left.
        provisionalSelectionRef.current = true;
      }
    } else {
      // The running set of the locked server lacks protected runs: let the list own it until the next frame.
      sseAuthoritativeRef.current = false;
    }
    void loadSessions(false, true);
    void loadProjects();
  }, [lock.epoch, lock.locked, projects, selectedCwd, selectedHostId, selectedPoolProject, forgetSessionsEtag, loadSessions, loadProjects, setAddProjectOpen]);

  // Drop persisted expansion keys whose project no longer exists (removed or
  // vanished), so the storage stays bounded to real projects. Only runs after
  // the first project fetch — an empty list mid-load must never wipe storage.
  useEffect(() => {
    if (expandedProjects === null || !projectsLoadedRef.current) return;
    // A locked list lacks protected workspaces, whose expansion stays.
    if (readLock().locked || projectsEpochRef.current !== lockEpoch()) return;
    const known = new Set(sortedProjects.map((p) => foldedHostProjectKey(p.hostId, workspaceKeyOf(p))));
    const stale = [...expandedProjects].filter((path) => !known.has(path.startsWith("pool:") ? path : comparableProjectPath(path)));
    if (stale.length === 0) return;
    setExpandedProjects((prev) => {
      if (!prev) return prev;
      const next = new Set(prev);
      stale.forEach((path) => next.delete(path));
      return next;
    });
  }, [expandedProjects, sortedProjects]);

  // True while the auto-selected project was chosen before projects loaded
  // (ordering incomplete); cleared by any manual activation.
  const provisionalSelectionRef = useRef(false);

  // A just-started session's JSONL is not flushed until its first turn makes
  // progress, so a URL reopened in that window has no list entry yet. Retry
  // the list a few times before declaring the restore failed.
  const restoreRetryRef = useRef(0);
  const restoreRetryTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (restoreRetryTimerRef.current) {
      clearTimeout(restoreRetryTimerRef.current);
      restoreRetryTimerRef.current = null;
    }
  }, []);

  // Auto-select cwd and restore session from URL on first load
  useEffect(() => {
    if (skipInitialProjectSelection) return;

    // A link or a remembered session the lock hides goes to the start page at once.
    if (initialSessionId && !restoredRef.current && isHidden(initialSessionId)) {
      restoredRef.current = true;
      onInitialRestoreDone?.({ live: false });
    }

    // If restoring a session, set cwd to match that session
    if (initialSessionId && !restoredRef.current) {
      // An empty list only blocks while the first load is still in flight —
      // a settled-but-empty or failed load means the target will never appear
      // (shared ?session= link, deleted session), so fall through to the
      // retry/exhaustion path below instead of returning forever.
      if (allSessions.length === 0 && !initialLoadedRef.current) return; // wait for sessions to load
      const target = allSessions.find((session) => initialSessionMatches(session, { sessionId: initialSessionId, hostId: initialSessionHostId }));
      if (target) {
        restoreRetryRef.current = 0;
        restoredRef.current = true;
        setSelectedCwd(target.cwd);
        setSelectedPoolKey(target.poolId ? workspaceKeyOf(target) : null);
        setSelectedHostId(hostOf(target));
        expandProject(workspaceKeyOf(target), hostOf(target));
        onSelectSession(target, true);
        return;
      }
      // Cached rows can lack a session the server has; retrying now would abort
      // the first live answer, so the not-found path waits for it.
      if (cachedRowsPending) return;
      if (restoreRetryRef.current < INITIAL_RESTORE_MAX_ATTEMPTS) {
        restoreRetryRef.current += 1;
        if (restoreRetryTimerRef.current) {
          clearTimeout(restoreRetryTimerRef.current);
          restoreRetryTimerRef.current = null;
        }
        restoreRetryTimerRef.current = setTimeout(() => {
          restoreRetryTimerRef.current = null;
          void loadSessions(false);
        }, INITIAL_RESTORE_RETRY_MS);
        return;
      }
      restoreRetryRef.current = 0;
      restoredRef.current = true;
      // Session not found — notify parent so it can show the placeholder
      onInitialRestoreDone?.({ live: liveRowsRef.current });
    }
    // No restore target: activate the top project (pinned first, else the most
    // recently added) so New Session and Explorer have a context. Until the
    // live projects and some sessions have loaded the ordering is provisional:
    // re-pick once they arrive, unless the user already activated a project by hand.
    if ((selectedCwd !== null || selectedPoolKey !== null) && !provisionalSelectionRef.current) return;
    // Only this machine's projects: a remote host may be offline.
    const top = sortedProjects.find((project) => project.poolId || hostOf(project) === LOCAL_HOST_ID);
    if (!top) return;
    setSelectedPoolKey(top.poolId ? projectIdentity(top) : null);
    setSelectedCwd(top.poolId ? null : top.path);
    setSelectedHostId(projectTargetId(top));
    expandProject(workspaceKeyOf(top), projectTargetId(top));
    provisionalSelectionRef.current = allSessions.length === 0 || !projectsLoadedRef.current;
  }, [allSessions, cachedRowsPending, selectedCwd, selectedPoolKey, initialSessionId, initialSessionHostId, skipInitialProjectSelection, onSelectSession, onInitialRestoreDone, sortedProjects, expandProject, loadSessions]);

  // Default expansion: when the user has never stored an expansion choice,
  // expand only the active project.
  const defaultExpandedRef = useRef(false);
  useEffect(() => {
    if (defaultExpandedRef.current) return;
    const project = selectedProject;
    if (!project) return;
    defaultExpandedRef.current = true;
    if (expandedProjects === null) expandProject(project, selectedHostId);
  }, [selectedProject, selectedHostId, expandedProjects, expandProject]);

  const commitAddProject = useCallback(async (candidate?: string, launchConfig?: ProjectLaunchConfig) => {
    const path = (candidate ?? "").trim();
    if (!path || addProjectBusy) return;

    setAddProjectBusy(true);
    setAddProjectError(null);
    try {
      const res = await fetch("/api/projects", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(addProjectHostId.startsWith("pool:")
          ? { poolId: addProjectHostId.slice(5), origin: path, launchConfig }
          : { cwd: path, launchConfig, hostId: remoteHostId(addProjectHostId) }),
      });
      const data = await res.json().catch(() => ({})) as { project?: ManagedProject; error?: string; code?: string };
      if (!res.ok || data.error || !data.project) {
        setAddProjectError(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
        return;
      }
      await loadProjects();
      // Activate + expand the newly added project and close the picker.
      activateProject(data.project);
      setAddProjectOpen(false);
    } catch (e) {
      setAddProjectError(e instanceof Error ? e.message : String(e));
    } finally {
      setAddProjectBusy(false);
    }
  }, [addProjectBusy, addProjectHostId, loadProjects, activateProject, setAddProjectOpen]);

  type PresentationUpdates = { alias?: string | null; sortOrder?: number | null; pinOrder?: number | null; launchConfig?: ProjectLaunchConfig | null };
  const patchProject = useCallback(async (project: ManagedProject, updates: PresentationUpdates) => {
    const response = await fetch("/api/projects", { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...projectRequestTarget(project), ...updates }) });
    if (!response.ok) {
      const body = await response.json().catch(() => ({})) as { error?: string; code?: string };
      throw new Error(body.error || body.code ? formatApiError(body) : t("projects.updateFailed"));
    }
  }, [t]);
  const handleUpdateProjectPresentation = useCallback(async (project: ManagedProject, updates: PresentationUpdates) => {
    try {
      await patchProject(project, updates);
      await loadProjects();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : String(error));
      throw error;
    }
  }, [patchProject, loadProjects]);

  /** Whether two projects can trade places by hand: same sidebar group and same
   *  pin state. Order and pins are per group; the cluster is one group, pool
   *  projects and its members' own projects together. */
  const sharesOrder = useCallback(
    (a: ManagedProject, b: ManagedProject) => projectTargetId(a, pools) === projectTargetId(b, pools) && (a.pinOrder === undefined) === (b.pinOrder === undefined),
    [pools],
  );
  /** The rows Move up/down and drag can reorder `moved` among, as listed. While
   *  a sort is active only pinned rows move (the rest follow the sort). */
  const reorderableProjects = useCallback(
    (moved: ManagedProject) => sortedProjects.filter((project) => sharesOrder(project, moved)),
    [sharesOrder, sortedProjects],
  );

  // One ordering write (reorder or pin) at a time: each computes its payload
  // from the list on screen, which is stale until the previous write reloads it.
  const orderWriteBusyRef = useRef(false);

  /** Persist a hand move (`reordered`: the rows sharing the moved project's pin
   *  state, in their new order): a pinned move numbers `pinOrder` over the
   *  pinned rows, an unpinned one `sortOrder` over the group's whole manual
   *  order. One batched PATCH per store (the pool registry, or one host's
   *  registry), each project at its index. */
  const persistProjectOrder = useCallback(async (moved: ManagedProject, reordered: ManagedProject[]) => {
    if (orderWriteBusyRef.current) return;
    orderWriteBusyRef.current = true;
    const field = moved.pinOrder === undefined ? "sortOrder" : "pinOrder";
    const targetId = projectTargetId(moved, pools);
    const next = field === "pinOrder" ? reordered : manualOrderWithUnpinned(sortedProjects.filter((project) => projectTargetId(project, pools) === targetId), reordered);
    // A cluster group spans the pool's registry and each member host's.
    const batches = new Map<string, { target: Record<string, string | undefined>; updates: Record<string, unknown>[] }>();
    next.forEach((project, index) => {
      // Only what moved: an unchanged store (an offline member's, say) gets no request it would have to answer.
      if (project[field] === index) return;
      const store = project.poolId ? `pool:${project.poolId}` : hostOf(project);
      const batch = batches.get(store) ?? { target: project.poolId ? { poolId: project.poolId } : { hostId: remoteHostId(project.hostId) }, updates: [] };
      batch.updates.push({
        ...(project.poolId ? { projectId: project.projectId } : { cwd: project.path }),
        [field]: index,
      });
      batches.set(store, batch);
    });
    // A move that must change an offline member's positions is refused before anything is written.
    const offline = [...batches.keys()].map((store) => (store.startsWith("pool:") ? null : hostUnavailableReason(store))).find((reason) => reason !== null);
    if (offline) {
      toast.error(offline);
      orderWriteBusyRef.current = false;
      return;
    }
    let failed = false;
    try {
      // shortcut: one request per store, not atomic across stores; a store that fails unexpectedly keeps its old indices until a later move reaches it.
      for (const { target, updates } of batches.values()) {
        // Within a store the server applies every entry in a single atomic
        // registry save, so per-project writes can't interleave and lose
        // updates. Discovered projects included here are registered server-side.
        // Every store is tried: one that cannot answer must not hold back the others.
        const response = await fetch("/api/projects", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...target, updates }),
        }).catch(() => null);
        if (!response?.ok) failed = true;
      }
      if (failed) toast.error(t("projects.reorderFailed"));
      await loadProjects();
    } finally {
      orderWriteBusyRef.current = false;
    }
  }, [hostUnavailableReason, loadProjects, pools, sortedProjects, t]);

  const handleProjectDrop = useCallback(async (target: ManagedProject) => {
    const source = draggedProject;
    setDraggedProject(null);
    if (!source) return;
    // A drop outside the source's group or pin state means nothing: the target is not in this list.
    const next = reorderableProjects(source);
    const from = next.findIndex((project) => projectIdentity(project) === projectIdentity(source));
    const to = next.findIndex((project) => projectIdentity(project) === projectIdentity(target));
    if (from < 0 || to < 0 || from === to) return;
    const [moved] = next.splice(from, 1);
    if (!moved) return;
    next.splice(to, 0, moved);
    await persistProjectOrder(moved, next);
  }, [draggedProject, reorderableProjects, persistProjectOrder]);

  /** Keyboard-accessible reorder: move one project up/down the list. */
  const handleMoveProject = useCallback(async (project: ManagedProject, delta: -1 | 1) => {
    const next = reorderableProjects(project);
    const index = next.findIndex((candidate) => projectIdentity(candidate) === projectIdentity(project));
    const target = index + delta;
    if (index < 0 || target < 0 || target >= next.length) return;
    const [moved] = next.splice(index, 1);
    if (!moved) return;
    next.splice(target, 0, moved);
    await persistProjectOrder(moved, next);
  }, [reorderableProjects, persistProjectOrder]);

  // Pins show at once and are written one after another; the list is read again after the last one.
  const pinWritesRef = useRef<{ pending: number; tail: Promise<void> }>({ pending: 0, tail: Promise.resolve() });
  /** Pin to the end of the pinned group, or unpin. A refused write puts the workspace back. */
  const handleTogglePin = useCallback((project: ManagedProject) => {
    const writes = pinWritesRef.current;
    if (orderWriteBusyRef.current && writes.pending === 0) return;
    const id = projectIdentity(project);
    const show = (pinOrder: number | undefined) => setProjects((list) => list.map((entry) => (projectIdentity(entry) === id ? { ...entry, pinOrder } : entry)));
    const pinOrder = project.pinOrder !== undefined ? null : nextPinOrder(sortedProjects.filter((other) => projectTargetId(other, pools) === projectTargetId(project, pools)));
    // A read that started before this click would bring the old order back.
    projectsLoadSeqRef.current += 1;
    projectsLoadingRef.current = false;
    show(pinOrder ?? undefined);
    orderWriteBusyRef.current = true;
    writes.pending += 1;
    writes.tail = writes.tail.then(async () => {
      try {
        await patchProject(project, { pinOrder });
      } catch (error) {
        show(project.pinOrder);
        toast.error(error instanceof Error ? error.message : String(error));
      }
      writes.pending -= 1;
      if (writes.pending > 0) return;
      orderWriteBusyRef.current = false;
      void loadProjects();
    });
  }, [pools, sortedProjects, patchProject, loadProjects]);

  /** Write one pin change: the list shows `next` at once and reverts if the
   *  server refuses. */
  const writeSessionPin = useCallback(async (sessionId: string, next: readonly string[], body: { pinned: boolean; pinBefore?: string | null }) => {
    const before = pinnedSessionIdsRef.current;
    commitPinnedSessionIds(next);
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch {
      // Undo this change at once (keeping any other change made meanwhile, and
      // putting a failed unpin or move back in its old place), then let the
      // server decide: another device may have changed the same pin, and a
      // refresh committed since then would answer 304 to a conditional
      // request, so this one goes without the ETag.
      commitPinnedSessionIds(restoreSessionPin(withSessionPinned(pinnedSessionIdsRef.current, sessionId, false), before, sessionId));
      toast.error(t("sessionSidebar.pinFailed"));
      forgetSessionsEtag();
      void loadSessions();
      return;
    }
    void loadSessions();
  }, [commitPinnedSessionIds, forgetSessionsEtag, loadSessions, t]);

  /** Pin a session to the end of the Pinned group, or unpin it. */
  const handleToggleSessionPin = useCallback((session: SessionInfo, pinned: boolean) => {
    void writeSessionPin(session.id, withSessionPinned(pinnedSessionIdsRef.current, session.id, pinned), { pinned });
  }, [writeSessionPin]);

  /** A session dropped on the Pinned group (or moved with Move up/down): on a
   *  pinned row it goes above or below that row, where the drop line showed;
   *  on the header or the empty drop zone (null) it goes last. */
  const handleDropSession = useCallback((draggedId: string, target: { id: string; side: "before" | "after" } | null) => {
    const pins = pinnedSessionIdsRef.current;
    if (target?.id === draggedId) return;
    const pinBefore = target === null ? null : pinBeforeForDrop(pins, draggedId, target.id, target.side);
    const next = withSessionPinPlaced(pins, draggedId, pinBefore);
    if (next === pins) return;
    void writeSessionPin(draggedId, next, { pinned: true, pinBefore });
  }, [writeSessionPin]);

  const togglePinnedCollapsed = useCallback(() => {
    setPinnedCollapsed((collapsed) => {
      savePinnedSessionsCollapsed(!collapsed);
      return !collapsed;
    });
  }, []);

  /** Write one worker mark: the list shows it at once and reverts if the
   *  server refuses. */
  const writeSessionWorkerMark = useCallback(async (sessionId: string, mark: SessionWorkerMark) => {
    const before = workerMarksRef.current;
    commitWorkerMarks(withSessionWorkerMarked(before, sessionId, mark));
    try {
      const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ worker: mark === "worker" }),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
    } catch {
      // Undo this mark at once (keeping any other made meanwhile), then let the
      // server decide: the list is read again without its ETag, like a pin.
      commitWorkerMarks(restoreSessionWorkerMark(workerMarksRef.current, before, sessionId));
      toast.error(t("sessionSidebar.workerMarkFailed"));
      forgetSessionsEtag();
      void loadSessions();
      return;
    }
    void loadSessions();
  }, [commitWorkerMarks, forgetSessionsEtag, loadSessions, t]);

  /** Mark a session as a worker (it leaves the list for the Workers row) or as not one. */
  const handleToggleWorker = useCallback((session: SessionInfo, worker: boolean) => {
    void writeSessionWorkerMark(session.id, worker ? "worker" : "not-worker");
  }, [writeSessionWorkerMark]);

  /** Fold or unfold every Workers row; what is open now is what closes. */
  const toggleWorkersOpen = useCallback(() => {
    const next = !workersOpen;
    setWorkersOpen(next);
    saveWorkersOpen(next);
  }, [workersOpen]);

  // The menu closes itself on a menu item click and returns focus to the trigger.
  const chooseProjectSortMode = useCallback((mode: ProjectSortMode) => {
    setProjectSortMode(mode);
    saveProjectSortMode(mode);
  }, []);

  const handleRemoveProject = useCallback(async (project: ManagedProject) => {
    if (removeProjectKey) return;
    const removedKey = projectIdentity(project);
    setRemoveProjectKey(removedKey);
    try {
      const res = await fetch("/api/projects", {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(projectRequestTarget(project)),
      });
      const data = await res.json().catch(() => ({})) as { success?: boolean; error?: string; code?: string };
      if (!res.ok || !data.success) {
        toast.error(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
        return;
      }
      // Hiding the active project leaves nothing selected; activate the next
      // most-relevant project so New Session and Explorer stay usable.
      // Compare case-folded — the selected cwd can spell the project path
      // with different casing than this row (Windows/NTFS).
      if (selectedProject !== null && (project.poolId ? selectedProject === removedKey : !selectedPoolKey && selectedHostId === hostOf(project) && comparableProjectPath(selectedProject) === comparableProjectPath(project.path))) {
        const next = sortedProjects.find((p) => projectIdentity(p) !== removedKey && (p.poolId || !hostUnavailableReason(hostOf(p))));
        if (next) activateProject(next);
        else { setSelectedCwd(null); setSelectedPoolKey(null); }
      }
      collapseProject(workspaceKeyOf(project), projectTargetId(project));
      await loadProjects();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setRemoveProjectKey(null);
    }
  }, [removeProjectKey, selectedProject, selectedHostId, selectedPoolKey, sortedProjects, hostUnavailableReason, activateProject, collapseProject, loadProjects]);

  // Create/remove operate against the active repo's own cached Git state —
  // never a globally stored path, so the branch lands in the correct repo.
  // Failures reject with a user-facing message for the Worktrees tab to show.
  const handleCreateWorktree = useCallback(async (branch: string) => {
    const activeState = selectedProject ? worktreeStateByProject[hostProjectKey(selectedHostId, normalizeProjectKey(selectedProject))] : undefined;
    if (!activeState) return;
    const root = activeState.projectRoot;
    const hostId = activeState.hostId;
    const sourceKey = hostProjectKey(selectedHostId, selectedCwd ?? "");
    if (selectedWorkspaceRef.current !== sourceKey) throw new Error(t("errors.workspace_changed"));
    const res = await fetch("/api/worktrees", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: root, branch, hostId }),
    });
    const data = await res.json().catch(() => ({})) as { path?: string; error?: string; code?: string };
    if (!res.ok || data.error || !data.path) {
      throw new Error(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
    }
    const newWorktreePath: string = data.path;
    // Optimistically register the new worktree against THIS repo's cached
    // entry so projectRootFor() resolves it to the main repo before the
    // refetch lands (keeps AppShell from treating the new cwd as a different
    // project). Other repos' cached state is untouched.
    setWorktreeStateByProject((prev) => {
      const key = hostProjectKey(hostId, normalizeProjectKey(root));
      const existing = prev[key];
      if (!existing) return prev;
      const newWt: WorktreeEntry = { path: newWorktreePath, branch, isMain: false };
      return { ...prev, [key]: { ...existing, forCwd: newWorktreePath, worktrees: [...existing.worktrees, newWt] } };
    });
    if (selectedWorkspaceRef.current === sourceKey) {
      provisionalSelectionRef.current = false;
      setSelectedCwd(newWorktreePath);
    }
    setWtRefreshKey((k) => k + 1);
    loadSessions(false);
    void loadProjects();
  }, [selectedProject, selectedCwd, selectedHostId, worktreeStateByProject, loadProjects, loadSessions, t]);

  const handleRemoveWorktree = useCallback(async (path: string, force: boolean): Promise<"removed" | "dirty"> => {
    const activeState = selectedProject ? worktreeStateByProject[hostProjectKey(selectedHostId, normalizeProjectKey(selectedProject))] : undefined;
    if (!activeState) return "removed";
    const root = activeState.projectRoot;
    const hostId = activeState.hostId;
    const sourceKey = hostProjectKey(selectedHostId, selectedCwd ?? "");
    if (selectedWorkspaceRef.current !== sourceKey) throw new Error(t("errors.workspace_changed"));
    const res = await fetch("/api/worktrees", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: root, path, force, hostId }),
    });
    const data = await res.json().catch(() => ({})) as { error?: string; dirty?: boolean; code?: string };
    if (!res.ok) {
      // Dirty worktree — the caller asks the user to confirm a force removal.
      if (data.dirty && !force) return "dirty";
      throw new Error(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
    }
    // Optimistically remove the deleted worktree from the active project's state
    setWorktreeStateByProject((prev) => {
      const key = hostProjectKey(hostId, normalizeProjectKey(root));
      const existing = prev[key];
      if (!existing) return prev;
      const nextWorktrees = existing.worktrees.filter((w) => comparableProjectPath(w.path) !== comparableProjectPath(path));
      return {
        ...prev,
        [key]: {
          ...existing,
          forCwd: selectedCwd !== null && comparableProjectPath(selectedCwd) === comparableProjectPath(path) ? root : existing.forCwd,
          worktrees: nextWorktrees,
        },
      };
    });
    if (selectedWorkspaceRef.current === sourceKey && selectedCwd !== null && comparableProjectPath(selectedCwd) === comparableProjectPath(path)) {
      setSelectedCwd(root);
    }
    setWtRefreshKey((k) => k + 1);
    loadSessions(false);
    void loadProjects();
    return "removed";
  }, [selectedProject, selectedHostId, worktreeStateByProject, selectedCwd, loadProjects, loadSessions, t]);

  const handleCleanWorktrees = useCallback(async (paths: string[] | null): Promise<WorktreeCleanup> => {
    const activeState = selectedProject ? worktreeStateByProject[hostProjectKey(selectedHostId, normalizeProjectKey(selectedProject))] : undefined;
    if (!activeState) return { removed: [], kept: [] };
    const root = activeState.projectRoot;
    const hostId = activeState.hostId;
    if (selectedWorkspaceRef.current !== hostProjectKey(selectedHostId, selectedCwd ?? "")) throw new Error(t("errors.workspace_changed"));
    const res = await fetch("/api/worktrees/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: root, hostId, keep: selectedCwd ? [selectedCwd] : [], ...(paths ? { paths } : {}) }),
    });
    const data = await res.json().catch(() => ({})) as Partial<WorktreeCleanup> & { error?: string; code?: string };
    if (!res.ok || !data.removed || !data.kept) throw new Error(formatApiError({ ...data, error: data.error ?? `HTTP ${res.status}` }));
    if (paths && data.removed.length) {
      const gone = new Set(data.removed.map((tree) => comparableProjectPath(tree.path)));
      setWorktreeStateByProject((prev) => {
        const key = hostProjectKey(hostId, normalizeProjectKey(root));
        const existing = prev[key];
        return existing ? { ...prev, [key]: { ...existing, forCwd: gone.has(comparableProjectPath(existing.forCwd)) ? root : existing.forCwd,
          worktrees: existing.worktrees.filter((w) => !gone.has(comparableProjectPath(w.path))) } } : prev;
      });
      if (data.removed.some((tree) => foldedHostProjectKey(hostId, tree.path) === selectedFoldedRef.current)) setSelectedCwd(root);
      setWtRefreshKey((k) => k + 1);
      loadSessions(false);
      void loadProjects();
    }
    return { removed: data.removed, kept: data.kept };
  }, [selectedProject, selectedHostId, worktreeStateByProject, selectedCwd, loadProjects, loadSessions, t]);

  // Clicking a session moves the effective cwd to that session's worktree.
  // Done on the click path (not via the selectedCwd prop sync) so it also
  // works when the prop value won't change — e.g. re-clicking the already
  // open session after manually switching worktrees. Selecting a session also
  // activates and expands its containing project.
  // An unreachable host's session opens too: the chat shows this device's saved copy, or says that it has none.
  const handleSelectSessionFromList = useCallback((s: SessionInfo) => {
    provisionalSelectionRef.current = false;
    if (s.cwd) setSelectedCwd(s.cwd);
    setSelectedPoolKey(s.poolId ? workspaceKeyOf(s) : null);
    setSelectedHostId(hostOf(s));
    expandProject(workspaceKeyOf(s), hostOf(s));
    onSelectSession(s);
  }, [onSelectSession, expandProject]);
  const handleOpenSearchMatch = useCallback((s: SessionInfo, target: SearchMatchTarget) => {
    handleSelectSessionFromList(s);
    onOpenSearchMatch?.(target);
  }, [handleSelectSessionFromList, onOpenSearchMatch]);

  const handleNewSession = useCallback(() => {
    if ((!selectedCwd && !selectedPoolProject) || (!selectedPoolProject && hostUnavailableReason(selectedHostId))) return;
    // Generate a temporary UUID client-side — no backend call needed.
    // Pi will be spawned lazily when the user sends the first message.
    const tempId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
    onNewSession?.(tempId, selectedPoolProject ? null : selectedCwd, selectedPoolProject ? undefined : selectedHostId, selectedPoolProject);
  }, [selectedCwd, selectedHostId, selectedPoolProject, onNewSession, hostUnavailableReason]);
  const newSessionBlockedReason = selectedPoolProject ? null : hostUnavailableReason(selectedHostId);
  const newSessionEnabled = Boolean(selectedCwd || selectedPoolProject) && newSessionBlockedReason === null;

  const [importing, setImporting] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);

  const handleImportSession = useCallback(async (file: File | null) => {
    if (!file || importing) return;
    setImporting(true);
    try {
      const content = await file.text();
      const res = await fetch("/api/sessions/import", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fileName: file.name, content }),
      });
      const data = await res.json().catch(() => ({})) as { success?: boolean; error?: string; code?: string };
      if (!res.ok || !data.success) {
        toast.error(data.error ?? `HTTP ${res.status}`);
        return;
      }
      toast.success(t("sessionSidebar.imported"));
      loadSessions(false);
      void loadProjects();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setImporting(false);
    }
  }, [importing, loadSessions, loadProjects, t]);

  // Sessions of every worktree in the selected project are shown together.
  // Keys are comparableProjectPath forms (see expandProject) — comparable to
  // the folded registry paths rows are checked against.
  const expandedProjectKeys = expandedProjects ?? EMPTY_PROJECT_SET;

  // The active repo's own cached Git state, selected by repository root — never
  // a single sidebar-wide variable, so it is always the state belonging to the
  // repo the user currently has active.
  const activeGitState = selectedProject && !selectedPoolKey
    ? worktreeStateByProject[hostProjectKey(selectedHostId, normalizeProjectKey(selectedProject))]
    : undefined;

  const showWorktreeSwitcher = Boolean(
    activeGitState?.isGit
    && activeGitState.isTopLevel
    && selectedCwd
    && selectedProject !== null
    // Case-folded: the active project may be spelled differently than the
    // server-resolved git root (Windows/NTFS), yet still be the same repo.
    && comparableProjectPath(selectedProject) === comparableProjectPath(activeGitState.projectRoot),
  );
  // The file panel's Worktrees tab renders the ACTIVE repo's own worktrees
  // only; non-Git / subdirectory workspaces get null (no Git affordance).
  const worktreeContext = useMemo<WorktreeContext | null>(() => {
    if (!activeGitState || (!showWorktreeSwitcher && !activeGitState.error)) return null;
    const foldedCwd = comparableProjectPath(selectedCwd ?? "");
    const current = activeGitState.worktrees.find((w) => comparableProjectPath(w.path) === foldedCwd)
      ?? activeGitState.worktrees.find((w) => w.isMain);
    return {
      hostId: selectedHostId,
      projectRoot: activeGitState.projectRoot,
      worktrees: activeGitState.worktrees,
      error: activeGitState.error,
      currentPath: current?.path ?? activeGitState.projectRoot,
      select: (path) => {
        if (selectedWorkspaceRef.current !== hostProjectKey(selectedHostId, selectedCwd ?? "")) return;
        provisionalSelectionRef.current = false;
        setSelectedCwd(path);
      },
      create: handleCreateWorktree,
      remove: handleRemoveWorktree,
      clean: handleCleanWorktrees,
    };
  }, [showWorktreeSwitcher, activeGitState, selectedCwd, selectedHostId, handleCreateWorktree, handleRemoveWorktree, handleCleanWorktrees]);
  useEffect(() => {
    onWorktreeContextChange?.(worktreeContext);
  }, [onWorktreeContextChange, worktreeContext]);

  // Stable callbacks for the session list so memoized children don't re-render
  // on every parent state change.
  const handleSessionDeleted = useCallback((id: string) => {
    onSessionDeleted?.(id);
    loadSessions();
  }, [onSessionDeleted, loadSessions]);

  // Cached rows replace the skeleton once the workspaces they group under are known.
  const showSkeleton = loading && !(cachedRowsPending && projects.length > 0);

  return (
    <div className="sidebar-shell" style={{ display: "flex", flexDirection: "column", height: "100%", overflow: "hidden", paddingBottom: "env(safe-area-inset-bottom)" }}>
      {addProjectOpen && (
        <DirectoryPicker
          key={addProjectHostId}
          host={{ id: addProjectHostId, name: hostName(t, hostList.find((host) => host.id === addProjectHostId) ?? { id: addProjectHostId, label: addProjectHostId }) }}
          pool={pools.find((pool) => `pool:${pool.id}` === addProjectHostId)}
          busy={addProjectBusy}
          error={addProjectError}
          onCancel={() => {
            setAddProjectOpen(false);
            setAddProjectError(null);
          }}
          onSelect={(path, launchConfig) => void commitAddProject(path, launchConfig)}
        />
      )}
      {launchConfigProject && (
        <ProjectLaunchConfigDialog
          projectPath={launchConfigProject.poolId ? launchConfigProject.name ?? launchConfigProject.origin ?? "" : launchConfigProject.path}
          initialConfig={launchConfigProject.launchConfig}
          onClose={() => setLaunchConfigProject(null)}
          onSave={async (launchConfig) => {
            await handleUpdateProjectPresentation(launchConfigProject, { launchConfig });
            toast.info(t("sessionSidebar.launchConfigSaved"));
          }}
        />
      )}
      {/* Header: branding + quiet utilities + New Session */}
      <div
        style={{
          padding: "10px 10px 8px",
          borderBottom: "1px solid var(--border)",
          flexShrink: 0,
          display: "flex",
          flexDirection: "column",
          gap: 8,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <div className="sidebar-brand" style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
            {onClose && (
              <button
                type="button"
                onClick={onClose}
                title={t("appShell.hideSidebar")}
                aria-label={t("appShell.hideSidebar")}
                className="shell-toolbar-btn ui-focus-ring"
              >
                <X size={16} strokeWidth={1.8} aria-hidden="true" />
              </button>
            )}
            <OmpWebTitle />
          </div>
          <div style={{ display: "flex", gap: 1 }}>
            {navigation && (
              <span className="sidebar-nav-buttons">
                <Tooltip content={`${t("sessionSidebar.navigateBack")} (${navigation.backShortcut})`} side="bottom">
                  <SidebarIconButton
                    label={t("sessionSidebar.navigateBack")}
                    onClick={navigation.onBack}
                    disabled={!navigation.canBack}
                  >
                    <ArrowLeft size={15} strokeWidth={1.9} aria-hidden="true" />
                  </SidebarIconButton>
                </Tooltip>
                <Tooltip content={`${t("sessionSidebar.navigateForward")} (${navigation.forwardShortcut})`} side="bottom">
                  <SidebarIconButton
                    label={t("sessionSidebar.navigateForward")}
                    onClick={navigation.onForward}
                    disabled={!navigation.canForward}
                  >
                    <ArrowRight size={15} strokeWidth={1.9} aria-hidden="true" />
                  </SidebarIconButton>
                </Tooltip>
              </span>
            )}
            <LockButton />
            {onOpenArchive && (
              <Tooltip content={t("sessionSidebar.archiveBrowserTitle")} side="bottom">
                <SidebarIconButton
                  label={t("sessionSidebar.archiveBrowser")}
                  onClick={onOpenArchive}
                >
                  <Archive size={14} strokeWidth={1.9} aria-hidden="true" />
                </SidebarIconButton>
              </Tooltip>
            )}
            <Tooltip content={t("sessionSidebar.importTitle")} side="bottom">
              <SidebarIconButton
                label={t("sessionSidebar.import")}
                onClick={() => importInputRef.current?.click()}
                disabled={importing}
              >
                <FileUp size={14} strokeWidth={1.9} aria-hidden="true" />
              </SidebarIconButton>
            </Tooltip>
            <Tooltip content={t("sessionSidebar.refresh")} side="bottom">
              <SidebarIconButton
                label={t("sessionSidebar.refresh")}
                active={sessionRefreshDone}
                onClick={() => {
                  loadSessions(false);
                  void loadProjects();
                }}
              >
                {sessionRefreshDone ? (
                  <Check size={14} strokeWidth={2.2} aria-hidden="true" />
                ) : (
                  <RefreshCw size={14} strokeWidth={1.9} aria-hidden="true" />
                )}
              </SidebarIconButton>
            </Tooltip>
          </div>
        </div>
        <input
          ref={importInputRef}
          type="file"
          accept=".jsonl,.json,application/json,application/jsonl"
          style={{ display: "none" }}
          onChange={(e) => {
            const file = e.target.files?.[0] ?? null;
            e.target.value = "";
            void handleImportSession(file);
          }}
        />
        <button
          onClick={handleNewSession}
          disabled={!selectedCwd && !selectedPoolProject}
          aria-disabled={newSessionEnabled ? undefined : true}
          aria-describedby={newSessionBlockedReason ? "sidebar-new-session-reason" : undefined}
          className="sidebar-new-session"
          title={newSessionBlockedReason ?? (selectedPoolProject ? t("sessionSidebar.newSessionIn", { cwd: selectedPoolProject.alias ?? selectedPoolProject.name ?? selectedPoolProject.origin ?? "" }) : selectedCwd ? t("sessionSidebar.newSessionIn", { cwd: selectedCwd }) : t("sessionSidebar.selectProjectFirst"))}
          style={{
            width: "100%",
            height: 38,
            boxSizing: "border-box",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            gap: 7,
            background: "var(--bg-hover)",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius-control)",
            color: newSessionEnabled ? "var(--text)" : "var(--text-dim)",
            cursor: newSessionEnabled ? "pointer" : "not-allowed",
            fontSize: 12.5,
            fontWeight: 600,
            letterSpacing: "-0.01em",
            opacity: newSessionEnabled ? 1 : 0.65,
            transition: SIDEBAR_BUTTON_TRANSITION,
          }}
          onMouseEnter={(e) => {
            if (!newSessionEnabled) return;
            e.currentTarget.style.background = "var(--bg-selected)";
            e.currentTarget.style.borderColor = "color-mix(in srgb, var(--accent) 30%, transparent)";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.background = "var(--bg-hover)";
            e.currentTarget.style.borderColor = "var(--border)";
          }}
        >
          <Plus size={15} strokeWidth={2.2} style={{ color: "var(--accent)", flexShrink: 0 }} aria-hidden="true" />
          <span>{t("sessionSidebar.new")}</span>
          {newSessionBlockedReason && <span id="sidebar-new-session-reason" style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0, 0, 0, 0)", whiteSpace: "nowrap" }}>{newSessionBlockedReason}</span>}
        </button>
      </div>

      {/* Workspaces section header: label + search / sort / filter / add */}
      <div style={{ flexShrink: 0, padding: "4px 10px 2px", display: "flex", alignItems: "center", gap: 2 }}>
        <div className="sidebar-view-switch" role="group" aria-label={t("sessionSidebar.view")}>
          {([["workspaces", t("projects.heading")], ["sessions", t("sessionSidebar.sessionsView")]] as const).map(([value, label]) => (
            <button key={value} type="button" className="ui-focus-ring" aria-pressed={view === value} onClick={() => chooseView(value)}>
              {label}
            </button>
          ))}
        </div>
        <SidebarIconButton
          label={t("sessionSidebar.search")}
          title={t("sessionSidebar.searchTitle")}
          active={searchOpen}
          onClick={() => {
            const nextOpen = !searchOpen;
            setSearchOpen(nextOpen);
            if (nextOpen) setTimeout(() => searchInputRef.current?.focus(), 0);
            else setSearchQuery("");
          }}
        >
          <Search size={15} strokeWidth={1.9} aria-hidden="true" />
        </SidebarIconButton>
        {view === "workspaces" && (
          <>
            <SidebarIconButton
              ref={sortButtonRef}
              label={t("projects.sort")}
              active={sortActive || sortMenuOpen}
              menuExpanded={sortMenuOpen}
              onClick={() => setSortMenuOpen((open) => !open)}
            >
              <ArrowDownUp size={15} strokeWidth={1.9} aria-hidden="true" />
            </SidebarIconButton>
            <SidebarPortalMenu anchor={sortButtonRef} open={sortMenuOpen} onClose={closeSortMenu} placement="below" minWidth={150}>
              {([
                ["none", t("projects.sortNone")],
                ["alphabetical", t("projects.sortAlphabetical")],
                ["updated", t("projects.sortUpdated")],
              ] as const).map(([mode, label]) => (
                <button
                  key={mode}
                  type="button"
                  role="menuitemradio"
                  aria-checked={projectSortMode === mode}
                  className="sidebar-menu-item"
                  onClick={() => chooseProjectSortMode(mode)}
                  style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", padding: "6px 9px", border: "none", borderRadius: 6, background: "transparent", color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: 11 }}
                >
                  <Check size={12} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, visibility: projectSortMode === mode ? "visible" : "hidden" }} />
                  {label}
                </button>
              ))}
            </SidebarPortalMenu>
          </>
        )}
        <SidebarIconButton
          ref={filterButtonRef}
          label={t("sessionSidebar.filter")}
          title={filterNames ? t("sessionSidebar.filterShowing", { names: filterNames }) : undefined}
          active={filterNames !== "" || filterMenuOpen}
          menuExpanded={filterMenuOpen}
          onClick={() => setFilterMenuOpen((open) => !open)}
        >
          <SlidersHorizontal size={15} strokeWidth={1.9} aria-hidden="true" />
        </SidebarIconButton>
        <SidebarPortalMenu anchor={filterButtonRef} open={filterMenuOpen} onClose={closeFilterMenu} placement="below" minWidth={180} style={SCROLLING_MENU_STYLE}>
          <button type="button" role="menuitemcheckbox" data-menu-keep-open aria-checked={runningOnly} title={t("sessionSidebar.filterRunningTitle", { count: recentRunsLimit })} className="sidebar-menu-item sidebar-category-item" onClick={() => setRunningOnly((v) => !v)}>
            <Check size={12} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, visibility: runningOnly ? "visible" : "hidden" }} />
            <span className="sidebar-category-label">{t("sessionSidebar.filterRunning")}</span>
          </button>
          {categoryData.categories.length > 0 && (
            <div role="group" aria-label={t("sessionCategories.category")} className="sidebar-menu-group">
              <div aria-hidden="true" className="sidebar-menu-heading">{t("sessionCategories.category")}</div>
              {[...categoryData.categories, null].map((category) => {
                const id = category?.id ?? UNCATEGORIZED;
                const checked = activeCategories?.has(id) ?? false;
                return (
                  <button key={id} type="button" role="menuitemcheckbox" data-menu-keep-open aria-checked={checked} className="sidebar-menu-item sidebar-category-item" onClick={() => toggleCategoryFilter(id)}>
                    <Check size={12} strokeWidth={2} aria-hidden="true" style={{ flexShrink: 0, visibility: checked ? "visible" : "hidden" }} />
                    <span aria-hidden="true" className="category-dot" data-category-color={category?.color} />
                    <span className="sidebar-category-label">{category?.name ?? t("sessionCategories.noCategory")}</span>
                  </button>
                );
              })}
            </div>
          )}
        </SidebarPortalMenu>
        {view === "workspaces" && (
          <SidebarIconButton
            label={t("projects.add")}
            title={t("projects.addTitle")}
            onClick={() => {
              setAddProjectOpen(true, selectedPoolProject ? projectTargetId(selectedPoolProject) : LOCAL_HOST_ID);
              setAddProjectError(null);
            }}
          >
            <Plus size={15} strokeWidth={1.9} aria-hidden="true" />
          </SidebarIconButton>
        )}
      </div>
      {filterNames && (
        <div className="sidebar-filter-note">
          <span className="sidebar-category-label">{t("sessionSidebar.filterShowing", { names: filterNames })}</span>
          <button type="button" onClick={showAllSessions}>{t("sessionSidebar.showAll")}</button>
        </div>
      )}
      {searchOpen && (
        <div style={{ padding: "0 10px 6px", flexShrink: 0 }}>
          <input
            className="sidebar-session-search"
            ref={searchInputRef}
            value={searchQuery}
            maxLength={500}
            onChange={(e) => setSearchQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                setSearchOpen(false);
                setSearchQuery("");
              }
            }}
            placeholder={t("sessionSidebar.searchPlaceholder")}
            aria-label={t("sessionSidebar.search")}
            style={{
              width: "100%",
              height: 27,
              boxSizing: "border-box",
              padding: "0 9px",
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius-control)",
              outline: "none",
              color: "var(--text)",
              fontSize: 12,
            }}
            onFocus={(e) => { e.currentTarget.style.borderColor = "var(--accent)"; }}
            onBlur={(e) => { e.currentTarget.style.borderColor = "var(--border)"; }}
          />
          {currentTranscriptSearch && currentTranscriptSearch.status !== "done" && (
            <div role="status" aria-live="polite" style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 5, color: "var(--text-dim)", fontSize: 11, lineHeight: 1.35 }}>
              {currentTranscriptSearch.status === "running" && <Loader2 size={11} strokeWidth={2} className="animate-spin" style={{ flexShrink: 0 }} aria-hidden="true" />}
              <span style={{ flex: 1, minWidth: 0 }}>
                {t(currentTranscriptSearch.status === "running" ? "sessionSidebar.searchingTranscripts" : "sessionSidebar.searchStopped")}
              </span>
              {currentTranscriptSearch.status === "running" && (
                <button
                  type="button"
                  onClick={() => transcriptSearchAbortRef.current?.abort()}
                  style={{ flexShrink: 0, padding: "1px 6px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer", fontSize: 11 }}
                >
                  {t("sessionSidebar.stopSearch")}
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {/* Workspaces */}
        <div
          onDragStart={(event) => {
            if (!isSessionDrag(event)) return;
            sessionDragRef.current = true;
            window.setTimeout(() => { if (sessionDragRef.current) setSessionDragActive(true); }, 0);
          }}
          onDragEnd={() => {
            sessionDragRef.current = false;
            setSessionDragActive(false);
          }}
          style={{
            flex: "1 1 auto",
            overflowY: "auto",
            padding: "2px 10px 10px",
            minHeight: 80,
          }}
        >
          {showSkeleton && (
            <div role="status" aria-live="polite" aria-label={t("sessionSidebar.loading")} style={{ display: "grid", gap: 10, padding: "10px 4px" }}>
              <div aria-hidden="true" className="skeleton" style={{ width: "78%", height: 18 }} />
              <div aria-hidden="true" className="skeleton" style={{ width: "92%", height: 30 }} />
              <div aria-hidden="true" className="skeleton" style={{ width: "86%", height: 30 }} />
              <div aria-hidden="true" className="skeleton" style={{ width: "68%", height: 30 }} />
            </div>
          )}
          {poolsFailed && (
            <div role="alert" style={{ padding: "10px 4px", color: "var(--status-error)", fontSize: 12 }}>
              {t("projects.poolConfigUnavailable")}
            </div>
          )}
          {projectsError && (
            <div role="alert" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "10px 4px", color: "var(--status-error)", fontSize: 12 }}>
              <span>{projectsError}</span>
              <button className="load-retry-button" type="button" onClick={() => { loadSessions(false); void loadProjects(); }} style={{ minHeight: 32, padding: "4px 8px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer", fontSize: 11, fontWeight: 600 }}>{t("sessionSidebar.refresh")}</button>
            </div>
          )}
          {error && (
            <div role="alert" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "10px 4px", color: "var(--status-error)", fontSize: 12 }}>
              <span>{error}</span>
              <button className="load-retry-button" type="button" onClick={() => { loadSessions(false); void loadProjects(); }} style={{ minHeight: 32, padding: "4px 8px", border: "1px solid var(--border)", borderRadius: "var(--radius-control)", background: "var(--bg-panel)", color: "var(--text)", cursor: "pointer", fontSize: 11, fontWeight: 600 }}>{t("sessionSidebar.refresh")}</button>
            </div>
          )}
          {!showSkeleton && !projectsError && !error && sortedProjects.length === 0 && (
            <div style={{ padding: "10px 4px", color: "var(--text-muted)", fontSize: 12, lineHeight: 1.5 }}>
              {t("projects.noProjects")}
            </div>
          )}
          {!showSkeleton && !projectsError && !error && sortedProjects.length > 0 && pinnedSessions.length === 0 && (view === "sessions"
            ? (filtersActive || activeCategories !== null) && recentSessions.length === 0 && recentWorkers.length === 0
            : visibleProjectEntries.length === 0) && (
            <div style={{ padding: "14px 4px", color: "var(--text-dim)", fontSize: 11.5, lineHeight: 1.5 }}>
              {t("sessionSidebar.noMatches")}
            </div>
          )}

          <EditSessionCategoriesContext.Provider value={openCategoryEditor}>
          <SubagentRowsContext.Provider value={subagentRows}>
          {!showSkeleton && (pinnedSessions.length > 0 || (sessionDragActive && !filtersActive)) && (
            <PinnedSessionsGroup
              sessions={pinnedSessions}
              collapsed={pinnedCollapsed}
              onToggleCollapsed={togglePinnedCollapsed}
              selectedSessionId={selectedSessionId}
              runningSessionIds={runningSessionIds}
              awaitingInputIds={awaitingInputIds}
              unreadSessionIds={unreadSessionIds}
              exitedSessions={exitedSessions}
              relativeTimeNow={relativeTimeNow}
              onSelectSession={handleSelectSessionFromList}
              onRenamed={loadSessions}
              onSessionDeleted={handleSessionDeleted}
              pinnedSessionIds={pinnedSessionSet}
              onToggleSessionPin={handleToggleSessionPin}
              parentSessionIds={parentSessionIds}
              onDropSession={handleDropSession}
              hostNodes={view === "sessions" ? recentSessionNodes : pinnedHostNodes}
              workerIds={workerIds}
              onToggleWorker={handleToggleWorker}
            />
          )}

          {view === "sessions" && !showSkeleton && recentWorkers.length > 0 && (
            <WorkersGroup
              sessions={recentWorkers}
              open={workersOpen}
              onToggleOpen={toggleWorkersOpen}
              selectedSessionId={selectedSessionId}
              runningSessionIds={runningSessionIds}
              awaitingInputIds={awaitingInputIds}
              unreadSessionIds={unreadSessionIds}
              exitedSessions={exitedSessions}
              relativeTimeNow={relativeTimeNow}
              onSelectSession={handleSelectSessionFromList}
              onRenamed={loadSessions}
              onSessionDeleted={handleSessionDeleted}
              pinnedSessionIds={pinnedSessionSet}
              onToggleSessionPin={handleToggleSessionPin}
              parentSessionIds={parentSessionIds}
              sessionDragEnabled={!filtersActive}
              hostNodes={recentSessionNodes}
              workerIds={workerIds}
              onToggleWorker={handleToggleWorker}
            />
          )}

          {view === "sessions" && !showSkeleton && (
            <RecentSessionsList
              sessions={recentSessions}
              selectedSessionId={selectedSessionId}
              runningSessionIds={runningSessionIds}
              awaitingInputIds={awaitingInputIds}
              unreadSessionIds={unreadSessionIds}
              exitedSessions={exitedSessions}
              relativeTimeNow={relativeTimeNow}
              onSelectSession={handleSelectSessionFromList}
              searchQuery={trimmedSearchQuery || undefined}
              onOpenSearchMatch={onOpenSearchMatch ? handleOpenSearchMatch : undefined}
              onRenamed={loadSessions}
              onSessionDeleted={handleSessionDeleted}
              pinnedSessionIds={pinnedSessionSet}
              onToggleSessionPin={handleToggleSessionPin}
              parentSessionIds={parentSessionIds}
              sessionDragEnabled={!filtersActive}
              hostNodes={recentSessionNodes}
              workerIds={workerIds}
              onToggleWorker={handleToggleWorker}
            />
          )}

          {view === "workspaces" && groupProjectsByHost(visibleProjectEntries, hostList, pools).map(({ host, projects: entries }) => {
            // A search or filter hides hosts that have no match.
            if (showHostGroups && (filtersActive || activeCategories) && entries.length === 0) return null;
            const rows = entries.map(({ project, sessions }) => {
              const projectKey = projectIdentity(project);
              // A member's own project listed in the cluster group: name its node.
              const node = project.poolId || host.id === hostOf(project) ? undefined : hosts?.find((candidate) => candidate.id === hostOf(project));
              const unavailable = node ? hostUnavailableReason(node.id) : null;
              const tree = treesByProject.get(projectKey) ?? buildSessionTree(sessions);
              // Sessions group under a project through the case-folded comparable
              // form (see groupSessionsByProject), so the active highlight must
              // use the same comparison: a session whose cwd/projectRoot spells
              // the project folder with different casing (Windows/NTFS) lands in
              // this row — the row must light up for it too.
              const isActive = selectedProject !== null && (project.poolId ? selectedProject === projectKey : !selectedPoolKey && selectedHostId === hostOf(project) && comparableProjectPath(selectedProject) === comparableProjectPath(project.path));
              return (
                <ProjectRow
                  key={projectKey}
                  project={project}
                  node={node ? { label: hostName(t, node), statusText: unavailable ? hostStatusText(t, node) : null, unavailableReason: unavailable } : undefined}
                  isActive={isActive}
                  activity={projectActivity.get(foldedHostProjectKey(project.hostId, workspaceKeyOf(project)))}
                  tree={tree}
                  isExpanded={expandedProjectKeys.has(foldedHostProjectKey(project.hostId, workspaceKeyOf(project)))}
                  hiddenCount={filtersActive ? 0 : Math.max(0, tree.length - MAX_PROJECT_SESSIONS)}
                  selectedSessionId={selectedSessionId}
                  runningSessionIds={runningSessionIds}
                  awaitingInputIds={awaitingInputIds}
                  unreadSessionIds={unreadSessionIds}
                  exitedSessions={exitedSessions}
                  relativeTimeNow={relativeTimeNow}
                  onActivate={activateProject}
                  onToggleExpand={toggleProjectExpanded}
                  onRemoveProject={handleRemoveProject}
                  onEditLaunchConfig={setLaunchConfigProject}
                  onUpdatePresentation={handleUpdateProjectPresentation}
                  onDragProjectChange={setDraggedProject}
                  onDropProject={(target) => void handleProjectDrop(target)}
                  onMoveProject={(target, delta) => void handleMoveProject(target, delta)}
                  sorted={sortActive}
                  onTogglePin={handleTogglePin}
                  isDragTarget={draggedProject !== null && sharesOrder(draggedProject, project) && projectIdentity(draggedProject) !== projectKey}
                  removeBusy={removeProjectKey === projectKey}
                  onSelectSession={handleSelectSessionFromList}
                  searchQuery={trimmedSearchQuery || undefined}
                  onOpenSearchMatch={onOpenSearchMatch ? handleOpenSearchMatch : undefined}
                  onRenamed={loadSessions}
                  onSessionDeleted={handleSessionDeleted}
                  pinnedSessionIds={pinnedSessionSet}
                  onToggleSessionPin={handleToggleSessionPin}
                  parentSessionIds={parentSessionIds}
                  sessionDragEnabled={!filtersActive}
                  workers={workersByProject.get(projectKey) ?? NO_SESSIONS}
                  workersOpen={workersOpen}
                  onToggleWorkersOpen={toggleWorkersOpen}
                  workerIds={workerIds}
                  onToggleWorker={handleToggleWorker}
                />
              );
            });
            if (!showHostGroups) return rows;
            const row = hosts?.find((candidate) => candidate.id === host.id);
            const member = pools.some((pool) => pool.members.some((member) => member.hostId === host.id));
            if (member && entries.length === 0) return null;
            const canAdd = host.id.startsWith("pool:") || (!member && (host.id === LOCAL_HOST_ID || poolsLoaded));
            return (
              <HostGroup
                key={host.id}
                name={row ? hostName(t, row) : host.label}
                color={row ? HOST_STATUS_COLOR[row.status] : undefined}
                statusText={row && row.status !== "online" ? hostStatusText(t, row) : null}
                unavailableReason={hostUnavailableReason(host.id)}
                collapsed={collapsedHosts.has(host.id)}
                onToggle={() => toggleHostCollapsed(host.id)}
                onAdd={canAdd ? () => {
                  setAddProjectOpen(true, host.id);
                  setAddProjectError(null);
                } : undefined}
                empty={entries.length === 0 ? t("projects.noProjects") : null}
              >
                {rows}
              </HostGroup>
            );
          })}
          </SubagentRowsContext.Provider>
          </EditSessionCategoriesContext.Provider>
        </div>
      {categoryEditorOpen && <SessionCategoryEditorDialog open onOpenChange={setCategoryEditorOpen} />}

      {/* Provider usage bar — pinned above Settings */}
      {/* Remounted by a lock or unlock: what it polled before names sessions of the other state. */}
      {hostResourcesVisible && <HostResourcesBar key={lock.locked ? "locked" : "open"} running={runningSessions} onOpenSession={handleSelectSessionFromList} />}
      {usageVisible && <ProviderUsageBar />}
      {/* Pinned footer: Scheduled, Settings */}
      <div style={{ borderTop: "1px solid var(--border)", flexShrink: 0 }}>
        <FooterRow
          className="sidebar-scheduled-row"
          label={t("scheduled.title")}
          active={scheduledOpen}
          onClick={onToggleScheduled}
          icon={<CalendarClock size={14} strokeWidth={2} aria-hidden="true" />}
          trailing={jobFailed && !scheduledOpen ? <span className="sidebar-scheduled-dot" role="status" aria-label={t("scheduled.jobFailed")} /> : null}
        />
        <FooterRow
          className="sidebar-settings-row"
          label={t("chatInput.settings")}
          active={settingsOpen}
          onClick={onOpenSettings}
          icon={(
            <>
              <Settings2 size={14} strokeWidth={2} aria-hidden="true" />
              {updateAvailable && (
                <span
                  aria-label={t("skillsConfig.updateAvailable")}
                  role="status"
                  style={{ position: "absolute", top: -3, right: -4, width: 6, height: 6, borderRadius: "50%", background: "var(--accent)", border: "1px solid var(--bg-panel)" }}
                />
              )}
            </>
          )}
        />
      </div>
    </div>
  );
});







