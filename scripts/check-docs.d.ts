export interface DocLintIssue {
    file: string;
    line: number;
    rule: string;
    message: string;
}

export function collectTsFiles(dir: string): string[];
export function checkSourceText(
    filePath: string,
    sourceText: string,
): DocLintIssue[];
export function checkFiles(
    filePaths: string[],
    rootDir?: string,
): DocLintIssue[];
