export interface ParsedMatrixArgs {
  readonly matrixPath: string;
  readonly testsDir: string;
  readonly scriptsDir: string;
  readonly allowAuditNeeded: boolean;
  readonly help: boolean;
}

export interface MatrixTableRow {
  readonly line: number;
  readonly section: string;
  readonly isMissingSection: boolean;
  readonly fileRefs: string[];
  readonly oracleCell: string;
  readonly statusCell: string;
  readonly columnCount: number;
  readonly expectedColumns: number;
}

export interface BareAssertThrowsHit {
  readonly file: string;
  readonly line: number;
  readonly call: string;
  readonly argCount: number;
}

export interface CheckTestMatrixOptions {
  readonly rootDir?: string;
  readonly matrixPath?: string;
  readonly testsDir?: string;
  readonly scriptsDir?: string;
  readonly allowAuditNeeded?: boolean;
}

export interface CheckTestMatrixResult {
  readonly ok: boolean;
  readonly violations: string[];
  readonly stats: {
    readonly testFiles: number;
    readonly scripts: number;
    readonly helpers: number;
    readonly coverageRows: number;
  };
}

export function parseArgs(argv: readonly string[]): ParsedMatrixArgs;
export function parseMatrixTables(markdownText: string): MatrixTableRow[];
export function findBareAssertThrows(filePath: string, sourceText: string): BareAssertThrowsHit[];
export function verifyLiveT4Runners(rows: readonly MatrixTableRow[], rootDir?: string): string[];
export function checkTestMatrix(options?: CheckTestMatrixOptions): CheckTestMatrixResult;
