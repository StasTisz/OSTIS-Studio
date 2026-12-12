export interface ParsedRepoPath {
  readonly includes: readonly string[];
  readonly excludes: readonly string[];
}

export interface CorpusSourceFile {
  readonly absPath: string;
  readonly relPath: string;
  readonly ext: 'scs' | 'gwf';
}

export interface CollectedCorpus {
  readonly files: readonly CorpusSourceFile[];
  readonly includes: readonly string[];
  readonly excludes: readonly string[];
  readonly usedRepoPath: boolean;
}

export interface BuilderBatchFailure {
  readonly filePath: string;
  readonly error: string;
}

export interface ParsedBuilderBatch {
  readonly okPaths: readonly string[];
  readonly failed: readonly BuilderBatchFailure[];
}

export interface MetasystemFailure {
  readonly key: string;
  readonly corpusName: string;
  readonly stage: 'parse' | 'reimport' | 'builder';
  readonly classification: 'parse-error' | 'studio-regression' | 'upstream-broken';
  readonly error: string;
}

export interface KnownIssueEntry {
  readonly stage: 'parse' | 'builder-upstream';
  readonly reason: string;
}

export interface EvaluatedKnownIssues {
  readonly known: readonly (MetasystemFailure & { readonly knownReason: string })[];
  readonly unexpected: readonly MetasystemFailure[];
  readonly staleEntries: readonly string[];
}

export interface EvaluateKnownIssuesOptions {
  readonly builderRan?: boolean;
}

export function parseRepoPathFile(repoPathFile: string, visited?: Set<string>): ParsedRepoPath;
export function collectCorpusFiles(corpusRoot: string): CollectedCorpus;
export function parseBuilderBatchOutput(rawOutput: string): ParsedBuilderBatch;
export function evaluateKnownIssues(
  failures: readonly MetasystemFailure[],
  knownIssuesMap: Readonly<Record<string, KnownIssueEntry>>,
  scannedCorpora: ReadonlySet<string>,
  options?: EvaluateKnownIssuesOptions,
): EvaluatedKnownIssues;
export function toStagedRelName(relPath: string, ext: 'scs' | 'gwf', usedRelNames?: Set<string>): string;
