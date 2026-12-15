const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)$/;

function parseVersion(value) {
  const match = SEMVER.exec(String(value ?? '').trim());
  return match ? match.slice(1).map(Number) : null;
}

function compareVersions(left, right) {
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) return left[index] - right[index];
  }
  return 0;
}

/** Resolve a desktop bundle version without downgrading a deliberately bumped package version. */
export function resolveDesktopVersion({ explicitVersion, packageVersion, describedTag, commitsSinceTag }) {
  const explicit = parseVersion(explicitVersion);
  if (explicit) return explicit.join('.');

  const packageSemver = parseVersion(packageVersion);
  const tag = parseVersion(describedTag);
  if (!tag) return packageSemver?.join('.') ?? null;

  const inferred = [...tag];
  if (Number(commitsSinceTag) > 0) inferred[2] += 1;
  if (!packageSemver || compareVersions(packageSemver, inferred) <= 0) return inferred.join('.');
  return packageSemver.join('.');
}
