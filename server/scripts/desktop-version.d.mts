export function resolveDesktopVersion(options: {
  explicitVersion?: string;
  packageVersion?: string;
  describedTag?: string;
  commitsSinceTag?: number;
}): string | null;
