export const FETCH_TIMEOUT_MS: number;

export interface ParsedSyncArgs {
  readonly checkOnly: boolean;
  readonly ref: string | null;
  readonly image: string | null;
  readonly help: boolean;
}

export interface GrammarConnectors {
  readonly active: string[];
  readonly deprecated: string[];
}

export interface SetDiff {
  readonly added: string[];
  readonly removed: string[];
}

export interface UpstreamLockFile {
  readonly scMachineRepo: string;
  readonly scMachineImage: string;
  readonly scMachineRef: string;
  readonly scsGrammar: {
    readonly path: string;
    readonly upstreamPath: string;
    readonly commit: string;
    readonly sha256: string;
    readonly connectorCount: number;
    readonly deprecatedConnectorCount: number;
  };
}

export interface SyncStateEvaluation {
  readonly inSync: boolean;
  readonly localHash: string;
  readonly upstreamHash: string;
  readonly localConnectors: GrammarConnectors;
  readonly upstreamConnectors: GrammarConnectors;
  readonly activeDiff: SetDiff;
  readonly deprecatedDiff: SetDiff;
  readonly imageChanged: boolean;
  readonly lockGrammarDrifted: boolean;
  readonly composeDefaultImage: string | null;
  readonly composeDrifted: boolean;
  readonly updatedCompose: string | null;
}

export function normalizeImageArg(raw: string): string;
export function parseArgs(argv: readonly string[]): ParsedSyncArgs;
export function sha256Hex(content: string): string;
export function extractConnectorsFromGrammar(grammarText: string): GrammarConnectors;
export function diffSets(prevList: readonly string[], nextList: readonly string[]): SetDiff;
export function buildRawGrammarUrl(repo: string, ref: string, upstreamPath: string): string;
export function extractComposeDefaultImage(composeText: string): string | null;
export function applyComposeImageUpdate(composeText: string, nextImage: string): string;
export function evaluateSyncState(input: {
  readonly localGrammar: string;
  readonly upstreamGrammar: string;
  readonly lock: UpstreamLockFile;
  readonly ref: string;
  readonly nextImage: string;
  readonly composeText: string | null;
}): SyncStateEvaluation;
