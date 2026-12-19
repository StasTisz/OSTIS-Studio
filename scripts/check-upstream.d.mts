export interface ParsedUpstreamArgs {
  readonly requireBuilder: boolean;
  readonly externalKbDir: string | null;
  readonly skipCheck: boolean;
  readonly help: boolean;
}

export interface SourceLocViolation {
  readonly file: string;
  readonly lines: number;
}

export interface BuilderExecResult {
  readonly status: number | null;
  readonly stdout?: string | null;
  readonly stderr?: string | null;
  readonly error?: Error;
}

export interface UpstreamFixtureCase {
  readonly id: string;
  readonly group: string;
  readonly source: string;
  readonly scsText: string;
  readonly warnings: readonly string[];
  readonly strictZeroWarnings?: boolean;
  readonly connectorPairCount?: number;
  readonly distinctConnectorTypes?: number;
}

export interface FixtureWarningViolation {
  readonly id: string;
  readonly source: string;
  readonly warnings: readonly string[];
}

export function parseArgs(argv: readonly string[]): ParsedUpstreamArgs;
export function findSourceLocViolations(maxLines?: number, rootDir?: string): SourceLocViolation[];
export function enforceMaxSourceLoc(maxLines?: number, rootDir?: string): void;
export function buildAll105ConnectorsFixture(): UpstreamFixtureCase;
export function hasBuilderFailure(result: BuilderExecResult, scsFileName: string): boolean;
export function hasExpectedNegativeFailure(
  result: BuilderExecResult,
  scsFileName: string,
  expectedErrorRe?: RegExp,
): boolean;
export function findUnexpectedFixtureWarnings(cases: readonly UpstreamFixtureCase[]): FixtureWarningViolation[];
