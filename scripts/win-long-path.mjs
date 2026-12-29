// Windows long-path helpers shared by the Windows packaging scripts.
//
// PowerShell 5.1 / .NET Framework file APIs still enforce the legacy 260-char
// MAX_PATH limit unless the path is passed with the extended-length prefix.
// Electron's `win-unpacked` tree (e.g. @mistralai/*.d.ts.map) exceeds that
// limit when the repo sits in a normal-length directory, so zip calls must
// normalize absolute paths to `\\?\...` (or `\\?\UNC\...` for UNC shares).

/**
 * Escape a value for embedding inside a PowerShell single-quoted string.
 * In PowerShell single-quoted strings the only escape is doubling `'`.
 */
export function escapePowerShellSingleQuoted(value) {
  return String(value).replace(/'/g, "''");
}

/**
 * Convert an absolute Windows path to its extended-length (`\\?\`) form.
 *
 * - Already-prefixed `\\?\...` (and device `\\.\...`) paths are returned as-is.
 * - UNC paths `\\server\share` become `\\?\UNC\server\share`.
 * - Drive-absolute paths `C:\...` become `\\?\C:\...`.
 * - Relative / non-Windows paths are returned unchanged rather than being
 *   blindly prefixed (the extended prefix is only valid for fully-qualified
 *   paths). Callers should resolve paths before calling this helper.
 *
 * Forward slashes are normalized to backslashes; spaces and single quotes are
 * preserved verbatim (quote escaping is the caller's separate concern).
 */
export function toExtendedWindowsPath(input) {
  if (typeof input !== 'string' || input.length === 0) return input;
  const normalized = input.replace(/\//g, '\\');
  if (normalized.startsWith('\\\\?\\') || normalized.startsWith('\\\\.\\')) {
    return normalized;
  }
  if (normalized.startsWith('\\\\')) {
    return '\\\\?\\UNC\\' + normalized.slice(2);
  }
  if (/^[A-Za-z]:\\/.test(normalized)) {
    return '\\\\?\\' + normalized;
  }
  return input;
}
