/** omp's catalog prices of a model, $ per million tokens. `longContext` prices the whole request above `inputThreshold` prompt tokens. */
export interface ModelPrices {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  longContext?: { inputThreshold: number; input: number; output: number; cacheRead: number; cacheWrite: number };
}

/** One pickable model as `/api/models` lists it (lib/model-intelligence.ts adds the last four fields). */
export interface ModelListEntry {
  id: string;
  name: string;
  provider: string;
  thinkingLevels?: string[];
  supportsFastMode?: boolean;
  supportsSlowMode?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  /** The catalog prices, once they are prices; free, contributor and unknown ones come as zeros and are left out. */
  cost?: ModelPrices;
  /** omp `identity.revision`, `major.minor.patch`. */
  revision?: string;
  /** The thinking level omp asks this model for when none is chosen. */
  defaultThinkingLevel?: string;
  /** omp's catalog intelligence score, rounded. */
  intelligence?: number;
  /** models.dev release date, `YYYY-MM-DD` (sometimes only `YYYY-MM`). */
  releaseDate?: string;
  /** Artificial Analysis Intelligence Index per thinking level. */
  intelligenceByLevel?: Record<string, number>;
  /** omp `identity.class`/`identity.family`: the lineage an undated model takes its date from (lib/model-intelligence.ts). */
  identity?: { class: string; family?: string };
}

export interface ModelsData {
  models: Record<string, string>;
  modelList: ModelListEntry[];
  defaultModel: { provider: string; modelId: string } | null;
  thinkingLevels: Record<string, string[]>;
  connectedProviders?: { id: string; name: string; disabled: boolean }[];
  modelError?: string;
}

interface ModelsCacheState {
  entries: Map<string, { data: ModelsData; expiresAt: number }>;
  inFlight: Map<string, Promise<ModelsData>>;
  generation: number;
}

declare global {
  var __piModelsCacheState: ModelsCacheState | undefined;
}

type Rates = Pick<ModelPrices, "input" | "output" | "cacheRead" | "cacheWrite">;

function isPrice(value: unknown, aboveZero = false): value is number {
  return typeof value === "number" && Number.isFinite(value) && (aboveZero ? value > 0 : value >= 0);
}

/** Four rates that are prices, `input` and `output` above 0; null otherwise. */
function ratesOf(source: Record<string, unknown>): Rates | null {
  if (!isPrice(source.input, true) || !isPrice(source.output, true) || !isPrice(source.cacheRead) || !isPrice(source.cacheWrite)) return null;
  return { input: source.input, output: source.output, cacheRead: source.cacheRead, cacheWrite: source.cacheWrite };
}

/** omp's catalog `cost` as the cache comparison reads it: undefined unless every number is a price. A malformed `longContext` alone is dropped. */
export function parseModelPrices(value: unknown): ModelPrices | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const source = value as Record<string, unknown>;
  const rates = ratesOf(source);
  if (!rates) return undefined;
  const tier = source.longContext;
  if (typeof tier !== "object" || tier === null) return rates;
  const longRates = ratesOf(tier as Record<string, unknown>);
  const { inputThreshold } = tier as Record<string, unknown>;
  return longRates && isPrice(inputThreshold) ? { ...rates, longContext: { inputThreshold, ...longRates } } : rates;
}

const MODELS_CACHE_TTL_MS = 60_000;
const MAX_MODELS_CACHE_ENTRIES = 32;
// Never expose caught provider/configuration details in a fallback response.
const SAFE_MODEL_LOAD_FAILURE_MESSAGE = "Model list is temporarily unavailable. Check your configuration and try again.";

function getModelsCacheState(): ModelsCacheState {
  if (!globalThis.__piModelsCacheState) {
    globalThis.__piModelsCacheState = {
      entries: new Map(),
      inFlight: new Map(),
      generation: 0,
    };
  }
  return globalThis.__piModelsCacheState;
}

export function invalidateModelsCache(): void {
  const state = getModelsCacheState();
  state.generation += 1;
  state.entries.clear();
  state.inFlight.clear();
}

export function withModelRuntimeError(data: ModelsData, modelError: string | undefined): ModelsData {
  return modelError ? { ...data, modelError } : data;
}

export function withSafeModelLoadFailure(data: ModelsData): ModelsData {
  return { ...data, modelError: SAFE_MODEL_LOAD_FAILURE_MESSAGE };
}

export function loadModelsWithCache(cwd: string, loader: () => Promise<ModelsData>): Promise<ModelsData> {
  const state = getModelsCacheState();
  const cached = state.entries.get(cwd);
  if (cached && cached.expiresAt > Date.now()) return Promise.resolve(cached.data);

  const load = state.inFlight.get(cwd) ?? startModelsLoad(state, cwd, loader);

  if (cached) {
    // Stale-while-revalidate: serve the expired entry immediately while the
    // refresh runs in the background. Staleness here only ever means TTL age —
    // invalidateModelsCache() (login, set_model, models.yml writes) clears
    // entries outright, so mutations never serve through this path.
    load.catch(() => {
      // A failed background refresh keeps serving the stale entry; the next
      // request retries.
    });
    return Promise.resolve(cached.data);
  }
  return load;
}

function startModelsLoad(
  state: ModelsCacheState,
  cwd: string,
  loader: () => Promise<ModelsData>,
): Promise<ModelsData> {
  const generation = state.generation;
  const loadPromise: Promise<ModelsData> = Promise.resolve()
    .then(loader)
    .then((data) => {
      if (state.generation === generation && state.inFlight.get(cwd) === loadPromise) {
        // Expired entries are kept (they back stale-while-revalidate serving);
        // the entry cap alone bounds the map.
        state.entries.delete(cwd);
        while (state.entries.size >= MAX_MODELS_CACHE_ENTRIES) {
          const oldestKey = state.entries.keys().next().value;
          if (oldestKey === undefined) break;
          state.entries.delete(oldestKey);
        }
        state.entries.set(cwd, { data, expiresAt: Date.now() + MODELS_CACHE_TTL_MS });
      }
      return data;
    })
    .finally(() => {
      if (state.inFlight.get(cwd) === loadPromise) state.inFlight.delete(cwd);
    });

  state.inFlight.set(cwd, loadPromise);
  return loadPromise;
}
