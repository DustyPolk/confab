export const IMAGE_REPOSITORY: string;
export function statedVersions(root: string): Array<{ file: string; version: string | null }>;
export function changelogSection(changelog: string, version: string): string | null;
export function releaseProblems(root: string, version: string): string[];
export function setVersion(root: string, version: string, date: string): void;
